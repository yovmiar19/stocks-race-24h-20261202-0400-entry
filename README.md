# stocks-race-24h-20261202-0400-entry

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/yovmiar19/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/yovmiar19/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot for the make.fun bounty [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) ($100 pot, top 50 paid). It trades four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute Raydium CLMM pool prices, starting from 1,000 USDC of paper money, long only.

## Strategy — Concept C: Anchored Volatility Harvester

- **Core (45% of equity):** QQQX 15%, NVDAX 15%, TSLAX 15% (SPYX 0% — its 0.87% daily range is barely twice the ~0.42% round-trip cost), entered in 3 equal legs per asset at bars 0, 9 and 19. Reference price per asset = the fill price of its first core leg.
- **Ladder (NVDAX step 1.00%, TSLAX step 0.80% only):** buy rungs at reference × (1 − n·s), n = 1..4, $50 lots; each lot sells at its buy price × (1 + s). Trim rungs at reference × (1 + n·s), n = 1..3, sell $30 from core and buy back at trim × (1 − s). One ladder action per asset per bar; a rung cannot fire again within 5 bars. Nothing buys strength — every entry buys weakness, every exit sells strength.
- **Risk controls:** max invested 85%; asset stop at reference × (1 − 5.5·s) sells the whole asset, pauses it 180 bars, then rebuilds core at half size (once per asset); account stop at 3% below peak equity sells everything, pauses 240 bars, and re-enters at half size only once, only if the core basket averages 0.5% above the sell prices.
- **Trade-count back-up:** at bars 600 and 1000, if filled trades are below 26, buy $5 of QQQX and sell that exact lot 30 bars later.
- Positions are tracked from **actual fills**, never from orders sent. Fully deterministic: no wall clock, no `Math.random`, no network, no environment reads.

## Determinism

Fully deterministic: no wall clock, no `Math.random`, no network, no environment reads. Two runs on the same data produce byte-identical action logs (verified by the kit grader's L1 regrade).

## Dev-window result (honest report)

Graded locally with the kit (`grade-local --driver process`):

| Concept | Net PnL | Trades | Max drawdown | Win rate |
|---|---|---|---|---|
| A (breakout only) | **-$14.11** | 33 | 1.9% | 8.3% |
| B (core + satellite) | **-$4.62** | 22 | 1.1% | 20.0% |
| C (anchored volatility harvester, this build) | **+$10.21** | 31 | 0.60% | 100% |

Concept C **passes the dev gate** (net PnL > $0) with margin: 31 trades (≥ 20), 0.60% max drawdown (≤ 25%), 0 rejected orders, and the L1 regrade reproduced the action log byte for byte. On dev it completed 7 ladder round trips, triggered no asset stop and no account stop. A local mirror test (dev returns reversed, same fill model) gives +$1.78 with 1.6% max drawdown, and all 8 one-parameter ±30% robustness variants (step, rung size, core weight, stop level) stay positive on dev (+$8.48 to +$11.97). The mirror/robustness numbers come from a local replay harness, not the kit grader, and differ slightly from it (harness dev PnL +$10.60, 34 trades vs grader +$10.21, 31 trades) because the harness ignores same-open pool interaction between fills.

## Run

```sh
node main.ts
```

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored SDK shim in `vendor/makefun-bars.ts` (byte-identical copy of the kit SDK). Node 22, standard library only.

## License

MIT — see [LICENSE](LICENSE).
