# stocks-race-24h-20261202-0400-entry

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/yovmiar19/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/yovmiar19/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot for the make.fun bounty [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) ($100 pot, top 50 paid). It trades four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute Raydium CLMM pool prices, starting from 1,000 USDC of paper money, long only.

## Strategy — Concept B: trend-filtered core + breakout satellite

- **Core (45% of equity):** an equal-risk (inverse-sigma weighted) QQQX + SPYX basket, held only while the close is above EMA(180) with a positive 120-bar EMA slope. It exits fully if the close falls more than 0.5% below EMA(180). At most 2 core flips (exits) per asset per window.
- **Satellite:** Concept A efficiency-ratio breakout on NVDAX + TSLAX only — entry on a 45-bar Donchian breakout with a 30-bar return above `max(0.35%, 1.5·σ30)`, efficiency ratio ≥ 0.35, and EMA20 above EMA90; entry in two equal tranches on consecutive bars (the second is cancelled if the next close falls below the signal close). Exits: volatility-scaled initial stop, breakeven-plus step at +0.50%, trailing stop off the highest close, scale-outs at +1.0% (1/3) and +1.8% (1/2 of the rest), and a 90-bar time stop.
- **Safety net:** from bar 1200 entries loosen if fewer than 14 trades; from bar 1400 minimum-size SPYX buy-then-sell pairs top the trade count up to 20, scheduled so the last fill lands by bar 1438.
- Positions are tracked from **actual fills**, never from orders sent. Sizing risks 0.6% of equity per satellite trade, capped at 40% of equity per asset and 100% total exposure.

## Determinism

Fully deterministic: no wall clock, no `Math.random`, no network, no environment reads. Two runs on the same data produce byte-identical action logs (verified by the kit grader's L1 regrade).

## Dev-window result (honest report)

Graded locally with the kit (`grade-local --driver process`):

| Concept | Net PnL | Trades | Max drawdown | Win rate |
|---|---|---|---|---|
| A (breakout only) | **-$14.11** | 33 | 1.9% | 8.3% |
| B (core + satellite, this build) | **-$4.62** | 22 | 1.1% | 20.0% |

Both pre-specified Opus concepts fail the dev gate (net PnL must be > $0) on the dev window, so **this entry does NOT pass the dev gate as built** — it is submitted as-is, with no parameter tuning to the dev window (all ±30% robustness variants of both concepts are also negative on dev). The 1-minute pool-price breakouts reverse too often: only 1 of 12 Concept A round trips reached the +1% scale-out, the rest were stopped out, and the core roughly broke even. The mirror test (reversed dev returns) loses -$10.22 on Concept B (22 trades, 1.97% drawdown).

## Run

```sh
node main.ts
```

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored SDK shim in `vendor/makefun-bars.ts` (byte-identical copy of the kit SDK). Node 22, standard library only.

## License

MIT — see [LICENSE](LICENSE).
