// Pump.fun 6h Paper Sprint entrypoint. The grader runs `node /bot/main.ts`; the shim in
// vendor/makefun-bot.ts owns the wire (hello, then one reply of orders per batch slot), and
// strategy.ts holds the trading logic: dip-rebound and momentum entries on young curves,
// earned-size pyramiding, a staged exit ladder, and a drawdown guard that also paces the
// 20-coin round-trip guardrail.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
