// Pump.fun 6h Paper Sprint entrypoint. The grader runs `node /bot/main.ts`; the shim in
// vendor/makefun-bot.ts owns the wire (hello, then one reply of orders per batch slot), and
// strategy.ts holds the trading logic: broad-buyer strength entries on young-but-proven
// curves plus dip-rebound reloads on strong curves, per-tranche stops and trailing exits
// tuned for the 2-slot fill latency, and a drawdown guard that also paces the 20-coin
// round-trip guardrail with tiny probe trades.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
