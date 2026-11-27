// Entry point for the deterministic pump.fun replay trading bot.
//
// The strategy watches recent trade flow, opens small momentum positions when
// the tape is broad and strengthening, and manages exits with profit, loss,
// trailing, fade, and time-based guards. The vendored runner owns the replay
// protocol and feeds batches to the strategy.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

// Keep the tuned parameter set available to inspection tools and start one
// strategy instance for the runner's deterministic event stream.
export { PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
