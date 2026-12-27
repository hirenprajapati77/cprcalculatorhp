import { Prisma, type OvernightSignal } from '@prisma/client';
import { prisma } from '@/lib/db';
import { env } from '@/config/env';
import type { IndexSignalResult } from './index-discover.service';
import { IndexDiscoverService } from './index-discover.service';
import { INDEX_SCORE } from './index-ranking.service';
import {
  compareOvernightPickRows,
  distinctLatestScanBySymbol,
} from './overnight-ui-adapter';

const INDEX_STRONG_OR_READY = ['INDEX_STRONG', 'INDEX_READY'] as const;

/** Map index classification to journal-quality bucket (mirrors stock TRADEABLE gating). */
export function indexClassificationToQualityBucket(
  classification: string
): string | null {
  if (classification === 'INDEX_STRONG' || classification === 'INDEX_READY') {
    return 'TRADEABLE';
  }
  if (classification === 'INDEX_WATCH') {
    return 'WATCHLIST';
  }
  if (classification === 'IGNORE') {
    return 'LOW_QUALITY';
  }
  return null;
}

/** Upsert index BTST discover rows into OvernightSignal for journal / history. */
export async function persistIndexBtstOvernightSignals(
  results: IndexSignalResult[]
): Promise<void> {
  for (const r of results) {
    const qualityBucket = indexClassificationToQualityBucket(r.classification);
    try {
      await prisma.overnightSignal.upsert({
        where: {
          symbol_signalDate_signalTime_direction: {
            symbol: r.symbol,
            signalDate: r.signalDate,
            signalTime: r.signalTime,
            direction: r.direction,
          },
        },
        update: {
          direction: r.direction,
          entry: r.entry,
          stopLoss: r.stopLoss,
          target: r.target,
          overnightScore: r.score,
          confidence: r.confidence ?? r.score ?? 0,
          classification: r.classification,
          instrumentType: 'INDEX',
          qualityBucket,
          exitStrategy: 'EOD',
        },
        create: {
          symbol: r.symbol,
          signalDate: r.signalDate,
          signalTime: r.signalTime,
          direction: r.direction,
          entry: r.entry,
          stopLoss: r.stopLoss,
          target: r.target,
          overnightScore: r.score,
          confidence: r.confidence ?? r.score ?? 0,
          classification: r.classification,
          instrumentType: 'INDEX',
          qualityBucket,
          exitStrategy: 'EOD',
        },
      });
    } catch (err: unknown) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        console.warn(`[IndexPersist] Concurrent upsert handled for ${r.symbol} on ${r.signalDate}`);
      } else {
        throw err;
      }
    }
  }
}

/**
 * Journal-aligned index BTST picks: INDEX_STRONG/INDEX_READY + READY+ score floor.
 * Index rows use INDEX_* classifications (never stock STRONG_BTST/BTST_READY).
 */
export function selectTradableIndexBtstPicks(
  signals: OvernightSignal[],
  opts: {
    minScore?: number;
    take?: number;
    suppressLong?: boolean;
  } = {}
) {
  const minScore = opts.minScore ?? INDEX_SCORE.READY;
  const take = opts.take ?? 2;

  if (opts.suppressLong || !env.INDEX_BTST_ENABLED) {
    return [];
  }

  // Latest scan row per index first, then filter (a later downgrade must win over an older READY row).
  return distinctLatestScanBySymbol(
    signals.filter((s) => s.direction === 'LONG' && s.instrumentType === 'INDEX')
  )
    .filter(
      (s) =>
        INDEX_STRONG_OR_READY.includes(
          s.classification as (typeof INDEX_STRONG_OR_READY)[number]
        ) &&
        (s.overnightScore ?? 0) >= minScore &&
        s.entry != null &&
        s.entry > 0 &&
        s.stopLoss != null &&
        s.target != null
    )
    .sort(compareOvernightPickRows)
    .slice(0, take);
}

/**
 * Journal-aligned index STBT picks: INDEX_STRONG/INDEX_READY + READY+ score floor.
 */
export function selectTradableIndexStbtPicks(
  signals: OvernightSignal[],
  opts: {
    minScore?: number;
    take?: number;
    suppressShort?: boolean;
  } = {}
) {
  const minScore = opts.minScore ?? INDEX_SCORE.READY;
  const take = opts.take ?? 2;

  if (opts.suppressShort || !env.INDEX_STBT_ENABLED) {
    return [];
  }

  // Latest scan row per index first, then filter (a later downgrade must win over an older READY row).
  return distinctLatestScanBySymbol(
    signals.filter((s) => s.direction === 'SHORT' && s.instrumentType === 'INDEX')
  )
    .filter(
      (s) =>
        INDEX_STRONG_OR_READY.includes(
          s.classification as (typeof INDEX_STRONG_OR_READY)[number]
        ) &&
        (s.overnightScore ?? 0) >= minScore &&
        s.entry != null &&
        s.entry > 0 &&
        s.stopLoss != null &&
        s.target != null
    )
    .sort(compareOvernightPickRows)
    .slice(0, take);
}

export type IndexBtstJournalResult = {
  logged: string[];
  skipped: string[];
  picks: OvernightSignal[];
};

/**
 * Refresh index BTST discover, select READY+ picks, and log CE entries to TradeJournal.
 * Runs even when the stock overnight pipeline has no tradable setups.
 */
export async function logIndexBtstJournalEntries(params: {
  signalDate: string;
  suppressLong: boolean;
  regimeTrend: string;
}): Promise<IndexBtstJournalResult> {
  const { signalDate, suppressLong, regimeTrend } = params;
  const logged: string[] = [];
  const skipped: string[] = [];

  console.log(`[BtstJournal] Refreshing Index BTST OvernightSignal for ${signalDate}.`);
  const indexDiscoverResults = await IndexDiscoverService.discover();
  await persistIndexBtstOvernightSignals(indexDiscoverResults);

  const indexSignals = await prisma.overnightSignal.findMany({
    where: { signalDate, instrumentType: 'INDEX' },
    orderBy: [{ signalTime: 'desc' }, { overnightScore: 'desc' }],
  });

  const picks = selectTradableIndexBtstPicks(indexSignals, {
    minScore: INDEX_SCORE.READY,
    take: 2,
    suppressLong,
  });

  const { OptionSuggestionService } = await import('@/services/option-suggestion.service');
  const { TradeJournalService } = await import('@/services/journal/trade-journal.service');

  for (const signal of picks) {
    const entry = signal.entry ?? 0;
    const sl = signal.stopLoss ?? entry * 0.98;
    const target = signal.target ?? entry * 1.04;

    if (!entry || entry <= 0) {
      console.warn(`[BtstJournal] No entry for index ${signal.symbol}; skipping`);
      skipped.push(`${signal.symbol}:INDEX_BTST`);
      continue;
    }

    const suggestion = await OptionSuggestionService.suggestOptionForBtst(
      signal.symbol,
      entry,
      'LONG',
      entry,
      sl,
      target,
      signalDate
    );

    if (suggestion.error || !suggestion.strike || !suggestion.ltp) {
      console.warn(
        `[BtstJournal] No index CE suggestion for ${signal.symbol}: ` +
        (suggestion.error ?? 'missing strike or ltp') +
        ' — journaling UNDERLYING index LTP.'
      );
      const didLogUnderlying = await TradeJournalService.logSignal({
        signalType: 'BTST',
        symbol: signal.symbol,
        optionContract: TradeJournalService.underlyingOptionContract('CE'),
        optionStrike: 0,
        optionType: 'CE',
        entryCmp: entry,
        score: signal.overnightScore ?? 0,
        confidence: signal.confidence ?? signal.overnightScore ?? 0,
        signalSummary: [
          signal.classification,
          signal.qualityBucket,
          signal.direction,
          'INDEX',
          'NO_OPTION',
          // Why no option was suggested (e.g. OPT_ERR_THETA_EXCEEDS_TARGET) — visible in the journal.
          suggestion.error ? `OPT_ERR_${suggestion.error}` : 'OPT_ERR_MISSING_STRIKE_OR_LTP',
          `REGIME_${regimeTrend}`,
        ]
          .filter(Boolean)
          .join(','),
        overnightSignalId: signal.id,
      });
      if (didLogUnderlying) logged.push(`${signal.symbol}:INDEX_BTST`);
      else skipped.push(`${signal.symbol}:INDEX_BTST`);
      continue;
    }

    const cleanSym = signal.symbol.split(':')[0].trim();
    const optionName =
      suggestion.formattedName?.replace(new RegExp(`^${cleanSym}\\s+`), '') ||
      `${suggestion.strike} CE`;
    const signalSummary = [
      signal.classification,
      signal.qualityBucket,
      signal.direction,
      'INDEX',
      `REGIME_${regimeTrend}`,
    ]
      .filter(Boolean)
      .join(',');

    const fn = suggestion.formattedName ?? '';
    const wm = fn.match(/\b(\d{1,2})\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/);
    const mm = fn.match(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/);
    const optionExpiry = wm ? `${wm[1]} ${wm[2]} ${wm[3]}` : mm ? `${mm[1]} ${mm[2]}` : undefined;

    const didLog = await TradeJournalService.logSignal({
      signalType: 'BTST',
      symbol: signal.symbol,
      optionContract: optionName,
      optionStrike: suggestion.strike,
      optionType: 'CE',
      ...(optionExpiry ? { optionExpiry } : {}),
      entryCmp: suggestion.ltp,
      score: signal.overnightScore ?? 0,
      confidence: signal.confidence ?? signal.overnightScore ?? 0,
      signalSummary,
      overnightSignalId: signal.id,
    });

    if (didLog) logged.push(`${signal.symbol}:INDEX_BTST`);
    else skipped.push(`${signal.symbol}:INDEX_BTST`);
  }

  return { logged, skipped, picks };
}

/**
 * Refresh index STBT discover, select READY+ SHORT picks, and log PE entries to TradeJournal.
 * Mirrors logIndexBtstJournalEntries but for the SHORT/PE/STBT direction.
 */
export async function logIndexStbtJournalEntries(params: {
  signalDate: string;
  suppressShort: boolean;
  regimeTrend: string;
}): Promise<IndexBtstJournalResult> {
  const { signalDate, suppressShort, regimeTrend } = params;
  const logged: string[] = [];
  const skipped: string[] = [];

  // Index discover is typically called by logIndexBtstJournalEntries first.
  // Defensive guard: if no rows exist yet, run discover ourselves.
  let indexSignals = await prisma.overnightSignal.findMany({
    where: { signalDate, instrumentType: 'INDEX' },
    orderBy: [{ signalTime: 'desc' }, { overnightScore: 'desc' }],
  });

  if (indexSignals.length === 0) {
    console.log(`[BtstJournal] No Index signals found for ${signalDate}; running discover for STBT.`);
    const indexDiscoverResults = await IndexDiscoverService.discover();
    await persistIndexBtstOvernightSignals(indexDiscoverResults);
    indexSignals = await prisma.overnightSignal.findMany({
      where: { signalDate, instrumentType: 'INDEX' },
      orderBy: [{ signalTime: 'desc' }, { overnightScore: 'desc' }],
    });
  }

  const picks = selectTradableIndexStbtPicks(indexSignals, {
    minScore: INDEX_SCORE.READY,
    take: 2,
    suppressShort,
  });

  const { OptionSuggestionService } = await import('@/services/option-suggestion.service');
  const { TradeJournalService } = await import('@/services/journal/trade-journal.service');

  for (const signal of picks) {
    const entry = signal.entry ?? 0;
    const sl = signal.stopLoss ?? entry * 1.02;
    const target = signal.target ?? entry * 0.96;

    if (!entry || entry <= 0) {
      console.warn(`[BtstJournal] No entry for index ${signal.symbol}; skipping STBT`);
      skipped.push(`${signal.symbol}:INDEX_STBT`);
      continue;
    }

    const suggestion = await OptionSuggestionService.suggestOptionForBtst(
      signal.symbol,
      entry,
      'SHORT',
      entry,
      sl,
      target,
      signalDate
    );

    if (suggestion.error || !suggestion.strike || !suggestion.ltp) {
      console.warn(
        `[BtstJournal] No index PE suggestion for ${signal.symbol}: ` +
        (suggestion.error ?? 'missing strike or ltp') +
        ' — journaling UNDERLYING index LTP.'
      );
      const didLogUnderlying = await TradeJournalService.logSignal({
        signalType: 'STBT',
        symbol: signal.symbol,
        optionContract: TradeJournalService.underlyingOptionContract('PE'),
        optionStrike: 0,
        optionType: 'PE',
        entryCmp: entry,
        score: signal.overnightScore ?? 0,
        confidence: signal.confidence ?? signal.overnightScore ?? 0,
        signalSummary: [
          signal.classification,
          signal.qualityBucket,
          signal.direction,
          'INDEX',
          'NO_OPTION',
          // Why no option was suggested (e.g. OPT_ERR_THETA_EXCEEDS_TARGET) — visible in the journal.
          suggestion.error ? `OPT_ERR_${suggestion.error}` : 'OPT_ERR_MISSING_STRIKE_OR_LTP',
          `REGIME_${regimeTrend}`,
        ]
          .filter(Boolean)
          .join(','),
        overnightSignalId: signal.id,
      });
      if (didLogUnderlying) logged.push(`${signal.symbol}:INDEX_STBT`);
      else skipped.push(`${signal.symbol}:INDEX_STBT`);
      continue;
    }

    const cleanSymShort = signal.symbol.split(':')[0].trim();
    const optionName =
      suggestion.formattedName?.replace(new RegExp(`^${cleanSymShort}\\s+`), '') ||
      `${suggestion.strike} PE`;
    const signalSummary = [
      signal.classification,
      signal.qualityBucket,
      signal.direction,
      'INDEX',
      `REGIME_${regimeTrend}`,
    ]
      .filter(Boolean)
      .join(',');

    const fn = suggestion.formattedName ?? '';
    const wm = fn.match(/\b(\d{1,2})\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/);
    const mm = fn.match(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/);
    const optionExpiry = wm ? `${wm[1]} ${wm[2]} ${wm[3]}` : mm ? `${mm[1]} ${mm[2]}` : undefined;

    const didLog = await TradeJournalService.logSignal({
      signalType: 'STBT',
      symbol: signal.symbol,
      optionContract: optionName,
      optionStrike: suggestion.strike,
      optionType: 'PE',
      ...(optionExpiry ? { optionExpiry } : {}),
      entryCmp: suggestion.ltp,
      score: signal.overnightScore ?? 0,
      confidence: signal.confidence ?? signal.overnightScore ?? 0,
      signalSummary,
      overnightSignalId: signal.id,
    });

    if (didLog) logged.push(`${signal.symbol}:INDEX_STBT`);
    else skipped.push(`${signal.symbol}:INDEX_STBT`);
  }

  return { logged, skipped, picks };
}
