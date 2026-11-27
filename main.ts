// Pump.fun replay bot, steady variant tuned for hourly Sharpe (agent-fun/replay/v2). The grader runs this as `node /bot/main.ts`.
// The strategy lives in strategy.ts; the SDK shim is vendored byte-identical from the kit.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

// Re-export the tuned configuration so tools can inspect the entrypoint's strategy settings.
export { PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
