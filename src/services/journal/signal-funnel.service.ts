/**
 * Signal funnel recording for the evaluation memo
 * (docs/decisions/signal-evaluation-preregistration-2026-12-26.md, §4).
 *
 * Records the decisions whose reasons are not stored anywhere else: why each generated candidate was or was
 * not eligible (ELIGIBILITY), and whether an option instrument was found (INSTRUMENT). Alerts, journal fills,
 * exits and trigger outcomes are rebuilt from their own tables (BtstAlert claims, TradeJournal, WatchTrigger).
 *
 * Recording is best effort: it never throws and never blocks a trading job.
 */
import { prisma } from '@/lib/db';
import { Prisma } from '@prisma/client';

export type FunnelUnit = 'BTST' | 'STBT' | 'INDEX_BTST' | 'INDEX_STBT' | 'CPR_CE' | 'CPR_PE';
export type FunnelStage = 'ELIGIBILITY' | 'INSTRUMENT';
export type FunnelState = 'DONE' | 'NOT_APPLICABLE_BY_DESIGN' | 'MISSING';

export interface FunnelEvent {
  unit: FunnelUnit;
  symbol: string;
  signalDate: string; // YYYY-MM-DD IST
  direction: 'LONG' | 'SHORT';
  stage: FunnelStage;
  state: FunnelState;
  reason: string;
  detail?: Record<string, unknown>;
}

/** Reasons a generated candidate was held back (or ELIGIBLE). Kept as a closed vocabulary for the scorecard. */
export const HOLD_REASONS = {
  ELIGIBLE: 'ELIGIBLE',
  REGIME_SUPPRESSED: 'REGIME_SUPPRESSED',
  RANK_LIMIT: 'RANK_LIMIT',
  NOT_READY: 'NOT_READY',
  EXTENDED: 'EXTENDED',
  DIRECTION_CONFLICT: 'DIRECTION_CONFLICT',
  CONFLUENCE: 'CONFLUENCE',
  GREEN_SESSION_BLOCK: 'GREEN_SESSION_BLOCK',
} as const;

/**
 * `QUALITY:<reason1>|<reason2>` from SignalQualityService reasons (or `QUALITY:<bucket>` when none stored).
 * Accepts the stored CSV string (OvernightSignal.qualityReasons) or an array.
 */
export function qualityHoldReason(qualityBucket: string | null | undefined, reasons: unknown): string {
  const list = (Array.isArray(reasons) ? reasons : typeof reasons === 'string' ? reasons.split(',') : [])
    .filter((r): r is string => typeof r === 'string')
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
  return `QUALITY:${list.length > 0 ? list.join('|') : (qualityBucket ?? 'UNKNOWN')}`;
}

export interface OvernightCandidateRow {
  symbol: string;
  direction: string;
  classification: string;
  qualityBucket: string | null;
  qualityReasons?: unknown;
  overnightScore: number | null;
}

/**
 * Pure: the hold reason for one generated stock/index candidate given the selection outcome.
 * Order matches the selection pipeline: regime gate → quality bucket → READY+ classification → rank limit.
 */
export function overnightHoldReason(
  row: OvernightCandidateRow,
  ctx: { suppressed: boolean; picked: boolean; readyClasses: readonly string[] }
): string {
  if (ctx.picked) return HOLD_REASONS.ELIGIBLE;
  if (ctx.suppressed) return HOLD_REASONS.REGIME_SUPPRESSED;
  if (row.qualityBucket !== 'TRADEABLE') return qualityHoldReason(row.qualityBucket, row.qualityReasons);
  if (!ctx.readyClasses.includes(row.classification)) return HOLD_REASONS.NOT_READY;
  return HOLD_REASONS.RANK_LIMIT;
}

export class SignalFunnelService {
  /** Store seam for tests. */
  static store = () => prisma.signalFunnelEvent;

  /** Upsert each event (a later scan of the same day overwrites state/reason). Never throws. */
  static async record(events: FunnelEvent[]): Promise<number> {
    let written = 0;
    for (const e of events) {
      try {
        const detail = e.detail === undefined ? undefined : (e.detail as Prisma.InputJsonValue);
        await this.store().upsert({
          where: {
            unit_symbol_signalDate_direction_stage: {
              unit: e.unit,
              symbol: e.symbol,
              signalDate: e.signalDate,
              direction: e.direction,
              stage: e.stage,
            },
          },
          create: {
            unit: e.unit,
            symbol: e.symbol,
            signalDate: e.signalDate,
            direction: e.direction,
            stage: e.stage,
            state: e.state,
            reason: e.reason,
            ...(detail !== undefined ? { detail } : {}),
          },
          update: { state: e.state, reason: e.reason, ...(detail !== undefined ? { detail } : {}) },
        });
        written++;
      } catch (err) {
        console.warn(`[SignalFunnel] record failed for ${e.unit} ${e.symbol} ${e.stage}:`, err);
      }
    }
    return written;
  }
}
