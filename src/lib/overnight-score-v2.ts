import type { AdvancedScoreBreakdown } from '@/services/overnight/btst-ranking.service';

/**
 * SHADOW re-weighted overnight score (docs/decisions/signal-quality-2026-12-07.md). Not used for decisions.
 * Evidence (10y NSE daily walk-forward): narrow tomorrow CPR (30) adds no value; "higher value" (20) duplicates
 * close-vs-CPR (phi 0.83); VDU helps BTST but hurts STBT. Weights are normalised back to 130 so the READY (85)
 * and STRONG (100) bands keep their meaning. Kept in shadow because it underperformed in 2026.
 */
export const OVERNIGHT_V2_POINTS: Record<'LONG' | 'SHORT', Record<keyof Omit<AdvancedScoreBreakdown, 'trendConfluence'>, number>> = {
  LONG: { vdu: 25, cprNarrow: 0, higherValue: 0, vwap: 20, liquidity: 20, closeStrength: 15 },
  SHORT: { vdu: 0, cprNarrow: 0, higherValue: 0, vwap: 20, liquidity: 20, closeStrength: 15 },
};

/** Normalised 0–130 score from which rules fired in the production breakdown (a rule fired when its points > 0). */
export function overnightScoreV2(breakdown: AdvancedScoreBreakdown, direction: 'LONG' | 'SHORT'): number {
  const pts = OVERNIGHT_V2_POINTS[direction];
  let got = 0;
  let max = 0;
  for (const k of Object.keys(pts) as Array<keyof typeof pts>) {
    max += pts[k];
    if ((breakdown[k] ?? 0) > 0) got += pts[k];
  }
  return max > 0 ? Math.round((got / max) * 130) : 0;
}
