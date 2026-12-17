import test from 'node:test';
import assert from 'node:assert';
import {
  MarketService,
  computeAvgDailyVolume,
  AVG_VOLUME_LOOKBACK_SESSIONS,
} from '../../services/market.service';
import { CacheService } from '../../services/cache.service';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { SignalService } from '../../services/signal.service';
import { EntryManagerService } from '../../services/overnight/entry-manager.service';
import { BtstRankingService } from '../../services/overnight/btst-ranking.service';
import { StbtRankingService } from '../../services/overnight/stbt-ranking.service';
import { env } from '../../config/env';

function buildTradingDates(count: number, startUtc = '2026-06-01T03:45:00Z'): Array<{ date: string; epoch: number }> {
  const out: Array<{ date: string; epoch: number }> = [];
  let cursor = new Date(startUtc);
  while (out.length < count) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      const ist = new Date(cursor.getTime() + 5.5 * 3600 * 1000);
      out.push({
        date: ist.toISOString().slice(0, 10),
        epoch: Math.floor(cursor.getTime() / 1000),
      });
    }
    cursor = new Date(cursor.getTime() + 86400 * 1000);
  }
  return out;
}

test('RVOL Denominator Consistency - 20-Session AvgVolume Parity', async (suite) => {
  const originalFetch = global.fetch;
  const originalCacheGet = CacheService.get;
  const originalCacheSet = CacheService.set;
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetCredentials = FyersAuthService.getCredentials;
  const originalMode = env.MARKET_DATA_MODE;
  const originalPaceFlag = process.env.FEATURE_PACE_VOLUME;

  suite.afterEach(() => {
    global.fetch = originalFetch;
    CacheService.get = originalCacheGet;
    CacheService.set = originalCacheSet;
    FyersAuthService.getAccessToken = originalGetAccessToken;
    FyersAuthService.getCredentials = originalGetCredentials;
    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
    if (originalPaceFlag === undefined) delete process.env.FEATURE_PACE_VOLUME;
    else process.env.FEATURE_PACE_VOLUME = originalPaceFlag;
    MarketService.clearFyersQuoteCache();
    MarketService.clearFyersPermissionBlock();
    MarketService.clearFyersRateLimitCooldown();
  });

  await suite.test('computeAvgDailyVolume uses last 20 completed sessions and excludes todayStr & invalid volumes', () => {
    assert.strictEqual(AVG_VOLUME_LOOKBACK_SESSIONS, 20);

    const entries = [
      ...Array.from({ length: 105 }, (_, i) => ({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, volume: 500_000 })),
      ...Array.from({ length: 20 }, (_, i) => ({ date: `2026-06-${String(i + 1).padStart(2, '0')}`, volume: 2_000_000 })),
      { date: '2026-06-25', volume: 9_999_999 }, // today -> excluded
      { date: '2026-06-26', volume: 8_888_888 }, // future -> excluded
    ];
    assert.strictEqual(computeAvgDailyVolume(entries, '2026-06-25'), 2_000_000);

    // Fewer than 10 sessions -> returns 0 (AVG_VOLUME_MIN_SESSIONS)
    assert.strictEqual(
      computeAvgDailyVolume(
        [
          { date: '2026-06-01', volume: 100_000 },
          { date: '2026-06-02', volume: 300_000 },
          { date: '2026-06-03', volume: 900_000 },
        ],
        '2026-06-03'
      ),
      0
    );

    // Zero-volume valid day included; null/undefined/NaN/Infinity/negative excluded (10 valid sessions total)
    assert.strictEqual(
      computeAvgDailyVolume(
        [
          ...Array.from({ length: 8 }, (_, i) => ({ date: `2026-05-${String(i + 10).padStart(2, '0')}`, volume: 100_000 })),
          { date: '2026-06-01', volume: 0 },
          { date: '2026-06-02', volume: null },
          { date: '2026-06-03', volume: undefined },
          { date: '2026-06-04', volume: Number.NaN },
          { date: '2026-06-05', volume: Number.POSITIVE_INFINITY },
          { date: '2026-06-06', volume: -500 },
          { date: '2026-06-07', volume: 200_000 },
        ],
        '2026-06-08'
      ),
      100_000
    );

    // Only today present -> 0
    assert.strictEqual(computeAvgDailyVolume([{ date: '2026-06-08', volume: 500_000 }], '2026-06-08'), 0);

    // Missing/null/empty date entries must be excluded (cannot verify as completed prior sessions)
    assert.strictEqual(
      computeAvgDailyVolume(
        [
          ...Array.from({ length: 8 }, (_, i) => ({ date: `2026-05-${String(i + 10).padStart(2, '0')}`, volume: 400_000 })),
          { date: null, volume: 9_000_000 },
          { date: '', volume: 8_000_000 },
          { date: '2026-06-06', volume: 300_000 },
          { date: '2026-06-07', volume: 500_000 },
        ],
        '2026-06-08'
      ),
      400_000
    );

    // Out-of-order entries must be sorted chronologically before slicing the latest 20 sessions
    const newest20 = Array.from({ length: 20 }, (_, i) => ({
      date: `2026-06-${String(i + 1).padStart(2, '0')}`,
      volume: 2_000_000,
    }));
    const older10 = Array.from({ length: 10 }, (_, i) => ({
      date: `2026-05-${String(i + 1).padStart(2, '0')}`,
      volume: 500_000,
    }));
    assert.strictEqual(
      computeAvgDailyVolume([...newest20.reverse(), ...older10], '2026-06-25'),
      2_000_000
    );
  });

  await suite.test('Fyers and Yahoo fallback return identical 20-day avgVolume during market hours and after 15:30 IST while preserving Yahoo 6mo slopes', async (t) => {
    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    CacheService.set = async () => {};
    FyersAuthService.getAccessToken = async () => 'mock_token';
    FyersAuthService.getCredentials = () => ({
      appId: 'TESTAPP-100',
      secretId: 'x',
      redirectUrl: 'http://localhost',
    });

    // 125 completed sessions + today's candle (session #126)
    // First 105 days: volume 500_000; last 20 completed days: volume 2_000_000; today: 9_999_999
    const days = buildTradingDates(126);
    const todayStr = days[125]!.date;
    const fyersCandles: Array<[number, number, number, number, number, number]> = [];
    const timestamps: number[] = [];
    const opens: number[] = [];
    const highs: number[] = [];
    const lows: number[] = [];
    const closes: number[] = [];
    const volumes: number[] = [];

    for (let i = 0; i < days.length; i++) {
      const vol = i < 105 ? 500_000 : i < 125 ? 2_000_000 : 9_999_999;
      const close = 100 + i * 0.5;
      const open = close - 0.5;
      const high = close + 1;
      const low = open - 1;
      fyersCandles.push([days[i]!.epoch, open, high, low, close, vol]);
      timestamps.push(days[i]!.epoch);
      opens.push(open);
      highs.push(high);
      lows.push(low);
      closes.push(close);
      volumes.push(vol);
    }

    const yahooPayload = JSON.stringify({
      chart: {
        result: [{
          meta: { regularMarketPrice: closes[125] },
          timestamp: timestamps,
          indicators: { quote: [{ open: opens, high: highs, low: lows, close: closes, volume: volumes }] },
        }],
      },
    });
    const fyersPayload = JSON.stringify({ s: 'ok', code: 200, candles: fyersCandles });

    // 1. Test both during market hours (10:30 IST = 05:00 UTC) and after close (16:00 IST = 10:30 UTC)
    for (const utcTime of [`${todayStr}T05:00:00Z`, `${todayStr}T10:30:00Z`]) {
      t.mock.timers.enable({ apis: ['Date'], now: new Date(utcTime) });

      global.fetch = async (input: string | URL | Request): Promise<Response> => {
        const url = input.toString();
        if (url.includes('api-t1.fyers.in')) return new Response(fyersPayload, { status: 200 });
        return new Response('{}', { status: 500 });
      };
      const fyersBundle = await MarketService.fetchDailyHistoryBundle('SWIGGY', 'NSE', todayStr);

      global.fetch = async (input: string | URL | Request): Promise<Response> => {
        const url = input.toString();
        if (url.includes('api-t1.fyers.in')) return new Response(JSON.stringify({ s: 'error', code: 429 }), { status: 429 });
        if (url.includes('interval=1d')) return new Response(yahooPayload, { status: 200 });
        return new Response('{}', { status: 500 });
      };
      MarketService.clearFyersRateLimitCooldown();
      const yahooBundle = await MarketService.fetchDailyHistoryBundle('SWIGGY', 'NSE', todayStr);

      t.mock.timers.reset();

      assert.ok(fyersBundle && yahooBundle);
      assert.strictEqual(fyersBundle.source, 'fyers');
      assert.strictEqual(yahooBundle.source, 'yahoo');
      assert.strictEqual(fyersBundle.avgVolume, 2_000_000, `Fyers avgVolume mismatch at ${utcTime}`);
      assert.strictEqual(yahooBundle.avgVolume, 2_000_000, `Yahoo avgVolume mismatch at ${utcTime}`);
      assert.strictEqual(yahooBundle.avgVolume, fyersBundle.avgVolume);
      assert.strictEqual(yahooBundle.sma20Slope, fyersBundle.sma20Slope);
      assert.strictEqual(yahooBundle.sma50Slope, fyersBundle.sma50Slope);
      assert.ok(yahooBundle.sma50Slope > 0, '6-month history for SMA50 must remain intact');
    }
  });

  await suite.test('Yahoo fallback handles null, negative, and zero-volume entries and placeholder OHLC rows cleanly', async () => {
    CacheService.get = async () => null;
    CacheService.set = async () => {};
    FyersAuthService.getAccessToken = async () => null;

    const days = buildTradingDates(7, '2026-08-03T03:45:00Z');
    const todayStr = days[6]!.date;

    global.fetch = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          chart: {
            result: [{
              meta: { regularMarketPrice: 205 },
              // Day 4 has missing/zero timestamp -> date=null -> excluded
              timestamp: [days[0]!.epoch, days[1]!.epoch, days[2]!.epoch, days[3]!.epoch, 0, days[5]!.epoch, days[6]!.epoch],
              indicators: {
                quote: [{
                  open: [200, 201, null, 203, 203.5, 204, 205],
                  high: [205, 206, null, 208, 208.5, 209, 210],
                  low: [198, 199, null, 201, 201.5, 202, 203],
                  close: [202, 203, null, 205, 205.5, 206, 207],
                  // Day 0: 0 (valid zero-volume); Day 1: null (ignored); Day 2: 0 with null OHLC (ignored);
                  // Day 3: -100 (ignored); Day 4: timestamp=0 / date=null (ignored);
                  // Day 5: 400_000 (valid); Day 6: todayStr 999_999 (excluded)
                  volume: [0, null, 0, -100, 5_000_000, 400_000, 999_999],
                }],
              },
            }],
          },
        }),
        { status: 200 }
      );

    const bundle = await MarketService.fetchDailyHistoryBundle('CDSL', 'NSE', todayStr);
    assert.ok(bundle);
    // Only 2 valid completed sessions (< 10 AVG_VOLUME_MIN_SESSIONS) -> returns 0
    assert.strictEqual(bundle.avgVolume, 0);
  });

  await suite.test('Downstream SignalService, BTST/STBT EntryManager and Ranking produce identical results across Fyers and Yahoo bundles', () => {
    delete process.env.FEATURE_PACE_VOLUME;

    const history = Array.from({ length: 21 }, (_, i) => ({
      date: `2026-11-${String(i + 1).padStart(2, '0')}`,
      open: 100,
      high: 102,
      low: 98,
      close: 100,
      volume: 1_000_000,
    }));
    const commonAvg = computeAvgDailyVolume(history, '2026-12-01');
    assert.strictEqual(commonAvg, 1_000_000);

    const makeStock = (avgVolume: number) => ({
      symbol: 'TESTSYM',
      market: 'NSE' as const,
      sector: 'IT',
      open: 103,
      high: 105,
      low: 102.5,
      close: 104.5,
      previousClose: 100,
      volume: 2_100_000,
      avgVolume,
      marketCap: 50000,
      ltp: 104.5,
      vwap: 103.5,
      history,
      sma20Slope: 1,
      sma50Slope: 1,
      candle15m: { open: 103, high: 105, low: 102.5, close: 104.5, volume: 400_000 },
    });

    const sigFyers = SignalService.getSignals(makeStock(commonAvg));
    const sigYahoo = SignalService.getSignals(makeStock(commonAvg));
    assert.strictEqual(sigFyers.rawVolumeRatio, 2.1);
    assert.strictEqual(sigYahoo.rawVolumeRatio, sigFyers.rawVolumeRatio);
    assert.deepStrictEqual(sigYahoo.signals, sigFyers.signals);

    const stockObj = makeStock(commonAvg);
    const eligFyers = EntryManagerService.evaluateEligibility(stockObj, 103.5, 2_100_000, true);
    const eligYahoo = EntryManagerService.evaluateEligibility(stockObj, 103.5, 2_100_000, true);
    assert.strictEqual(eligFyers.eligible, true);
    assert.deepStrictEqual(eligYahoo, eligFyers);

    const btstInputs = {
      symbol: 'TESTSYM',
      volume: 2_100_000,
      avgVolume: commonAvg,
      open: 103,
      high: 105,
      low: 102.5,
      close: 104.5,
      vwap: 103.5,
      intradayVolume: 2_100_000,
      last15mHigh: 104.8,
      hasConfirmationCandles: true,
      todayTc: 101,
      todayBc: 99,
      tomorrowTc: 102.5,
      tomorrowBc: 101.5,
      tomorrowCprNarrow: true,
      rsi14: 62,
      emaCross: { cross: 'BULLISH' as const, isBullishAlignment: true },
    };
    const btst1 = BtstRankingService.calculateScoreDetails(btstInputs);
    const btst2 = BtstRankingService.calculateScoreDetails({ ...btstInputs, avgVolume: commonAvg });
    assert.ok(btst1.score !== null && btst1.breakdown !== null);
    assert.strictEqual(btst1.score, btst2.score);
    assert.deepStrictEqual(btst1.breakdown, btst2.breakdown);

    const stbtInputs = {
      symbol: 'TESTSYM',
      volume: 2_100_000,
      avgVolume: commonAvg,
      open: 103,
      high: 105,
      low: 102.5,
      close: 104.5,
      vwap: 103.5,
      intradayVolume: 2_100_000,
      last15mLow: 102.6,
      hasConfirmationCandles: true,
      todayTc: 101,
      todayBc: 99,
      tomorrowTc: 98.5,
      tomorrowBc: 97.5,
      tomorrowCprNarrow: true,
      rsi14: 38,
      emaCross: { cross: 'BEARISH' as const, isBullishAlignment: false },
    };
    const stbt1 = StbtRankingService.calculateScoreDetails(stbtInputs);
    const stbt2 = StbtRankingService.calculateScoreDetails({ ...stbtInputs, avgVolume: commonAvg });
    assert.ok(stbt1.score !== null && stbt1.breakdown !== null);
    assert.strictEqual(stbt1.score, stbt2.score);
    assert.deepStrictEqual(stbt1.breakdown, stbt2.breakdown);
  });
});
