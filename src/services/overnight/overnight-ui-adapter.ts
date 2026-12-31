/**
 * Phase H adapter: map Advanced Engine (OvernightSignal) into the BTST UI / Telegram DTO
 * so ScannerClient and alerts share the same source of truth as the Trade Journal.
 */
import type { OvernightSignal } from '@prisma/client';
import type { BtstScoreResultEnriched } from '@/services/backtest/btst.service';
import { MarketService } from '@/services/market.service';
import { ADVANCED_SCORE } from '@/config/trading-constants';

export const LONG_READY = ['STRONG_BTST', 'BTST_READY'];
export const SHORT_READY = ['STRONG_STBT', 'STBT_READY'];
const INDEX_READY_CLS = ['INDEX_STRONG', 'INDEX_READY'];

export type OvernightUiResult = BtstScoreResultEnriched & {
  classification: string;
  qualityBucket: string | null;
  overnightScore: number;
  engine: 'advanced';
};

function mapDirectionToTag(
  direction: string,
  classification: string
): OvernightUiResult['tag'] {
  if (classification === 'NEUTRAL_CONFLICT' || direction === 'NEUTRAL_CONFLICT') {
    return 'NEUTRAL_CONFLICT';
  }
  if (direction === 'LONG') return 'LONG';
  if (direction === 'SHORT') return 'SHORT';
  return 'WEAK';
}

function computeRr(entry: number, sl: number, target: number): string {
  const risk = Math.abs(entry - sl);
  const reward = Math.abs(target - entry);
  if (risk <= 0) return '0.00';
  return (reward / risk).toFixed(2);
}

/** Map a persisted OvernightSignal into the legacy BTST UI shape. */
export function overnightSignalToBtstUi(
  signal: OvernightSignal & {
    scoreBreakdown?: BtstScoreResultEnriched['scoreBreakdown'];
    vpaBreakdown?: import('@/services/vpa').VpaConfirmationResult | null;
  }
): OvernightUiResult {
  const score = signal.overnightScore ?? 0;
  const entry = signal.entry ?? 0;
  const sl = signal.stopLoss ?? 0;
  const target = signal.target ?? 0;
  const tag = mapDirectionToTag(signal.direction, signal.classification);
  const signals = [signal.classification, signal.qualityBucket].filter(
    (v): v is string => !!v
  );

  return {
    symbol: signal.symbol,
    // OvernightSignal does not persist a separate ltp column; entry is set at scan
    // time (approximately equal to LTP). Using entry here is intentional — a future
    // schema migration adding an ltp column should update this mapping.
    ltp: signal.entry ?? 0,
    longScore: tag === 'LONG' ? score : 0,
    shortScore: tag === 'SHORT' ? score : 0,
    tag,
    signals,
    entry,
    sl,
    target,
    rr: computeRr(entry, sl, target),
    sector: '',
    marketCap: 0,
    expectedGap: signal.expectedGap ?? 0,
    expectedMove: signal.expectedMove ?? 0,
    gapConfidence: signal.confidence ?? 0,
    exitStrategy: signal.exitStrategy || 'EOD',
    classification: signal.classification,
    qualityBucket: signal.qualityBucket ?? null,
    overnightScore: score,
    engine: 'advanced',
    ...(signal.scoreBreakdown ? { scoreBreakdown: signal.scoreBreakdown } : {}),
    ...(signal.vpaBreakdown ? { vpaBreakdown: signal.vpaBreakdown } : {}),
  };
}

export function buildInsightsFromOvernight(signals: OvernightSignal[]) {
  let strongSignal = 0;
  let breakoutReady = 0;
  let avoid = 0;
  let totalLong = 0;
  let totalShort = 0;
  let totalConflict = 0;

  for (const sig of signals) {
    const score = sig.overnightScore || 0;
    if (sig.classification === 'NEUTRAL_CONFLICT') {
      totalConflict++;
      avoid++;
      continue;
    }
    if (sig.classification === 'IGNORE') {
      avoid++;
      continue;
    }
    if (LONG_READY.includes(sig.classification) || SHORT_READY.includes(sig.classification) || INDEX_READY_CLS.includes(sig.classification)) {
      if (score >= ADVANCED_SCORE.STRONG || sig.classification.startsWith('STRONG_') || sig.classification === 'INDEX_STRONG') {
        strongSignal++;
      } else {
        breakoutReady++;
      }
    } else if (score < 40) {
      avoid++;
    }
    if (sig.direction === 'LONG') totalLong++;
    if (sig.direction === 'SHORT') totalShort++;
  }

  return { strongSignal, breakoutReady, avoid, totalLong, totalShort, totalConflict };
}

/** Filter Advanced NSE_FNO signals down to a requested UI universe. */
export function filterOvernightByUniverse(
  signals: OvernightSignal[],
  universe: string
): OvernightSignal[] {
  if (!universe || universe === 'NSE_FNO' || universe === 'NIFTY_FNO' || universe === 'ALL') {
    return signals;
  }
  const allowed = new Set(
    MarketService.getUniverse(universe as Parameters<typeof MarketService.getUniverse>[0]).map(
      (s) => s.symbol.trim()
    )
  );
  return signals.filter((s) => allowed.has(s.symbol.trim()));
}

type OvernightPickRow = {
  symbol?: string;
  signalTime?: string | null;
  overnightScore?: number | null;
};

/**
 * Compare two rescans of the same symbol — latest signalTime wins, then score.
 * Used only for per-symbol dedup (not cross-symbol top-N ranking).
 */
export function compareLatestScanBySymbol(a: OvernightPickRow, b: OvernightPickRow): number {
  const timeCmp = (b.signalTime ?? '').localeCompare(a.signalTime ?? '');
  if (timeCmp !== 0) return timeCmp;
  return (b.overnightScore ?? 0) - (a.overnightScore ?? 0);
}

/**
 * Cross-symbol overnight ranking: score desc → freshness → symbol (deterministic).
 * Extension gate at alert/journal time handles stale prices; score is the primary signal.
 */
export function compareOvernightPickRows(a: OvernightPickRow, b: OvernightPickRow): number {
  const scoreCmp = (b.overnightScore ?? 0) - (a.overnightScore ?? 0);
  if (scoreCmp !== 0) return scoreCmp;
  const timeCmp = (b.signalTime ?? '').localeCompare(a.signalTime ?? '');
  if (timeCmp !== 0) return timeCmp;
  return (a.symbol ?? '').localeCompare(b.symbol ?? '');
}

/** @deprecated Use compareOvernightPickRows for ranking or compareLatestScanBySymbol for dedup. */
export const compareLatestScanRows = compareOvernightPickRows;

/**
 * Keep one row per symbol — always the latest scan (by signalTime), regardless of input order.
 * OvernightSignal is unique on [symbol, signalDate, signalTime, direction], so rescans can
 * return the same name twice and steal both top-N journal/alert slots without dedup.
 */
export function distinctLatestScanBySymbol<T extends OvernightPickRow & { symbol: string }>(
  signals: T[]
): T[] {
  const best = new Map<string, T>();
  for (const s of signals) {
    const key = s.symbol.trim();
    const prev = best.get(key);
    if (!prev || compareLatestScanBySymbol(s, prev) < 0) {
      best.set(key, s);
    }
  }
  return [...best.values()];
}

/**
 * Keep only the rows from each symbol's latest scan, across BOTH directions. A stock scan writes one row per
 * symbol (its final direction), so a stock that flipped LONG at 15:00 -> SHORT at 15:05 must not keep its
 * older LONG row in the LONG selection (review 2026-12-31). Index discovery writes a LONG and a SHORT row in
 * the same scan; both share the latest signalTime and are both kept. Apply before any per-direction filter.
 */
export function rowsFromLatestScan<T extends OvernightPickRow & { symbol: string }>(signals: T[]): T[] {
  const latest = new Map<string, string>();
  for (const s of signals) {
    const key = s.symbol.trim();
    const t = s.signalTime ?? '';
    const prev = latest.get(key);
    if (prev === undefined || t > prev) latest.set(key, t);
  }
  return signals.filter((s) => (s.signalTime ?? '') === latest.get(s.symbol.trim()));
}

/** @deprecated Use distinctLatestScanBySymbol — input must be latest-scan sorted. */
export const distinctHighestScoreBySymbol = distinctLatestScanBySymbol;

/**
 * One rule set for the 15:10 Telegram alert and the 15:25 journal (owner decision 2026-12-27,
 * docs/decisions/liquidity-tier-and-alert-parity-2026-12-27.md): READY+ score floor 85 and the top 2 per
 * direction, in every regime. Previously the alert took 5 picks and allowed shorts from 75 in a BEAR regime,
 * so alerted picks and journaled (measured) picks could differ.
 */
export const OVERNIGHT_PICK_RULES = { minScore: 85, take: 2 } as const;

/**
 * Journal-aligned alert picks: TRADEABLE + READY+ + score floor.
 * Each symbol's LATEST scan (across both directions) is chosen first and only then filtered, so a stock
 * that a later scan downgraded or flipped is not picked from an older TRADEABLE row (reviews 2026-12-27, 12-31).
 */
export function selectTradableOvernightPicks(
  signals: OvernightSignal[],
  opts: {
    minScore?: number;
    take?: number;
    suppressShort?: boolean;
    suppressLong?: boolean;
  } = {}
) {
  const minScore = opts.minScore ?? ADVANCED_SCORE.READY;
  const take = opts.take ?? 5;
  const current = rowsFromLatestScan(signals);

  const longs = opts.suppressLong
    ? []
    : distinctLatestScanBySymbol(current.filter((s) => s.direction === 'LONG'))
        .filter(
          (s) =>
            s.qualityBucket === 'TRADEABLE' &&
            LONG_READY.includes(s.classification) &&
            (s.overnightScore ?? 0) >= minScore
        )
        .sort(compareOvernightPickRows)
        .slice(0, take);

  const shorts = opts.suppressShort
    ? []
    : distinctLatestScanBySymbol(current.filter((s) => s.direction === 'SHORT'))
        .filter(
          (s) =>
            s.qualityBucket === 'TRADEABLE' &&
            SHORT_READY.includes(s.classification) &&
            (s.overnightScore ?? 0) >= minScore
        )
        .sort(compareOvernightPickRows)
        .slice(0, take);

  return { longs, shorts };
}
