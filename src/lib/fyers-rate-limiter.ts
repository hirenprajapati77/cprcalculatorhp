/**
 * Process-wide Fyers REST rate limiter (per-second spacing + per-minute sliding window).
 *
 * Fyers Standard plan enforces 5 requests/second AND 50 requests/minute.
 * Defaults: `FYERS_MAX_RPS=4` (clamped 1..5), `FYERS_MAX_RPM=45` (clamped 10..50).
 *
 * Priority:
 * - `'essential'` (default): quotes, daily history, intraday-bars capture. Always waits for a slot.
 * - `'optional'`: 15m VWAP/candle enrichment. If the rolling 60s window already holds
 *   `>= (FYERS_MAX_RPM - 10)` calls, returns `false` immediately so the caller skips the call
 *   and preserves budget for essential requests.
 */

const DEFAULT_FYERS_MAX_RPS = 4;
const MIN_FYERS_MAX_RPS = 1;
const MAX_FYERS_MAX_RPS = 5;

const DEFAULT_FYERS_MAX_RPM = 45;
const MIN_FYERS_MAX_RPM = 10;
const MAX_FYERS_MAX_RPM = 50;
const OPTIONAL_RESERVE_HEADROOM = 10;
const MINUTE_WINDOW_MS = 60_000;

export type FyersRatePriority = 'essential' | 'optional';

export interface AcquireFyersRateSlotOptions {
  priority?: FyersRatePriority;
}

export function getFyersMaxRps(): number {
  const raw = process.env.FYERS_MAX_RPS;
  if (!raw || !raw.trim()) return DEFAULT_FYERS_MAX_RPS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_FYERS_MAX_RPS;
  return Math.max(MIN_FYERS_MAX_RPS, Math.min(MAX_FYERS_MAX_RPS, Math.floor(parsed)));
}

export function getFyersMaxRpm(): number {
  const raw = process.env.FYERS_MAX_RPM;
  if (!raw || !raw.trim()) return DEFAULT_FYERS_MAX_RPM;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_FYERS_MAX_RPM;
  return Math.max(MIN_FYERS_MAX_RPM, Math.min(MAX_FYERS_MAX_RPM, Math.floor(parsed)));
}

let nextSlotMs = 0;
let recentCallTimestamps: number[] = [];

function pruneWindow(now: number): void {
  const cutoff = now - MINUTE_WINDOW_MS;
  while (recentCallTimestamps.length > 0 && recentCallTimestamps[0] <= cutoff) {
    recentCallTimestamps.shift();
  }
}

/**
 * Reserves a rate-limit slot for a Fyers REST call.
 * Returns `true` if a slot was granted, or `false` if an `'optional'` call was skipped
 * because the rolling 60s budget is reserved for essential calls.
 */
export async function acquireFyersRateSlot(
  options: AcquireFyersRateSlotOptions = {}
): Promise<boolean> {
  const priority: FyersRatePriority = options.priority ?? 'essential';
  const rps = getFyersMaxRps();
  const rpm = getFyersMaxRpm();
  const minIntervalMs = Math.ceil(1000 / rps);

  // Fast refusal for optional calls when the minute window is near capacity.
  if (priority === 'optional') {
    const now = Date.now();
    pruneWindow(now);
    const optionalCap = Math.max(1, rpm - OPTIONAL_RESERVE_HEADROOM);
    if (recentCallTimestamps.length >= optionalCap) {
      return false;
    }
  }

  let waitMs = 0;
  {
    const now = Date.now();
    pruneWindow(now);
    let scheduled = Math.max(now, nextSlotMs);
    if (recentCallTimestamps.length >= rpm) {
      const oldestInWindow = recentCallTimestamps[0];
      const rpmReadyAt = oldestInWindow + MINUTE_WINDOW_MS;
      scheduled = Math.max(scheduled, rpmReadyAt);
    }
    nextSlotMs = scheduled + minIntervalMs;
    recentCallTimestamps.push(scheduled);
    waitMs = scheduled - now;
  }

  if (waitMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
  return true;
}

/** Test-only reset of the process-wide slot pointer and rolling minute window. */
export function __resetFyersRateLimiterForTests(): void {
  nextSlotMs = 0;
  recentCallTimestamps = [];
}
