import test from 'node:test';
import assert from 'node:assert/strict';
import { isDailyHistoryWarmupWindowOpen } from '../../services/scheduler/market-cron.scheduler';
import { MarketService } from '../../services/market.service';
import { CacheService } from '../../services/cache.service';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { __resetFyersRateLimiterForTests, __setFyersDailyPersistenceForTests } from '@/lib/fyers-rate-limiter';

// 2027-01-04 is a Monday (NSE trading day).
const ist = (h: number, m: number) => new Date(Date.UTC(2027, 0, 4, h, m) - 330 * 60_000);

test('warm-up window is 08:40–08:57 IST on trading days only', () => {
  assert.equal(isDailyHistoryWarmupWindowOpen(ist(8, 39)), false);
  assert.equal(isDailyHistoryWarmupWindowOpen(ist(8, 40)), true);
  assert.equal(isDailyHistoryWarmupWindowOpen(ist(8, 57)), true);
  assert.equal(isDailyHistoryWarmupWindowOpen(ist(8, 58)), false);
  assert.equal(isDailyHistoryWarmupWindowOpen(ist(9, 0)), false);
  // Sunday 2027-01-03
  assert.equal(isDailyHistoryWarmupWindowOpen(new Date(Date.UTC(2027, 0, 3, 3, 15))), false);
});

test('warmDailyHistoryCache fetches Fyers for missing/Yahoo entries and skips Fyers-cached ones', async () => {
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  MarketService.clearFyersPermissionBlock();
  const origGet = CacheService.get;
  const origSet = CacheService.set;
  const origFetch = global.fetch;
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const store = new Map<string, unknown>();
  const today = '2027-01-04';
  store.set(MarketService.dailyCandlesCacheKey('SBIN', 'NSE', today), { source: 'fyers', history: [{ date: '2027-01-01' }] });
  store.set(MarketService.dailyCandlesCacheKey('TCS', 'NSE', today), { source: 'yahoo', history: [{ date: '2027-01-01' }] });
  (CacheService as unknown as { get: (k: string) => Promise<unknown> }).get = async (k: string) => store.get(k) ?? null;
  (CacheService as unknown as { set: (k: string, v: unknown) => Promise<void> }).set = async (k: string, v: unknown) => {
    store.set(k, v);
  };
  FyersAuthService.getAccessToken = async () => 'tok';
  FyersAuthService.getCredentials = () => ({ appId: 'APP-100', secretId: 'x', redirectUrl: 'http://localhost' });
  const requested: string[] = [];
  const day = Date.UTC(2027, 0, 1) / 1000;
  global.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    requested.push(u.searchParams.get('symbol') ?? '');
    return new Response(
      JSON.stringify({ s: 'ok', candles: [[day - 86400, 100, 110, 95, 105, 1000], [day, 105, 112, 101, 110, 1200]] }),
      { status: 200 }
    );
  }) as typeof fetch;
  try {
    const r = await MarketService.warmDailyHistoryCache(['SBIN', 'TCS', 'INFY', 'infy'], 'NSE', { todayStr: today });
    assert.deepEqual(requested.sort(), ['NSE:INFY-EQ', 'NSE:TCS-EQ']);
    assert.equal(r.total, 3);
    assert.equal(r.alreadyCached, 1);
    assert.equal(r.warmed, 2);
    assert.equal(r.success, true);
    const tcs = store.get(MarketService.dailyCandlesCacheKey('TCS', 'NSE', today)) as { source: string };
    assert.equal(tcs.source, 'fyers', 'Yahoo bundle replaced by Fyers bundle');
  } finally {
    CacheService.get = origGet;
    CacheService.set = origSet;
    global.fetch = origFetch;
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    __resetFyersRateLimiterForTests();
  }
});

test('warmDailyHistoryCache returns success:false (retry) when Fyers is not connected', async () => {
  const origToken = FyersAuthService.getAccessToken;
  FyersAuthService.getAccessToken = async () => null;
  try {
    const r = await MarketService.warmDailyHistoryCache(['SBIN']);
    assert.equal(r.success, false);
    assert.equal(r.message, 'Fyers not connected');
  } finally {
    FyersAuthService.getAccessToken = origToken;
  }
});

test('P2c: a symbol that fails is retried on the next run; given up after 3 failed attempts', async () => {
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  MarketService.clearFyersPermissionBlock();
  const origGet = CacheService.get;
  const origSet = CacheService.set;
  const origFetch = global.fetch;
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const store = new Map<string, unknown>();
  const today = '2027-01-05';
  (CacheService as unknown as { get: (k: string) => Promise<unknown> }).get = async (k: string) => store.get(k) ?? null;
  (CacheService as unknown as { set: (k: string, v: unknown) => Promise<void> }).set = async (k: string, v: unknown) => {
    store.set(k, v);
  };
  FyersAuthService.getAccessToken = async () => 'tok';
  FyersAuthService.getCredentials = () => ({ appId: 'APP-100', secretId: 'x', redirectUrl: 'http://localhost' });
  const day = Date.UTC(2027, 0, 4) / 1000;
  let failFor = new Set(['TCS', 'DEAD']);
  global.fetch = (async (url: string | URL) => {
    const sym = new URL(String(url)).searchParams.get('symbol') ?? '';
    if ([...failFor].some((f) => sym.includes(`:${f}-`))) return new Response('err', { status: 500 });
    return new Response(JSON.stringify({ s: 'ok', candles: [[day - 86400, 100, 110, 95, 105, 1000], [day, 105, 112, 101, 110, 1200]] }), { status: 200 });
  }) as typeof fetch;
  try {
    const r1 = await MarketService.warmDailyHistoryCache(['SBIN', 'TCS', 'DEAD'], 'NSE', { todayStr: today });
    assert.equal(r1.warmed, 1);
    assert.equal(r1.success, false, 'failures -> claim released so the next minute retries');
    failFor = new Set(['DEAD']); // TCS recovers
    const r2 = await MarketService.warmDailyHistoryCache(['SBIN', 'TCS', 'DEAD'], 'NSE', { todayStr: today });
    assert.equal(r2.alreadyCached, 1);
    assert.equal(r2.warmed, 1, 'TCS warmed on retry');
    assert.equal(r2.success, false, 'DEAD still under its attempt cap');
    const r3 = await MarketService.warmDailyHistoryCache(['SBIN', 'TCS', 'DEAD'], 'NSE', { todayStr: today });
    assert.equal(r3.success, true, 'DEAD given up after 3 attempts -> terminal');
    // #441 review: a capped symbol is not fetched again on later/resumed runs.
    let deadFetches = 0;
    const prevFetch = global.fetch;
    global.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('DEAD')) deadFetches++;
      return prevFetch(url, init);
    }) as typeof fetch;
    const r4 = await MarketService.warmDailyHistoryCache(['DEAD', 'SBIN', 'TCS', 'NEW1'], 'NSE', { todayStr: today });
    assert.equal(deadFetches, 0, 'DEAD skipped without a Fyers call');
    assert.equal(r4.warmed, 1, 'the unprocessed tail (NEW1) is warmed');
    assert.equal(r4.success, true);
  } finally {
    CacheService.get = origGet;
    CacheService.set = origSet;
    global.fetch = origFetch;
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    __resetFyersRateLimiterForTests();
  }
});
