import test from 'node:test';
import assert from 'node:assert';
import { MarketService, MarketStockData } from '../../services/market.service';
import { CacheService } from '../../services/cache.service';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { env } from '../../config/env';
import { isNseTradingDay } from '../../lib/market-hours';

test('Market Service - 200 SMA Plumbing', async (t) => {

  await t.test('SMA Calculation Mathematical Correctness (>= 200 guard)', async () => {
    // Generate 200 closes from 1 to 200
    const mockCloses = Array.from({ length: 200 }, (_, i) => i + 1);
    
    // Create a mock fetch that returns these closes for the first symbol and <200 for the second
    const originalFetch = global.fetch;
    global.fetch = async (url: string | URL | globalThis.Request, _init?: RequestInit): Promise<Response> => {
      if (url.toString().includes('TEST1.NS')) {
        return new Response(JSON.stringify({
          chart: { result: [{ indicators: { quote: [{ close: mockCloses }] } }] }
        }));
      }
      if (url.toString().includes('TEST2.NS')) {
        return new Response(JSON.stringify({
          chart: { result: [{ indicators: { quote: [{ close: [1, 2, 3] }] } }] } // < 200
        }));
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    // Override the universe logic briefly to test just our mock symbols
    const originalGetUniverse = MarketService.getUniverse;
    MarketService.getUniverse = () => [
      { symbol: 'TEST1', name: '', sector: '', marketCap: 0, isNifty50: false, isNifty200: false, isFnO: false },
      { symbol: 'TEST2', name: '', sector: '', marketCap: 0, isNifty50: false, isNifty200: false, isFnO: false }
    ];

    const cachedVals: Record<string, number> = {};
    const originalCacheSet = CacheService.set;
    CacheService.set = async (key: string, val: unknown) => {
      cachedVals[key] = val as number;
    };

    try {
      const result = await MarketService.cache200SMA('ALL');
      
      // TEST1 should succeed and equal exactly 100.5
      assert.strictEqual(cachedVals['sma200:TEST1'], 100.5);
      
      // TEST2 should be skipped because it has < 200 candles
      assert.strictEqual(cachedVals['sma200:TEST2'], undefined);
      
      assert.strictEqual(result.success, 1);
      assert.strictEqual(result.failed, 1);
    } finally {
      global.fetch = originalFetch;
      MarketService.getUniverse = originalGetUniverse;
      CacheService.set = originalCacheSet;
    }
  });

  await t.test('cache200SMA() Per-Symbol Isolation on 404', async () => {
    const originalFetch = global.fetch;
    global.fetch = async (url: string | URL | globalThis.Request, _init?: RequestInit): Promise<Response> => {
      if (url.toString().includes('FAIL.NS')) {
        return new Response(JSON.stringify({}), { status: 404 });
      }
      if (url.toString().includes('PASS.NS')) {
        return new Response(JSON.stringify({
          chart: { result: [{ indicators: { quote: [{ close: Array(200).fill(10) }] } }] }
        }));
      }
      return new Response('', { status: 500 });
    };

    const originalGetUniverse = MarketService.getUniverse;
    MarketService.getUniverse = () => [
      { symbol: 'FAIL', name: '', sector: '', marketCap: 0, isNifty50: false, isNifty200: false, isFnO: false },
      { symbol: 'PASS', name: '', sector: '', marketCap: 0, isNifty50: false, isNifty200: false, isFnO: false }
    ];

    let passCached = false;
    const originalCacheSet = CacheService.set;
    CacheService.set = async (key: string, _val: unknown) => {
      if (key === 'sma200:PASS') passCached = true;
    };

    try {
      const result = await MarketService.cache200SMA('ALL');
      assert.strictEqual(passCached, true, 'Valid symbol should be cached despite prior failure');
      assert.strictEqual(result.success, 1);
      assert.strictEqual(result.failed, 1);
    } finally {
      global.fetch = originalFetch;
      MarketService.getUniverse = originalGetUniverse;
      CacheService.set = originalCacheSet;
    }
  });

  await t.test('getStockData() Cache Miss Fallback', async () => {
    const originalCacheGet = CacheService.get;
    CacheService.get = async <T>(key: string): Promise<T | null> => {
      if (key.startsWith('stock_data_')) {
        return { symbol: 'TEST', ltp: 100 } as unknown as T; // Primary cache hit
      }
      if (key.startsWith('sma200:')) {
        return null; // Missing 200 SMA
      }
      return null;
    };

    try {
      const data = await MarketService.getStockData('TEST');
      assert.ok(data !== null);
      assert.strictEqual(data!.sma200, undefined, 'Missing sma200 should be strictly undefined');
    } finally {
      CacheService.get = originalCacheGet;
    }
  });

  await t.test('getStockData() Fyers Primary succeeds with quotes LTP + history', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalGetCredentials = FyersAuthService.getCredentials;
    const originalClearToken = FyersAuthService.clearToken;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    let cached: MarketStockData | null = null;
    CacheService.set = async (_key: string, val: unknown) => {
      cached = val as MarketStockData;
    };
    FyersAuthService.getAccessToken = async () => 'fyers_test_token';
    FyersAuthService.getCredentials = () => ({
      appId: 'TESTAPP-100',
      secretId: 'x',
      redirectUrl: 'http://localhost',
    });
    FyersAuthService.clearToken = async () => {};

    // Build 110 synthetic daily candles so sma50Slope path is exercised
    const candles: Array<[number, number, number, number, number, number]> = [];
    const start = Date.UTC(2026, 0, 1) / 1000;
    for (let i = 0; i < 110; i++) {
      const px = 100 + i;
      candles.push([start + i * 86400, px, px + 1, px - 1, px, 1000 + i]);
    }

    let yahooCalls = 0;
    global.fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = input.toString();
      if (url.includes('query1.finance.yahoo.com')) {
        yahooCalls++;
        return new Response(JSON.stringify({ chart: { result: null, error: { code: 'Not Found' } } }), {
          status: 404,
        });
      }
      if (url.includes('api-t1.fyers.in/data/quotes') && url.includes('NSE%3ALTM-EQ')) {
        return new Response(JSON.stringify({
          s: 'ok',
          code: 200,
          d: [{
            n: 'NSE:LTM-EQ',
            s: 'ok',
            v: {
              lp: 215.5,
              open_price: 210,
              high_price: 216,
              low_price: 209,
              prev_close_price: 208,
              atp: 212.3,
              volume: 50000,
            },
          }],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('api-t1.fyers.in/data/history') && url.includes('NSE%3ALTM-EQ')) {
        if (url.includes('resolution=15')) {
          const t0 = Math.floor(Date.UTC(2026, 7, 10, 3, 45) / 1000); // ~09:15 IST
          const candles15: Array<[number, number, number, number, number, number]> = [
            [t0, 210, 212, 209, 211, 1000],
            [t0 + 900, 211, 214, 210, 213, 2000],
            [t0 + 1800, 213, 216, 212, 215, 3000],
          ];
          return new Response(JSON.stringify({ s: 'ok', code: 200, message: '', candles: candles15 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ s: 'ok', code: 200, message: '', candles }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    };

    try {
      const data = await MarketService.getStockData('LTM', 'NSE');
      assert.ok(data, 'Fyers Primary should return stock data when Connected');
      assert.strictEqual(data!.symbol, 'LTM');
      assert.ok(data!.history && data!.history.length > 0);
      assert.ok(data!.history!.length <= 22, 'history should be truncated to ~22 for CPR/ATR');
      assert.strictEqual(data!.ltp, 215.5, 'ltp must come from quotes lp, not history close');
      assert.strictEqual(data!.previousClose, 208, 'previousClose from quote prev_close_price');
      // 15m VWAP from typical*(vol): ~213.056 (not quote atp 212.3)
      assert.ok(data!.vwap != null && Math.abs(data!.vwap - 213.05555555555557) < 1e-9,
        'vwap prefers Fyers 15m session VWAP over quote atp');
      assert.ok(data!.candle15m, 'Fyers primary should populate candle15m from 15m history');
      assert.strictEqual(data!.candle15m!.close, 215);
      assert.ok(typeof data!.sma50Slope === 'number');
      assert.ok(
        data!.previousClose != null && (data!.previousClose as number) !== (data!.ltp as number),
        'Fyers previousClose must not collapse to ltp (extension gate needs real day-return)'
      );
      assert.strictEqual(yahooCalls, 0, 'Yahoo must not be consulted when Fyers Primary succeeds');
      assert.ok(cached, 'successful Fyers Primary should populate cache');
    } finally {
      MarketService.clearFyersQuoteCache();
      MarketService.clearFyersPermissionBlock();
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      FyersAuthService.getCredentials = originalGetCredentials;
      FyersAuthService.clearToken = originalClearToken;
    }
  });

  await t.test('probeFyersDataApi() reports permission denial clearly', async () => {
    const originalFetch = global.fetch;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalGetCredentials = FyersAuthService.getCredentials;

    FyersAuthService.getAccessToken = async () => 'fyers_test_token';
    FyersAuthService.getCredentials = () => ({
      appId: 'TESTAPP-100',
      secretId: 'x',
      redirectUrl: 'http://localhost',
    });
    global.fetch = async () =>
      new Response(JSON.stringify({
        s: 'error',
        code: -403,
        message: 'Additional permission required',
      }), { status: 403 });

    try {
      const probe = await MarketService.probeFyersDataApi();
      assert.strictEqual(probe.connected, true);
      assert.strictEqual(probe.ok, false);
      assert.ok(probe.message.includes('myapi.fyers.in'), 'probe should include remediation');
    } finally {
      MarketService.clearFyersPermissionBlock();
      global.fetch = originalFetch;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      FyersAuthService.getCredentials = originalGetCredentials;
    }
  });

  await t.test('probeFyersDataApi() reuses a successful result for the same token', async () => {
    const originalFetch = global.fetch;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalGetCredentials = FyersAuthService.getCredentials;
    let token = 'fyers_probe_token_a';
    FyersAuthService.getAccessToken = async () => token;
    FyersAuthService.getCredentials = () => ({ appId: 'TESTAPP-100', secretId: 'x', redirectUrl: 'http://localhost' });
    let calls = 0;
    global.fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ s: 'ok', d: [{ s: 'ok', v: { lp: 800 } }] }), { status: 200 });
    };
    try {
      MarketService.clearFyersProbeCache();
      assert.strictEqual((await MarketService.probeFyersDataApi()).ok, true);
      assert.strictEqual((await MarketService.probeFyersDataApi()).ok, true);
      assert.strictEqual(calls, 1, 'second probe within 5 min must come from cache');
      token = 'fyers_probe_token_b';
      await MarketService.probeFyersDataApi();
      assert.strictEqual(calls, 2, 'a new token must probe again');
    } finally {
      MarketService.clearFyersProbeCache();
      global.fetch = originalFetch;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      FyersAuthService.getCredentials = originalGetCredentials;
    }
  });

  await t.test('getStockData() uses Yahoo Fallback when Fyers Primary fails', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalGetCredentials = FyersAuthService.getCredentials;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    CacheService.set = async () => {};
    let fyersTokenCalls = 0;
    FyersAuthService.getAccessToken = async () => {
      fyersTokenCalls++;
      return 'fyers_test_token';
    };
    FyersAuthService.getCredentials = () => ({
      appId: 'TESTAPP-100',
      secretId: 'x',
      redirectUrl: 'http://localhost',
    });

    const t1 = Date.UTC(2026, 6, 20) / 1000;
    const t2 = Date.UTC(2026, 6, 21) / 1000;
    global.fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = input.toString();
      if (url.includes('api-t1.fyers.in')) {
        return new Response(JSON.stringify({
          s: 'error',
          code: 403,
          message: 'Additional permission required',
        }), { status: 403 });
      }
      if (url.includes('interval=1d')) {
        return new Response(JSON.stringify({
          chart: {
            result: [{
              meta: { regularMarketPrice: 123 },
              timestamp: [t1, t2],
              indicators: {
                quote: [{
                  open: [100, 110],
                  high: [105, 125],
                  low: [95, 108],
                  close: [102, 120],
                  volume: [1000, 2000],
                }],
              },
            }],
          },
        }));
      }
      if (url.includes('interval=15m')) {
        return new Response(JSON.stringify({
          chart: {
            result: [{
              indicators: {
                quote: [{
                  open: [121],
                  high: [124],
                  low: [120],
                  close: [123],
                  volume: [500],
                }],
              },
            }],
          },
        }));
      }
      return new Response('unexpected', { status: 500 });
    };

    try {
      const data = await MarketService.getStockData('LTM', 'NSE');

      assert.ok(data);
      assert.strictEqual(data!.ltp, 123);
      assert.strictEqual(data!.candle15m?.close, 123);
      assert.strictEqual(data!.sessionAggregated, true, 'sessionAggregated should be true when 15m succeeds');
      assert.ok(fyersTokenCalls >= 1, 'Fyers should be attempted first');
    } finally {
      MarketService.clearFyersPermissionBlock();
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      FyersAuthService.getCredentials = originalGetCredentials;
    }
  });

  await t.test('getStockData() skips Fyers Primary when not Connected', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalGetAccessToken = FyersAuthService.getAccessToken;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    FyersAuthService.getAccessToken = async () => null;
    global.fetch = async () =>
      new Response(JSON.stringify({}), { status: 404 });

    try {
      const data = await MarketService.getStockData('LTM', 'NSE');
      assert.strictEqual(data, null, 'without Fyers token, Yahoo failure should still return null');
    } finally {
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
    }
  });

  await t.test('getStockData() silently skips null-ohlc placeholder candles', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalWarn = console.warn;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    CacheService.set = async () => {};
    // Force Yahoo Fallback path so this test isolates Yahoo placeholder handling.
    FyersAuthService.getAccessToken = async () => null;

    const ts1 = Date.UTC(2026, 6, 20) / 1000;
    const ts2 = Date.UTC(2026, 6, 21) / 1000;
    const warns: string[] = [];
    console.warn = ((...args: unknown[]) => {
      warns.push(String(args[0] ?? ''));
    }) as typeof console.warn;

    global.fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = input.toString();
      if (url.includes('interval=1d')) {
        return new Response(JSON.stringify({
          chart: {
            result: [{
              meta: { regularMarketPrice: 122 },
              timestamp: [ts1, ts2],
              indicators: {
                quote: [{
                  open: [100, null],
                  high: [125, null],
                  low: [95, null],
                  close: [120, null],
                  volume: [1000, 0],
                }],
              },
            }],
          },
        }));
      }
      if (url.includes('interval=15m')) {
        return new Response(JSON.stringify({
          chart: {
            result: [{
              indicators: {
                quote: [{
                  open: [121],
                  high: [123],
                  low: [120],
                  close: [122],
                  volume: [500],
                }],
              },
            }],
          },
        }));
      }
      return new Response('unexpected', { status: 500 });
    };

    try {
      const data = await MarketService.getStockData('TEST', 'NSE');
      assert.ok(data, 'service should still return data when placeholder rows are present');
      assert.ok((data!.history?.length ?? 0) >= 1, 'valid candles should survive history validation');
      assert.strictEqual(
        warns.some((w) => w.includes('Validation failed for TEST candle')),
        false,
        'placeholder candles should not emit noisy validation warnings'
      );
    } finally {
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      console.warn = originalWarn;
    }
  });
});

test('MarketService Fyers Rate Limit Circuit Breaker', async (t) => {
  // Private static field — typed escape hatch for unit tests (avoid `any`).
  const fyersRl = MarketService as unknown as { fyersRateLimitedUntilMs: number };

  await t.test('429 status triggers 60s cooldown', async () => {
    fyersRl.fyersRateLimitedUntilMs = 0;

    MarketService.noteFyersHttpFailure(429);
    assert.strictEqual(MarketService.isFyersTemporarilyUnavailable(), true);

    // Manually expire the cooldown to simulate 60s passing
    fyersRl.fyersRateLimitedUntilMs = Date.now() - 1000;
    assert.strictEqual(MarketService.isFyersTemporarilyUnavailable(), false);
  });

  await t.test('message/code match triggers cooldown without 429', async () => {
    fyersRl.fyersRateLimitedUntilMs = 0;

    MarketService.noteFyersHttpFailure(200, 'rate limit exceeded', 429);
    assert.strictEqual(MarketService.isFyersTemporarilyUnavailable(), true);

    fyersRl.fyersRateLimitedUntilMs = Date.now() - 1000;
    assert.strictEqual(MarketService.isFyersTemporarilyUnavailable(), false);
  });

  await t.test('non-rate-limit failure does NOT trigger cooldown', async () => {
    fyersRl.fyersRateLimitedUntilMs = 0;

    MarketService.noteFyersHttpFailure(500, 'internal server error');
    assert.strictEqual(MarketService.isFyersTemporarilyUnavailable(), false);
  });
});

test('MarketService Fyers quote batch prefetch', async (t) => {
  await t.test('prefetchFyersQuotes seeds cache; getStockData skips per-symbol quotes HTTP', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalGetCredentials = FyersAuthService.getCredentials;
    const originalClearToken = FyersAuthService.clearToken;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    MarketService.clearFyersQuoteCache();
    MarketService.clearFyersPermissionBlock();
    (MarketService as unknown as { fyersRateLimitedUntilMs: number }).fyersRateLimitedUntilMs = 0;

    CacheService.get = async () => null;
    CacheService.set = async () => {};
    FyersAuthService.getAccessToken = async () => 'fyers_test_token';
    FyersAuthService.getCredentials = () => ({
      appId: 'TESTAPP-100',
      secretId: 'x',
      redirectUrl: 'http://localhost',
    });
    FyersAuthService.clearToken = async () => {};

    const candles: Array<[number, number, number, number, number, number]> = [];
    const start = Date.UTC(2026, 0, 1) / 1000;
    for (let i = 0; i < 30; i++) {
      const px = 100 + i;
      candles.push([start + i * 86400, px, px + 1, px - 1, px, 1000 + i]);
    }

    let quotesHttpCalls = 0;
    let historyHttpCalls = 0;

    global.fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = input.toString();
      if (url.includes('api-t1.fyers.in/data/quotes')) {
        quotesHttpCalls++;
        // Batch URL should include both symbols
        assert.ok(
          url.includes('AAA-EQ') && url.includes('BBB-EQ'),
          'batch quotes URL should include both symbols'
        );
        return new Response(JSON.stringify({
          s: 'ok',
          code: 200,
          d: [
            { n: 'NSE:AAA-EQ', s: 'ok', v: { lp: 111, open_price: 110, prev_close_price: 109, volume: 1000 } },
            { n: 'NSE:BBB-EQ', s: 'ok', v: { lp: 222, open_price: 220, prev_close_price: 218, volume: 2000 } },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('api-t1.fyers.in/data/history')) {
        historyHttpCalls++;
        if (url.includes('resolution=15')) {
          return new Response(JSON.stringify({ s: 'ok', code: 200, candles: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ s: 'ok', code: 200, candles }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    };

    try {
      const pref = await MarketService.prefetchFyersQuotes(['AAA', 'BBB'], 'NSE');
      assert.equal(pref.seeded, 2);
      assert.equal(quotesHttpCalls, 1, 'universe quotes should be one batch HTTP');

      const a = await MarketService.getStockData('AAA', 'NSE');
      const b = await MarketService.getStockData('BBB', 'NSE');
      assert.ok(a && b);
      assert.equal(a!.ltp, 111);
      assert.equal(b!.ltp, 222);
      assert.equal(quotesHttpCalls, 1, 'getStockData must not re-hit quotes when cache seeded');
      assert.ok(historyHttpCalls >= 2, 'daily history still fetched per symbol');
    } finally {
      MarketService.clearFyersQuoteCache();
      MarketService.clearFyersPermissionBlock();
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      FyersAuthService.getCredentials = originalGetCredentials;
      FyersAuthService.clearToken = originalClearToken;
    }
  });

  await t.test('Finding #10: Yahoo fallback safely skips candles with missing/invalid timestamps without fabricating dates', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;
    const originalGetAccessToken = FyersAuthService.getAccessToken;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    CacheService.set = async () => {};
    FyersAuthService.getAccessToken = async () => null;

    // 2026-07-08 10:00:00 UTC = 15:30:00 IST (Wednesday)
    const validTs = Math.floor(new Date('2026-07-08T10:00:00Z').getTime() / 1000);

    global.fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = input.toString();
      if (url.includes('api-t1.fyers.in')) {
        return new Response(JSON.stringify({ s: 'error', code: 401, message: 'unauthorized' }), { status: 401 });
      }
      if (url.includes('interval=1d')) {
        return new Response(JSON.stringify({
          chart: {
            result: [{
              meta: { regularMarketPrice: 200 },
              // Candle 0: valid timestamp
              // Candle 1: null timestamp (corrupted)
              // Candle 2: undefined timestamp
              // Candle 3: NaN timestamp
              // Candle 4: negative timestamp
              timestamp: [validTs, null, undefined, NaN, -100],
              indicators: {
                quote: [{
                  open: [100, 101, 102, 103, 104],
                  high: [105, 106, 107, 108, 109],
                  low: [95, 96, 97, 98, 99],
                  close: [102, 103, 104, 105, 106],
                  volume: [1000, 1000, 1000, 1000, 1000],
                }],
              },
            }],
          },
        }));
      }
      if (url.includes('interval=15m')) {
        return new Response(JSON.stringify({
          chart: { result: [{ indicators: { quote: [{ close: [200], high: [201], low: [199], volume: [100] }] } }] },
        }));
      }
      return new Response('unexpected', { status: 500 });
    };

    try {
      const data = await MarketService.getStockData('LTM', 'NSE');
      assert.ok(data !== null);
      // History should only contain the 1 candle with valid timestamp; all invalid/missing timestamps skipped
      assert.strictEqual(data!.history?.length, 1);
      assert.strictEqual(data!.history![0].date, '2026-07-08');
      assert.strictEqual(data!.history![0].close, 102);
    } finally {
      MarketService.clearFyersPermissionBlock();
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
    }
  });

  await t.test('Finding #10: Mock/Paper history generates only valid NSE trading days without weekend dates', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'mock';
    CacheService.get = async () => null;
    CacheService.set = async () => {};

    try {
      const data = await MarketService.getStockData('RELIANCE', 'NSE');
      assert.ok(data !== null);
      assert.ok(data!.history);
      assert.strictEqual(data!.history!.length, 5);

      // Verify every candle date is an authentic NSE trading day
      for (const candle of data!.history!) {
        const d = new Date(`${candle.date}T12:00:00+05:30`);
        assert.strictEqual(
          isNseTradingDay(d),
          true,
          `Candle date ${candle.date} must be a valid NSE trading day`
        );
      }

      // Verify dates are in strictly increasing chronological order
      for (let i = 1; i < data!.history!.length; i++) {
        const prev = data!.history![i - 1].date;
        const curr = data!.history![i].date;
        assert.ok(
          curr > prev,
          `Dates must be chronologically ascending: ${prev} < ${curr}`
        );
      }
    } finally {
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
    }
  });

  await t.test('Task A3: sessionAggregated is false when 15m intraday fails on Yahoo fallback', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalGetCredentials = FyersAuthService.getCredentials;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    CacheService.set = async () => {};
    FyersAuthService.getAccessToken = async () => 'fyers_test_token';
    FyersAuthService.getCredentials = () => ({
      appId: 'TESTAPP-100',
      secretId: 'x',
      redirectUrl: 'http://localhost',
    });

    const t1 = Date.UTC(2026, 6, 20) / 1000;
    const t2 = Date.UTC(2026, 6, 21) / 1000;
    global.fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = input.toString();
      if (url.includes('api-t1.fyers.in')) {
        return new Response(JSON.stringify({ s: 'error', code: 403, message: 'Permission denied' }), { status: 403 });
      }
      if (url.includes('interval=1d')) {
        return new Response(JSON.stringify({
          chart: {
            result: [{
              meta: { regularMarketPrice: 123 },
              timestamp: [t1, t2],
              indicators: {
                quote: [{
                  open: [100, 110],
                  high: [105, 125],
                  low: [95, 108],
                  close: [102, 120],
                  volume: [1000, 2000],
                }],
              },
            }],
          },
        }));
      }
      if (url.includes('interval=15m')) {
        // Simulate 15m request failure (429 or 500)
        return new Response('rate limited', { status: 429 });
      }
      return new Response('unexpected', { status: 500 });
    };

    try {
      const data = await MarketService.getStockData('LTM', 'NSE');
      assert.ok(data);
      assert.strictEqual(data!.sessionAggregated, false, 'sessionAggregated must be false when 15m fails');
      assert.strictEqual(data!.open, 110, 'falls back to daily open');
      assert.strictEqual(data!.close, 120, 'falls back to daily close');
    } finally {
      MarketService.clearFyersPermissionBlock();
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      FyersAuthService.getCredentials = originalGetCredentials;
    }
  });

  await t.test('REGRESSION (review 2026-12-07): Yahoo 15m bars from a previous session never become today\'s range', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalGetCredentials = FyersAuthService.getCredentials;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    CacheService.set = async () => {};
    FyersAuthService.getAccessToken = async () => 'fyers_test_token';
    FyersAuthService.getCredentials = () => ({ appId: 'TESTAPP-100', secretId: 'x', redirectUrl: 'http://localhost' });

    const { getISTDateString } = await import('../../lib/market-hours');
    const today = getISTDateString();
    const yesterdayBar = Date.parse('2026-07-21T10:00:00+05:30') / 1000;
    const todayBar = Date.parse(`${today}T09:15:00+05:30`) / 1000;
    const t1 = Date.UTC(2026, 6, 20) / 1000;
    const t2 = Date.UTC(2026, 6, 21) / 1000;

    const run = async (barTs: number) => {
      global.fetch = async (input: string | URL | Request): Promise<Response> => {
        const url = input.toString();
        if (url.includes('api-t1.fyers.in')) {
          return new Response(JSON.stringify({ s: 'error', code: 403, message: 'Permission denied' }), { status: 403 });
        }
        if (url.includes('interval=1d')) {
          return new Response(JSON.stringify({ chart: { result: [{
            meta: { regularMarketPrice: 123 },
            timestamp: [t1, t2],
            indicators: { quote: [{ open: [100, 110], high: [105, 125], low: [95, 108], close: [102, 120], volume: [1000, 2000] }] },
          }] } }));
        }
        if (url.includes('interval=15m')) {
          return new Response(JSON.stringify({ chart: { result: [{
            meta: { regularMarketPrice: 123, regularMarketVolume: 9_999 },
            timestamp: [barTs],
            indicators: { quote: [{ open: [121], high: [140], low: [90], close: [123], volume: [500] }] },
          }] } }));
        }
        return new Response('unexpected', { status: 500 });
      };
      return MarketService.getStockData('LTM', 'NSE');
    };

    try {
      const stale = await run(yesterdayBar);
      assert.ok(stale);
      assert.strictEqual(stale!.sessionAggregated, false, 'previous-session bars are not today\'s session');
      assert.notStrictEqual(stale!.rangeProvenance, 'INTRADAY_TODAY_BAR');
      assert.strictEqual(stale!.high, 125, 'high not taken from yesterday\'s 15m bar');
      assert.strictEqual(stale!.volume, 2000, 'meta volume of a previous session is not today\'s volume');
      assert.strictEqual(stale!.candle15m ?? null, null, 'no 15m confirmation candle from a previous session');

      const live = await run(todayBar);
      assert.ok(live);
      assert.strictEqual(live!.sessionAggregated, true);
      assert.strictEqual(live!.rangeProvenance, 'INTRADAY_TODAY_BAR');
      assert.strictEqual(live!.high, 140);
      assert.strictEqual(live!.candle15m?.close, 123);
    } finally {
      MarketService.clearFyersPermissionBlock();
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      FyersAuthService.getCredentials = originalGetCredentials;
    }
  });

  await t.test('Task B5: degenerate avgVolume produces 0 consistently across Fyers and Yahoo fallback paths', async () => {
    const originalMode = env.MARKET_DATA_MODE;
    const originalFetch = global.fetch;
    const originalCacheGet = CacheService.get;
    const originalCacheSet = CacheService.set;
    const originalGetAccessToken = FyersAuthService.getAccessToken;
    const originalGetCredentials = FyersAuthService.getCredentials;

    (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = 'live';
    CacheService.get = async () => null;
    CacheService.set = async () => {};
    FyersAuthService.getAccessToken = async () => 'fyers_test_token';
    FyersAuthService.getCredentials = () => ({
      appId: 'TESTAPP-100',
      secretId: 'x',
      redirectUrl: 'http://localhost',
    });

    const t1 = Date.UTC(2026, 6, 20) / 1000;
    // Mock Yahoo daily with empty volume entries -> avgVolume should be 0
    global.fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = input.toString();
      if (url.includes('api-t1.fyers.in')) {
        return new Response(JSON.stringify({ s: 'error', code: 403 }), { status: 403 });
      }
      if (url.includes('interval=1d')) {
        return new Response(JSON.stringify({
          chart: {
            result: [{
              meta: { regularMarketPrice: 100 },
              timestamp: [t1],
              indicators: {
                quote: [{
                  open: [100],
                  high: [105],
                  low: [95],
                  close: [100],
                  volume: [null], // null volume -> validVolumes length 0
                }],
              },
            }],
          },
        }));
      }
      return new Response('not found', { status: 404 });
    };

    try {
      const data = await MarketService.getStockData('TEST', 'NSE');
      assert.ok(data);
      assert.strictEqual(data!.avgVolume, 0, 'degenerate empty volume series should resolve avgVolume = 0');
    } finally {
      MarketService.clearFyersPermissionBlock();
      (env as { MARKET_DATA_MODE: string }).MARKET_DATA_MODE = originalMode;
      global.fetch = originalFetch;
      CacheService.get = originalCacheGet;
      CacheService.set = originalCacheSet;
      FyersAuthService.getAccessToken = originalGetAccessToken;
      FyersAuthService.getCredentials = originalGetCredentials;
    }
  });
});
