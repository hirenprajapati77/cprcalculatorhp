import { calculateCPR } from '@/lib/cpr-engine';
import { getAtrPct } from '@/lib/atr';
import { safeRatio } from '@/lib/math';
import { VOLUME_THRESHOLDS } from '../config/trading-constants';
import { MarketStockData } from './market.service';
import { SignalService } from './signal.service';
import { RankingService } from './ranking.service';
import {
  isTodayCandleClosed,
  getISTDateString,
  getISTTime,
  getCompletedHistory,
  getCompletedHistoryBefore,
  getOpeningRange,
  isOrbWindowOpen,
} from '@/lib/market-hours';
import { CprCompressionService, CprCompressionStats } from './cpr-compression.service';
import { BullishStateService } from './bullish-state.service';
import { VpaConfirmationService, buildVpaInputs } from '@/services/vpa';
import { isVpaEnabled, isVpaLiveConfidenceEnabled } from '@/config/vpa.config';
import type { VpaDirection } from '@/services/vpa';
import type { EventRiskResult } from './overnight/event.service';
import { applyBreakoutSignals, BREAKOUT_CONFIRM } from '@/lib/breakout-confirm';
import { buildPaceShadowPayload, createShadowLogThrottle } from '@/lib/pace-shadow';
import { detectGapAndGo, isOrbBreakoutRvol, isOrbRvolLive } from '@/lib/intraday-setups';
import { computeTradeSetup, type TradeSetupResult, type SetupType } from '@/lib/trade-setup';

/** One "[PaceShadow]" line per symbol + signal (+ curve version) per 15 minutes. */
const paceShadowThrottle = createShadowLogThrottle(15);
/** One "[IntradaySetupShadow]" line per symbol + setup + direction per day. */
const intradaySetupShadowThrottle = createShadowLogThrottle(24 * 60);

export interface ScannerSignalResult extends MarketStockData {
  pivot: number;
  bc: number;
  tc: number;
  r1: number;
  r2: number;
  r3: number;
  r4: number;
  s1: number;
  s2: number;
  s3: number;
  s4: number;
  width: number;
  classification: 'NARROW' | 'NORMAL' | 'WIDE';
  signals: string[]; // Active signal tags
  score: number; // Quant score
  entry: number;
  sl: number;
  target: number;
  rr: string; // Risk-Reward ratio, e.g. "1:2.5"
  target2?: number | null;
  rr2?: string | null;
  confidence: number; // Trade confidence percentage
  tomorrowCPRProvisional?: boolean;
  degenerateData?: boolean;
  distPivot?: number;
  cprCompression?: CprCompressionStats | null;
  /** How many minutes ago this stock first entered its current bullish/bearish state today. */
  crossAgeMinutes?: number;
  /** Freshness classification of the current setup. */
  setupFreshness?: 'FRESH' | 'MATURE' | 'STALE';
  /** Session volume ÷ full-day average volume (raw, unadjusted — for audit & telemetry). */
  rawVolumeRatio: number;
  /** Pace-normalised volume ratio = rawVolumeRatio / expectedVolumeFraction(minuteOfDay). */
  volumeRatio: number;
  /** Shadow VPA confirmation — does not affect score unless VPA_LIVE_CONFIDENCE=true. */
  vpaBreakdown?: import('@/services/vpa').VpaConfirmationResult;
  eventRiskScore?: number;
  eventRiskReason?: string | null;
  /** Opening range high (from 15m candle or session fallback). null when CPR_PULLBACK. */
  orHigh?: number | null;
  /** Opening range low (from 15m candle or session fallback). null when CPR_PULLBACK. */
  orLow?: number | null;
  /** Opening range midpoint ((orHigh + orLow) / 2). null when CPR_PULLBACK. */
  orMidpoint?: number | null;
  /** Opening range width (orHigh - orLow). null when CPR_PULLBACK. */
  orRange?: number | null;
  /** Setup type: CPR_PULLBACK or ORB_BREAKOUT. */
  setupType?: SetupType;
}

export type { SetupType, TradeSetupResult } from '@/lib/trade-setup';
export class ScannerService {
  /** Entry, stop, targets and R:R. Pure implementation in src/lib/trade-setup.ts. */
  public static computeTradeSetup(params: Parameters<typeof computeTradeSetup>[0]): TradeSetupResult {
    return computeTradeSetup(params);
  }

  /**
   * Evaluates all CPR levels, price-action signals, entry targets, and SL parameters.
   * Now async to fetch cached CPR compression history.
   */
  static async scanStock(stock: MarketStockData, asOfDate?: string, eventRisk?: EventRiskResult): Promise<ScannerSignalResult> {
    // Differentiate yesterday's and today's daily candles robustly
    const todayStr = asOfDate || getISTDateString();
    const isTradingSession = asOfDate ? true : getISTTime().isTradingDay;
    let yesterdayCandle = { high: stock.high, low: stock.low, close: stock.close };
    let todayCandle = { high: stock.high, low: stock.low, close: stock.ltp };

    let isLastToday = false;
    let isTodayCandleFinal = false;
    let degenerateData = false;
    if (!stock.history || stock.history.length === 0) {
      // No daily history — fabricating CPR from live quote alone is not tradable.
      console.warn(`[ScannerService] Degenerate CPR for ${stock.symbol} (empty history).`);
      degenerateData = true;
    } else if (stock.history.length > 0) {
      const lastCandle = stock.history[stock.history.length - 1];
      isLastToday = lastCandle.date === todayStr;
      
      isTodayCandleFinal = asOfDate 
        ? isLastToday 
        : (isLastToday && isTodayCandleClosed());
      
      if (!isTradingSession && !isLastToday) {
        // Weekend/holiday: last candle is the prior session. Do not fabricate a
        // live "today" bar from stale OHLC — use prior session as todayCandle
        // (next-session CPR) and the day before as yesterdayCandle (session CPR).
        todayCandle = lastCandle;
        yesterdayCandle = stock.history.length >= 2
          ? stock.history[stock.history.length - 2]
          : lastCandle;
        if (stock.history.length < 2) degenerateData = true;
      } else {
        todayCandle = isTodayCandleFinal ? lastCandle : {
          high: stock.high,
          low: stock.low,
          close: stock.ltp
        };
        
        if (stock.history.length < 2) {
          console.warn(`[ScannerService] Degenerate CPR for ${stock.symbol} (history length: ${stock.history.length}). Computed against itself.`);
          degenerateData = true;
        }
        
        yesterdayCandle = isLastToday 
          ? (stock.history.length >= 2 ? stock.history[stock.history.length - 2] : lastCandle)
          : lastCandle;
      }
    }

    const completedHistory = asOfDate
      ? getCompletedHistoryBefore(stock.history || [], asOfDate)
      : getCompletedHistory(stock.history || []);
    const atrRefClose = completedHistory.length
      ? completedHistory[completedHistory.length - 1].close
      : stock.close;
    const atrPct = getAtrPct(completedHistory, atrRefClose);

    // 1. Calculate Today's CPR using yesterday's OHLC
    const cprToday = calculateCPR({
      high: yesterdayCandle.high,
      low: yesterdayCandle.low,
      close: yesterdayCandle.close,
    }, atrPct);

    const tc = cprToday.tc;
    const bc = cprToday.bc;
    const ltp = stock.ltp;

    // 2. Fetch Advanced Signals
    const signalData = SignalService.getSignals(stock, asOfDate);
    const { signals, rawVolumeRatio, volumeRatio: signalVolumeRatio } = signalData;

    // ── Cross-Age / Setup Freshness Tracking ─────────────────────────────────
    // Records the FIRST TIME the stock entered this directional state today.
    // crossAgeMinutes = minutes since the setup first became valid.
    // This lets us reward early entries (FRESH) and penalise stale ones (STALE).
    let crossAgeMinutes: number | undefined;
    let setupFreshness: 'FRESH' | 'MATURE' | 'STALE' | undefined;

    // Only track during a live trading session with real history (skip backtests /
    // asOfDate runs and degenerate quote-only rows — freshness must not inflate score).
    if (!asOfDate && !degenerateData) {
      const ltpBias = ltp > tc ? 'BULLISH' : ltp < bc ? 'BEARISH' : null;
      if (ltpBias) {
        const stateEntry = await BullishStateService.recordState(stock.symbol, ltpBias);
        crossAgeMinutes = BullishStateService.ageMinutes(stateEntry);
        setupFreshness = BullishStateService.freshness(crossAgeMinutes);
        // Push freshness as a signal tag so scoring & UI can consume it
        if (setupFreshness === 'FRESH')  signals.push('FRESH_SETUP');
        else if (setupFreshness === 'MATURE') signals.push('MATURE_SETUP');
        else if (setupFreshness === 'STALE')  signals.push('STALE_SETUP');
      } else {
        // Price is inside the CPR band — clear any stored directional state
        await BullishStateService.clearState(stock.symbol);
      }
    } else if (degenerateData) {
      signals.push('DEGENERATE_DATA');
    }

    // Time/session breakout path after setup age is known (15m already applied in SignalService).
    // asOfDate (historical): grant reclaim-hold minutes so same-day structure can confirm;
    // gap continuation still needs the longer HOLD_MINUTES (not granted here).
    if (!degenerateData) {
      const volumeRatio = signalVolumeRatio;
      const holdForBreakout = asOfDate
        ? BREAKOUT_CONFIRM.RECLAIM_HOLD_MINUTES
        : (crossAgeMinutes ?? 0);
      applyBreakoutSignals(signals, volumeRatio, ltp, tc, bc, {
        open: stock.open,
        high: stock.high,
        low: stock.low,
        candle15m: stock.candle15m,
        holdMinutes: holdForBreakout,
        allowSessionReclaim: true,
      });

      // Pace shadow (observability only): compare against the FINAL live signals and simulate
      // the same two passes, so a breakout the hold/reclaim path adds anyway is not counted as
      // "gained" and one pace would add via that path is not missed. Never alters signals.
      if (signalData.paceShadow) {
        const payload = buildPaceShadowPayload(
          signalData.paceShadow,
          signals,
          { holdMinutes: holdForBreakout, allowSessionReclaim: true },
          paceShadowThrottle
        );
        if (payload) console.info('[PaceShadow] ' + JSON.stringify(payload));
      }
    }

    // 3. Trade Setup V3 — Entry, SL, Target, RR (bias/entry/sl/target/rr)
    // Step 3: Dual entry anchoring — CPR pullback (tc/bc) or ORB breakout (OR high/low).
    // INTENTIONALLY uses cprToday.* for entry/sl/target/rr — not cprTomorrow.*.
    // Do NOT revert to cprTomorrow.* without explicit owner approval —
    // see docs/decisions/cpr-entry-basis-2026-08-10.md (PR #98 / 9395ef5).
    const openingRange = getOpeningRange(
      stock.openingCandle15m ?? null,
      new Date(),
      asOfDate
    );
    const {
      entry,
      sl,
      target,
      rr,
      target2,
      rr2,
      bias,
      isLongRange,
      setupType,
      openingRange: computedOpeningRange,
    } = ScannerService.computeTradeSetup({
      ltp,
      cprToday,
      dayHigh: stock.high,
      dayLow: stock.low,
      openingRange,
      volumeRatio: signalVolumeRatio,
      rawVolumeRatio,
      orbWindowOpen: isOrbWindowOpen(new Date(), asOfDate),
      ...(isOrbRvolLive() && signalData.orRvol !== null && openingRange
        ? {
            orbDirectionOverride: isOrbBreakoutRvol(ltp, openingRange.orHigh, openingRange.orLow, signalData.orRvol),
          }
        : {}),
    });

    // Intraday setup shadow (observability only): ORB with the opening-range volume gate and
    // gap-and-go, logged once per symbol + day + setup + direction with the levels needed to score
    // them later (scripts/analysis/intraday-setup-shadow-outcomes.ts). Never alters signals/alerts.
    if (!asOfDate && !degenerateData && openingRange) {
      const ist = getISTTime();
      if (ist.isTradingDay && ist.totalMinutes >= 570 && ist.totalMinutes <= 930) {
        const orRvol = signalData.orRvol;
        const prevClose = yesterdayCandle.close;
        const candidates: Array<{ setup: 'ORB_RVOL' | 'GAP_GO'; direction: 'LONG' | 'SHORT'; gapPct?: number }> = [];
        const orbDir = isOrbBreakoutRvol(ltp, openingRange.orHigh, openingRange.orLow, orRvol);
        if (orbDir) candidates.push({ setup: 'ORB_RVOL', direction: orbDir });
        const gap = detectGapAndGo({
          prevClose,
          sessionOpen: stock.open,
          ltp,
          orHigh: openingRange.orHigh,
          orLow: openingRange.orLow,
          vwap: stock.vwap,
          orRvol,
        });
        if (gap) candidates.push({ setup: 'GAP_GO', direction: gap.direction, gapPct: gap.gapPct });
        for (const c of candidates) {
          if (!intradaySetupShadowThrottle(`${stock.symbol}:${c.setup}:${c.direction}`, ist.dateString, ist.totalMinutes)) continue;
          console.info(
            '[IntradaySetupShadow] ' +
              JSON.stringify({
                schema: 1,
                setup: c.setup,
                direction: c.direction,
                symbol: stock.symbol,
                date: ist.dateString,
                minuteOfDay: ist.totalMinutes,
                windowOpen: isOrbWindowOpen(new Date()),
                ltp,
                orHigh: openingRange.orHigh,
                orLow: openingRange.orLow,
                orVolume: stock.openingCandle15m?.volume ?? null,
                orBaseline: stock.orVolumeBaseline ?? null,
                orBaselineSessions: stock.orVolumeBaselineSessions ?? null,
                orRvol: orRvol !== null ? Number(orRvol.toFixed(3)) : null,
                gapPct: c.gapPct !== undefined ? Number(c.gapPct.toFixed(3)) : null,
                prevClose,
                sessionOpen: stock.open,
                vwap: stock.vwap ?? null,
                tc,
                bc,
                rawVolumeRatio: Number(rawVolumeRatio.toFixed(4)),
                liveOrb: signals.includes('ORB_LONG') || signals.includes('ORB_SHORT'),
                liveBreakout: signals.includes('BREAKOUT') || signals.includes('BREAKDOWN'),
                setupFreshness: setupFreshness ?? null,
                orbRvolLive: isOrbRvolLive(),
              })
          );
        }
      }
    }

    const computedEntry = Number(entry.toFixed(2));
    const computedSl = Number(sl.toFixed(2));
    const computedTarget = Number(target.toFixed(2));
    const computedTarget2 = target2 !== null ? Number(target2.toFixed(2)) : null;

    // 4. Calculate Quant Score & Classification (uses cprToday values and computed geometry)
    const tempResult: Omit<ScannerSignalResult, 'score' | 'confidence'> = {
      ...stock,
      pivot: cprToday.pivot,
      bc,
      tc,
      r1: cprToday.r1,
      r2: cprToday.r2,
      r3: cprToday.r3,
      r4: cprToday.r4,
      s1: cprToday.s1,
      s2: cprToday.s2,
      s3: cprToday.s3,
      s4: cprToday.s4,
      width: cprToday.width,
      classification: cprToday.classification,
      signals,
      rawVolumeRatio,
      volumeRatio: signalVolumeRatio,
      orHigh: computedOpeningRange?.orHigh ?? null,
      orLow: computedOpeningRange?.orLow ?? null,
      orMidpoint: computedOpeningRange?.orMidpoint ?? null,
      orRange: computedOpeningRange?.orRange ?? null,
      setupType,
      entry: computedEntry,
      sl: computedSl,
      target: computedTarget,
      rr,
      target2: computedTarget2,
      rr2,
    };
    const score = RankingService.calculateScore(tempResult);

    // Advanced CPR Analytics
    const cprCompression = await CprCompressionService.getStats(stock);
    const distPivot = safeRatio(ltp - cprToday.pivot, cprToday.pivot, 0) * 100;

    // 5. Confidence Score Calculation
    let confidence = this.calculateConfidence(tempResult);

    let vpaBreakdown: import('@/services/vpa').VpaConfirmationResult | undefined;
    if (isVpaEnabled()) {
      // Align VPA with Trade Setup V3 geometry (incl. RANGE short mean-revert).
      const vpaDirection: VpaDirection =
        bias === 'BEARISH' || (bias === 'RANGE' && !isLongRange) || signals.includes('BEARISH')
          ? 'SHORT'
          : 'LONG';
      const vpaInputs = buildVpaInputs(
        vpaDirection,
        {
          open: stock.open,
          high: todayCandle.high,
          low: todayCandle.low,
          close: ltp,
          volume: stock.volume,
          avgVolume: stock.avgVolume,
        },
        { bc: cprToday.bc, tc: cprToday.tc }
      );
      if (vpaInputs) {
        vpaBreakdown = VpaConfirmationService.analyze(vpaInputs);
        if (isVpaLiveConfidenceEnabled()) {
          confidence = VpaConfirmationService.applyConfidenceDelta(confidence, vpaBreakdown);
        }
      }
    }

    return {
      ...tempResult,
      score,
      confidence,
      entry: computedEntry,
      sl: computedSl,
      target: computedTarget,
      rr,
      target2: computedTarget2,
      rr2,
      tomorrowCPRProvisional: isTradingSession && !isTodayCandleFinal,
      degenerateData,
      distPivot: Number(distPivot.toFixed(2)),
      cprCompression,
      ...(crossAgeMinutes !== undefined && { crossAgeMinutes }),
      ...(setupFreshness !== undefined && { setupFreshness }),
      ...(vpaBreakdown ? { vpaBreakdown } : {}),
      eventRiskScore: eventRisk ? eventRisk.severity : 0,
      eventRiskReason: eventRisk ? eventRisk.reason : null,
    };
  }

  private static calculateConfidence(result: Omit<ScannerSignalResult, 'score' | 'confidence'>): number {
    const { signals, volumeRatio, width } = result;
    // volumeRatio is pace-normalised (rawVolumeRatio / expectedVolumeFraction) from SignalService.

    let confidence = 50; // base

    // 1. Liquidity / Volume Ratio (Max 20)
    if (volumeRatio >= VOLUME_THRESHOLDS.BREAKOUT_RATIO) {
      confidence += 20;
    } else if (volumeRatio >= VOLUME_THRESHOLDS.STRONG_RATIO) {
      confidence += 10;
    } else if (volumeRatio >= 1.0) {
      confidence += 6;
    }

    // 2. CPR Width / Volatility (Max 20)
    if (width <= 0.1) {
      confidence += 20;
    } else if (width <= 0.25) {
      confidence += 12;
    } else if (width <= 0.5) {
      confidence += 8;
    } else if (width <= 1.0) {
      confidence += 4;
    } else {
      confidence += 0;
    }

    // 3. Signal Quality Synergy (Max 20)
    // Accept HP_ (current) and legacy KGS_ (pre-rename journal/history rows).
    let synergy = 0;
    if (
      signals.includes('HP_INSIDE_CPR') || signals.includes('KGS_INSIDE_CPR') ||
      signals.includes('HP_RTP') || signals.includes('KGS_RTP')
    ) synergy += 10;
    if (signals.includes('VIRGIN')) synergy += 5;
    if (signals.includes('NARROW') && (signals.includes('BREAKOUT') || signals.includes('BREAKDOWN'))) synergy += 5;
    confidence += Math.min(20, synergy);

    // 4. Conflict Penalties
    let penalties = 0;
    if (
      (signals.includes('HP_ASC_CPR') || signals.includes('KGS_ASC_CPR')) &&
      signals.includes('BEARISH')
    ) penalties += 15;
    if (
      (signals.includes('HP_DESC_CPR') || signals.includes('KGS_DESC_CPR')) &&
      signals.includes('BULLISH')
    ) penalties += 15;
    if (signals.includes('HP_OUTSIDE_CPR') || signals.includes('KGS_OUTSIDE_CPR')) {
      penalties += 15;
    }

    confidence -= penalties;

    return Math.max(10, Math.min(confidence, 98));
  }
}

