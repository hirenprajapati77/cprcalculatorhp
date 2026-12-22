/**
 * Process-wide Fyers REST rate limiter (token bucket / minimum inter-request spacing).
 *
 * Fyers Standard plan enforces 5 requests/second. Default is 4 req/s (`FYERS_MAX_RPS`,
 * clamped to 1..5) so bursts across quotes, daily history, and 15m enrichment stay below
 * the account ceiling instead of tripping the 60s global 429 cooldown.
 */

const DEFAULT_FYERS_MAX_RPS = 4;
const MIN_FYERS_MAX_RPS = 1;
const MAX_FYERS_MAX_RPS = 5;

export function getFyersMaxRps(): number {
  const raw = process.env.FYERS_MAX_RPS;
  if (!raw || !raw.trim()) return DEFAULT_FYERS_MAX_RPS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_FYERS_MAX_RPS;
  return Math.max(MIN_FYERS_MAX_RPS, Math.min(MAX_FYERS_MAX_RPS, Math.floor(parsed)));
}

let nextSlotMs = 0;

/**
 * Awaits the next permitted Fyers REST call slot for this process.
 * Reserves the slot synchronously before awaiting so concurrent callers are serialized
 * and never exceed `FYERS_MAX_RPS` calls in any rolling 1-second window.
 */
export async function acquireFyersRateSlot(): Promise<void> {
  const rps = getFyersMaxRps();
  const minIntervalMs = Math.ceil(1000 / rps);
  const now = Date.now();
  const scheduled = Math.max(now, nextSlotMs);
  nextSlotMs = scheduled + minIntervalMs;
  const waitMs = scheduled - now;
  if (waitMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
}

/** Test-only reset of the process-wide slot pointer. */
export function __resetFyersRateLimiterForTests(): void {
  nextSlotMs = 0;
}
