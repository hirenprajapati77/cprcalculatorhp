import { expectedVolumeFraction, isOrbBreakout } from '@/lib/market-hours';
import { applyBreakoutSignals, type BreakoutConfirmInput } from '@/lib/breakout-confirm';
import { expectedVolumeFractionV2 } from '@/lib/volume-curve-v2';
import { VOLUME_THRESHOLDS } from '@/config/trading-constants';
import type { RangeProvenance } from '@/lib/range-provenance';

export interface PaceShadowInput {
  rawVolumeRatio: number;
  avgVolume: number;
  minuteOfDay: number;
  rangeProvenance?: RangeProvenance | undefined;
  /** True when replaying history (asOfDate present). Shadow is live-only. */
  isReplay: boolean;
  minVolumeRatio?: number;
}

export interface PaceShadowResult {
  paceVolumeRatio: number;
  expectedFraction: number;
  /**
   * True when the pace-normalised ratio would clear the breakout volume bar but the
   * raw ratio (what production uses while FEATURE_PACE_VOLUME is off) does not.
   * These are exactly the signals the flag-off setting suppresses.
   */
  divergent: boolean;
  /** Curve v2 (empirical, shadow only): expected fraction, pace ratio and divergence under that curve. */
  expectedFractionV2: number;
  paceVolumeRatioV2: number;
  divergentV2: boolean;
}

/**
 * Computes what the pace-normalised volume ratio WOULD be, without changing any live
 * decision. Returns null when pace normalisation would not apply (replay, stale
 * provenance, missing avgVolume, or outside the session).
 */
export function evaluatePaceShadow(input: PaceShadowInput): PaceShadowResult | null {
  const { rawVolumeRatio, avgVolume, minuteOfDay, rangeProvenance, isReplay } = input;
  const minVolumeRatio = input.minVolumeRatio ?? VOLUME_THRESHOLDS.BREAKOUT_RATIO;

  if (isReplay) return null;
  if (!(avgVolume > 0)) return null;
  if (rangeProvenance === 'STALE_PREV_DAY') return null;
  if (!Number.isFinite(rawVolumeRatio) || rawVolumeRatio < 0) return null;

  const expectedFraction = expectedVolumeFraction(minuteOfDay);
  // Outside 09:15-15:30 the curve returns 1.0, so there is nothing to compare.
  if (!(expectedFraction > 0) || expectedFraction >= 1) return null;

  const expectedFractionV2 = expectedVolumeFractionV2(minuteOfDay);
  if (expectedFractionV2 === null || !(expectedFractionV2 > 0)) return null;

  const paceVolumeRatio = rawVolumeRatio / expectedFraction;
  const paceVolumeRatioV2 = rawVolumeRatio / expectedFractionV2;
  return {
    paceVolumeRatio,
    expectedFraction,
    divergent: paceVolumeRatio >= minVolumeRatio && rawVolumeRatio < minVolumeRatio,
    expectedFractionV2,
    paceVolumeRatioV2,
    divergentV2: paceVolumeRatioV2 >= minVolumeRatio && rawVolumeRatio < minVolumeRatio,
  };
}

/**
 * Per-key log throttle so a stock hovering past a level does not emit on every scan.
 * State is in-memory per process and resets on a new trading date.
 */
export function createShadowLogThrottle(cooldownMinutes = 15, maxKeys = 2000) {
  let currentDate = '';
  const last = new Map<string, number>();
  return function shouldLog(key: string, dateString: string, minuteOfDay: number): boolean {
    if (dateString !== currentDate) {
      currentDate = dateString;
      last.clear();
    }
    const prev = last.get(key);
    if (prev !== undefined && minuteOfDay - prev < cooldownMinutes) return false;
    if (last.size >= maxKeys) last.clear();
    last.set(key, minuteOfDay);
    return true;
  };
}

/** Returns the signals present in `shadow` but not in `live`, limited to `watch`. */
export function gainedSignals(live: string[], shadow: string[], watch: string[]): string[] {
  return shadow.filter((s) => watch.includes(s) && !live.includes(s));
}

// ── Scanner-path shadow (schema 2) ───────────────────────────────────────────
// SignalService only does the first-pass breakout check (15m close, no hold, no reclaim);
// ScannerService then adds BREAKOUT/BREAKDOWN through the hold/reclaim path once setup age is
// known. The shadow therefore runs in the scanner, after that second pass, so it is compared
// against the FINAL live signals and simulates the same two passes.

export const PACE_SHADOW_WATCH = ['BREAKOUT', 'BREAKDOWN', 'ORB_LONG', 'ORB_SHORT'] as const;
export const PACE_SHADOW_SCHEMA = 2;

/** Everything needed to re-run the breakout/ORB decisions with a hypothetical volume ratio. */
export interface PaceShadowContext {
  symbol: string;
  dateString: string;
  minuteOfDay: number;
  shadow: PaceShadowResult;
  rawVolumeRatio: number;
  ltp: number;
  tc: number;
  bc: number;
  session: {
    open: number;
    high: number;
    low: number;
    candle15m?: BreakoutConfirmInput['candle15m'];
  };
  /** Opening range when available and the ORB window is open; null otherwise (no ORB simulation). */
  orb: { orHigh: number; orLow: number } | null;
  provenance: RangeProvenance | null;
}

/** Second-pass breakout options, mirroring ScannerService (holdMinutes from setup age, reclaim on). */
export interface ShadowHoldPass {
  holdMinutes: number;
  allowSessionReclaim: boolean;
}

/**
 * Re-runs the live breakout + ORB decisions with a hypothetical volume ratio:
 * pass 1 = SignalService (no hold, no reclaim); pass 2 (when given) = ScannerService hold/reclaim path.
 */
export function simulateShadowSignals(ctx: PaceShadowContext, ratio: number, holdPass: ShadowHoldPass | null): string[] {
  const sim: string[] = [];
  const base = { open: ctx.session.open, high: ctx.session.high, low: ctx.session.low, candle15m: ctx.session.candle15m };
  applyBreakoutSignals(sim, ratio, ctx.ltp, ctx.tc, ctx.bc, { ...base, holdMinutes: null, allowSessionReclaim: false });
  if (holdPass) {
    applyBreakoutSignals(sim, ratio, ctx.ltp, ctx.tc, ctx.bc, {
      ...base,
      holdMinutes: holdPass.holdMinutes,
      allowSessionReclaim: holdPass.allowSessionReclaim,
    });
  }
  if (ctx.orb) {
    const dir = isOrbBreakout(ctx.ltp, ctx.orb.orHigh, ctx.orb.orLow, ratio, VOLUME_THRESHOLDS.BREAKOUT_RATIO, ctx.rawVolumeRatio);
    if (dir === 'LONG') sim.push('ORB_LONG');
    else if (dir === 'SHORT') sim.push('ORB_SHORT');
  }
  return sim;
}

export type ShadowLogThrottle = (key: string, dateString: string, minuteOfDay: number) => boolean;

/**
 * Builds the "[PaceShadow]" payload, or null when neither curve would add a watched signal.
 * `finalLiveSignals` must be the scanner's signals AFTER its hold/reclaim pass.
 * Schema 2 adds the opening-range levels so ORB events can be scored against their own level.
 */
export function buildPaceShadowPayload(
  ctx: PaceShadowContext,
  finalLiveSignals: string[],
  holdPass: ShadowHoldPass | null,
  throttle?: ShadowLogThrottle
): Record<string, unknown> | null {
  const watch = [...PACE_SHADOW_WATCH] as string[];
  const keep = (sigs: string[], tag: string) =>
    throttle ? sigs.filter((sig) => throttle(`${ctx.symbol}:${tag}${sig}`, ctx.dateString, ctx.minuteOfDay)) : sigs;
  const gained = ctx.shadow.divergent
    ? keep(gainedSignals(finalLiveSignals, simulateShadowSignals(ctx, ctx.shadow.paceVolumeRatio, holdPass), watch), '')
    : [];
  const gainedV2 = ctx.shadow.divergentV2
    ? keep(gainedSignals(finalLiveSignals, simulateShadowSignals(ctx, ctx.shadow.paceVolumeRatioV2, holdPass), watch), 'v2:')
    : [];
  if (gained.length === 0 && gainedV2.length === 0) return null;
  return {
    schema: PACE_SHADOW_SCHEMA,
    symbol: ctx.symbol,
    date: ctx.dateString,
    minuteOfDay: ctx.minuteOfDay,
    gained,
    gainedV2,
    raw: Number(ctx.rawVolumeRatio.toFixed(4)),
    pace: Number(ctx.shadow.paceVolumeRatio.toFixed(3)),
    paceV2: Number(ctx.shadow.paceVolumeRatioV2.toFixed(3)),
    expected: Number(ctx.shadow.expectedFraction.toFixed(4)),
    expectedV2: Number(ctx.shadow.expectedFractionV2.toFixed(4)),
    ltp: ctx.ltp,
    tc: ctx.tc,
    bc: ctx.bc,
    orHigh: ctx.orb ? ctx.orb.orHigh : null,
    orLow: ctx.orb ? ctx.orb.orLow : null,
    holdMinutes: holdPass ? holdPass.holdMinutes : null,
    provenance: ctx.provenance,
  };
}
