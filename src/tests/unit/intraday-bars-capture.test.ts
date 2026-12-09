import test from 'node:test';
import assert from 'node:assert/strict';
import { IntradayBarsService } from '../../services/intraday-bars.service';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { prisma } from '../../lib/db';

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
    return new Response(JSON.stringify({ s: 'ok', candles: [] }), { status: 200 });
  }) as typeof fetch;

  try {
    const res = await IntradayBarsService.capture('2026-12-09', '2026-12-09', {
      symbols: ['RELIANCE', 'TCS'],
    });
    assert.equal(res.success, true);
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
