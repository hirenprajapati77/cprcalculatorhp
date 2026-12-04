import test from 'node:test';
import assert from 'node:assert/strict';
import { isStaleSessionQuote } from '../../services/fyers-quotes-batch';
import { SignalQualityService } from '../../services/overnight/signal-quality.service';
import type { MarketStockData } from '../../services/market.service';
import type { MarketRegime } from '../../services/overnight/regime.service';
import type { EventRiskResult } from '../../services/overnight/event.service';

test('isStaleSessionQuote treats [09:15, 15:30) as in-session (15:29 stale, 15:30/15:31 not stale)', () => {
  const quote = { tradeDate: '2026-12-03' };
  assert.equal(isStaleSessionQuote(quote, { dateString: '2026-12-04', isTradingDay: true, totalMinutes: 15 * 60 + 29 }), true);
  assert.equal(isStaleSessionQuote(quote, { dateString: '2026-12-04', isTradingDay: true, totalMinutes: 15 * 60 + 30 }), false);
  assert.equal(isStaleSessionQuote(quote, { dateString: '2026-12-04', isTradingDay: true, totalMinutes: 15 * 60 + 31 }), false);
});

test('SignalQualityService downgrades TRADEABLE on degraded data provenance or synthetic ATR', () => {
  const baseStock = {
    symbol: 'RELIANCE',
    ltp: 3000,
    close: 3000,
    avgVolume: 1_000_000,
  } as unknown as MarketStockData;

  const regime = { trend: 'BULL' } as unknown as MarketRegime;
  const noEvent: EventRiskResult = { severity: 0, reason: null, confidence: 'HIGH' } as EventRiskResult;

  const clean = SignalQualityService.evaluateSignal(
    {
      ...baseStock,
      rangeProvenance: 'FYERS_QUOTE',
      dataProvenance: {
        quoteProvider: 'fyers',
        historyProvider: 'fyers',
        mixedProviders: false,
        fallbackActive: false,
        assembledAt: '2026-12-04T09:30:00.000Z',
      },
    },
    'LONG',
    85,
    20,
    regime,
    200,
    noEvent,
    noEvent
  );
  assert.equal(clean.qualityBucket, 'TRADEABLE');
  assert.deepEqual(clean.reasons, []);

  const staleRange = SignalQualityService.evaluateSignal(
    { ...baseStock, rangeProvenance: 'STALE_PREV_DAY' },
    'LONG',
    85,
    20,
    regime,
    200,
    noEvent,
    noEvent
  );
  assert.equal(staleRange.qualityBucket, 'LOW_QUALITY');
  assert.ok(staleRange.reasons.includes('STALE_RANGE_PROVENANCE'));

  const mixed = SignalQualityService.evaluateSignal(
    {
      ...baseStock,
      dataProvenance: {
        quoteProvider: 'fyers',
        historyProvider: 'yahoo',
        mixedProviders: true,
        fallbackActive: true,
        assembledAt: '2026-12-04T09:30:00.000Z',
      },
    },
    'LONG',
    85,
    20,
    regime,
    200,
    noEvent,
    noEvent
  );
  assert.equal(mixed.qualityBucket, 'WATCHLIST');
  assert.ok(mixed.reasons.includes('MIXED_DATA_PROVIDERS'));
  assert.ok(mixed.reasons.includes('FALLBACK_DATA_PROVIDER'));

  const syntheticAtr = SignalQualityService.evaluateSignal(
    { ...baseStock, isSyntheticAtr: true } as unknown as MarketStockData,
    'LONG',
    85,
    20,
    regime,
    200,
    noEvent,
    noEvent
  );
  assert.equal(syntheticAtr.qualityBucket, 'WATCHLIST');
  assert.ok(syntheticAtr.reasons.includes('SYNTHETIC_ATR'));
});
