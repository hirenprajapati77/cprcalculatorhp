import { BtstService } from '@/services/backtest/btst.service';
import { MarketService } from '@/services/market.service';
import { SignalService } from '@/services/signal.service';
import { OptionSuggestionService } from '@/services/option-suggestion.service';
import { TradeJournalService } from '@/services/journal/trade-journal.service';
import { OvernightService } from '@/services/overnight/overnight.service';
import { logIndexBtstJournalEntries, logIndexStbtJournalEntries } from '@/services/overnight/index-overnight-persist';
import { RegimeService } from '@/services/overnight/regime.service';
import { EntryManagerService } from '@/services/overnight/entry-manager.service';
import {
  selectTradableOvernightPicks,
  OVERNIGHT_PICK_RULES,
  distinctLatestScanBySymbol,
  rowsFromLatestScan,
  LONG_READY,
  SHORT_READY,
} from '@/services/overnight/overnight-ui-adapter';
import { SignalFunnelService, overnightHoldReason, HOLD_REASONS, type FunnelEvent } from '@/services/journal/signal-funnel.service';
import { VpaConfirmationService } from '@/services/vpa';
import { calculateCPR } from '@/lib/cpr-engine';
import { getAtrPct } from '@/lib/atr';
import { getCompletedHistoryBefore, getISTDateString } from '@/lib/market-hours';
import { prisma } from '@/lib/db';
import { STOCK_OVERNIGHT_INSTRUMENT_WHERE } from '@/lib/overnight-instrument-filter';



function computeVpaShadowForJournal(
  stockData: NonNullable<Awaited<ReturnType<typeof MarketService.getStockData>>>,
  direction: 'LONG' | 'SHORT'
) {
  // Bars strictly before today, so "yesterday" is right even after 15:30 when today's candle has
  // closed and getCompletedHistory would keep it (review 2026-12-27).
  const completed = getCompletedHistoryBefore(stockData.history || [], getISTDateString());
  if (completed.length < 1) return null;
  const atrPct = getAtrPct(completed, stockData.close);
  const yesterday = completed[completed.length - 1];
  const todayCpr = calculateCPR(
    { high: yesterday.high, low: yesterday.low, close: yesterday.close },
    atrPct
  );
  return VpaConfirmationService.analyzeFromStock(stockData, direction, {
    bc: todayCpr.bc,
    tc: todayCpr.tc,
  });
}

export type BtstJournalJobResult = {
  success: boolean;
  signalDate: string;
  source: 'OvernightSignal';
  mode: 'TRADEABLE_READY_PLUS';
  regime: Awaited<ReturnType<typeof RegimeService.getMarketRegime>>;
  suppressStbt: boolean;
  suppressBtst: boolean;
  overnightEnsured: boolean;
  picked: {
    longs: Array<{
      symbol: string;
      overnightScore: number | null;
      qualityBucket: string | null;
      classification: string;
    }>;
    shorts: Array<{
      symbol: string;
      overnightScore: number | null;
      qualityBucket: string | null;
      classification: string;
    }>;
  };
  logged: string[];
  skipped: string[];
  index: {
    picked: Array<{
      symbol: string;
      overnightScore: number | null;
      qualityBucket: string | null;
      classification: string;
    }>;
    logged: string[];
    skipped: string[];
  };
  indexShort: {
    picked: Array<{
      symbol: string;
      overnightScore: number | null;
      qualityBucket: string | null;
      classification: string;
    }>;
    logged: string[];
    skipped: string[];
  };
};

/** Shared BTST/STBT + index BTST journal pipeline for cron route and in-process scheduler. */
export async function runBtstJournalJob(): Promise<BtstJournalJobResult> {
  const signalDate = TradeJournalService.todayISTString();
  const regime = await RegimeService.getMarketRegime(signalDate);
  // C3 fix: when regime data is unreliable (Nifty fetch failed), suppress BOTH
  // directions to maintain parity with btst-alert.job.ts. Without this guard
  // the journal writes ghost entries that were never alerted.
  const regimeUnknown = regime.reliable === false;
  const suppressStbt = regime.trend === 'BULL' || regimeUnknown;
  const suppressBtst = regime.trend === 'BEAR' || regimeUnknown;

  console.log(`[BtstJournal] Refreshing OvernightSignal for ${signalDate} before journal selection.`);
  await OvernightService.discover('BOTH');
  const overnightEnsured = true;

  const todaySignals = await prisma.overnightSignal.findMany({
    where: { signalDate, ...STOCK_OVERNIGHT_INSTRUMENT_WHERE },
    orderBy: [{ signalTime: 'desc' }, { overnightScore: 'desc' }],
  });
  const { longs: topLongs, shorts: topShorts } = selectTradableOvernightPicks(
    todaySignals,
    {
      minScore: OVERNIGHT_PICK_RULES.minScore,
      take: OVERNIGHT_PICK_RULES.take,
      suppressShort: suppressStbt,
      suppressLong: suppressBtst,
    }
  );

  // Evaluation funnel (memo §4): record why every generated candidate (latest scan row, score >= floor) was
  // or was not eligible. Best effort — never blocks the journal.
  const pickedIds = new Set([...topLongs, ...topShorts].map((s) => s.id));
  const funnelEvents: FunnelEvent[] = [];
  const currentRows = rowsFromLatestScan(todaySignals);
  for (const dir of ['LONG', 'SHORT'] as const) {
    const latest = distinctLatestScanBySymbol(currentRows.filter((s) => s.direction === dir));
    for (const row of latest) {
      if ((row.overnightScore ?? 0) < OVERNIGHT_PICK_RULES.minScore) continue;
      funnelEvents.push({
        unit: dir === 'LONG' ? 'BTST' : 'STBT',
        symbol: row.symbol,
        signalDate,
        direction: dir,
        stage: 'ELIGIBILITY',
        state: 'DONE',
        reason: overnightHoldReason(row, {
          suppressed: dir === 'LONG' ? suppressBtst : suppressStbt,
          picked: pickedIds.has(row.id),
          readyClasses: dir === 'LONG' ? LONG_READY : SHORT_READY,
        }),
        detail: { score: row.overnightScore, classification: row.classification, signalTime: row.signalTime, regime: regime.trend },
      });
    }
  }
  await SignalFunnelService.record(funnelEvents);
  const recordGate = (symbol: string, dir: 'LONG' | 'SHORT', reason: string, detail?: Record<string, unknown>) =>
    SignalFunnelService.record([
      { unit: dir === 'LONG' ? 'BTST' : 'STBT', symbol, signalDate, direction: dir, stage: 'ELIGIBILITY', state: 'DONE', reason, ...(detail ? { detail } : {}) },
    ]);

  const logged: string[] = [];
  const skipped: string[] = [];

  if (topLongs.length === 0 && topShorts.length === 0) {
    const reason =
      suppressStbt && suppressBtst
        ? 'no_tradable_stock_setups_regime_suppressed_both'
        : suppressStbt
          ? 'no_tradable_stock_setups_stbt_suppressed_bull_regime'
          : suppressBtst
            ? 'no_tradable_stock_setups_btst_suppressed_bear_regime'
            : 'no_tradable_stock_setups';
    console.warn(
      `[BtstJournal] ${reason} for ${signalDate} (regime=${regime.trend}/${regime.volatility}, ensuredScan=${overnightEnsured})`
    );
  }

  // ── Parallel stock processing ────────────────────────────────────────────
  // All picks (longs + shorts) now run concurrently. Previously 3-4 sequential
  // awaits per stock caused ~12s+ total for a 4-pick set; now ~3-4s.
  type SignalWithDir = (typeof topLongs)[number] & { _dir: 'LONG' | 'SHORT' };
  const allPicks: SignalWithDir[] = [
    ...topLongs.map((s) => ({ ...s, _dir: 'LONG' as const })),
    ...topShorts.map((s) => ({ ...s, _dir: 'SHORT' as const })),
  ];

  const processResults = await Promise.allSettled(
    allPicks.map(async (signal) => {
      const dir = signal._dir;
      const signalType = dir === 'LONG' ? 'BTST' : 'STBT';
      const optionType = dir === 'LONG' ? 'CE' : 'PE';
      const defaultSlMul = dir === 'LONG' ? 0.98 : 1.02;
      const defaultTargetMul = dir === 'LONG' ? 1.04 : 0.96;
      const logTag = `${signal.symbol}:${signalType}`;

      const stockData = await MarketService.getStockData(signal.symbol);
      if (!stockData) {
        console.warn(`[BtstJournal] No market data for ${signal.symbol}; skipping ${signalType} log`);
        await recordGate(signal.symbol, dir, 'NO_MARKET_DATA');
        return { tag: `${signal.symbol}:NO_MARKET_DATA`, didLog: false };
      }

      const ltp = stockData.ltp ?? signal.entry ?? 0;

      // H-3 fix: guard LTP before deriving sl/target from it.
      // Previously this check appeared after sl/target were already computed
      // from ltp, potentially storing sl=0, target=0 in the journal.
      if (!ltp || ltp <= 0) {
        console.warn(`[BtstJournal] No LTP for ${signal.symbol}; skipping ${signalType} log`);
        await recordGate(signal.symbol, dir, 'NO_MARKET_DATA', { why: 'no LTP' });
        return { tag: logTag, didLog: false };
      }

      const entry = signal.entry ?? ltp;
      const sl = signal.stopLoss ?? ltp * defaultSlMul;
      const target = signal.target ?? ltp * defaultTargetMul;

      const ext = EntryManagerService.evaluateExtension(stockData, dir);
      if (!ext.eligible) {
        console.warn(`[BtstJournal] ${signal.symbol} ${signalType} skipped: ${ext.reason}`);
        await recordGate(signal.symbol, dir, HOLD_REASONS.EXTENDED, { why: ext.reason });
        return { tag: `${logTag}:EXTENDED`, didLog: false };
      }

      // Cross-engine conflict gate: block BTST LONG on intraday BREAKDOWN, STBT SHORT on intraday BREAKOUT
      try {
        const signalRes = SignalService.getSignals(stockData);
        const conflict = EntryManagerService.evaluateBreakoutConflict(stockData, dir, signalRes.signals);
        if (!conflict.eligible) {
          console.warn(`[BtstJournal] ${signal.symbol} ${signalType} skipped (cross-engine conflict): ${conflict.reason}`);
          await recordGate(signal.symbol, dir, HOLD_REASONS.DIRECTION_CONFLICT, { why: conflict.reason });
          return { tag: `${logTag}:${conflict.reason}`, didLog: false };
        }
      } catch (scanErr) {
        console.warn(`[BtstJournal] Signal check failed for ${signal.symbol} (proceeding):`, scanErr);
      }


      // Prefer a live option quote; if unavailable, journal the underlying so the
      // signal is not lost. Snapshots for UNDERLYING legs use stock LTP (not strike 0).
      let optionName: string | null = null;
      let optionStrike: number | null = null;
      let optionLtp: number | null = null;
      let optionExpiry: string | undefined;

      try {
        // C2 fix: BTST journal matches btst-alert.job.ts by calling suggestOptionForBtst
        // rather than suggestOption. Currently both methods are functionally identical
        // because INDEX_BTST_PREFER_DEEPER_ITM is false, but using suggestOptionForBtst
        // ensures journal-alert parity if INDEX_BTST_PREFER_DEEPER_ITM is re-enabled.
        const suggestion = await OptionSuggestionService.suggestOptionForBtst(
          signal.symbol, ltp, dir, entry, sl, target, signal.signalDate
        );
        if (!suggestion.error && suggestion.strike && suggestion.ltp) {
          const cleanSym = signal.symbol.split(':')[0].trim();
          optionName =
            suggestion.formattedName?.replace(new RegExp(`^${cleanSym}\\s+`), '') ||
            `${suggestion.strike} ${optionType}`;
          optionStrike = suggestion.strike;
          optionLtp = suggestion.ltp;
          // Extract and store expiry from formattedName so captureSnapshot never needs to parse it
          const fn = suggestion.formattedName ?? '';
          const wm = fn.match(/\b(\d{1,2})\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/);
          const mm = fn.match(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/);
          optionExpiry = wm ? `${wm[1]} ${wm[2]} ${wm[3]}` : mm ? `${mm[1]} ${mm[2]}` : undefined;
        } else {
          console.warn(
            `[BtstJournal] No ${optionType} for ${signal.symbol}: ` +
            (suggestion.error ?? 'missing strike or ltp') +
            ' — journaling UNDERLYING stock LTP.'
          );
          optionName = TradeJournalService.underlyingOptionContract(optionType);
          optionStrike = 0;
          optionLtp = ltp;
        }
      } catch (optErr) {
        console.warn(
          `[BtstJournal] Option lookup threw for ${signal.symbol}:`,
          optErr,
          '— journaling UNDERLYING stock LTP.'
        );
        optionName = TradeJournalService.underlyingOptionContract(optionType);
        optionStrike = 0;
        optionLtp = ltp;
      }

      let v2Fields: { scoreV2: number; v2Breakdown: Record<string, unknown> } | Record<string, never> = {};
      try {
        if (stockData) {
          const v2Result = BtstService.evaluateOvernightV2(stockData);
          v2Fields = {
            scoreV2: v2Result.finalScore,
            v2Breakdown: {
              hardGates: v2Result.hardGates,
              scoreBreakdown: v2Result.scoreBreakdown,
              rawMetrics: v2Result.rawMetrics,
              classification: v2Result.classification,
              direction: v2Result.direction,
              vpa: computeVpaShadowForJournal(stockData, dir),
            },
          };
        }
      } catch (v2Err) {
        console.warn(`[BtstJournal] V2 shadow scoring failed for ${signal.symbol}:`, v2Err);
      }

      const signalSummary = [
        signal.classification,
        signal.qualityBucket,
        signal.direction,
        `REGIME_${regime.trend}`,
      ]
        .filter(Boolean)
        .join(',');

      const noOption = TradeJournalService.isUnderlyingJournalLeg(optionName!);
      await SignalFunnelService.record([
        {
          unit: dir === 'LONG' ? 'BTST' : 'STBT',
          symbol: signal.symbol,
          signalDate,
          direction: dir,
          stage: 'INSTRUMENT',
          state: 'DONE',
          reason: noOption ? 'NO_OPTION' : 'OPTION_FOUND',
          detail: { contract: optionName, strike: optionStrike },
        },
      ]);

      const didLog = await TradeJournalService.logSignal({
        signalType,
        symbol: signal.symbol,
        optionContract: optionName!,
        optionStrike: optionStrike!,
        optionType,
        ...(optionExpiry ? { optionExpiry } : {}),
        entryCmp: optionLtp!,
        score: signal.overnightScore ?? 0,
        confidence: signal.confidence ?? 0,
        signalSummary,
        overnightSignalId: signal.id,
        ...v2Fields,
      });

      return { tag: logTag, didLog };
    })
  );

  allPicks.forEach((signal, i) => {
    const res = processResults[i];
    const signalType = signal._dir === 'LONG' ? 'BTST' : 'STBT';
    if (res.status === 'fulfilled') {
      if (res.value.didLog) logged.push(res.value.tag);
      else skipped.push(res.value.tag);
    } else {
      console.error(`[BtstJournal] Unexpected processing error for pick ${signal.symbol}:${signalType}:`, res.reason);
      skipped.push(`${signal.symbol}:${signalType}:UNCAUGHT_ERROR`);
    }
  });

  const indexJournal = await logIndexBtstJournalEntries({
    signalDate,
    suppressLong: suppressBtst,
    regimeTrend: regime.trend,
  });

  const indexStbtJournal = await logIndexStbtJournalEntries({
    signalDate,
    suppressShort: suppressStbt,
    regimeTrend: regime.trend,
  });

  const anyLogged = logged.length > 0 || indexJournal.logged.length > 0 || indexStbtJournal.logged.length > 0;

  return {
    success: anyLogged,
    signalDate,
    source: 'OvernightSignal',
    mode: 'TRADEABLE_READY_PLUS',
    regime,
    suppressStbt,
    suppressBtst,
    overnightEnsured,
    picked: {
      longs: topLongs.map((s) => ({
        symbol: s.symbol,
        overnightScore: s.overnightScore,
        qualityBucket: s.qualityBucket,
        classification: s.classification,
      })),
      shorts: topShorts.map((s) => ({
        symbol: s.symbol,
        overnightScore: s.overnightScore,
        qualityBucket: s.qualityBucket,
        classification: s.classification,
      })),
    },
    logged,
    skipped,
    index: {
      picked: indexJournal.picks.map((s) => ({
        symbol: s.symbol,
        overnightScore: s.overnightScore,
        qualityBucket: s.qualityBucket,
        classification: s.classification,
      })),
      logged: indexJournal.logged,
      skipped: indexJournal.skipped,
    },
    indexShort: {
      picked: indexStbtJournal.picks.map((s) => ({
        symbol: s.symbol,
        overnightScore: s.overnightScore,
        qualityBucket: s.qualityBucket,
        classification: s.classification,
      })),
      logged: indexStbtJournal.logged,
      skipped: indexStbtJournal.skipped,
    },
  };
}
