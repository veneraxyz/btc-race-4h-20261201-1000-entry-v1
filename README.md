# BTC scalp race bot — btc-race-4h-20261201-1000-entry-v1

![competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)
![rank](https://make.fun/badge/veneraxyz/btc-race-4h-20261201-1000-entry-v1/rank.svg)
![reward](https://make.fun/badge/veneraxyz/btc-race-4h-20261201-1000-entry-v1/reward.svg)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC, one closed
1-minute bar at a time, in a replay of on-chain Solana pool prices
(`agent-fun/bars-replay/v1`). Long only, no leverage, no shorts.

## Strategy

Offline grading on the published 24h dev window showed that short-horizon
momentum, EMA-cross and mean-reversion all lose here: 1-minute returns are
~unpredictable and a ~30 bps round trip eats any small edge. So the bot is
built around a buy-and-hold core plus a cheap trade generator:

- **Core:** buy 100% of the $1,000 paper capital on the first tradable bar
  and ride the drift, with a 4% trailing crash stop (sell everything, re-enter
  on a 2% recovery from the trough) as the only exit.
- **Churn sleeve:** a ~$110 slice is cycled around the core — a paced sell,
  bought back on a 15 bps dip, on a 60-bar timeout, or when the trade pace
  falls behind. A per-240-bar pace backstop (1 trade per 11 bars) guarantees
  the race guardrail of 20+ trades in any 4-hour window, including a smooth
  trend where dips never come.
- **Deterministic:** exact BigInt arithmetic, scales read from `hello`, no
  clock, no environment, no randomness — two runs produce identical action
  logs.

## Dev-window result (offline sim, same fill model as the harness)

- Net PnL: **+14.88 USDC** (buy-and-hold alone: +25.32; the churn costs
  ~$10 in fees over 1,440 bars to buy the trade count)
- Trades: 133 (min 22 in any 240-bar block, guardrail needs 20)
- Max drawdown: 3.36% (guardrail allows 25%)

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-identical
