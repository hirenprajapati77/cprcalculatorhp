import test from 'node:test';
import assert from 'node:assert/strict';
import { IntradayBarsService } from '../../services/intraday-bars.service';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { prisma } from '../../lib/db';
import {
  __resetFyersRateLimiterForTests,
  __setFyersRateLimitPauseMsForTests,
} from '../../lib/fyers-rate-limiter';

function makeValid5mCandles(dateStr: string, count: number): Array<[number, number, number, number, number, number]> {
  const baseSec = Math.floor(new Date(`${dateStr}T03:45:00.000Z`).getTime() / 1000); // 09:15 IST
  return Array.from({ length: count }, (_, i) => [baseSec + i * 300, 100, 101, 99, 100.5, 1000]);
}

test('IntradayBarsService.capture returns success:false reason:deadline when deadline is hit', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;

  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];

  try {
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', {
      symbols: ['RELIANCE', 'TCS'],
      deadlineMs: -1,
    });
    assert.equal(res.success, false);
    assert.equal(res.reason, 'deadline');
    assert.equal(res.skipped, 2);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
  }
});

test('IntradayBarsService.capture skips already-stored symbols on single-day retry', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origCreateMany = prisma.intradayBars.createMany;
  const origFetch = globalThis.fetch;

  const fetchedSymbols: string[] = [];
  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [
    { symbol: 'RELIANCE' },
  ];
  (prisma.intradayBars as unknown as { createMany: () => Promise<{ count: number }> }).createMany = async () => ({
    count: 1,
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchedSymbols.push(String(input));
    return new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 12) }), { status: 200 });
  }) as typeof fetch;

  try {
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', {
      symbols: ['RELIANCE', 'TCS'],
    });
    assert.equal(res.success, true);
    assert.equal(res.alreadyStored, 1);
    assert.equal(res.captured, 1);
    assert.equal(fetchedSymbols.length, 1);
    assert.ok(fetchedSymbols[0]!.includes('TCS'));
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    (prisma.intradayBars as unknown as { createMany: typeof origCreateMany }).createMany = origCreateMany;
    globalThis.fetch = origFetch;
  }
});

test('IntradayBarsService.capture marks empty candles and <10 bars as incomplete (success:false)', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origFetch = globalThis.fetch;

  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];

  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ s: 'ok', candles: [] }), { status: 200 })) as typeof fetch;
    const emptyRes = await IntradayBarsService.capture('2026-12-09', '2026-12-09', { symbols: ['INFY'] });
    assert.equal(emptyRes.success, true);
    assert.equal(emptyRes.incomplete, 1);
    assert.equal(emptyRes.reason, 'incomplete_bars');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 9) }), {
        status: 200,
      })) as typeof fetch;
    const shortRes = await IntradayBarsService.capture('2026-12-09', '2026-12-09', { symbols: ['INFY'] });
    assert.equal(shortRes.success, true);
    assert.equal(shortRes.incomplete, 1);
    assert.equal(shortRes.reason, 'incomplete_bars');
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    globalThis.fetch = origFetch;
  }
});

test('IntradayBarsService.capture marks partial failure (<10%) as success:false reason:partial_failure', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origCreateMany = prisma.intradayBars.createMany;
  const origFetch = globalThis.fetch;

  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];
  (prisma.intradayBars as unknown as { createMany: () => Promise<{ count: number }> }).createMany = async () => ({
    count: 1,
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes('FAILSYM')) {
      return new Response(JSON.stringify({ s: 'error' }), { status: 200 });
    }
    return new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 12) }), { status: 200 });
  }) as typeof fetch;

  try {
    const symbols = [
      'SYM1', 'SYM2', 'SYM3', 'SYM4', 'SYM5',
      'SYM6', 'SYM7', 'SYM8', 'SYM9', 'SYM10',
      'FAILSYM',
    ];
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', { symbols, paceMs: 0 });
    assert.equal(res.success, false);
    assert.equal(res.captured, 10);
    assert.equal(res.failed, 1);
    assert.equal(res.reason, 'partial_failure');
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    (prisma.intradayBars as unknown as { createMany: typeof origCreateMany }).createMany = origCreateMany;
    globalThis.fetch = origFetch;
  }
});

test('IntradayBarsService.capture retries HTTP 429 with Retry-After and succeeds, or fails after MAX_429_RETRIES', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origCreateMany = prisma.intradayBars.createMany;
  const origFetch = globalThis.fetch;

  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];
  (prisma.intradayBars as unknown as { createMany: () => Promise<{ count: number }> }).createMany = async () => ({
    count: 1,
  });

  __resetFyersRateLimiterForTests();
  __setFyersRateLimitPauseMsForTests(0);
  try {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0.01' } });
      }
      return new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 12) }), { status: 200 });
    }) as typeof fetch;

    const okRes = await IntradayBarsService.capture('2026-12-09', '2026-12-09', { symbols: ['RELIANCE'], paceMs: 0 });
    assert.equal(okRes.success, true);
    assert.equal(okRes.captured, 1);
    assert.equal(calls, 2);

    // Repeated 429s exceeding MAX_429_RETRIES (2) -> 3 total attempts, then failed
    let failCalls = 0;
    globalThis.fetch = (async () => {
      failCalls++;
      return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0.01' } });
    }) as typeof fetch;

    const failRes = await IntradayBarsService.capture('2026-12-09', '2026-12-09', { symbols: ['RELIANCE'], paceMs: 0 });
    assert.equal(failRes.success, false);
    assert.equal(failRes.failed, 1);
    assert.equal(failCalls, 3);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    (prisma.intradayBars as unknown as { createMany: typeof origCreateMany }).createMany = origCreateMany;
    globalThis.fetch = origFetch;
    __resetFyersRateLimiterForTests();
  }
});

test('IntradayBarsService.capture handles network timeout/error and recovers on retry', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origCreateMany = prisma.intradayBars.createMany;
  const origFetch = globalThis.fetch;

  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];
  (prisma.intradayBars as unknown as { createMany: () => Promise<{ count: number }> }).createMany = async () => ({
    count: 1,
  });

  try {
    globalThis.fetch = (async () => {
      throw new Error('The operation was aborted due to timeout');
    }) as typeof fetch;
    const errRes = await IntradayBarsService.capture('2026-12-09', '2026-12-09', { symbols: ['RELIANCE'], paceMs: 0 });
    assert.equal(errRes.success, false);
    assert.equal(errRes.failed, 1);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 12) }), {
        status: 200,
      })) as typeof fetch;
    const retryRes = await IntradayBarsService.capture('2026-12-09', '2026-12-09', {
      symbols: ['RELIANCE'],
      paceMs: 0,
    });
    assert.equal(retryRes.success, true);
    assert.equal(retryRes.captured, 1);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    (prisma.intradayBars as unknown as { createMany: typeof origCreateMany }).createMany = origCreateMany;
    globalThis.fetch = origFetch;
  }
});

test('IntradayBarsService.capture enforces paceMs delay between symbol requests', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origCreateMany = prisma.intradayBars.createMany;
  const origFetch = globalThis.fetch;

  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];
  (prisma.intradayBars as unknown as { createMany: () => Promise<{ count: number }> }).createMany = async () => ({
    count: 1,
  });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 12) }), {
      status: 200,
    })) as typeof fetch;

  try {
    const start = Date.now();
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', {
      symbols: ['RELIANCE', 'TCS'],
      paceMs: 25,
    });
    const elapsed = Date.now() - start;
    assert.equal(res.success, true);
    assert.ok(elapsed >= 40, `expected >= 40ms pacing delay, got ${elapsed}ms`);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    (prisma.intradayBars as unknown as { createMany: typeof origCreateMany }).createMany = origCreateMany;
    globalThis.fetch = origFetch;
  }
});

test('IntradayBarsService.capture still applies paceMs after exhausted 429 retries before next symbol', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origCreateMany = prisma.intradayBars.createMany;
  const origFetch = globalThis.fetch;

  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];
  (prisma.intradayBars as unknown as { createMany: () => Promise<{ count: number }> }).createMany = async () => ({
    count: 1,
  });

  const timestamps: number[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    timestamps.push(Date.now());
    if (String(input).includes('SYM429')) {
      return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0.001' } });
    }
    return new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 12) }), { status: 200 });
  }) as typeof fetch;

  __resetFyersRateLimiterForTests();
  __setFyersRateLimitPauseMsForTests(0);
  try {
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', {
      symbols: ['SYM429', 'SYMNEXT'],
      paceMs: 30,
    });
    assert.equal(res.success, false);
    assert.equal(res.failed, 1);
    assert.equal(res.captured, 1);
    assert.equal(timestamps.length, 4); // 3 attempts for SYM429 + 1 for SYMNEXT
    const gapToNext = timestamps[3]! - timestamps[2]!;
    assert.ok(gapToNext >= 25, `expected >= 25ms pacing after exhausted 429, got ${gapToNext}ms`);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    (prisma.intradayBars as unknown as { createMany: typeof origCreateMany }).createMany = origCreateMany;
    globalThis.fetch = origFetch;
    __resetFyersRateLimiterForTests();
  }
});

test('IntradayBarsService.capture applies paceMs after non-ok Fyers response (body.s !== ok)', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origCreateMany = prisma.intradayBars.createMany;
  const origFetch = globalThis.fetch;

  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];
  (prisma.intradayBars as unknown as { createMany: () => Promise<{ count: number }> }).createMany = async () => ({
    count: 1,
  });

  const timestamps: number[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    timestamps.push(Date.now());
    if (String(input).includes('BADSYM')) {
      return new Response(JSON.stringify({ s: 'error' }), { status: 200 });
    }
    return new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 12) }), { status: 200 });
  }) as typeof fetch;

  try {
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', {
      symbols: ['BADSYM', 'GOODSYM'],
      paceMs: 30,
    });
    assert.equal(res.success, false);
    assert.equal(res.failed, 1);
    assert.equal(res.captured, 1);
    assert.equal(timestamps.length, 2);
    const gap = timestamps[1]! - timestamps[0]!;
    assert.ok(gap >= 25, `expected >= 25ms pacing after non-ok response, got ${gap}ms`);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    (prisma.intradayBars as unknown as { createMany: typeof origCreateMany }).createMany = origCreateMany;
    globalThis.fetch = origFetch;
  }
});

test('CAPTURE_TODAY_DEADLINE_MS (480s) accommodates full 214-symbol universe at 1250ms pacing', async () => {
  const { CAPTURE_TODAY_DEADLINE_MS, intradayBarSymbols } = await import('../../services/intraday-bars.service');
  const count = intradayBarSymbols().length;
  assert.equal(count, 214);
  const minPacingMs = count * 1250; // 267,500 ms
  assert.ok(CAPTURE_TODAY_DEADLINE_MS > minPacingMs + 150_000, 'deadline must leave >150s for network/retries');
});

test('IntradayBarsService.capture completes all 214 symbols within CAPTURE_TODAY_DEADLINE_MS with 0 skipped', async () => {
  const { CAPTURE_TODAY_DEADLINE_MS, intradayBarSymbols } = await import('../../services/intraday-bars.service');
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFindMany = prisma.intradayBars.findMany;
  const origCreateMany = prisma.intradayBars.createMany;
  const origFetch = globalThis.fetch;

  const symbols = intradayBarSymbols();
  assert.equal(symbols.length, 214);
  FyersAuthService.getAccessToken = async () => 'test-token';
  FyersAuthService.getCredentials = () => ({ appId: 'app', secretId: 'sec', redirectUrl: 'http://localhost' });
  (prisma.intradayBars as unknown as { findMany: () => Promise<Array<{ symbol: string }>> }).findMany = async () => [];
  (prisma.intradayBars as unknown as { createMany: () => Promise<{ count: number }> }).createMany = async () => ({
    count: 1,
  });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 12) }), {
      status: 200,
    })) as typeof fetch;

  try {
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', {
      symbols,
      deadlineMs: CAPTURE_TODAY_DEADLINE_MS,
      paceMs: 0,
    });
    assert.equal(res.success, true);
    assert.equal(res.symbols, 214);
    assert.equal(res.captured, 214);
    assert.equal(res.skipped, 0);
    assert.equal(res.failed, 0);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    (prisma.intradayBars as unknown as { findMany: typeof origFindMany }).findMany = origFindMany;
    (prisma.intradayBars as unknown as { createMany: typeof origCreateMany }).createMany = origCreateMany;
    globalThis.fetch = origFetch;
  }
});
