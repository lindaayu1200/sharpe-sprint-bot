/** Small, deterministic risk rules shared by the replay strategy. */

/** A non-negative finite number suitable for arithmetic with strategy inputs. */
function safeNumber(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Return the largest buy, in SOL, that consumes at most `shareBps` of a
 * curve's real SOL reserve.
 *
 * The caller supplies a conservative share (the strategy uses 90 bps, or
 * 0.9%) below the harness's 100 bps per-reply limit.
 */
export function reserveShareBuyCap(
  realReserveSol: number,
  shareBps: number,
): number {
  const reserve = safeNumber(realReserveSol);
  const share = safeNumber(shareBps);
  return reserve * Math.min(share, 10_000) / 10_000;
}

/** Apply a reserve cap to a desired buy amount. */
export function capBuyToReserve(
  desiredSol: number,
  realReserveSol: number,
  shareBps: number,
): number {
  return Math.min(safeNumber(desiredSol), reserveShareBuyCap(realReserveSol, shareBps));
}

/**
 * Whether an order can fit beneath the total cost cap. Values at the cap are
 * allowed, while non-positive requests are rejected.
 */
export function exposureAllows(
  currentExposureSol: number,
  maxExposureSol: number,
  requestedSol: number,
): boolean {
  const current = safeNumber(currentExposureSol);
  const maximum = safeNumber(maxExposureSol);
  const requested = safeNumber(requestedSol);
  return requested > 0 && current <= maximum && current + requested <= maximum;
}

/** Remaining spend available under an exposure cap. */
export function exposureRemaining(
  currentExposureSol: number,
  maxExposureSol: number,
): number {
  return Math.max(0, safeNumber(maxExposureSol) - safeNumber(currentExposureSol));
}

/**
 * Size a buy against both the per-curve reserve share and the portfolio
 * exposure headroom. Returning zero makes an unsafe order easy to skip.
 */
export function safeBuySize(input: {
  desiredSol: number;
  realReserveSol: number;
  reserveShareBps: number;
  currentExposureSol: number;
  maxExposureSol: number;
}): number {
  const reserveCapped = capBuyToReserve(input.desiredSol, input.realReserveSol, input.reserveShareBps);
  return Math.min(reserveCapped, exposureRemaining(input.currentExposureSol, input.maxExposureSol));
}

/** True when the minimum number of slots has elapsed since an exit. */
export function cooldownElapsed(
  currentSlot: number,
  lastExitSlot: number,
  cooldownSlots: number,
): boolean {
  if (!Number.isFinite(currentSlot) || !Number.isFinite(lastExitSlot)) return false;
  if (lastExitSlot < 0) return true;
  return currentSlot - lastExitSlot >= Math.max(0, safeNumber(cooldownSlots));
}

/** True when another entry is permitted for this curve. */
export function entryQuotaAvailable(entries: number, maxEntries: number): boolean {
  return Number.isFinite(entries) && Number.isFinite(maxEntries)
    && entries >= 0 && maxEntries >= 0 && entries < maxEntries;
}

/**
 * Compact state for a deterministic streak guard. A caller can update the
 * streak after a filled or rejected entry without consulting wall time.
 */
export interface StreakState {
  readonly successes: number;
  readonly failures: number;
}

/** Create an empty streak state. */
export function emptyStreak(): StreakState {
  return { successes: 0, failures: 0 };
}

/** Record one result while preserving non-negative integer counters. */
export function recordStreak(state: StreakState, successful: boolean): StreakState {
  const successes = Math.max(0, Math.floor(state.successes));
  const failures = Math.max(0, Math.floor(state.failures));
  return successful
    ? { successes: successes + 1, failures: 0 }
    : { successes: 0, failures: failures + 1 };
}

/**
 * Guard a new entry after a run of failed attempts. A zero limit disables the
 * guard; otherwise the next entry is allowed only below that failure count.
 */
export function streakAllowsEntry(state: StreakState, maxFailures: number): boolean {
  const limit = Math.max(0, Math.floor(safeNumber(maxFailures)));
  return limit === 0 || Math.max(0, Math.floor(state.failures)) < limit;
}

/** True when cash leaves the configured safety multiple after a buy. */
export function cashBufferAllows(
  cashSol: number,
  requestedSol: number,
  reserveMultiple: number,
): boolean {
  const cash = safeNumber(cashSol);
  const request = safeNumber(requestedSol);
  const multiple = Math.max(1, safeNumber(reserveMultiple));
  return request > 0 && cash >= request * multiple;
}

/**
 * Return whether a portfolio remains inside its peak-to-current drawdown
 * budget. Invalid or non-positive peaks fail closed; a zero budget permits
 * only a value that has not fallen below its peak.
 */
export function drawdownAllows(
  peakValueSol: number,
  currentValueSol: number,
  maxDrawdown: number,
): boolean {
  if (!Number.isFinite(peakValueSol) || !Number.isFinite(currentValueSol)) return false;
  if (peakValueSol <= 0 || currentValueSol < 0) return false;
  const limit = Math.min(1, Math.max(0, Number.isFinite(maxDrawdown) ? maxDrawdown : 0));
  return (peakValueSol - currentValueSol) / peakValueSol <= limit;
}

/** All simple entry guards that do not depend on market observations. */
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
  maxFailures?: number;
}): boolean {
  return cooldownElapsed(input.currentSlot, input.lastExitSlot, input.cooldownSlots)
    && entryQuotaAvailable(input.entries, input.maxEntries)
    && exposureAllows(input.exposureSol, input.maxExposureSol, input.requestedSol)
    && (!input.streak || streakAllowsEntry(input.streak, input.maxFailures ?? 0));
}
