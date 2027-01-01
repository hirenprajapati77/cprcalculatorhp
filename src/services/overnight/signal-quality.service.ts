import { MarketRegime } from './regime.service';
import { EventRiskResult } from './event.service';
import { MarketStockData } from '../market.service';

export interface SignalQualityMetrics {
  historyQuality: number;
  liquidityQuality: number;
  eventRisk: number;
  regimeFit: number;
  conflictConfidence: number;
  qualityModelVersion: number;
  qualityBucket: 'TRADEABLE' | 'WATCHLIST' | 'LOW_QUALITY';
  eventRiskReason: string | null;
  relativeStrength: number;
  /**
   * Explainable classification: every rule that pushed the signal below TRADEABLE, in evaluation
   * order. Empty for TRADEABLE. Additive — does not change classification.
   */
  reasons: string[];
}

export class SignalQualityService {
  private static readonly QUALITY_MODEL_VERSION = 1;

  /**
   * Evaluates the quality of an overnight signal and categorizes it into a tradability bucket.
   */
  static evaluateSignal(
    stock: MarketStockData,
    direction: 'LONG' | 'SHORT',
    longScore: number,
    shortScore: number,
    regime: MarketRegime,
    historyLength: number,
    stockEvent: EventRiskResult,
    macroEvent: EventRiskResult,
    relativeStrength: number = 0
  ): SignalQualityMetrics {
    // 1. History Quality (0-100)
    // 15 candles = 0, 200 candles = 100
    let historyQuality = 0;
    if (historyLength >= 15) {
      historyQuality = Math.min(100, Math.round(((historyLength - 15) / 185) * 100));
    }

    // 2. Liquidity Quality (0-100)
    // Based on avgVolume and Turnover (avgVolume * ltp)
    const avgVolume = stock.avgVolume || 0;
    const ltp = stock.ltp || stock.close || 0;
    const turnover = avgVolume * ltp;

    // Tiers by traded VALUE, with the 100,000-share floor of the entry eligibility gate.
    // Owner decision 2026-12-27 (docs/decisions/liquidity-tier-and-alert-parity-2026-12-27.md): the old
    // Tier 1 also required 500,000 shares/day, which held back very liquid high-priced F&O names
    // (e.g. POWERINDIA ~Rs628 cr/day, BAJAJ-AUTO, DIXON) — 30 of 211 F&O stocks on 2026-12-04
    // (scripts/analysis/liquidity-tier-moves.ts).
    let liquidityQuality = 0;
    if (avgVolume < 100000) {
      liquidityQuality = 0; // Illiquid (also blocked by the entry eligibility gate)
    } else if (turnover >= 150000000) {
      liquidityQuality = 100; // Tier 1: >= Rs15 cr/day
    } else if (turnover >= 50000000) {
      liquidityQuality = 70; // Tier 2: >= Rs5 cr/day
    } else {
      liquidityQuality = 40; // Tier 3
    }

    // 3. Conflict Confidence
    const conflictConfidence = Math.abs(longScore - shortScore);

    // 4. Regime Fit (0-100)
    let regimeFit = 50; // Neutral default
    if (direction === 'LONG' && regime.trend === 'BULL') regimeFit = 100;
    if (direction === 'SHORT' && regime.trend === 'BEAR') regimeFit = 100;
    if (direction === 'LONG' && regime.trend === 'BEAR') regimeFit = 0;
    if (direction === 'SHORT' && regime.trend === 'BULL') regimeFit = 0;

    // 5. Event Risk
    const maxSeverityEvent = stockEvent.severity >= macroEvent.severity ? stockEvent : macroEvent;
    const eventRisk = maxSeverityEvent.severity;
    const eventRiskReason = maxSeverityEvent.reason;

    // 6. Quality Bucket Classification
    let qualityBucket: 'TRADEABLE' | 'WATCHLIST' | 'LOW_QUALITY' = 'TRADEABLE';

    const lowQualityReasons: string[] = [];
    if (historyLength < 15) lowQualityReasons.push(`INSUFFICIENT_HISTORY(${historyLength}<15)`);
    if (liquidityQuality < 50) lowQualityReasons.push(`ILLIQUID(liquidityQuality=${liquidityQuality})`);
    if (eventRisk >= 80) lowQualityReasons.push(`EVENT_RISK(${eventRisk}${eventRiskReason ? `:${eventRiskReason}` : ''})`);
    // Stricter than the absolute 10-point cutoff
    if (conflictConfidence < 15) lowQualityReasons.push(`DIRECTION_CONFLICT(|long-short|=${conflictConfidence}<15)`);
    if (stock.rangeProvenance === 'STALE_PREV_DAY') lowQualityReasons.push('STALE_RANGE_PROVENANCE');

    const watchlistReasons: string[] = [];
    if (regimeFit < 50) watchlistReasons.push(`REGIME_MISMATCH(${direction} vs ${regime.trend})`);
    if (liquidityQuality < 80) watchlistReasons.push(`LIQUIDITY_TIER(liquidityQuality=${liquidityQuality})`);
    // UNKNOWN is fetch failure only — empty calendar is HIGH/severity 0 (see EventCalendarService).
    if (maxSeverityEvent.confidence === 'UNKNOWN') watchlistReasons.push('EVENT_CALENDAR_UNAVAILABLE');
    if (stock.dataProvenance?.mixedProviders) watchlistReasons.push('MIXED_DATA_PROVIDERS');
    if (stock.dataProvenance?.fallbackActive) watchlistReasons.push('FALLBACK_DATA_PROVIDER');
    if (stock.isSyntheticAtr) watchlistReasons.push('SYNTHETIC_ATR');
    // STBT is watchlist-only (owner decision 2026-12-07): negative after costs in every walk-forward period
    // (2016-2026, also with the production regime rule) and 34% win / -3.7% net in the live journal.
    // Set STBT_TRADEABLE=true to restore. See docs/decisions/signal-quality-2026-12-07.md.
    if (direction === 'SHORT' && process.env.STBT_TRADEABLE !== 'true') watchlistReasons.push('STBT_WATCHLIST_ONLY');

    let reasons: string[] = [];
    if (lowQualityReasons.length > 0) {
      qualityBucket = 'LOW_QUALITY';
      reasons = lowQualityReasons;
    } else if (watchlistReasons.length > 0) {
      qualityBucket = 'WATCHLIST';
      reasons = watchlistReasons;
    }

    return {
      historyQuality,
      liquidityQuality,
      eventRisk,
      regimeFit,
      conflictConfidence,
      qualityModelVersion: this.QUALITY_MODEL_VERSION,
      qualityBucket,
      eventRiskReason,
      relativeStrength,
      reasons,
    };
  }
}
