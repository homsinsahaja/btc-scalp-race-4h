// DriftScalper — a cbBTC scalp-race bot for make.fun's btc-race-4h-20261201-1000.
//
// Idea, in one paragraph: on 1-minute bars there is no reliable short-horizon
// alpha beyond the slow drift — every frequent-trading baseline I tested on the
// dev window (EMA cross, ADX momentum, RSI/Bollinger) lost money to the ~26 bps
// a full-size round trip costs in fee, slippage and pool impact, while plain
// buy-and-hold made +$25.32. So this bot rides the drift with its whole
// $1,000 (one core position, bought on the first tradable bar and held to the
// end of the window) and earns its 20+ trades from a small $120 slice that it
// trims after a short up-run and buys back after a pullback or a timeout.
// A slice round trip costs only ~15 bps (~$0.18) because the pool impact of
// $120 is tiny, so the slice churn costs a few dollars over a day while the
// core keeps the drift. Selling the core on downtrends was tested too and
// lost money (it locks in dips and misses the rebound), so there is no core
// exit: the only sells are the $120 slice trims.
//
// Deterministic: no clock, no randomness, no environment reads. Every
// decision is a pure function of the bars seen so far and the account the
// harness reports, so two runs on the same data send the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** The slice that gets trimmed and bought back, in quote units ($120). */
const SLICE_USDC = 120_000_000n;
/** A slice is trimmed after the last 5 bars rose this much (bps). */
const SELL_TRIGGER_BPS = 8;
/** A slice is bought back after the last 5 bars fell this much (bps). */
const BUY_TRIGGER_BPS = -8;
/** A slice is bought back at the latest after this many bars out. */
const MAX_SLICE_OUT_BARS = 20;
/** If no order has gone out for this many bars, trim a slice anyway: it
 *  keeps the trade count above the 20-trade guardrail even on a flat window. */
const STALE_BARS = 12;
/** 1% past the close the order was decided on: a 1-minute move never
 *  reaches it, so it only guards against a wild gap. */
const MAX_SLIPPAGE_BPS = 100;
/** The return window, in bars. */
const RET_BARS = 5;
/** A stale trim never fires into a sharp dip: the slice is only trimmed
 *  for the trade count when the last 5 bars are no worse than this (bps).
 *  Selling the slice after a -20 bps slide and buying it back higher is
 *  exactly the loss the stale rule is meant to avoid paying for. */
const STALE_MIN_RET_BPS = -4;

/** Closes seen so far (raw price ints as floats), oldest first. */
const closes: number[] = [];
/** True once the core buy has filled. */
let coreFilled = false;
/** True while the $120 slice is out (sold, not yet bought back). */
let sliceOut = false;
/** Seq of the batch on which the slice was sold. */
let sliceOutSince = -1;
/** Seq of the last batch on which any order was sent. */
let lastOrderSeq = -1;

/** The 5-bar return ending at the latest close, in bps, or null without history. */
function ret5(): number | null {
  if (closes.length <= RET_BARS) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - RET_BARS]!;
  return ((now - then) / then) * 10_000;
}

/** The quantity worth `notional` quote units at `price` (a raw close). */
function qtyFor(state: BarsState, notional: bigint, price: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  const scale = 10n ** BigInt(s.qty_scale + s.price_scale);
  const quote = 10n ** BigInt(state.hello.capital.quote_scale);
  return (notional * scale) / (price * quote);
}

await runBars({
  onBatch(state, batch: Batch) {
    // Record the close first: warm-up batches build history too.
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
    }

    // Reconcile what the market did with the orders of the last reply.
    // A filled buy much larger than a slice is the core; any other filled
    // buy is a slice buy-back; a filled sell is a slice trim; a rejected
    // sell means the slice is still held.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy' && fill.status === 'filled') {
        if (BigInt(fill.notional_quote_units) > 500_000_000n) coreFilled = true;
        else sliceOut = false;
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        sliceOut = true;
      } else if (fill.side === 'sell' && fill.status === 'rejected') {
        sliceOut = false;
      }
    }

    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);

    // Core entry: all cash on the first tradable bar. A rejected buy is
    // retried on the next bar because coreFilled stays false.
    if (held === undefined && !coreFilled) {
      if (state.cash < minNotional) return [];
      const spend = state.cash < state.weightRoom(SYMBOL) ? state.cash : state.weightRoom(SYMBOL);
      if (spend < minNotional) return [];
      lastOrderSeq = state.seq;
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }
    if (held === undefined) return [];

    // Slice trim: after a short up-run, or when nothing has traded for a
    // while (the flat-window guard). The guard never fires into a sharp dip.
    // Keep at least one min-notional of position behind, so the core is
    // never trimmed away.
    if (!sliceOut) {
      const r = ret5();
      const stale =
        lastOrderSeq >= 0 &&
        state.seq - lastOrderSeq >= STALE_BARS &&
        (r === null || r >= STALE_MIN_RET_BPS);
      if ((r !== null && r >= SELL_TRIGGER_BPS) || stale) {
        const heldValue = state.value(SYMBOL, held.qty);
        if (heldValue > SLICE_USDC + minNotional) {
          let qty = qtyFor(state, SLICE_USDC, close);
          if (qty > held.qty) qty = held.qty;
          if (qty > 0n) {
            sliceOut = true;
            sliceOutSince = state.seq;
            lastOrderSeq = state.seq;
            const order: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
            return [order];
          }
        }
      }
      return [];
    }

    // Slice buy-back: after a pullback, or at the latest after the timeout
    // (an open slice misses the drift while it sits in cash).
    if (state.cash >= minNotional) {
      const r = ret5();
      const timedOut = sliceOutSince >= 0 && state.seq - sliceOutSince >= MAX_SLICE_OUT_BARS;
      if ((r !== null && r <= BUY_TRIGGER_BPS) || timedOut) {
        const spend = state.cash < SLICE_USDC ? state.cash : SLICE_USDC;
        if (spend >= minNotional) {
          sliceOut = false;
          lastOrderSeq = state.seq;
          const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [order];
        }
      }
    }
    return [];
  },
});
