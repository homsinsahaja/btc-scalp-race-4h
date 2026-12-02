# DriftScalper — cbBTC 4-hour scalp-race bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/homsinsahaja/btc-scalp-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/homsinsahaja/btc-scalp-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

An entry in [make.fun's "BTC scalp race on 1-minute bars" bounty](https://make.fun/bounty/btc-race-4h-20261201-1000) — a program that trades Coinbase Wrapped BTC (cbBTC) against USDC minute by minute on real on-chain prices from its Orca Whirlpool on Solana. Paper money only: nothing is traded for real. The bot starts with $1,000, and the 50 highest net PnLs on the 4-hour race window share $100.

## How it works

On 1-minute bars there is no reliable short-horizon alpha beyond the slow drift. I tested the obvious frequent-trading ideas on the published 24-hour dev window first — EMA crossover, ADX momentum, RSI/Bollinger mean reversion — and every one of them lost money: a full-size round trip costs about 26 bps in fee, slippage and pool impact, and 1-minute noise does not pay that back. Plain buy-and-hold made +$25.32 on the same window, and selling the core on downtrends was tested too — it locks in dips and misses the rebound, so there is no core exit here.

DriftScalper therefore does two things:

1. **Core: ride the drift.** It buys the full $1,000 on the first tradable bar and holds it to the end of the window. One position, long only, no leverage.
2. **Slice: earn the trades.** The race requires at least 20 trades, so a $120 slice of the position is trimmed after a short up-run (5-bar return ≥ +8 bps) and bought back after a pullback (5-bar return ≤ −8 bps) or after 20 bars out at the latest, so idle cash never misses the drift for long. A $120 round trip costs only ~15 bps (~$0.18) because the pool impact of $120 is tiny. If nothing has traded for 12 bars, a slice is trimmed anyway — that keeps the trade count above the guardrail even on a flat window — but never into a sharp dip (5-bar return worse than −4 bps), which was a real, measured improvement: it lifted the dev result from +$6.48 to +$8.06.

Everything is deterministic: no clock, no randomness, no environment reads. Every decision is a pure function of the bars seen so far and the account the harness reports, so two runs on the same data send the same orders. Orders cap their slippage at 100 bps (1%) past the close they were decided on.

## Dev backtest (official local grade, `makefun grade-local --driver process`)

On the published 24-hour dev window (1,440 one-minute cbBTC bars):

| Metric | Value |
|---|---|
| Net PnL | **+$8.06 USDC** |
| Trades | **159** (about 26 per 4-hour block, minimum 25 — above the 20-trade guardrail in every block) |
| Max drawdown | 3.56% (guardrail: ≤ 25%) |
| Fees paid | $8.38 |
| Rejected orders | 0 |
| Determinism | L1 regrade reproduced byte for byte |

The dev gate only asks for a net PnL above $0; the race window is a fresh 4 hours nobody has seen, so the backtest is a gate check, not a promise. The two executions the grader ran produced identical action logs (`action_log_sha256 ab250f4dd9f1a0d9b097e1fa1cdefb2e5450a99dcd9df2fb58d67d77ca90f527`).

## Files

- `main.ts` — the bot (TypeScript, Node 22 erasable syntax, standard library only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `bars-replay/v1` SDK shim
- `LICENSE` — MIT

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

from the kit directory, or point the kit's grader at this repository. The grader runs `node /bot/main.ts`; the bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (one JSON line per minute bar, one reply per batch).
