import type { CPRResult } from '@/types/cpr.types';
import { VOLUME_THRESHOLDS } from '@/config/trading-constants';
import { isOrbBreakout, type OpeningRange } from '@/lib/market-hours';

// Trade geometry (entry, stop, targets, R:R) from CPR levels and the current price. Pure; shared by
// ScannerService and the intraday replay validation so both use exactly the same rules.

export type SetupType = 'CPR_PULLBACK' | 'ORB_BREAKOUT';

export interface TradeSetupResult {
  entry: number;
  sl: number;
  target: number;
  rr: string;
  target2: number | null;
  rr2: string | null;
  bias: 'BULLISH' | 'BEARISH' | 'RANGE';
  isLongRange: boolean;
  /** Setup type: CPR_PULLBACK (entry at CPR TC/BC) or ORB_BREAKOUT (entry at OR boundary). */
  setupType: SetupType;
  /** Opening range used for the setup (null when CPR_PULLBACK). */
  openingRange: OpeningRange | null;
}

/** Maximum allowable stop-loss risk as a percentage of entry (guards against flash wicks). */
const MAX_SL_PCT = 0.03;


/**
 * Computes entry, stop loss, targets, and risk-reward geometry from CPR levels and current LTP.
 */
export function computeTradeSetup(params: {
  ltp: number;
  cprToday: Pick<CPRResult, 'pivot' | 'bc' | 'tc' | 'r1' | 'r2' | 'r3' | 'r4' | 's1' | 's2' | 's3' | 's4'>;
  dayHigh: number;
  dayLow: number;
  /** Opening range from 15m candle (null = CPR-only setup). */
  openingRange?: OpeningRange | null;
  /** Pace-normalised volume ratio (required for ORB confirmation). */
  volumeRatio?: number;
  /** Raw volume ratio (session volume / 20D average). Dual-condition sanity floor (default 0.08). */
  rawVolumeRatio?: number;
  /** Minimum volume ratio for ORB confirmation (default BREAKOUT_RATIO = 1.5). */
  minVolumeRatio?: number;
  /** False after the ORB cut-off (11:30 IST live): no new ORB_BREAKOUT setup. Default true. */
  orbWindowOpen?: boolean;
  /**
   * When defined, the ORB direction decided by the ORB RVOL gate (FEATURE_ORB_RVOL) replaces the
   * volume-ratio check here, so signals and setup use the same gate. null = no ORB.
   */
  orbDirectionOverride?: 'LONG' | 'SHORT' | null;
}): TradeSetupResult {
  const {
    ltp,
    cprToday,
    dayHigh,
    dayLow,
    openingRange = null,
    volumeRatio = 1,
    rawVolumeRatio,
    minVolumeRatio = VOLUME_THRESHOLDS.BREAKOUT_RATIO,
    orbWindowOpen = true,
    orbDirectionOverride,
  } = params;
  let entry = 0;
  let sl = 0;
  let target = 0;
  let rr = '1:2.0';
  let target2: number | null = null;
  let rr2: string | null = null;
  let setupType: SetupType = 'CPR_PULLBACK';

  // Determine bias from LTP vs TODAY's CPR band
  let bias: 'BULLISH' | 'BEARISH' | 'RANGE' = 'RANGE';
  if (ltp > cprToday.tc) bias = 'BULLISH';
  else if (ltp < cprToday.bc) bias = 'BEARISH';
  let isLongRange = false;

  // ── ORB Entry Logic ───────────────────────────────────────────────────────
  // When an opening range exists and volume confirms (dual volume check),
  // prefer ORB entry anchored to OR boundary rather than CPR TC/BC.
  const orbDirection = !(openingRange && orbWindowOpen)
    ? null
    : orbDirectionOverride !== undefined
      ? orbDirectionOverride
      : isOrbBreakout(ltp, openingRange.orHigh, openingRange.orLow, volumeRatio, minVolumeRatio, rawVolumeRatio);

  // Narrow openingRange to non-null when orbDirection is set
  const or = openingRange;

  if (orbDirection === 'LONG' && or) {
    // LONG ORB: entry at OR High, SL at OR Midpoint (conservative)
    entry = or.orHigh;
    // Cap ORB SL to MAX_SL_PCT (3.0%) below entry to guard against massive flash wicks,
    // and ensure minimum 0.5% buffer so risk > 0 even on flat/narrow opening ranges (see docs/decisions/orb-risk-buffer-memo.md).
    const midpointSL = or.orMidpoint;
    const minSL = entry * 0.995;
    const maxDistanceSL = entry * (1 - MAX_SL_PCT);
    sl = Math.max(Math.min(midpointSL, minSL), maxDistanceSL);
    setupType = 'ORB_BREAKOUT';
    bias = 'BULLISH';
    const risk = entry - sl;

    if (risk > 0) {
      // T1: 1.0R or next resistance; T2: 2.0R
      const targets = [cprToday.r1, cprToday.r2, cprToday.r3, cprToday.r4];
      let chosenTarget = Math.max(entry + risk * 1.0, ltp * 1.005); // fallback: 1:1 RR
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (t > entry && t > ltp && (t - entry) / risk >= 1.0) {
          chosenTarget = t;
          if (i + 1 < targets.length) {
            const nextTarget = targets[i + 1];
            target2 = nextTarget;
            rr2 = `1:${((nextTarget - entry) / risk).toFixed(1)}`;
          }
          break;
        }
      }
      target = chosenTarget;
      rr = `1:${((target - entry) / risk).toFixed(1)}`;
    } else {
      target = Math.max(entry * 1.01, ltp * 1.005);
      rr = '1:2.0';
    }
  } else if (orbDirection === 'SHORT' && or) {
    // SHORT ORB: entry at OR Low, SL at OR Midpoint (conservative)
    entry = or.orLow;
    // Cap ORB SL to MAX_SL_PCT (3.0%) above entry to guard against massive flash wicks,
    // and ensure minimum 0.5% buffer so risk > 0 even on flat/narrow opening ranges.
    const midpointSL = or.orMidpoint;
    const maxSL = entry * 1.005;
    const maxDistanceSL = entry * (1 + MAX_SL_PCT);
    sl = Math.min(Math.max(midpointSL, maxSL), maxDistanceSL);
    setupType = 'ORB_BREAKOUT';
    bias = 'BEARISH';
    const risk = sl - entry;

    if (risk > 0) {
      // T1: 1.0R or next support; T2: 2.0R
      const targets = [cprToday.s1, cprToday.s2, cprToday.s3, cprToday.s4];
      let chosenTarget = Math.min(entry - risk * 1.0, ltp * 0.995); // fallback: 1:1 RR
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (t < entry && t < ltp && (entry - t) / risk >= 1.0) {
          chosenTarget = t;
          if (i + 1 < targets.length) {
            const nextTarget = targets[i + 1];
            target2 = nextTarget;
            rr2 = `1:${((entry - nextTarget) / risk).toFixed(1)}`;
          }
          break;
        }
      }
      target = chosenTarget;
      rr = `1:${((entry - target) / risk).toFixed(1)}`;
    } else {
      target = Math.min(entry * 0.99, ltp * 0.995);
      rr = '1:2.0';
    }
  } else if (bias === 'BULLISH') {
    // LONG SETUP: pullback/hold entry at today's TC
    entry = cprToday.tc;
    // SL = day low OR minimum 0.5% below entry (whichever is lower)
    // L-04 fix: Cap SL distance to maximum MAX_SL_PCT (3.0%) of entry to guard against opening flash wicks
    const dayLowSL = dayLow;
    const minSL = entry * 0.995;
    const maxDistanceSL = entry * (1 - MAX_SL_PCT);
    sl = Math.max(Math.min(dayLowSL, minSL), maxDistanceSL);
    const risk = entry - sl;

    if (risk > 0) {
      // Find the first resistance level (R1 -> R2 -> R3 -> R4) that satisfies at least 1:1.5 RR
      // M-10 fix: Target must be ahead of both entry AND current LTP (t > entry && t > ltp)
      const targets = [cprToday.r1, cprToday.r2, cprToday.r3, cprToday.r4];
      let chosenTarget = Math.max(entry + risk * 1.5, ltp * 1.005); // fallback
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (t > entry && t > ltp && (t - entry) / risk >= 1.5) {
          chosenTarget = t;
          if (i + 1 < targets.length) {
            const nextTarget = targets[i + 1];
            target2 = nextTarget;
            rr2 = `1:${((nextTarget - entry) / risk).toFixed(1)}`;
          }
          break;
        }
      }
      target = chosenTarget;
      rr = `1:${((target - entry) / risk).toFixed(1)}`;
    } else {
      target = Math.max(entry * 1.01, ltp * 1.005);
      rr = '1:2.0';
    }
  } else if (bias === 'BEARISH') {
    // SHORT SETUP: bounce/hold entry at today's BC
    entry = cprToday.bc;
    // SL = day high OR minimum 0.5% above entry (whichever is higher)
    // L-04 fix: Cap SL distance to maximum MAX_SL_PCT (3.0%) of entry to guard against opening flash wicks
    const dayHighSL = dayHigh;
    const maxSL = entry * 1.005;
    const maxDistanceSL = entry * (1 + MAX_SL_PCT);
    sl = Math.min(Math.max(dayHighSL, maxSL), maxDistanceSL);
    const risk = sl - entry;

    if (risk > 0) {
      // Find the first support level (S1 -> S2 -> S3 -> S4) that satisfies at least 1:1.5 RR
      // M-10 fix: Target must be below both entry AND current LTP (t < entry && t < ltp)
      const targets = [cprToday.s1, cprToday.s2, cprToday.s3, cprToday.s4];
      let chosenTarget = Math.min(entry - risk * 1.5, ltp * 0.995); // fallback
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (t < entry && t < ltp && (entry - t) / risk >= 1.5) {
          chosenTarget = t;
          if (i + 1 < targets.length) {
            const nextTarget = targets[i + 1];
            target2 = nextTarget;
            rr2 = `1:${((entry - nextTarget) / risk).toFixed(1)}`;
          }
          break;
        }
      }
      target = chosenTarget;
      rr = `1:${((entry - target) / risk).toFixed(1)}`;
    } else {
      target = Math.min(entry * 0.99, ltp * 0.995);
      rr = '1:2.0';
    }
  } else {
    // RANGE SETUP — fade/mean-revert around today's pivot
    entry = cprToday.pivot;
    isLongRange = ltp >= cprToday.pivot;
    if (isLongRange) {
      sl = entry * 0.995;
      const risk = entry - sl;
      if (risk > 0) {
        const targets = [cprToday.r1, cprToday.r2, cprToday.r3, cprToday.r4];
        let chosenTarget = Math.max(entry + risk * 1.5, ltp * 1.005); // fallback
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i];
          if (t > entry && t > ltp && (t - entry) / risk >= 1.5) {
            chosenTarget = t;
            if (i + 1 < targets.length) {
              const nextTarget = targets[i + 1];
              target2 = nextTarget;
              rr2 = `1:${((nextTarget - entry) / risk).toFixed(1)}`;
            }
            break;
          }
        }
        target = chosenTarget;
        rr = `1:${((target - entry) / risk).toFixed(1)}`;
      } else {
        target = Math.max(entry * 1.01, ltp * 1.005);
        rr = '1:2.0';
      }
    } else {
      sl = entry * 1.005;
      const risk = sl - entry;
      if (risk > 0) {
        const targets = [cprToday.s1, cprToday.s2, cprToday.s3, cprToday.s4];
        let chosenTarget = Math.min(entry - risk * 1.5, ltp * 0.995); // fallback
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i];
          if (t < entry && t < ltp && (entry - t) / risk >= 1.5) {
            chosenTarget = t;
            if (i + 1 < targets.length) {
              const nextTarget = targets[i + 1];
              target2 = nextTarget;
              rr2 = `1:${((entry - nextTarget) / risk).toFixed(1)}`;
            }
            break;
          }
        }
        target = chosenTarget;
        rr = `1:${((entry - target) / risk).toFixed(1)}`;
      } else {
        target = Math.min(entry * 0.99, ltp * 0.995);
        rr = '1:2.0';
      }
    }
  }

  return {
    entry,
    sl,
    target,
    rr,
    target2,
    rr2,
    bias,
    isLongRange,
    setupType,
    openingRange: openingRange ?? null,
  };
}
