import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateATR, calculateAtrWithMeta } from '../../lib/atr';
import { calculateRSI, calculateRsiWithMeta } from '../../lib/rsi';
import { SignalQualityService } from '../../services/overnight/signal-quality.service';

describe('synthetic / thin-data quality flags', () => {
  it('calculateAtrWithMeta reports synthetic: true when history < 2 bars and matches calculateATR', () => {
    const shortRes = calculateAtrWithMeta([{ high: 105, low: 95, close: 100 }], 100);
    assert.equal(shortRes.synthetic, true);
    assert.equal(shortRes.atr, calculateATR([{ high: 105, low: 95, close: 100 }], 100));

    const validHistory = [
      { high: 102, low: 98, close: 100 },
      { high: 104, low: 99, close: 103 },
    ];
    const validRes = calculateAtrWithMeta(validHistory, 103);
    assert.equal(validRes.synthetic, false);
    assert.equal(validRes.atr, calculateATR(validHistory, 103));
  });

  it('calculateRsiWithMeta reports neutralFallback: true when history < period + 1 and matches calculateRSI', () => {
    const shortHistory = Array.from({ length: 10 }, (_, i) => ({ close: 100 + i }));
    const shortRes = calculateRsiWithMeta(shortHistory, 14);
    assert.equal(shortRes.neutralFallback, true);
    assert.equal(shortRes.rsi, 50);
    assert.equal(shortRes.rsi, calculateRSI(shortHistory, 14));

    const longHistory = Array.from({ length: 20 }, (_, i) => ({ close: 100 + i }));
    const longRes = calculateRsiWithMeta(longHistory, 14);
    assert.equal(longRes.neutralFallback, false);
    assert.equal(longRes.rsi, calculateRSI(longHistory, 14));
  });

  it('SignalQualityService downgrades TRADEABLE to WATCHLIST when any dataQuality flag is true', () => {
    const baseStock = {
      symbol: 'TEST',
      ltp: 1000,
      close: 1000,
      open: 990,
      high: 1010,
      low: 985,
      volume: 1_000_000,
      avgVolume: 600_000,
      cpr: { tc: 995, bc: 990, pivot: 992, width: 0.5, classification: 'NORMAL' as const },
    } as never;

    const regime = { trend: 'BULL' as const, volatility: 'LOW' as const, reliable: true, score: 80, atrPct: 0.8, niftyReturn5d: 1.5 };
    const noEvent = {
      hasEvent: false,
      riskLevel: 'NONE' as const,
      reason: null,
      severity: 'NONE' as const,
      source: 'NONE' as const,
      confidence: 1,
    };

    const clean = SignalQualityService.evaluateSignal(baseStock, 'LONG', 90, 20, regime, 100, noEvent, noEvent, 1.5);
    assert.equal(clean.qualityBucket, 'TRADEABLE');

    const withRsiFallback = SignalQualityService.evaluateSignal(
      { ...(baseStock as object), dataQuality: { neutralRsiFallback: true } } as never,
      'LONG', 90, 20, regime, 100, noEvent, noEvent, 1.5
    );
    assert.equal(withRsiFallback.qualityBucket, 'WATCHLIST');
    assert.ok(withRsiFallback.reasons.includes('NEUTRAL_RSI_FALLBACK'));

    const withThinHistory = SignalQualityService.evaluateSignal(
      { ...(baseStock as object), dataQuality: { thinHistory: true } } as never,
      'LONG', 90, 20, regime, 100, noEvent, noEvent, 1.5
    );
    assert.equal(withThinHistory.qualityBucket, 'WATCHLIST');
    assert.ok(withThinHistory.reasons.includes('THIN_HISTORY'));
  });
});
