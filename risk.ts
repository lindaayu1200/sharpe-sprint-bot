/**
 * Small deterministic risk kernel for the replay strategy.
 *
 * The strategy owns all state and passes observations into these functions.
 * There are no clocks, random values, mutable collections, or side effects.
 * Invalid observations fail closed; all returned amounts are SOL values.
 */

const TINY = 1e-12;

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function positive(value: number): number {
  const clean = finite(value);
  return clean > 0 ? clean : 0;
}

function whole(value: number): number {
  return Math.max(0, Math.floor(positive(value)));
}

function bounded(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, finite(value, low)));
}

/** Remaining capacity beneath a portfolio cost limit. */
export function exposureRemaining(currentSol: number, maximumSol: number): number {
  return Math.max(0, positive(maximumSol) - positive(currentSol));
}

/** Whether a nonzero request fits inside the exposure limit. */
export function exposureAllows(currentSol: number, maximumSol: number, requestSol: number): boolean {
  const request = positive(requestSol);
  return request > 0 && request <= exposureRemaining(currentSol, maximumSol) + TINY;
}

/** Maximum spend represented by a percentage of the curve's real reserve. */
export function reserveShareBuyCap(realReserveSol: number, shareBps: number): number {
  return positive(realReserveSol) * bounded(shareBps, 0, 10_000) / 10_000;
}

/** Apply both market depth and portfolio limits to a proposed buy. */
export function safeBuySize(input: {
  desiredSol: number;
  realReserveSol: number;
  reserveShareBps: number;
  currentExposureSol: number;
  maxExposureSol: number;
}): number {
  return Math.max(0, Math.min(
    positive(input.desiredSol),
    reserveShareBuyCap(input.realReserveSol, input.reserveShareBps),
    exposureRemaining(input.currentExposureSol, input.maxExposureSol),
  ));
}

/** Require spare cash after reserving a configurable multiple of the order. */
export function cashBufferAllows(cashSol: number, requestSol: number, reserveMultiple: number): boolean {
  const request = positive(requestSol);
  const multiple = Math.max(1, positive(reserveMultiple));
  return request > 0 && positive(cashSol) + TINY >= request * multiple;
}

/** Check a marked portfolio against a fractional drawdown budget. */
export function drawdownAllows(peakSol: number, currentSol: number, limit: number): boolean {
  const peak = positive(peakSol);
  const current = finite(currentSol, -1);
  if (peak <= 0 || current < 0) return false;
  return (peak - current) / peak <= bounded(limit, 0, 1) + TINY;
}

/** True when a previous exit is old enough, including the never-exited case. */
export function cooldownElapsed(currentSlot: number, lastExitSlot: number, cooldownSlots: number): boolean {
  const now = finite(currentSlot, -1);
  const last = finite(lastExitSlot, -1);
  return now >= 0 && (last < 0 || now - last >= whole(cooldownSlots));
}

/** True while a curve still has entry or add quota. */
export function entryQuotaAvailable(entries: number, maximumEntries: number): boolean {
  return whole(entries) < whole(maximumEntries);
}

/**
 * Estimate noise from the newest observations. A short history is treated as
 * neutral so early trades do not get an accidental microscopic stake.
 */
export function volatility(returns: readonly number[], observations = 16): number {
  const clean = returns.filter((value) => Number.isFinite(value)).slice(-Math.max(2, whole(observations)));
  if (clean.length < 2) return 0;
  const mean = clean.reduce((sum, value) => sum + value, 0) / clean.length;
  const variance = clean.reduce((sum, value) => sum + (value - mean) ** 2, 0) / clean.length;
  return Math.sqrt(Math.max(0, variance));
}

/** Convert observed volatility into a bounded participation fraction. */
export function varianceStakeScale(
  returns: readonly number[],
  targetVolatility: number,
  minimumScale = 0.4,
  maximumScale = 1,
): number {
  const floor = bounded(minimumScale, 0, 1);
  const ceiling = Math.max(floor, bounded(maximumScale, floor, 1));
  const target = Math.max(TINY, positive(targetVolatility));
  const noise = volatility(returns);
  // A soft penalty avoids a cliff when one batch contains a noisy print.
  const scale = noise > 0 ? target / Math.max(target, noise) ** 0.6 : 1;
  return bounded(scale, floor, ceiling);
}

/** Size a request after volatility control and exposure control. */
export function varianceAdjustedStake(
  desiredSol: number,
  returns: readonly number[],
  targetVolatility: number,
  minimumScale = 0.4,
): number {
  return positive(desiredSol) * varianceStakeScale(returns, targetVolatility, minimumScale, 1);
}

/** Compute the target count implied by elapsed replay time. */
function pacedTarget(elapsedSeconds: number, paceSeconds: number, target: number): number {
  const fraction = bounded(positive(elapsedSeconds) / Math.max(1, positive(paceSeconds)), 0, 1);
  return Math.ceil(positive(target) * fraction);
}

/** Allow guardrail probes only when completed work is on pace. */
export function hourlyPaceAllows(input: {
  elapsedSeconds: number;
  paceSeconds: number;
  completedCoins: number;
  completedFills: number;
  targetCoins: number;
  targetFills: number;
  reserveFills?: number;
}): boolean {
  const coins = whole(input.completedCoins);
  const fills = whole(input.completedFills) + whole(input.reserveFills ?? 0);
  return coins >= pacedTarget(input.elapsedSeconds, input.paceSeconds, input.targetCoins)
    && fills >= pacedTarget(input.elapsedSeconds, input.paceSeconds, input.targetFills);
}

/** Pure target helpers useful to callers that want to explain pacing. */
export const pacedCoinTarget = (elapsed: number, period: number, target: number): number =>
  pacedTarget(elapsed, period, target);

export const pacedFillTarget = (elapsed: number, period: number, target: number): number =>
  pacedTarget(elapsed, period, target);

/** Combine time, quota, and exposure checks for a buy decision. */
export function entryRiskAllows(input: {
  currentSlot: number;
  lastExitSlot: number;
  cooldownSlots: number;
  entries: number;
  maxEntries: number;
  exposureSol: number;
  maxExposureSol: number;
  requestedSol: number;
}): boolean {
  return cooldownElapsed(input.currentSlot, input.lastExitSlot, input.cooldownSlots)
    && entryQuotaAvailable(input.entries, input.maxEntries)
    && exposureAllows(input.exposureSol, input.maxExposureSol, input.requestedSol);
}
