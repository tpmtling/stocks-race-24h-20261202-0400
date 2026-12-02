// Dip Catcher — stocks-race-24h-20261202-0400
//
// SMA-240 mean-reversion bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX).
// The dev window is quiet and range-bound: each asset grinds a few tenths of a
// percent a day with intraday swings of 1-4%. A full round trip costs ~40 bps
// (10 fee + 5 slippage + ~5 impact each way), so the bot only trades dips that
// are deep enough to pay for the trip and sells the whole position back at the
// mean. Per-asset entry distance is scaled to each asset's own 1-minute noise
// (NVDAX noisiest, SPYX quietest). A 400 bps stop-loss with a 60-bar re-entry
// cooldown bounds the damage if a dip keeps falling into a trend.
//
// Rules, per asset, on every scored bar (close = latest bar close):
//   sma   = mean of the previous 240 closes (excluding the current bar)
//   buy   = close <= sma * (1 - k/10000), one $100 slice, at most 6 slices held
//   sell  = close >= sma, whole position
//   stop  = close <= avgCostPerUnit * (1 - 400/10000), whole position, then
//           no new buys in that asset for 60 bars (a falling asset must prove
//           it has stopped falling before the bot buys its dips again)
//   no new entries once 1435 scored bars have passed (last 5 bars)
// All orders carry max_slippage_bps 100. Long only; every amount is a BigInt,
// no floats, no clock, no randomness: two runs produce identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// Entry distance below the 240-bar SMA, in bps, per asset.
const K_BPS: Record<Symbol, bigint> = { NVDAX: 90n, TSLAX: 70n, QQQX: 40n, SPYX: 30n };
const WINDOW = 240; // bars in the mean
const SLICE_USDC = 100_000_000n; // $100 in quote units (6 decimals)
const MAX_SLICES = 6;
const STOP_BPS = 400n; // stop-loss below average cost
const COOLDOWN_BARS = 60; // no re-entry after a stop, in scored bars
const MAX_SLIPPAGE_BPS = 100;
const LAST_ENTRY_BAR = 1435; // scored bars; the window is 1440 one-minute bars
const BPS = 10_000n;

interface AssetState {
  hist: bigint[]; // closes before the current bar, oldest first
  slices: number; // buy slices currently held (0 when flat)
  coolUntil: number; // scored-bar index before which no new buys
}

const assets = new Map<Symbol, AssetState>();
for (const s of SYMBOLS) assets.set(s, { hist: [], slices: 0, coolUntil: -1 });

let scoredBars = 0; // batches answered outside warm-up

function smaOf(hist: bigint[]): bigint | null {
  if (hist.length < WINDOW) return null;
  let sum = 0n;
  for (let i = hist.length - WINDOW; i < hist.length; i++) sum += hist[i]!;
  return sum / BigInt(WINDOW);
}

// Break-even price (in price units) of the held position: value(qty, p) = cost.
function breakEvenPrice(state: BarsState, symbol: Symbol): bigint | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  // value = qty * p * 10^6 / 10^(8+7) = qty * p / 10^9 ; p* = cost * 10^9 / qty
  return (pos.cost * 1_000_000_000n) / pos.qty;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    if (!state.warmingUp) scoredBars++;
    const orders: OrderInput[] = [];
    const canEnter = !state.warmingUp && scoredBars <= LAST_ENTRY_BAR;

    for (const symbol of SYMBOLS) {
      const a = assets.get(symbol)!;
      const close = state.close(symbol);
      if (close === null) continue;
      // Reconcile: a flat position holds no slices.
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) a.slices = 0;

      const sma = smaOf(a.hist);
      if (sma !== null && pos !== undefined && pos.qty > 0n) {
        // Stop-loss first: it overrides any buy this bar.
        const be = breakEvenPrice(state, symbol);
        if (be !== null && close * BPS <= be * (BPS - STOP_BPS)) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.slices = 0;
          a.coolUntil = scoredBars + COOLDOWN_BARS;
          a.hist.push(close);
          continue;
        }
        // Mean reversion exit: back at or above the mean, sell it all.
        if (close >= sma) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.slices = 0;
          a.hist.push(close);
          continue;
        }
      }
      if (sma !== null && canEnter && scoredBars >= a.coolUntil && a.slices < MAX_SLICES) {
        const k = K_BPS[symbol];
        // Buy when close <= sma * (1 - k/10000).
        if (close * BPS <= sma * (BPS - k)) {
          let amount = SLICE_USDC;
          if (amount > state.cash) amount = state.cash;
          const room = state.weightRoom(symbol);
          if (amount > room) amount = room;
          if (amount >= 1_000_000n) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.slices += 1;
          }
        }
      }
      a.hist.push(close);
      if (a.hist.length > WINDOW) a.hist.shift();
    }
    return orders;
  },
});
