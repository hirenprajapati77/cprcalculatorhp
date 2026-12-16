import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NiftyHistoryService } from '../../services/overnight/nifty-history.service';
import { HistoricalProvider, OHLC } from '../../services/backtest/historical.provider';
import { FyersAuthService } from '../../services/fyers-auth.service';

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

  it('fetchFromFyers parses Fyers API v3 candles and handles errors', async () => {
    const origFetch = globalThis.fetch;
    const origGetToken = FyersAuthService.getAccessToken;
    const origAppId = process.env.FYERS_APP_ID;

    try {
      process.env.FYERS_APP_ID = 'test-app-id';
      FyersAuthService.getAccessToken = async () => 'test-token';
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            s: 'ok',
            candles: [
              [1731628800, 24000, 24100, 23950, 24050, 12345],
              [1731715200, 24000, 23900, 24100, 24050, 1000], // invalid geometry (high < low)
              [1731801600, 0, 24100, 23950, 24050, 1000], // invalid non-positive open
            ],
          }),
          { status: 200 }
        )) as typeof fetch;

      const candles = await NiftyHistoryService.fetchFromFyers('2026-11-01', '2026-12-15');
      assert.equal(candles.length, 1);
      assert.equal(candles[0].close, 24050);
      assert.equal(candles[0].volume, 12345);

      globalThis.fetch = (async () => new Response('rate limited', { status: 429 })) as typeof fetch;
      await assert.rejects(
        () => NiftyHistoryService.fetchFromFyers('2026-11-01', '2026-12-15'),
        /Fyers API HTTP 429/
      );
    } finally {
      globalThis.fetch = origFetch;
      FyersAuthService.getAccessToken = origGetToken;
      if (origAppId === undefined) delete process.env.FYERS_APP_ID;
      else process.env.FYERS_APP_ID = origAppId;
    }
  });

  it('does not cache when Yahoo throws and retries on next call', async () => {
    let calls = 0;
    HistoricalProvider.getHistory = async () => {
      calls++;
      if (calls === 1) throw new Error('Yahoo transient 503');
      return makeCandles(25);
    };

    const start = new Date('2026-11-01T00:00:00Z');
    const end = new Date('2026-12-15T00:00:00Z');

    const first = await NiftyHistoryService.getNiftyHistory(start, end);
    assert.equal(first.length, 0);
    assert.equal(calls, 1);

    const second = await NiftyHistoryService.getNiftyHistory(start, end);
    assert.equal(second.length, 25);
    assert.equal(calls, 2);

    const third = await NiftyHistoryService.getNiftyHistory(start, end);
    assert.equal(third.length, 25);
    assert.equal(calls, 2);
  });
});
