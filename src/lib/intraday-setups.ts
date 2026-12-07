/**
 * Intraday opening-range setups with a like-for-like volume gate (pure; no I/O).
 *
 * Why: with FEATURE_PACE_VOLUME off, ORB compared cumulative session volume with a FULL-day
 * average and required 1.5x. At 09:45 that needs ~20x normal pace, at 10:00 ~13x, at 11:30 ~4x,
 * so ORB almost never fired (0 ORB signals across 212 F&O stocks on 2026-12-07, a strong trend day).
 *
 * ORB RVOL compares today's opening-range volume (first 15m candle, 09:15-09:30) with the median
 * opening-range volume of the stock's own last sessions: same time window, no intraday curve.
 */

/** Opening-range relative volume needed for an ORB / gap-and-go volume confirmation. */
export const ORB_RVOL_MIN = 1.5;
/** Sessions used for the baseline (most recent first). */
export const ORB_BASELINE_SESSIONS = 10;
/** Minimum sessions before a baseline is trusted. */
export const ORB_BASELINE_MIN_SESSIONS = 5;
/** Gap-and-go: minimum gap from previous close, percent. */
export const GAP_GO_MIN_GAP_PCT = 0.5;

/** Median of the most recent ORB_BASELINE_SESSIONS positive volumes; null with fewer than the minimum. */
export function medianOpeningRangeVolume(volumesMostRecentFirst: number[]): { median: number; sessions: number } | null {
  const xs = volumesMostRecentFirst
    .filter((v) => Number.isFinite(v) && v > 0)
    .slice(0, ORB_BASELINE_SESSIONS)
    .sort((a, b) => a - b);
  if (xs.length < ORB_BASELINE_MIN_SESSIONS) return null;
  const m = Math.floor(xs.length / 2);
  const median = xs.length % 2 ? xs[m]! : (xs[m - 1]! + xs[m]!) / 2;
  return median > 0 ? { median, sessions: xs.length } : null;
}

/** Today's opening-range volume / baseline median; null when either side is unusable. */
export function computeOrRvol(orVolume: number | null | undefined, baseline: number | null | undefined): number | null {
  if (!(typeof orVolume === 'number' && Number.isFinite(orVolume) && orVolume > 0)) return null;
  if (!(typeof baseline === 'number' && Number.isFinite(baseline) && baseline > 0)) return null;
  return orVolume / baseline;
}

/** ORB with the opening-range volume gate: price beyond the OR and OR RVOL >= min. */
export function isOrbBreakoutRvol(
  ltp: number,
  orHigh: number,
  orLow: number,
  orRvol: number | null,
  minRvol: number = ORB_RVOL_MIN
): 'LONG' | 'SHORT' | null {
  if (orRvol === null || !(orRvol >= minRvol)) return null;
  if (!(orHigh > 0 && orLow > 0 && orHigh >= orLow)) return null;
  if (ltp > orHigh) return 'LONG';
  if (ltp < orLow) return 'SHORT';
  return null;
}

export interface GapGoInput {
  prevClose: number;
  sessionOpen: number;
  ltp: number;
  orHigh: number;
  orLow: number;
  vwap: number | null | undefined;
  orRvol: number | null;
}

export interface GapGoResult {
  direction: 'LONG' | 'SHORT';
  gapPct: number;
}

/**
 * Gap-and-go: the session gapped >= GAP_GO_MIN_GAP_PCT, the gap held through the opening range
 * (OR never traded back to the previous close), price now breaks the OR in the gap direction,
 * is on the right side of VWAP, and the opening range traded on >= ORB_RVOL_MIN relative volume.
 * Entry would be the OR extreme. CPR pullback entries never fill on such days (price does not
 * come back to TC), which is how the 2026-12-07 IT-sector move (TECHM, PERSISTENT, HCLTECH) was missed.
 */
export function detectGapAndGo(input: GapGoInput, minGapPct: number = GAP_GO_MIN_GAP_PCT): GapGoResult | null {
  const { prevClose, sessionOpen, ltp, orHigh, orLow, vwap, orRvol } = input;
  if (!(prevClose > 0 && sessionOpen > 0 && ltp > 0 && orHigh > 0 && orLow > 0 && orHigh >= orLow)) return null;
  if (orRvol === null || !(orRvol >= ORB_RVOL_MIN)) return null;
  const gapPct = ((sessionOpen - prevClose) / prevClose) * 100;
  const vwapOk = (dir: 'LONG' | 'SHORT') =>
    typeof vwap === 'number' && Number.isFinite(vwap) && vwap > 0 ? (dir === 'LONG' ? ltp > vwap : ltp < vwap) : false;
  if (gapPct >= minGapPct && orLow > prevClose && ltp > orHigh && vwapOk('LONG')) {
    return { direction: 'LONG', gapPct };
  }
  if (gapPct <= -minGapPct && orHigh < prevClose && ltp < orLow && vwapOk('SHORT')) {
    return { direction: 'SHORT', gapPct };
  }
  return null;
}

/** True when the ORB RVOL gate should drive live ORB signals (default: shadow only). */
export function isOrbRvolLive(): boolean {
  return process.env.FEATURE_ORB_RVOL === 'true';
}
