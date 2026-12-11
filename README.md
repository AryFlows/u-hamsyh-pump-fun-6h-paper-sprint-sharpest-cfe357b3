# Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/AryFlows/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/AryFlows/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`): 10 SOL of paper capital, at most 5 open positions, every buy
inside the 1%-of-real-reserve reply cap, orders decided per slot and filled two slots
later. Ranking is net PnL after all fees, with guardrails of at least 20 round trips of
0.01 SOL or more and maximum drawdown at most 50%.

## Strategy

- **Dip-rebound entries** (`dip-rebound-entries.ts`): a young curve knocked well under
  its recent high by a sell, where buyers have already lifted it off the low — join the
  reload, not the falling knife.
- **Momentum entries**: price climbing through its window high on accelerating net
  inflow from several distinct wallets. Both doors reject one-wallet wash and curves
  whose creator already sold.
- **Earned-size pyramiding** (`earned-size-pyramid.ts`): the first buy is a small probe;
  size grows only into confirmed strength or a dip reload inside a winning position, and
  the per-curve cost cap grows with profit the curve itself has produced.
- **Exit ladder** (`exit-ladder.ts`): two take-profit slices, then a trailing stop that
  arms only after real gains (wider near graduation), under a hard stop, a staleness
  exit, a flow-turn exit, a time stop, and an instant exit when the creator sells.
- **Drawdown guard** (`drawdown-guard.ts`): equity is marked every batch; new risk is
  halved, then halted, long before the 50% guardrail. The guard also paces the 20-coin
  round-trip guardrail with tiny probe round trips on liquid curves when behind pace.

The bot is deterministic: no clock, no environment, no randomness — elapsed time is
read from the events' own block times, so both graded executions produce identical
action logs.

## Run

```
node main.ts
```

The grader runs `node /bot/main.ts` (Node 22). `vendor/makefun-bot.ts` is the kit's
SDK shim, vendored byte for byte; everything else is this entry's own code.
