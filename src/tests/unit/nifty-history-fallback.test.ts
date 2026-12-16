import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NiftyHistoryService } from '../../services/overnight/nifty-history.service';
import { HistoricalProvider, OHLC } from '../../services/backtest/historical.provider';

function makeCandles(count: number, baseClose = 24000): OHLC[] {
  return Array.from({ length: count }, (_, i) => ({
    date: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
    open: baseClose + i,
    high: baseClose + i + 50,
    low: baseClose + i - 50,
    close: baseClose + i + 10,
    volume: 1000,
  }));
}

describe('NiftyHistoryService Fyers fallback', () => {
  const origGetHistory = HistoricalProvider.getHistory;
  const origFetchFromFyers = NiftyHistoryService.fetchFromFyers;
  const origFlag = process.env.REGIME_FYERS_FALLBACK;

  beforeEach(() => {
    NiftyHistoryService.clearCache();
    delete process.env.REGIME_FYERS_FALLBACK;
  });

  afterEach(() => {
    HistoricalProvider.getHistory = origGetHistory;
    NiftyHistoryService.fetchFromFyers = origFetchFromFyers;
    if (origFlag === undefined) delete process.env.REGIME_FYERS_FALLBACK;
    else process.env.REGIME_FYERS_FALLBACK = origFlag;
    NiftyHistoryService.clearCache();
  });

  it('returns Yahoo history when >= 21 candles without calling Fyers', async () => {
    process.env.REGIME_FYERS_FALLBACK = 'true';
    let fyersCalled = false;
    HistoricalProvider.getHistory = async () => makeCandles(25);
    NiftyHistoryService.fetchFromFyers = async () => {
      fyersCalled = true;
      return makeCandles(25, 25000);
    };

    const res = await NiftyHistoryService.getNiftyHistory(
      new Date('2026-11-01T00:00:00Z'),
      new Date('2026-12-15T00:00:00Z')
    );
    assert.equal(res.length, 25);
    assert.equal(fyersCalled, false);
  });

  it('skips Fyers fallback when REGIME_FYERS_FALLBACK is not true', async () => {
    let fyersCalled = false;
    HistoricalProvider.getHistory = async () => makeCandles(10);
    NiftyHistoryService.fetchFromFyers = async () => {
      fyersCalled = true;
      return makeCandles(25, 25000);
    };

    const res = await NiftyHistoryService.getNiftyHistory(
      new Date('2026-11-01T00:00:00Z'),
      new Date('2026-12-15T00:00:00Z')
    );
    assert.equal(res.length, 10);
    assert.equal(fyersCalled, false);
  });

  it('falls back to Fyers when Yahoo returns < 21 candles and flag is true', async () => {
    process.env.REGIME_FYERS_FALLBACK = 'true';
    let fyersCalled = false;
    HistoricalProvider.getHistory = async () => makeCandles(10);
    NiftyHistoryService.fetchFromFyers = async () => {
      fyersCalled = true;
      return makeCandles(30, 25000);
    };

    const res = await NiftyHistoryService.getNiftyHistory(
      new Date('2026-11-01T00:00:00Z'),
      new Date('2026-12-15T00:00:00Z')
    );
    assert.equal(fyersCalled, true);
    assert.equal(res.length, 30);
    assert.equal(res[0].close, 25010);
  });
});
