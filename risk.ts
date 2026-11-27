/**
 * Deterministic portfolio guards for replay trading.
 *
 * These helpers deliberately have no mutable module state, clock access, or
 * randomness. The strategy owns observations and supplies them as arguments;
 * the functions only turn those observations into conservative decisions.
 */

const EPSILON = 1e-12;

/** Convert malformed input into a finite, non-negative value. */
function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Clamp a number to an inclusive interval. */
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, Number.isFinite(value) ? value : low));
}

/**
 * Maximum SOL buy for a fraction of a curve's real quote reserve.
 * `shareBps` is basis points, so 100 bps means one percent.
 */
export function reserveShareBuyCap(realReserveSol: number, shareBps: number): number {
  const reserve = nonNegative(realReserveSol);
  const share = clamp(shareBps, 0, 10_000);
  return reserve * share / 10_000;
}

/** Return remaining portfolio room below the configured exposure ceiling. */
export function exposureRemaining(currentSol: number, maximumSol: number): number {
  return Math.max(0, nonNegative(maximumSol) - nonNegative(currentSol));
}

/** Check a proposed spend against an exposure ceiling. */
export function exposureAllows(currentSol: number, maximumSol: number, requestSol: number): boolean {
  const request = nonNegative(requestSol);
  return request > 0 && request <= exposureRemaining(currentSol, maximumSol) + EPSILON;
}

/** Cap one buy by reserve share and total portfolio exposure. */
export function safeBuySize(input: {
  desiredSol: number;
  realReserveSol: number;
  reserveShareBps: number;
  currentExposureSol: number;
  maxExposureSol: number;
}): number {
  return Math.min(
    nonNegative(input.desiredSol),
    reserveShareBuyCap(input.realReserveSol, input.reserveShareBps),
    exposureRemaining(input.currentExposureSol, input.maxExposureSol),
  );
}

/**
 * Allow orders only while the observed portfolio is inside a drawdown budget.
 * A zero or unavailable peak fails closed; the caller can initialize its peak
 * from cash plus marked positions before asking this question.
 */
export function drawdownAllows(peakSol: number, currentSol: number, limit: number): boolean {
  if (!Number.isFinite(peakSol) || !Number.isFinite(currentSol) || peakSol <= 0 || currentSol < 0) return false;
  const budget = clamp(limit, 0, 1);
  return (peakSol - currentSol) / peakSol <= budget + EPSILON;
}

/**
 * Hourly pacing guard. `elapsedSeconds` and targets are caller supplied, so
 * replay decisions remain identical when the same batch stream is replayed.
 */
export function hourlyPaceAllows(input: {
  elapsedSeconds: number;
  paceSeconds: number;
  completedCoins: number;
  completedFills: number;
  targetCoins: number;
  targetFills: number;
  reserveFills?: number;
}): boolean {
  const elapsed = Math.max(0, nonNegative(input.elapsedSeconds));
  const period = Math.max(1, nonNegative(input.paceSeconds));
  const fraction = clamp(elapsed / period, 0, 1);
  const wantCoins = Math.ceil(nonNegative(input.targetCoins) * fraction);
  const wantFills = Math.ceil(nonNegative(input.targetFills) * fraction);
  const reserve = Math.max(0, Math.floor(nonNegative(input.reserveFills ?? 0)));
  return Math.floor(nonNegative(input.completedCoins)) >= wantCoins
    && Math.floor(nonNegative(input.completedFills)) + reserve >= wantFills;
}

/** Return the number of completed coins expected by the current elapsed pace. */
export function pacedCoinTarget(elapsedSeconds: number, paceSeconds: number, targetCoins: number): number {
  const fraction = clamp(nonNegative(elapsedSeconds) / Math.max(1, nonNegative(paceSeconds)), 0, 1);
  return Math.ceil(nonNegative(targetCoins) * fraction);
}

/** Return the number of completed fills expected by the current elapsed pace. */
export function pacedFillTarget(elapsedSeconds: number, paceSeconds: number, targetFills: number): number {
  const fraction = clamp(nonNegative(elapsedSeconds) / Math.max(1, nonNegative(paceSeconds)), 0, 1);
  return Math.ceil(nonNegative(targetFills) * fraction);
}

/**
 * Scale a stake down as recent returns become volatile. `returns` are simple
 * fractional observations, oldest first. Small samples use the neutral scale.
 */
export function varianceStakeScale(
  returns: readonly number[],
  targetVolatility: number,
  minimumScale = 0.35,
  maximumScale = 1,
): number {
  const clean = returns.filter((value) => Number.isFinite(value)).slice(-24);
  if (clean.length < 2) return clamp(1, minimumScale, maximumScale);
  const mean = clean.reduce((sum, value) => sum + value, 0) / clean.length;
  const variance = clean.reduce((sum, value) => sum + (value - mean) ** 2, 0) / clean.length;
  const volatility = Math.sqrt(Math.max(0, variance));
  const target = Math.max(EPSILON, nonNegative(targetVolatility));
  return clamp(target / Math.max(target, volatility), minimumScale, maximumScale);
}

/** Calculate a bounded stake after applying the variance scale. */
export function varianceAdjustedStake(
  desiredSol: number,
  returns: readonly number[],
  targetVolatility: number,
  minimumScale = 0.35,
): number {
  return nonNegative(desiredSol) * varianceStakeScale(returns, targetVolatility, minimumScale, 1);
}

/** True once a slot based cooldown has elapsed. */
export function cooldownElapsed(currentSlot: number, lastExitSlot: number, cooldownSlots: number): boolean {
  if (!Number.isFinite(currentSlot) || !Number.isFinite(lastExitSlot)) return false;
  return lastExitSlot < 0 || currentSlot - lastExitSlot >= Math.max(0, nonNegative(cooldownSlots));
}

/** True when a curve has not exhausted its entry quota. */
export function entryQuotaAvailable(entries: number, maximumEntries: number): boolean {
  return Number.isFinite(entries) && Number.isFinite(maximumEntries)
    && entries >= 0 && maximumEntries >= 0 && entries < maximumEntries;
}

/** Immutable count of consecutive accepted and rejected attempts. */
export interface StreakState {
  readonly wins: number;
  readonly losses: number;
  readonly lastActionSlot: number;
}

/** Construct a neutral streak state. */
export function emptyStreak(): StreakState {
  return { wins: 0, losses: 0, lastActionSlot: -1 };
}

/** Update streak state after a deterministic fill outcome. */
export function recordStreak(state: StreakState, successful: boolean, slot = state.lastActionSlot): StreakState {
  const wins = Math.max(0, Math.floor(state.wins));
  const losses = Math.max(0, Math.floor(state.losses));
  return successful
    ? { wins: wins + 1, losses: 0, lastActionSlot: slot }
    : { wins: 0, losses: losses + 1, lastActionSlot: slot };
}

/**
 * Streak and cooldown guard for entries. `maxLosses` of zero disables the
 * loss streak rule, while `cooldownSlots` of zero disables slot waiting.
 */
export function streakCooldownAllows(
  state: StreakState,
  currentSlot: number,
  maxLosses: number,
  cooldownSlots: number,
): boolean {
  const losses = Math.max(0, Math.floor(state.losses));
  const limit = Math.max(0, Math.floor(nonNegative(maxLosses)));
  const waiting = state.lastActionSlot < 0
    || cooldownElapsed(currentSlot, state.lastActionSlot, cooldownSlots);
  return (limit === 0 || losses < limit) && waiting;
}

/** True when cash remains at least a multiple of the requested spend. */
export function cashBufferAllows(cashSol: number, requestSol: number, reserveMultiple: number): boolean {
  const request = nonNegative(requestSol);
  return request > 0 && nonNegative(cashSol) >= request * Math.max(1, nonNegative(reserveMultiple));
}

/** Combine the ordinary curve and portfolio entry checks in one pure guard. */
export function entryRiskAllows(input: {
  currentSlot: number;
  lastExitSlot: number;
  cooldownSlots: number;
  entries: number;
  maxEntries: number;
  exposureSol: number;
  maxExposureSol: number;
  requestedSol: number;
  streak?: StreakState;
  maxLosses?: number;
}): boolean {
  return cooldownElapsed(input.currentSlot, input.lastExitSlot, input.cooldownSlots)
    && entryQuotaAvailable(input.entries, input.maxEntries)
    && exposureAllows(input.exposureSol, input.maxExposureSol, input.requestedSol)
    && (!input.streak || streakCooldownAllows(input.streak, input.currentSlot, input.maxLosses ?? 0, 0));
}
