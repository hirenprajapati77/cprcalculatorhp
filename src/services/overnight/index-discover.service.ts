/**
 * Phase 1 index discovery — deliberately isolated from OvernightService.
 * INTRA Phase 2: live LTP + index-specific symmetric scorer (see index-intra-ranking.service.ts).
 * Fixed instrument list (NIFTY, BANKNIFTY, SENSEX), no F&O universe loop, no
 * EntryManagerService liquidity gate (that gate exists for stock
 * avgVolume/volumeRatio concerns that don't apply to an index).
 *
 * Reuses the same building blocks as the stock pipeline where they're
 * genuinely shared (calculateCPR, getAtrPct, HistoricalProvider), but does
 * not import from or modify overnight.service.ts, btst-ranking.service.ts,
 * stbt-ranking.service.ts, or entry-manager.service.ts.
 */
import { env } from '@/config/env';
import { calculateCPR } from '@/lib/cpr-engine';
import { getAtrPct } from '@/lib/atr';
import {
  getISTDateString,
  getISTTime,
  BTST_CLOCK,
  isWeekendGapDay,
} from '@/lib/market-hours';
import { alignedYahooSeriesLength } from '@/lib/yahoo-quote';
import { HistoricalProvider, OHLC } from '../backtest/historical.provider';
import {
  IndexRankingService,
  IndexClassification,
  IndexScoreBreakdown,
  IndexShortScoreBreakdown,
  INDEX_SCORE,
  INDIA_VIX_CALM_MAX,
  INDIA_VIX_ELEVATED_MIN,
  isIndexBtstRedSession,
  isIndexStbtGreenSession,
} from './index-ranking.service';
import { IndexIntraRankingService, INDEX_INTRA_SCORE } from './index-intra-ranking.service';
import { IndexRegimeService, IndexRegimeContext } from './index-regime.service';
import {
  resolveSignalType,
  buildBtstReasons,
  buildStbtReasons,
  buildIntraReasons,
  computeRiskReward,
  IndexSignalType,
} from './index-signal.util';
import { SignalService } from '../signal.service';
import { MarketStockData } from '../market.service';

export interface IndexInstrument {
  /** Display/storage symbol, e.g. "NIFTY". */
  symbol: string;
  /** Yahoo Finance symbol, e.g. "^NSEI" — caret prefix means HistoricalProvider
   *  and the intraday fetch below skip the ".NS" suffix used for stocks. */
  yahooSymbol: string;
}

export const INDEX_INSTRUMENTS: IndexInstrument[] = [
  { symbol: 'NIFTY', yahooSymbol: '^NSEI' },
  { symbol: 'BANKNIFTY', yahooSymbol: '^NSEBANK' },
  { symbol: 'SENSEX', yahooSymbol: '^BSESN' },
];

/**
 * Resolve the ATR input for an index scan at `asOfDate`.
 *
 * Drops the evaluated day's bar and any later bar, so replay and after-EOD
 * runs never use look-ahead data. Never falls back to the unfiltered history:
 * if no earlier bar exists, the empty array lets calculateATR use its 2%
 * synthetic fallback.
 */
export function resolveIndexAtrHistory<T extends { date: string }>(
  history: T[],
  asOfDate: string
): T[] {
  return history.filter((h) => h.date < asOfDate);
}

export interface IndexSignalResult {
  symbol: string;
  signalDate: string;
  signalTime: string;
  direction: 'LONG' | 'SHORT';
  /** Raw CPR score before regime adjustment (classification gate). */
  score: number | null;
  /** Score after regime boost/penalty — displayed as confidence. */
  confidence: number | null;
  classification: IndexClassification;
  /** CALL BUY / PUT BUY / NO_TRADE — options-native signal label. */
  signalType: IndexSignalType;
  entry: number | null;
  stopLoss: number | null;
  target: number | null;
  riskReward: string | null;
  scoreBreakdown: IndexScoreBreakdown | IndexShortScoreBreakdown | null;
  reasons: string[];
  regime: IndexRegimeContext | null;
}

interface IndexIntradayMetrics {
  vwap: number | null;
  hasIntraday: boolean;
  last15mHigh: number | null;
  last15mLow: number | null;
}

/** Live index session from Yahoo chart meta + 5m aggregation (Phase 2 INTRA). */
export interface LiveIndexSession {
  ltp: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  previousClose: number | null;
  hasLive: boolean;
}

/** Today/yesterday candles for index BTST CPR + scoring. */
export interface IndexSessionCandles {
  today: { open: number; high: number; low: number; close: number };
  yesterday: OHLC;
  usesLiveSession: boolean;
}



export interface IndiaVixState {
  /** True when latest VIX close >= INDIA_VIX_ELEVATED_MIN — overnight LONG (BTST) forced IGNORE; STBT still scores (+25 elevated pts). */
  elevated: boolean;
  /**
   * true → award Rule 1 calm pts; false → scoreable but no calm pts;
   * null → unavailable / mock (score-safety INVALID).
   */
  vixCalm: boolean | null;
  /** Latest India VIX close used for regime (null when unavailable / mock). */
  latestClose: number | null;
}

import {
  parseIndexIntradayMetricsFromChart,
  type YahooFinanceChartResponse,
} from './index-intraday.util';
import { fyersIndex5mChart, fyersIndexDailyHistory } from './index-fyers-fallback';

export class IndexDiscoverService {
  static resolvePreviousCompletedCandle(
    history: OHLC[],
    currentTime: Date
  ): OHLC | null {
    if (!history || history.length === 0) return null;

    const todayStr = getISTDateString(currentTime);
    const lastCompleted = history[history.length - 1];
    if (lastCompleted.date === todayStr) {
      return history.length >= 2 ? history[history.length - 2] : null;
    }

    return lastCompleted;
  }

  private static buildSignalResult(
    partial: Omit<
      IndexSignalResult,
      'signalType' | 'confidence' | 'riskReward' | 'scoreBreakdown' | 'reasons' | 'regime'
    > & {
      scoreBreakdown?: IndexScoreBreakdown | IndexShortScoreBreakdown | null;
      reasons: string[];
      regime: IndexRegimeContext | null;
      maxScore?: number;
    }
  ): IndexSignalResult {
    const maxScore = partial.maxScore ?? INDEX_SCORE.MAX;
    const confidence = IndexRegimeService.applyConfidence(
      partial.score,
      partial.regime?.adjustment ?? 0,
      maxScore
    );
    const signalType = resolveSignalType(partial.direction, partial.classification);
    const entry = partial.entry;
    const stopLoss = partial.stopLoss;
    const target = partial.target;

    return {
      symbol: partial.symbol,
      signalDate: partial.signalDate,
      signalTime: partial.signalTime,
      direction: partial.direction,
      score: partial.score,
      confidence,
      classification: partial.classification,
      signalType,
      entry,
      stopLoss,
      target,
      riskReward: computeRiskReward(entry, stopLoss, target),
      scoreBreakdown: partial.scoreBreakdown ?? null,
      reasons: partial.reasons,
      regime: partial.regime,
    };
  }

  private static ignoreResult(
    symbol: string,
    signalDate: string,
    signalTime: string,
    direction: 'LONG' | 'SHORT',
    reasons: string[],
    regime: IndexRegimeContext | null
  ): IndexSignalResult {
    return this.buildSignalResult({
      symbol,
      signalDate,
      signalTime,
      direction,
      score: null,
      classification: 'IGNORE',
      entry: null,
      stopLoss: null,
      target: null,
      reasons,
      regime,
    });
  }
  /** Short-lived memo so discover + discoverIntraday (parallel) share one 5m chart per symbol. */
  private static yahoo5mChartMemo = new Map<
    string,
    { atMs: number; promise: Promise<YahooFinanceChartResponse | null> }
  >();
  private static readonly YAHOO_5M_MEMO_MS = 10_000;

  static clearRequestMemo(): void {
    this.yahoo5mChartMemo.clear();
  }

  /**
   * Shared Yahoo 5m chart fetch — one HTTP call per symbol per request path.
   * getLiveIndexSession + getIntradayMetrics both need the same payload.
   */
  private static async fetchYahoo5mChart(
    yahooSymbol: string
  ): Promise<YahooFinanceChartResponse | null> {
    const mode = (env.HISTORICAL_MODE || 'mock').toLowerCase();
    if (mode !== 'live') return null;

    const hit = this.yahoo5mChartMemo.get(yahooSymbol);
    if (hit && Date.now() - hit.atMs < this.YAHOO_5M_MEMO_MS) {
      return hit.promise;
    }
    // Evict stale entry before creating a new one
    this.yahoo5mChartMemo.delete(yahooSymbol);

    const promise = (async () => {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${yahooSymbol}?interval=5m&range=1d`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(`Live fetch HTTP ${response.status}`);
        return (await response.json()) as YahooFinanceChartResponse;
      } catch {
        return null;
      } finally {
        clearTimeout(timeout);
      }
    })().catch(() => null); // prevent a rejected promise from poisoning the memo

    this.yahoo5mChartMemo.set(yahooSymbol, { atMs: Date.now(), promise });
    return promise;
  }

  /**
   * Fetches intraday 5m data for VWAP + last-15m high (15:15–15:30 IST),
   * matching OvernightService's closing-liquidity window logic.
   * On any failure, returns hasIntraday: false so the caller's score-safety
   * check returns a null score rather than guessing.
   */
  private static async getIntradayMetrics(
    yahooSymbol: string,
    currentTime: Date,
    chartJson?: YahooFinanceChartResponse | null
  ): Promise<IndexIntradayMetrics> {
    const mode = (env.HISTORICAL_MODE || 'mock').toLowerCase();
    if (mode !== 'live') {
      // Mock mode: no live VWAP / last15m source. Score-safety will correctly
      // return null scores — expected and matches the stock mock path.
      return { vwap: null, hasIntraday: false, last15mHigh: null, last15mLow: null };
    }

    try {
      const json =
        chartJson !== undefined ? chartJson : await this.fetchYahoo5mChart(yahooSymbol);
      return parseIndexIntradayMetricsFromChart(json, currentTime);
    } catch (err) {
      console.warn(`[IndexDiscover] Intraday fetch failed for ${yahooSymbol}:`, err instanceof Error ? err.message : err);
      return { vwap: null, hasIntraday: false, last15mHigh: null, last15mLow: null };
    }
  }

  /**
   * Phase 2 — live index LTP + today's session OHLC from Yahoo chart.
   * Uses meta.regularMarketPrice when available; aggregates 5m bars as fallback.
   * Mock mode returns hasLive: false so callers fall back to completed daily bars.
   */
  static async getLiveIndexSession(
    yahooSymbol: string,
    currentTime: Date,
    chartJson?: YahooFinanceChartResponse | null
  ): Promise<LiveIndexSession> {
    const empty: LiveIndexSession = {
      ltp: null,
      open: null,
      high: null,
      low: null,
      previousClose: null,
      hasLive: false,
    };

    const mode = (env.HISTORICAL_MODE || 'mock').toLowerCase();
    if (mode !== 'live') {
      return empty;
    }

    try {
      const json =
        chartJson !== undefined ? chartJson : await this.fetchYahoo5mChart(yahooSymbol);
      if (!json) return empty;

      const result = json?.chart?.result?.[0];
      const meta = result?.meta;
      const timestamps = result?.timestamp;
      const quotes = result?.indicators?.quote?.[0];
      if (!result) return empty;

      const previousClose =
        meta?.chartPreviousClose ?? meta?.previousClose ?? null;

      const currentTimestampSec = Math.floor(currentTime.getTime() / 1000);
      const todayStr = getISTDateString(currentTime);

      let barOpen: number | null = null;
      let barHigh = 0;
      let barLow = Number.POSITIVE_INFINITY;
      let barClose: number | null = null;
      let barCount = 0;

      if (timestamps && quotes?.open && quotes.high && quotes.low && quotes.close) {
        const seriesLen = alignedYahooSeriesLength(timestamps, quotes, [
          'open',
          'high',
          'low',
          'close',
        ]);
        for (let i = 0; i < seriesLen; i++) {
          const ts = timestamps[i];
          if (ts > currentTimestampSec) continue;
          const candleDate = getISTTime(new Date(ts * 1000)).dateString;
          if (candleDate !== todayStr) continue;

          const open = quotes.open[i];
          const high = quotes.high[i];
          const low = quotes.low[i];
          const close = quotes.close[i];
          if (open == null || high == null || low == null || close == null) continue;

          if (barOpen == null) barOpen = open;
          barHigh = Math.max(barHigh, high);
          barLow = Math.min(barLow, low);
          barClose = close;
          barCount++;
        }
      }

      const ltp = meta?.regularMarketPrice ?? barClose ?? null;
      const open = meta?.regularMarketOpen ?? barOpen ?? null;
      const high = meta?.regularMarketDayHigh ?? (barCount > 0 ? barHigh : null);
      const low =
        meta?.regularMarketDayLow ??
        (barCount > 0 && barLow < Number.POSITIVE_INFINITY ? barLow : null);

      if (ltp == null || open == null || high == null || low == null || previousClose == null) {
        return empty;
      }

      return {
        ltp,
        open,
        high: Math.max(high, ltp),
        low: Math.min(low, ltp),
        previousClose,
        hasLive: true,
      };
    } catch (err) {
      console.warn(
        `[IndexDiscover] Live session fetch failed for ${yahooSymbol}:`,
        err instanceof Error ? err.message : err
      );
      return empty;
    }
  }

  /**
   * Index INTRA: emit breakdown/build tags from live price vs CPR without volume.
   */
  private static augmentIndexIntraSignals(
    signals: string[],
    direction: 'LONG' | 'SHORT',
    ltp: number,
    bc: number,
    tc: number,
    sessionMovePct: number
  ): string[] {
    const tags = new Set(signals);
    if (direction === 'SHORT' && ltp < bc && sessionMovePct <= -0.005) {
      tags.add('BREAKDOWN');
      if (sessionMovePct <= -0.01) tags.add('SHORT_BUILD');
    }
    if (direction === 'LONG' && ltp > tc && sessionMovePct >= 0.005) {
      tags.add('BREAKOUT');
      if (sessionMovePct >= 0.01) tags.add('LONG_BUILD');
    }
    return Array.from(tags);
  }

  /**
   * Resolve today/yesterday OHLC for index BTST.
   * Live session → today from Yahoo LTP; yesterday = last completed daily bar.
   * After EOD → last completed bar is today. Mid-session without live → null (score-safety).
   */
  static resolveIndexSessionCandles(
    history: OHLC[],
    live: LiveIndexSession,
    currentTime: Date
  ): IndexSessionCandles | null {
    if (!history || history.length < 2) return null;

    const lastCompleted = history[history.length - 1];
    const priorCompleted = history[history.length - 2];
    const todayStr = getISTDateString(currentTime);
    const previousCompleted = this.resolvePreviousCompletedCandle(history, currentTime);

    if (
      live.hasLive &&
      live.ltp != null &&
      live.open != null &&
      live.high != null &&
      live.low != null
    ) {
      return {
        today: {
          open: live.open,
          high: live.high,
          low: live.low,
          close: live.ltp,
        },
        yesterday: previousCompleted ?? lastCompleted,
        usesLiveSession: true,
      };
    }

    if (lastCompleted.date === todayStr) {
      return {
        today: lastCompleted,
        yesterday: priorCompleted,
        usesLiveSession: false,
      };
    }

    return null;
  }

  /**
   * India VIX regime for overnight LONG gating / Rule 1 calm points.
   * - elevated (close >= 25): discover forces LONG/BTST IGNORE; SHORT/STBT still scores (elevated awards +25)
   * - calm (close < 20): award 25 pts on LONG Rule 1
   * - otherwise: scoreable, calm=false (no calm pts)
   * - mock / unavailable: vixCalm null → score-safety INVALID
   */
  static async getIndiaVixState(date: Date): Promise<IndiaVixState> {
    const mode = (env.HISTORICAL_MODE || 'mock').toLowerCase();
    if (mode !== 'live') {
      return { elevated: false, vixCalm: null, latestClose: null };
    }

    try {
      const endDateObj = new Date(date);
      const startDateObj = new Date(date);
      startDateObj.setDate(startDateObj.getDate() - 30);

      const history = await HistoricalProvider.getHistory('^INDIAVIX', startDateObj, endDateObj);
      if (!history || history.length === 0) {
        return { elevated: false, vixCalm: null, latestClose: null };
      }

      const latestClose = history[history.length - 1].close;
      if (latestClose >= INDIA_VIX_ELEVATED_MIN) {
        return { elevated: true, vixCalm: false, latestClose };
      }
      if (latestClose < INDIA_VIX_CALM_MAX) {
        return { elevated: false, vixCalm: true, latestClose };
      }
      return { elevated: false, vixCalm: false, latestClose };
    } catch (err) {
      console.warn(
        '[IndexDiscover] India VIX fetch failed:',
        err instanceof Error ? err.message : err
      );
      return { elevated: false, vixCalm: null, latestClose: null };
    }
  }

  /**
   * Scans the fixed index instrument list and returns scored LONG BTST signals.
   * Uses live session OHLC during the cash session (Phase 2); after EOD uses
   * the finalized daily bar. Mid-session without live data → score-safety INVALID.
   */
  static async discover(dateOverride?: Date): Promise<IndexSignalResult[]> {
    const currentTime = dateOverride || new Date();
    const dateStr = getISTDateString(currentTime);
    const istDayOfWeek = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'Asia/Kolkata' })
      .format(currentTime);
    const isFriday = istDayOfWeek === 'Fri';
    const isGapDay = isWeekendGapDay(dateStr);
    // Stable per-day signalTime so OvernightSignal upserts update one row
    // per index/day instead of inserting a new row on every refresh minute.
    const timeStr = BTST_CLOCK.discoveryStart;

    const results: IndexSignalResult[] = [];
    const vixState = await this.getIndiaVixState(currentTime);
    const marketRegime = await IndexRegimeService.getMarketRegime(dateStr);
    const longRegime = IndexRegimeService.computeAdjustment('LONG', marketRegime);
    const shortRegime = IndexRegimeService.computeAdjustment('SHORT', marketRegime);

    for (const instrument of INDEX_INSTRUMENTS) {
      try {
        // Elevated VIX: LONG/BTST IGNORE only (STBT still scores with +25 elevated pts).
        // Applied after session resolve so we do not double-emit with OHLC-unavailable IGNORE.
        const skipLongForElevatedVix = vixState.elevated;

        const endDateObj = new Date(currentTime);
        const startDateObj = new Date(currentTime);
        startDateObj.setDate(startDateObj.getDate() - 90);

        const liveMode = (env.HISTORICAL_MODE || 'mock').toLowerCase() === 'live';
        // HistoricalProvider THROWS on Yahoo HTTP errors / empty data — catch it here so the Fyers fallback
        // below still runs (an uncaught throw skipped the instrument entirely).
        let history = await this.loadYahooHistory(instrument.yahooSymbol, startDateObj, endDateObj, liveMode);
        if (liveMode && (!history || history.length < 15)) {
          // Yahoo daily history missing: fall back to Fyers so the 15:10 index run is not skipped.
          const fyersHistory = await fyersIndexDailyHistory(instrument.symbol, startDateObj, endDateObj);
          if (fyersHistory.length >= 15) {
            console.warn(`[IndexDiscover] ${instrument.symbol}: Yahoo daily history unavailable (${history?.length ?? 0}) — using Fyers (${fyersHistory.length} candles)`);
            history = fyersHistory;
          }
        }

        if (!history || history.length < 15) {
          console.warn(`[IndexDiscover] ${instrument.symbol} skipped: insufficient history (${history?.length ?? 0} candles).`);
          continue;
        }

        const { isTradingDay } = getISTTime(currentTime);
        if (!isTradingDay) {
          continue;
        }

        // One Yahoo 5m fetch shared by live session + intraday VWAP/last15m; Fyers 5m bars when Yahoo fails.
        let chartJson = await this.fetchYahoo5mChart(instrument.yahooSymbol);
        if (!chartJson && liveMode) {
          const prevClose = this.resolvePreviousCompletedCandle(history, currentTime)?.close ?? null;
          chartJson = await fyersIndex5mChart(instrument.symbol, dateStr, prevClose);
          console.warn(
            `[IndexDiscover] ${instrument.symbol}: Yahoo 5m chart unavailable — ${chartJson ? 'using Fyers 5m bars' : 'Fyers 5m also unavailable'}`
          );
        }
        const [live, intraday] = await Promise.all([
          this.getLiveIndexSession(instrument.yahooSymbol, currentTime, chartJson),
          this.getIntradayMetrics(instrument.yahooSymbol, currentTime, chartJson),
        ]);

        const sessionCandles = this.resolveIndexSessionCandles(history, live, currentTime);
        if (!sessionCandles) {
          results.push(
            this.ignoreResult(
              instrument.symbol,
              dateStr,
              timeStr,
              'LONG',
              [
                'Live session OHLC unavailable — BTST scoring deferred until EOD bar or live feed',
              ],
              longRegime
            )
          );
          results.push(
            this.ignoreResult(
              instrument.symbol,
              dateStr,
              timeStr,
              'SHORT',
              [
                'Live session OHLC unavailable — STBT scoring deferred until EOD bar or live feed',
              ],
              shortRegime
            )
          );
          continue;
        }

        const { today: todayCandle, yesterday: yesterdayCandle, usesLiveSession } =
          sessionCandles;

        const prevClose =
          live.hasLive && live.previousClose != null
            ? live.previousClose
            : yesterdayCandle.close;
        const sessionChangePct =
          prevClose > 0 ? (todayCandle.close - prevClose) / prevClose : 0;

        // M2 fix: Strip evaluated day's bar unconditionally so ATR never includes today's candle after 15:30 IST or in replay.
        // Never fall back to unfiltered history in replay: empty history uses the 2% synthetic ATR.
        const atrHistory = resolveIndexAtrHistory(history, dateStr);
        const atrPct = getAtrPct(atrHistory, yesterdayCandle.close);

        const todayCpr = calculateCPR(
          { high: yesterdayCandle.high, low: yesterdayCandle.low, close: yesterdayCandle.close },
          atrPct
        );
        const tomorrowCpr = calculateCPR(
          { high: todayCandle.high, low: todayCandle.low, close: todayCandle.close },
          atrPct
        );

        // BTST LONG
        // Friday gate: Friday holds carry 60+ hours of weekend gap risk vs 18 hours on weekdays.
        // Skip LONG/BTST direction and only allow SHORT/STBT.
        if (isGapDay) {
          const gateMsg = isFriday
            ? 'Friday gate active — BTST LONG suppressed for weekend gap risk'
            : 'Weekend/holiday gap gate active — BTST LONG suppressed';
          console.log(`[IndexDiscover] ${gateMsg}`);
          results.push(
            this.ignoreResult(
              instrument.symbol,
              dateStr,
              timeStr,
              'LONG',
              [gateMsg],
              longRegime
            )
          );
        } else if (!env.INDEX_BTST_ENABLED) {
          console.log(`[IndexDiscover] Skipping LONG / BTST discovery for ${instrument.symbol} because INDEX_BTST_ENABLED is false`);
          results.push(
            this.ignoreResult(
              instrument.symbol,
              dateStr,
              timeStr,
              'LONG',
              ['INDEX_BTST_ENABLED kill switch is false'],
              longRegime
            )
          );
        } else {
          if (skipLongForElevatedVix) {
            results.push(
              this.ignoreResult(
                instrument.symbol,
                dateStr,
                timeStr,
                'LONG',
                buildBtstReasons(null, true, longRegime),
                longRegime
              )
            );
          } else if (isIndexBtstRedSession(sessionChangePct)) {
            results.push(
              this.ignoreResult(
                instrument.symbol,
                dateStr,
                timeStr,
                'LONG',
                [
                  `Red session ${(sessionChangePct * 100).toFixed(2)}% vs prev close — BTST CALL blocked`,
                ],
                longRegime
              )
            );
          } else {
            const details = IndexRankingService.calculateScoreDetails({
              tomorrowCprNarrow: tomorrowCpr.classification === 'NARROW',
              tomorrowBc: tomorrowCpr.bc,
              tomorrowTc: tomorrowCpr.tc,
              todayBc: todayCpr.bc,
              todayTc: todayCpr.tc,
              close: todayCandle.close,
              high: todayCandle.high,
              low: todayCandle.low,
              vwap: intraday.vwap,
              last15mHigh: intraday.last15mHigh,
              vixCalm: vixState.vixCalm,
              hasConfirmationCandles: intraday.hasIntraday,
            });

            const cls = IndexRankingService.getClassification(details.score);
            const sl = Math.min(todayCandle.low, tomorrowCpr.bc);
            const risk = todayCandle.close - sl;
            // risk <= 0 ⇒ SL at/through entry — invalid geometry; IGNORE (do not
            // persist a null target that the journal layer silently drops).
            if (risk <= 0) {
              results.push(
                this.ignoreResult(
                  instrument.symbol,
                  dateStr,
                  timeStr,
                  'LONG',
                  [
                    `Risk <= 0 (close ${todayCandle.close.toFixed(2)} vs SL ${sl.toFixed(2)}) — invalid BTST geometry`,
                  ],
                  longRegime
                )
              );
            } else {
              const target = todayCandle.close + risk * 2;
              const reasons = buildBtstReasons(details.breakdown, false, longRegime);
              if (usesLiveSession) {
                reasons.unshift('Live session OHLC used for BTST scoring (close = LTP)');
              }

              results.push(
                this.buildSignalResult({
                  symbol: instrument.symbol,
                  signalDate: dateStr,
                  signalTime: timeStr,
                  direction: 'LONG',
                  score: details.score,
                  classification: cls,
                  entry: details.score !== null ? todayCandle.close : null,
                  stopLoss: details.score !== null ? sl : null,
                  target: details.score !== null ? target : null,
                  scoreBreakdown: details.breakdown,
                  reasons,
                  regime: longRegime,
                  maxScore: INDEX_SCORE.MAX,
                })
              );
            }
          }
        }

        // STBT SHORT
        // B4 fix: same as BTST — push IGNORE to overwrite stale SHORT signals.
        if (!env.INDEX_STBT_ENABLED) {
          console.log(`[IndexDiscover] Skipping SHORT / STBT discovery for ${instrument.symbol} because INDEX_STBT_ENABLED is false`);
          results.push(
            this.ignoreResult(
              instrument.symbol,
              dateStr,
              timeStr,
              'SHORT',
              ['INDEX_STBT_ENABLED kill switch is false'],
              shortRegime
            )
          );
        } else {
          if (isIndexStbtGreenSession(sessionChangePct)) {
            console.log(`[IndexDiscover] ${instrument.symbol} green session block fired (session move ${(sessionChangePct * 100).toFixed(2)}%) for STBT SHORT`);
            results.push(
              this.ignoreResult(
                instrument.symbol,
                dateStr,
                timeStr,
                'SHORT',
                [
                  `Green session ${(sessionChangePct * 100).toFixed(2)}% vs prev close — STBT PUT blocked`,
                ],
                shortRegime
              )
            );
          } else {
            const shortDetails = IndexRankingService.calculateShortScoreDetails({
              tomorrowCprNarrow: tomorrowCpr.classification === 'NARROW',
              tomorrowBc: tomorrowCpr.bc,
              tomorrowTc: tomorrowCpr.tc,
              todayBc: todayCpr.bc,
              todayTc: todayCpr.tc,
              close: todayCandle.close,
              high: todayCandle.high,
              low: todayCandle.low,
              vwap: intraday.vwap,
              last15mLow: intraday.last15mLow,
              vixElevated: vixState.elevated,
              hasConfirmationCandles: intraday.hasIntraday,
            });

            const shortCls = IndexRankingService.getShortClassification(shortDetails.score);
            const shortSl = Math.max(todayCandle.high, tomorrowCpr.tc);
            const shortRisk = shortSl - todayCandle.close;
            if (shortRisk <= 0) {
              results.push(
                this.ignoreResult(
                  instrument.symbol,
                  dateStr,
                  timeStr,
                  'SHORT',
                  [
                    `Risk <= 0 (close ${todayCandle.close.toFixed(2)} vs SL ${shortSl.toFixed(2)}) — invalid STBT geometry`,
                  ],
                  shortRegime
                )
              );
            } else {
              const shortTarget = todayCandle.close - shortRisk * 2;
              const shortReasons = buildStbtReasons(shortDetails.breakdown, shortRegime);
              if (usesLiveSession) {
                shortReasons.unshift('Live session OHLC used for STBT scoring (close = LTP)');
              }

              results.push(
                this.buildSignalResult({
                  symbol: instrument.symbol,
                  signalDate: dateStr,
                  signalTime: timeStr,
                  direction: 'SHORT',
                  score: shortDetails.score,
                  classification: shortCls,
                  entry: shortDetails.score !== null ? todayCandle.close : null,
                  stopLoss: shortDetails.score !== null ? shortSl : null,
                  target: shortDetails.score !== null ? shortTarget : null,
                  scoreBreakdown: shortDetails.breakdown,
                  reasons: shortReasons,
                  regime: shortRegime,
                  maxScore: INDEX_SCORE.MAX,
                })
              );
            }
          }
        }
      } catch (err) {
        console.error(`[IndexDiscover] Error scanning ${instrument.symbol}:`, err instanceof Error ? err.message : err);
      }
    }

    return results;
  }

  /**
   * Map INTRA CPR scores onto INDEX_* using INDEX_INTRA_SCORE floors (75 / 60 / 40).
   * BTST rows use IndexRankingService.getClassification (100 / 85 / 70 on max 130).
   */
  static mapIntraClassification(score: number): IndexClassification {
    return IndexIntraRankingService.getClassification(score);
  }

  /**
   * Scans the fixed index instrument list and returns scored INTRA signals.
   * Phase 2: live LTP + session OHLC; index-specific symmetric scorer.
   */
  /**
   * Yahoo daily history for an index. In live mode a Yahoo failure (HistoricalProvider throws) returns null so
   * the caller can fall back to Fyers; in mock/cached modes errors propagate as before.
   */
  static async loadYahooHistory(yahooSymbol: string, start: Date, end: Date, liveMode: boolean): Promise<OHLC[] | null> {
    try {
      return await HistoricalProvider.getHistory(yahooSymbol, start, end);
    } catch (err) {
      if (!liveMode) throw err;
      console.warn(`[IndexDiscover] Yahoo history for ${yahooSymbol} failed (${err instanceof Error ? err.message : String(err)}); trying Fyers`);
      return null;
    }
  }

  static async discoverIntraday(dateOverride?: Date): Promise<IndexSignalResult[]> {
    const currentTime = dateOverride || new Date();
    const dateStr = getISTDateString(currentTime);
    const istTime = getISTTime(currentTime);
    if (!istTime.isTradingDay) {
      return [];
    }
    const timeStr = `${String(istTime.hour).padStart(2, '0')}:${String(istTime.minute).padStart(2, '0')}`;

    const results: IndexSignalResult[] = [];
    const vixState = await this.getIndiaVixState(currentTime);
    const marketRegime = await IndexRegimeService.getMarketRegime(dateStr);

    for (const instrument of INDEX_INSTRUMENTS) {
      try {
        // Elevated VIX: same hard gate as BTST — block intraday option signals.
        // Use 'LONG' as the default direction for the IGNORE result (INTRA direction
        // is resolved later from SignalService; we haven't determined it yet at this point).
        if (vixState.elevated) {
          const regimeCtx = IndexRegimeService.computeAdjustment('LONG', marketRegime);
          results.push(
            this.ignoreResult(
              instrument.symbol,
              dateStr,
              timeStr,
              'LONG',
              buildIntraReasons([], 'LONG', true, regimeCtx),
              regimeCtx
            )
          );
          continue;
        }
        const endDateObj = new Date(currentTime);
        const startDateObj = new Date(currentTime);
        startDateObj.setDate(startDateObj.getDate() - 90);

        const liveModeIntra = (env.HISTORICAL_MODE || 'mock').toLowerCase() === 'live';
        let history = await this.loadYahooHistory(instrument.yahooSymbol, startDateObj, endDateObj, liveModeIntra);
        if (liveModeIntra && (!history || history.length < 15)) {
          const fyersHistory = await fyersIndexDailyHistory(instrument.symbol, startDateObj, endDateObj, 'optional');
          if (fyersHistory.length >= 15) {
            console.warn(`[IndexDiscover:intraday] ${instrument.symbol}: Yahoo daily history unavailable (${history?.length ?? 0}) — using Fyers (${fyersHistory.length} candles)`);
            history = fyersHistory;
          }
        }

        if (!history || history.length < 15) {
          continue;
        }

        // Fetch chart once and share it with getLiveIndexSession (avoids a second HTTP call); Fyers when Yahoo fails.
        let chartJson = await this.fetchYahoo5mChart(instrument.yahooSymbol);
        if (!chartJson && liveModeIntra && history && history.length > 0) {
          const prevClose = this.resolvePreviousCompletedCandle(history, currentTime)?.close ?? null;
          chartJson = await fyersIndex5mChart(instrument.symbol, dateStr, prevClose, 'optional');
          if (chartJson) console.warn(`[IndexDiscover:intraday] ${instrument.symbol}: Yahoo 5m chart unavailable — using Fyers 5m bars`);
        }
        const live = await this.getLiveIndexSession(instrument.yahooSymbol, currentTime, chartJson);
        const lastCandle = history[history.length - 1];
        const previousSessionCandle = this.resolvePreviousCompletedCandle(history, currentTime);
        if (!previousSessionCandle) {
          continue;
        }
        const previousClose =
          live.hasLive && live.previousClose != null
            ? live.previousClose
            : previousSessionCandle.close;

        const ltp = live.hasLive && live.ltp != null ? live.ltp : lastCandle.close;
        const open = live.hasLive && live.open != null ? live.open : lastCandle.open;
        const high = live.hasLive && live.high != null ? live.high : lastCandle.high;
        const low = live.hasLive && live.low != null ? live.low : lastCandle.low;

        const sessionMovePct =
          previousClose > 0 ? (ltp - previousClose) / previousClose : 0;

        const stockData: MarketStockData = {
          symbol: instrument.symbol,
          market: 'NSE',
          sector: 'INDEX',
          ltp,
          open,
          high,
          low,
          close: ltp,
          volume: 0,
          avgVolume: 0,
          marketCap: 0,
          previousClose,
          history: history as OHLC[],
        };

        const signalResult = SignalService.getSignals(stockData, dateStr);

        const bullish = signalResult.signals.includes('BULLISH');
        const bearish = signalResult.signals.includes('BEARISH');
        // Do not invent LONG when price is inside CPR with no directional tag.
        if (!bullish && !bearish) {
          const regimeCtx = IndexRegimeService.computeAdjustment('LONG', marketRegime);
          results.push(
            this.ignoreResult(
              instrument.symbol,
              dateStr,
              timeStr,
              'LONG',
              ['Price inside CPR — no directional bias'],
              regimeCtx
            )
          );
          continue;
        }

        const direction: 'LONG' | 'SHORT' = bullish ? 'LONG' : 'SHORT';

        // M2 fix: Strip evaluated day's bar unconditionally so ATR never includes today's candle after 15:30 IST or in replay.
        // Never fall back to unfiltered history in replay: empty history uses the 2% synthetic ATR.
        const atrHistory = resolveIndexAtrHistory(history, dateStr);
        const atrPct = getAtrPct(atrHistory, previousClose);
        const cprSourceCandle = previousSessionCandle;
        const realCpr = calculateCPR(
          { high: cprSourceCandle.high, low: cprSourceCandle.low, close: cprSourceCandle.close },
          atrPct
        );

        const intraSignals = this.augmentIndexIntraSignals(
          signalResult.signals,
          direction,
          ltp,
          realCpr.bc,
          realCpr.tc,
          sessionMovePct
        );

        const score = IndexIntraRankingService.calculateScore(
          intraSignals,
          direction,
          sessionMovePct
        );

        const regimeCtx = IndexRegimeService.computeAdjustment(direction, marketRegime);
        const classification = this.mapIntraClassification(score);

        const intraReasons = buildIntraReasons(intraSignals, direction, false, regimeCtx);
        if (live.hasLive) {
          intraReasons.unshift(`Live index LTP (${sessionMovePct >= 0 ? '+' : ''}${(sessionMovePct * 100).toFixed(2)}% vs prev close)`);
        } else {
          // No live tick available (mock mode, or the Yahoo 5m fetch failed/timed out
          // during live hours) - ltp/open/high/low above are the last daily candle's
          // close, not a real-time print. Surface that so the UI never implies a live
          // quote it doesn't have.
          intraReasons.unshift(`LTP proxy: last close (${lastCandle.date}) - live tick unavailable`);
        }

        // IGNORE setups must not advertise entry/SL/target (matches BTST score-safety UX).
        if (classification === 'IGNORE') {
          results.push(
            this.buildSignalResult({
              symbol: instrument.symbol,
              signalDate: dateStr,
              signalTime: timeStr,
              direction,
              score,
              classification,
              entry: null,
              stopLoss: null,
              target: null,
              reasons: intraReasons,
              regime: regimeCtx,
              maxScore: INDEX_INTRA_SCORE.MAX,
            })
          );
          continue;
        }

        // LONG enters near TC / SHORT near BC — never reuse TC for both sides.
        const entry = direction === 'LONG' ? realCpr.tc : realCpr.bc;
        const sl = direction === 'LONG' ? realCpr.bc : realCpr.tc;
        const target = direction === 'LONG' ? realCpr.r1 : realCpr.s1;

        // M-03 fix: Validate risk > 0. Inverted or zero-spread CPR bands (entry <= sl for LONG,
        // or entry >= sl for SHORT) yield invalid risk-reward setups that must be ignored.
        const risk = direction === 'LONG' ? entry - sl : sl - entry;
        if (risk <= 0) {
          results.push(
            this.ignoreResult(
              instrument.symbol,
              dateStr,
              timeStr,
              direction,
              [`Invalid intra risk: ${risk.toFixed(2)} <= 0 (entry=${entry.toFixed(2)}, sl=${sl.toFixed(2)})`],
              regimeCtx
            )
          );
          continue;
        }

        results.push(
          this.buildSignalResult({
            symbol: instrument.symbol,
            signalDate: dateStr,
            signalTime: timeStr,
            direction,
            score,
            classification,
            entry,
            stopLoss: sl,
            target,
            reasons: intraReasons,
            regime: regimeCtx,
            maxScore: INDEX_INTRA_SCORE.MAX,
          })
        );
      } catch (err) {
        console.error(`[IndexDiscover] Error scanning INTRA for ${instrument.symbol}:`, err);
      }
    }

    return results;
  }
}
