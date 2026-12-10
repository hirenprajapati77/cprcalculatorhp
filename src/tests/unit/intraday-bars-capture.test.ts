import test from 'node:test';
import assert from 'node:assert/strict';
import { IntradayBarsService } from '../../services/intraday-bars.service';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { prisma } from '../../lib/db';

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
    assert.equal(emptyRes.success, false);
    assert.equal(emptyRes.incomplete, 1);
    assert.equal(emptyRes.reason, 'incomplete_bars');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ s: 'ok', candles: makeValid5mCandles('2026-12-09', 9) }), {
        status: 200,
      })) as typeof fetch;
    const shortRes = await IntradayBarsService.capture('2026-12-09', '2026-12-09', { symbols: ['INFY'] });
    assert.equal(shortRes.success, false);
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
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', { symbols });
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
