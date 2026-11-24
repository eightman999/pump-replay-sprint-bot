// Early-strength momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Every coin is watched from its CreateEvent. Each coin keeps a rolling tape of its last
// FLOW_TRADES recorded trades (side and SOL amount) and the fee bps the latest one carried. A
// coin becomes a buy candidate on a batch it traded in when its curve holds between MIN_RESERVE
// (2 SOL) and MAX_RESERVE (60 SOL: leave near-complete curves alone) of real quote and its tape
// shows net buying: SOL bought over the window at least 1.25x SOL sold, with at least 3 buys.
// It then buys min(STAKE (0.05 SOL), state.maxBuyLamports) — never less than MIN_BUY (0.01 SOL,
// the round-trip guardrail's minimum) — only while held-plus-pending positions stay under
// caps.max_open_positions, the reply stays under caps.max_orders_per_batch, and free cash covers
// the buy, its tx fee and a small fee buffer.
//
// Positions are marked to market every batch from the curve's virtual reserves: what selling the
// whole position would pay through the constant product, minus the coin's latest fee bps (the
// hello fallbacks until a real trade reports them) and one tx fee. Against that, cost is the
// fill's cost_lamports plus one tx fee. The whole position then sells
//   - at +55% take profit (moderate slippage),
//   - at -18% stop loss (full slippage, so the exit is never refused on price),
//   - or once it has sat flat for MAX_HOLD_SLOTS without reaching either (moderate slippage), so
//     dead positions free a slot and round trips keep completing: the guardrail needs at least
//     20 coins round-tripped and drawdown at or under 50%.
// A sell whose constant-product proceeds would exceed the curve's real SOL reserve is clipped to
// what the curve can pay, rather than sent to be refused as max_order_size.
//
// One position per coin per run: an exited coin is never bought again, while a rejected or failed
// buy leaves it a candidate for as long as it still qualifies. Deterministic by construction:
// iteration only over insertion-ordered maps fed by the batch stream; no clock, no randomness,
// no I/O. Run by the grader as `node /bot/main.ts`.

import { BPS, LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const STAKE_LAMPORTS = SOL / 20n; // 0.05 SOL per position
const MIN_BUY_LAMPORTS = SOL / 100n; // 0.01 SOL, the round-trip guardrail's minimum buy
const MIN_RESERVE_LAMPORTS = 2n * SOL; // enter only once the curve holds ~2 SOL of real SOL
const MAX_RESERVE_LAMPORTS = 60n * SOL; // skip curves nearing completion
const MAX_POSITIONS = 10; // own cap; hello.caps.max_open_positions binds first
const FEES_KEEP_LAMPORTS = SOL / 200n; // 0.005 SOL always kept back for tx fees

const FLOW_TRADES = 25; // the recent-flow window, in trades
const FLOW_MIN_BUYS = 3; // at least this many buys inside it
// net buying: buy SOL >= 1.25 * sell SOL, i.e. buySol * 4 >= sellSol * 5

const MAX_HOLD_SLOTS = 15_000; // a position this old without TP/SL counts as flat and exits

const BUY_SLIPPAGE_BPS = 2_000;
const TP_SELL_SLIPPAGE_BPS = 1_500;
const SL_SELL_SLIPPAGE_BPS = 10_000;
const FLAT_SELL_SLIPPAGE_BPS = 2_000;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

interface Tick {
  buy: boolean;
  sol: bigint;
}

interface Coin {
  /** The coin's last FLOW_TRADES recorded trades, oldest first. */
  tape: Tick[];
  /** Fee bps carried by its latest trade; 0n until one reports real numbers. */
  protoBps: bigint;
  creatorBps: bigint;
  /** A position here ran its course: never buy this coin again. */
  done: boolean;
}

const coins = new Map<Pubkey, Coin>();
/** Slot each open position was first seen in the account, by mint. */
const opened = new Map<Pubkey, number>();

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    const protoFallback = BigInt(state.hello.fees.protocol_bps_fallback);
    const creatorFallback = BigInt(state.hello.fees.creator_fee_basis_points);

    // Fold the batch's events into the per-coin tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) coins.set(e.mint, { tape: [], protoBps: 0n, creatorBps: 0n, done: false });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        c.tape.push({ buy: e.is_buy, sol: BigInt(e.sol_amount) });
        if (c.tape.length > FLOW_TRADES) c.tape.splice(0, c.tape.length - FLOW_TRADES);
        const fp = BigInt(e.fee_basis_points);
        const fc = BigInt(e.creator_fee_basis_points);
        if (fp > 0n) c.protoBps = fp;
        if (fc > 0n) c.creatorBps = fc;
      }
    }

    const pendBuy = new Set<Pubkey>();
    const pendSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendBuy.add(p.order.mint);
      else pendSell.add(p.order.mint);
    }

    // Book when each open position was first seen; a position that went away closes its coin.
    for (const mint of state.positions.keys()) {
      if (!opened.has(mint)) opened.set(mint, state.slot);
    }
    for (const mint of [...opened.keys()]) {
      if (!state.positions.has(mint) && !pendBuy.has(mint) && !pendSell.has(mint)) {
        opened.delete(mint);
        const c = coins.get(mint);
        if (c !== undefined) c.done = true;
      }
    }

    const orders: OrderInput[] = [];

    // Exits first: they free position slots and cash.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const c = coins.get(mint);
      const proto = c !== undefined && c.protoBps > 0n ? c.protoBps : protoFallback;
      const creator = c !== undefined && c.creatorBps > 0n ? c.creatorBps : creatorFallback;
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      const q = (pos.token_amount * vq) / (vt + pos.token_amount);
      const net = q - ceilDiv(q * proto, BPS) - ceilDiv(q * creator, BPS) - txFee;
      const basis = pos.cost_lamports + txFee;
      let slip = -1;
      if (net * 20n >= basis * 31n) slip = TP_SELL_SLIPPAGE_BPS; // net worth cost * 1.55 or more
      else if (net * 50n <= basis * 41n) slip = SL_SELL_SLIPPAGE_BPS; // net worth cost * 0.82 or less
      else if (state.slot - (opened.get(mint) ?? state.slot) >= MAX_HOLD_SLOTS) slip = FLAT_SELL_SLIPPAGE_BPS;
      if (slip < 0) continue;
      // Sell whole unless the curve's real SOL could not pay it out: clip to what it can, with
      // headroom for the reserves to keep moving during the fill latency.
      let amount = pos.token_amount;
      const headroom = (curve.real_quote_reserves * 9n) / 10n;
      if (vq > headroom) {
        const payable = (headroom * vt) / (vq - headroom);
        if (amount > payable) amount = payable;
      }
      if (amount <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: slip });
    }

    // Entries on coins that traded in this batch, in event order.
    let free = state.freeCashLamports() - txFee * BigInt(orders.length);
    let slots = Math.min(MAX_POSITIONS, caps.max_open_positions) - state.committedPositionCount();
    const checked = new Set<Pubkey>();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (e.event !== 'TradeEvent' || checked.has(e.mint)) continue;
      checked.add(e.mint);
      const mint = e.mint;
      const c = coins.get(mint);
      if (c === undefined || c.done) continue;
      if (state.positions.has(mint) || pendBuy.has(mint) || pendSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < MIN_RESERVE_LAMPORTS || rq > MAX_RESERVE_LAMPORTS) continue;
      let buySol = 0n;
      let sellSol = 0n;
      let buys = 0;
      for (const t of c.tape) {
        if (t.buy) {
          buySol += t.sol;
          buys += 1;
        } else {
          sellSol += t.sol;
        }
      }
      if (buys < FLOW_MIN_BUYS || buySol * 4n < sellSol * 5n) continue;
      let amount = state.maxBuyLamports(mint);
      if (amount > STAKE_LAMPORTS) amount = STAKE_LAMPORTS;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + txFee + FEES_KEEP_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + txFee;
      slots -= 1;
    }
    return orders;
  },
});
