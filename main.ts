// Pump.fun 6H paper bot: clean-pump momentum, fast trailing exit.
//
// The hello message opens the run; each batch carries one slot of universe
// events, marks and fills, and this bot answers with orders for that slot.
// Paper money only: 10 SOL, at most 5 open positions, each batch's buys on a
// coin capped at 1% of its real SOL reserve, fills 2 slots after the order.
//
// Idea, from studying the dev window's coin paths: most new curves die, and
// a price pump that has already seen heavy selling is distribution, not
// momentum. The entries that kept rising were "clean pumps": price well
// above the create price within minutes, many distinct buyers, and almost
// no sell volume yet. So the bot buys only that pattern, scales in over a
// few batches up to a fixed target stake (the 1% cap makes a single order
// small), and exits fast: take-profit, stop-loss, a trailing stop once the
// mark has run, a hard time exit, and a stale exit for a coin that stopped
// trading. Momentum here decays in minutes, so holding is the enemy.
//
// Guardrails: a round trip of at least 0.01 SOL on at least 20 coins and
// max drawdown at most 50%. Stakes are far above 0.01 SOL and total
// exposure is a small slice of the 10 SOL, so drawdown stays tiny; if
// clean pumps run scarce for hours, a relaxed filter with minimum-size
// stakes secures the 20-coin bar instead of forcing junk trades early.
//
// Deterministic: no clock, no randomness, no network. Time comes from event
// timestamps inside the batch data; coins are scanned in sorted order.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy parameters (one-variable variants are graded against these)
const ENTRY_RATIO = 1.6;
const ENTRY_MAX_RATIO = 1.9; // do not chase a pump that already ran // price vs create price
const ENTRY_MAX_AGE_SEC = 600; // pump must happen within 10 minutes of create
const ENTRY_MIN_BUYERS = 10; // distinct buyer wallets so far
const ENTRY_MAX_SELL_SOL = 0.25; // cumulative sell volume so far: clean pump
const ENTRY_MIN_REAL_SOL = 2; // real reserve floor so the size cap is usable
const TARGET_STAKE = LAMPORTS_PER_SOL * 7n / 100n; // 0.07 SOL per coin, near the cap at entry
const ADDON_MIN_RATIO = 0.95; // only scale in while price holds near entry
const ADDON_MAX_HOLD_SEC = 600;
const TAKE_PROFIT = 1.8; // mark value / cost
const STOP_LOSS = 0.7;
const TRAIL_ARM = 1.2; // trailing stop arms after mark/cost reaches this
const TRAIL_DROP = 0.3; // sell when mark falls this far from its peak
const TIME_EXIT_SEC = 900; // 15 minutes, then out whatever the mark
const STALE_EXIT_SEC = 180;
const SELL_SPIKE_SOL = 1.0; // sell volume in the last minute that ends a hold
const SELL_SPIKE_WINDOW_SEC = 60;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;
// Guardrail filler: the final window is 6 hours and the bar is 20 round
// trips, so pace matters: roughly 4 finished coins per elapsed hour. Fall
// behind that pace and a relaxed filter with minimum-size stakes tops the
// count up; stay ahead and only clean pumps trade.
const FILLER_PACE_PER_HOUR = 4;
const FILLER_RATIO = 1.3;
const FILLER_MIN_BUYERS = 6;
const FILLER_MAX_SELL_SOL = 2;
const FILLER_STAKE = LAMPORTS_PER_SOL * 3n / 100n; // 0.03 SOL, above the bar
// Kill switch: stop opening new risk if equity falls this far (drawdown bar
// is 50%; this keeps us nowhere near it).
const KILL_EQUITY = LAMPORTS_PER_SOL * 85n / 10n; // 8.5 SOL

interface Coin {
  mint: string;
  createdTs: number;
  createPrice: number; // virtual quote / virtual token at create
  ratio: number; // latest price / create price
  realSol: number;
  buyers: Set<string>;
  sellSol: number;
  recentSells: { ts: number; sol: number }[];
  lastTradeTs: number;
  traded: boolean; // we already took this coin once; never re-enter
}

interface Held {
  entryTs: number;
  entryRatio: number;
  peakMark: number; // best mark value / cost seen
  target: bigint;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let firstTs = -1;
let nowTs = -1;
let roundTrips = 0;
const countedRoundTrip = new Set<string>();

function priceRatio(vq: bigint, vt: bigint, createPrice: number): number {
  if (vt === 0n || createPrice <= 0) return 0;
  return Number(vq) / Number(vt) / createPrice;
}

await runBot({
  onBatch(state, batch) {
    // ---- fold this batch's events into per-coin stats (hello/batch/orders/slot protocol)
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > nowTs) nowTs = ts;
      if (firstTs < 0) firstTs = ts;
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            createdTs: ts,
            createPrice: Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves)),
            ratio: 1,
            realSol: 0,
            buyers: new Set(),
            sellSol: 0,
            recentSells: [],
            lastTradeTs: ts,
            traded: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue; // created before the window: no baseline, skip
        c.ratio = priceRatio(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves), c.createPrice);
        c.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
        c.lastTradeTs = ts;
        if (e.is_buy) c.buyers.add(e.user);
        else {
          const sol = Number(BigInt(e.quote_amount)) / 1e9;
          c.sellSol += sol;
          c.recentSells.push({ ts, sol });
          while (c.recentSells.length > 0 && ts - c.recentSells[0].ts > SELL_SPIKE_WINDOW_SEC) c.recentSells.shift();
        }
      }
    }
    if (nowTs < 0) return [];

    // ---- bookkeeping from fills: count finished round trips for the bar
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled' && !countedRoundTrip.has(f.mint)) {
        countedRoundTrip.add(f.mint);
        roundTrips += 1;
        held.delete(f.mint);
      }
      if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
        // A refused entry frees the coin only if we never got in; a refused
        // add-on keeps the position. Either way the coin stays traded.
        const h = held.get(f.mint);
        if (h !== undefined && !state.positions.has(f.mint)) held.delete(f.mint);
      }
    }
    // Positions the harness closed itself (complete/flatten) leave `held`.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // ---- exits first: they free position slots for this same batch
    const exitMints = new Set<string>();
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint)!;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (curve === undefined || curve.complete || pos.cost_lamports === 0n) continue;
      const markValue = curve.virtual_token_reserves === 0n
        ? 0
        : Number(pos.token_amount) * Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const mark = markValue / Number(pos.cost_lamports);
      const h = held.get(mint);
      if (h !== undefined && mark > h.peakMark) h.peakMark = mark;
      const peak = h?.peakMark ?? mark;
      const holdSec = h === undefined ? 0 : nowTs - h.entryTs;
      const stale = c !== undefined && nowTs - c.lastTradeTs >= STALE_EXIT_SEC && mark < 1;
      const sellSpike = c !== undefined &&
        c.recentSells.filter((x) => nowTs - x.ts <= SELL_SPIKE_WINDOW_SEC).reduce((a, x) => a + x.sol, 0) >= SELL_SPIKE_SOL;
      const sellPending = [...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'sell');
      if (sellPending) continue;
      if (
        mark >= TAKE_PROFIT ||
        mark <= STOP_LOSS ||
        (peak >= TRAIL_ARM && mark <= peak * (1 - TRAIL_DROP)) ||
        holdSec >= TIME_EXIT_SEC ||
        stale ||
        sellSpike
      ) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        exitMints.add(mint);
        free -= tx;
      }
    }

    // ---- equity estimate for the kill switch (cash + marks, rough)
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.virtual_token_reserves > 0n) {
        equity += Number(pos.token_amount) * Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      }
    }
    const killed = equity < Number(KILL_EQUITY);

    // ---- add-ons: scale a held clean pump toward its target stake
    if (!killed) {
      for (const mint of [...held.keys()].sort()) {
        if (orders.length >= cap) break;
        if (exitMints.has(mint)) continue;
        const h = held.get(mint)!;
        const c = coins.get(mint);
        if (c === undefined) continue;
        if (nowTs - h.entryTs > ADDON_MAX_HOLD_SEC) continue;
        if (c.ratio < h.entryRatio * ADDON_MIN_RATIO) continue;
        let committed = state.positions.get(mint)?.cost_lamports ?? 0n;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') committed += BigInt(p.order.quote_lamports);
        }
        if (committed >= h.target) continue;
        const maxBuy = state.maxBuyLamports(mint);
        let amount = h.target - committed;
        if (amount > maxBuy) amount = maxBuy;
        if (amount < LAMPORTS_PER_SOL / 100n) continue; // below 0.01 SOL: not worth a tx
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
      }
    }

    // ---- new entries: clean pumps, best ratio first, mint order breaks ties
    const elapsed = nowTs - firstTs;
    const paceNeeded = Math.min(20, Math.floor(elapsed / 3600 * FILLER_PACE_PER_HOUR));
    const fillerMode = roundTrips + state.positions.size < paceNeeded;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount() + exitMints.size;
    if (!killed && slots > 0) {
      const candidates: Coin[] = [];
      for (const c of coins.values()) {
        if (c.traded || held.has(c.mint)) continue;
        if (nowTs - c.createdTs > ENTRY_MAX_AGE_SEC) continue;
        if (c.realSol < ENTRY_MIN_REAL_SOL) continue;
        const clean = c.ratio >= ENTRY_RATIO && c.ratio <= ENTRY_MAX_RATIO && c.buyers.size >= ENTRY_MIN_BUYERS && c.sellSol <= ENTRY_MAX_SELL_SOL;
        const filler = fillerMode && c.ratio >= FILLER_RATIO && c.buyers.size >= FILLER_MIN_BUYERS && c.sellSol <= FILLER_MAX_SELL_SOL;
        if (clean || filler) candidates.push(c);
      }
      candidates.sort((a, b) => b.ratio - a.ratio || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (orders.length >= cap || slots <= 0) break;
        const clean = c.ratio >= ENTRY_RATIO && c.ratio <= ENTRY_MAX_RATIO && c.buyers.size >= ENTRY_MIN_BUYERS && c.sellSol <= ENTRY_MAX_SELL_SOL;
        const target = clean ? TARGET_STAKE : FILLER_STAKE;
        const maxBuy = state.maxBuyLamports(c.mint);
        let amount = target;
        if (amount > maxBuy) amount = maxBuy;
        if (amount < LAMPORTS_PER_SOL / 100n) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        slots -= 1;
        c.traded = true;
        held.set(c.mint, { entryTs: nowTs, entryRatio: c.ratio, peakMark: 1, target, filler: !clean });
      }
    }
    return orders;
  },
});
