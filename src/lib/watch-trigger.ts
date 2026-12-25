/**
 * Next-day BUY triggers for the Market Tools nightly watchlist (pure rules; no I/O).
 *
 * Rule (swing / delivery, not intraday):
 *   trigger = the signal day's high (previous-day high on the trigger day)
 *   stop    = the signal day's low, capped at MAX_RISK_PCT below the trigger
 *   BUY alert when the live price is at or above the trigger and not more than BUY_ZONE_PCT above it
 *   (no chasing), between FIRST_CHECK_MINUTE and LAST_TRIGGER_MINUTE. One alert per stock per watchlist.
 *
 * Evidence (2016 to 4 Dec 2026, 212 F&O stocks, costs included): entering on the previous-day-high break and
 * holding 20 sessions averaged +1.6% to +4.3% per trade for momentum leaders (54-57% winners) and beat the
 * equal-weight F&O average in every period; selling the same day lost money in every list and period.
 * Breakout-only lists beat the market only after 2021. History is not a guarantee.
 */

export const BUY_ZONE_PCT = 2.0;
export const MAX_RISK_PCT = 7.0;
export const FIRST_CHECK_MINUTE = 9 * 60 + 20; // 09:20
export const LAST_TRIGGER_MINUTE = 15 * 60; // 15:00
export const SWING_HOLD_SESSIONS = 20;

export interface TriggerLevels {
  triggerPrice: number;
  stopPrice: number;
  riskPct: number;
  stopCapped: boolean;
  buyZoneHigh: number;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/** Levels from the signal day's bar. Null when the bar is unusable. */
export function buildTriggerLevels(dayHigh: number, dayLow: number): TriggerLevels | null {
  if (!(dayHigh > 0 && dayLow > 0 && dayHigh >= dayLow)) return null;
  const capStop = dayHigh * (1 - MAX_RISK_PCT / 100);
  const stopCapped = dayLow < capStop;
  const stop = stopCapped ? capStop : dayLow;
  // A zero-range day still needs a stop below the trigger.
  const stopPrice = round2(stop < dayHigh ? stop : dayHigh * 0.99);
  return {
    triggerPrice: round2(dayHigh),
    stopPrice,
    riskPct: round2(((dayHigh - stopPrice) / dayHigh) * 100),
    stopCapped,
    buyZoneHigh: round2(dayHigh * (1 + BUY_ZONE_PCT / 100)),
  };
}

export type TriggerDecision =
  | { action: 'WAIT'; note?: 'ABOVE_ZONE' | 'BELOW_TRIGGER' }
  | { action: 'TRIGGER'; price: number }
  | { action: 'EXPIRE' };

/** Decision for one pending trigger at one scan. */
export function evaluateTrigger(input: {
  ltp: number | null;
  triggerPrice: number;
  buyZoneHigh: number;
  minute: number;
}): TriggerDecision {
  const { ltp, triggerPrice, buyZoneHigh, minute } = input;
  if (minute > LAST_TRIGGER_MINUTE) return { action: 'EXPIRE' };
  if (minute < FIRST_CHECK_MINUTE || ltp === null || !(ltp > 0)) return { action: 'WAIT' };
  if (ltp < triggerPrice) return { action: 'WAIT', note: 'BELOW_TRIGGER' };
  if (ltp > buyZoneHigh) return { action: 'WAIT', note: 'ABOVE_ZONE' };
  return { action: 'TRIGGER', price: ltp };
}

export function formatInr(x: number): string {
  return `₹${x.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
