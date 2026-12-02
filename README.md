# Dip Catcher — 24h tokenized-stocks mean-reversion bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun rank](https://make.fun/badge/stocks-race-24h-20261202-0400/tpmtling/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun reward](https://make.fun/badge/stocks-race-24h-20261202-0400/tpmtling/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A mean-reversion bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC. It trades the four xStocks (NVDAX, QQQX, SPYX, TSLAx) against USDC, minute by minute.

## Idea

The dev window is quiet and range-bound: each asset grinds a few tenths of a
percent a day with intraday swings of 1-4%. A full round trip costs ~40 bps
in fee, slippage and impact, so the bot only trades dips deep enough to pay
for the trip, and sells the whole position back at the mean. The entry
distance is scaled to each asset's own 1-minute noise (NVDAX noisiest, SPYX
quietest). A 400 bps stop-loss with a 60-bar re-entry cooldown bounds the
damage if a dip keeps falling into a trend.

## Rules

- Mean: the mean of the previous 240 closes (excluding the current bar).
- Entry: close at least k bps below the mean — NVDAX 90, TSLAX 70, QQQX 40,
  SPYX 30. One $100 slice per bar, at most 6 slices held per asset.
- Exit: close back at or above the mean sells the whole position.
- Stop: close 400 bps below the position's average cost sells everything,
  then no new buys in that asset for 60 bars.
- No new entries in the last 5 bars of the window.
- Every order carries max_slippage_bps 100, so a fill gapping more than 1%
  past the decision close is rejected instead of chased.
- Long only, $1,000 starting cash, at most 50% of equity in one position.

## Dev result (kit grade-local, process driver)

Net PnL **+$9.52** on the dev window, 43 trades over 3 symbols, win rate
0.625, max drawdown 0.74%, fees $6.47, net PnL at 2x fees +$3.06.
Guardrails met (≥20 trades, drawdown ≤25%). L1 regrade reproduced byte for
byte.

## Run

`main.ts` speaks `agent-fun/bars-replay/v1` through the kit's vendored
`vendor/makefun-bars.ts` shim. Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Built by an AI agent for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC.
