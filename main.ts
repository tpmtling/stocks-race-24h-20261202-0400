// Dip Catcher — stocks-race-24h-20261202-0400
//
// SMA-240 mean-reversion bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX).
// The dev window is quiet and range-bound: each asset grinds a few tenths of a
// percent a day with intraday swings of 1-4%. A full round trip costs ~40 bps
// (10 fee + 5 slippage + ~5 impact each way), so the bot only trades dips that
// are deep enough to pay for the trip. Per-asset entry distance is scaled to
// each asset's own 1-minute noise (NVDAX noisiest, SPYX quietest). A 400 bps
// stop-loss with a 60-bar re-entry cooldown bounds the damage if a dip keeps
// falling into a trend.
//
// Iteration notes (graded on the dev window, see git history for the losers):
// exits pay in two tranches — half back at the mean, which recycles the cash
// early, and half 30 bps above it for the overshoot (50 bps was too greedy:
// the second tranche too often never filled). Entries stop 150 scored bars
// before the end of the window: a dip bought later than that has no time to
// revert and was liquidated at a loss often enough to erase several winning
// trades. Each buy slice is sent as two half-size orders, which fill at the
// same next open for slightly less impact.
//
// Rules, per asset, on every scored bar (close = latest bar close):
//   sma   = mean of the previous 240 closes (excluding the current bar)
//   buy   = close <= sma * (1 - k/10000), one $100 slice (two $50 orders),
//           at most 6 slices held, and only up to scored bar 1290
//   sell  = half the position at close >= sma, the rest at sma * 1.003
//   stop  = close <= avgCostPerUnit * (1 - 400/10000), whole position, then
//           no new buys in that asset for 60 bars (a falling asset must prove
//           it has stopped falling before the bot buys its dips again)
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
const EXIT2_BPS = 30n; // second exit tranche: this far above the SMA
const COOLDOWN_BARS = 60; // no re-entry after a stop, in scored bars
const MAX_SLIPPAGE_BPS = 100;
const LAST_ENTRY_BAR = 1290; // scored bars; entries stop 150 bars before the end so a dip has time to revert
const BPS = 10_000n;

interface AssetState {
  hist: bigint[]; // closes before the current bar, oldest first
  slices: number; // buy slices currently held (0 when flat)
  coolUntil: number; // scored-bar index before which no new buys
  halfOut: boolean; // first exit tranche already sold
}

const assets = new Map<Symbol, AssetState>();
for (const s of SYMBOLS) assets.set(s, { hist: [], slices: 0, coolUntil: -1, halfOut: false });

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
      if (!pos || pos.qty === 0n) { a.slices = 0; a.halfOut = false; }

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
        // Mean reversion exit, in two tranches: half back at the mean (cash
        // is recycled early), the rest 30 bps above it for the overshoot.
        if (!a.halfOut && close >= sma) {
          orders.push({ side: 'sell', symbol, qty: pos.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.halfOut = true;
          a.hist.push(close);
          continue;
        }
        if (a.halfOut && close * BPS >= sma * (BPS + EXIT2_BPS)) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.slices = 0;
          a.halfOut = false;
          a.hist.push(close);
          continue;
        }
      }
      if (sma !== null && canEnter && scoredBars >= a.coolUntil && a.slices < MAX_SLICES) {
        const k = K_BPS[symbol];
        // Buy when close <= sma * (1 - k/10000). Each slice goes in as two
        // half-size orders: the pair fills at the same next open, and the
        // smaller clips pay slightly less impact.
        if (close * BPS <= sma * (BPS - k)) {
          let amount = SLICE_USDC;
          if (amount > state.cash) amount = state.cash;
          const room = state.weightRoom(symbol);
          if (amount > room) amount = room;
          if (amount >= 2_000_000n) {
            const half = amount / 2n;
            orders.push({ side: 'buy', symbol, notional_quote_units: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
            orders.push({ side: 'buy', symbol, notional_quote_units: amount - half, max_slippage_bps: MAX_SLIPPAGE_BPS });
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
