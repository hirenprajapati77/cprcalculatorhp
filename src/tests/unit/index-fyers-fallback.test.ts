import test from 'node:test';
import assert from 'node:assert/strict';
import { fyersCandlesToYahooChart, fyersIndexSymbol, fyersIndexDailyHistory } from '../../services/overnight/index-fyers-fallback';
import { IndexDiscoverService } from '../../services/overnight/index-discover.service';
import { parseIndexIntradayMetricsFromChart } from '../../services/overnight/index-intraday.util';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { env } from '../../config/env';
import { notifyCriticalJobFailure } from '../../services/scheduler/market-cron.scheduler';
import { TelegramService } from '../../services/alert/telegram.service';
import { __resetFyersRateLimiterForTests } from '../../lib/fyers-rate-limiter';

// 2027-01-04 (Mon) 09:15 IST = 03:45 UTC
const t0 = Date.UTC(2027, 0, 4, 3, 45) / 1000;
const bars = Array.from({ length: 70 }, (_, i) => {
  const c = 24000 + i * 2;
  return [t0 + i * 300, c - 3, c + 5, c - 6, c, 0] as [number, number, number, number, number, number];
});

test('fyersIndexSymbol maps platform names to Fyers index symbols', () => {
  assert.equal(fyersIndexSymbol('NIFTY'), 'NSE:NIFTY50-INDEX');
  assert.equal(fyersIndexSymbol('BANKNIFTY'), 'NSE:NIFTYBANK-INDEX');
  assert.equal(fyersIndexSymbol('SENSEX'), 'BSE:SENSEX-INDEX');
});

test('Fyers 5m bars shaped as a Yahoo chart feed the live-session parser', async () => {
  const chart = fyersCandlesToYahooChart(bars, 23950);
  assert.ok(chart);
  const prevMode = env.HISTORICAL_MODE;
  (env as unknown as Record<string, unknown>).HISTORICAL_MODE = 'live';
  try {
    // 15:10 IST
    const at = new Date(Date.UTC(2027, 0, 4, 9, 40));
    const live = await IndexDiscoverService.getLiveIndexSession('^NSEI', at, chart);
    assert.equal(live.hasLive, true);
    assert.equal(live.previousClose, 23950);
    assert.equal(live.open, bars[0]![1]);
    assert.equal(live.ltp, bars[bars.length - 1]![4]);
    assert.equal(live.high, Math.max(...bars.map((b) => b[2])));
    const metrics = parseIndexIntradayMetricsFromChart(chart, at);
    assert.equal(metrics.hasIntraday, true);
  } finally {
    (env as unknown as Record<string, unknown>).HISTORICAL_MODE = prevMode;
  }
  assert.equal(fyersCandlesToYahooChart([], 1), null);
});

test('fyersIndexDailyHistory parses Fyers daily candles (oldest first) and fails soft', async () => {
  __resetFyersRateLimiterForTests();
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFetch = global.fetch;
  FyersAuthService.getAccessToken = async () => 'tok';
  FyersAuthService.getCredentials = () => ({ appId: 'APP-100', secretId: 'x', redirectUrl: 'http://localhost' });
  let url = '';
  global.fetch = (async (u: string | URL) => {
    url = String(u);
    return new Response(JSON.stringify({ s: 'ok', candles: [[t0 + 86400, 2, 3, 1, 2.5, 0], [t0, 1, 2, 0.5, 1.5, 0]] }), { status: 200 });
  }) as typeof fetch;
  try {
    const h = await fyersIndexDailyHistory('NIFTY', new Date(Date.UTC(2026, 11, 1)), new Date(Date.UTC(2027, 0, 6)));
    assert.match(url, /symbol=NSE%3ANIFTY50-INDEX&resolution=D/);
    assert.equal(h.length, 2);
    assert.ok(h[0]!.date < h[1]!.date);
    global.fetch = (async () => new Response('x', { status: 500 })) as typeof fetch;
    assert.deepEqual(await fyersIndexDailyHistory('NIFTY', new Date(), new Date()), []);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    global.fetch = origFetch;
    __resetFyersRateLimiterForTests();
  }
});

test('critical job failure alert: once per job per day, ignores non-critical jobs', async () => {
  const orig = TelegramService.sendMessage;
  const sent: string[] = [];
  TelegramService.sendMessage = async (t: string) => {
    sent.push(t);
    return { ok: true };
  };
  try {
    const day = new Date(Date.UTC(2027, 0, 4, 9, 40));
    assert.equal(await notifyCriticalJobFailure('btst-alert', 'boom', day), true);
    assert.equal(await notifyCriticalJobFailure('btst-alert', 'boom again', day), false);
    assert.equal(await notifyCriticalJobFailure('daily-history-warmup', 'x', day), false);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /SYSTEM JOB FAILED[\s\S]*btst-alert/);
  } finally {
    TelegramService.sendMessage = orig;
  }
});

test('B1: Yahoo history that THROWS returns null in live mode (so the Fyers fallback runs); mock mode rethrows', async () => {
  const { HistoricalProvider } = await import('../../services/backtest/historical.provider');
  const orig = HistoricalProvider.getHistory;
  HistoricalProvider.getHistory = async () => {
    throw new Error('Live fetch HTTP 429');
  };
  try {
    const r = await IndexDiscoverService.loadYahooHistory('^NSEI', new Date(), new Date(), true);
    assert.equal(r, null);
    await assert.rejects(() => IndexDiscoverService.loadYahooHistory('^NSEI', new Date(), new Date(), false), /429/);
  } finally {
    HistoricalProvider.getHistory = orig;
  }
});

test('B1: discover source routes Yahoo history through loadYahooHistory in both the 15:10 and intraday paths', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(require.resolve('../../services/overnight/index-discover.service.ts'), 'utf8');
  // No direct index HistoricalProvider.getHistory call may remain (it throws on Yahoo failure). VIX has its own try/catch.
  const direct = src.split('\n').filter((l) => l.includes('HistoricalProvider.getHistory(') && !l.includes('return await') && !l.includes('^INDIAVIX'));
  assert.deepEqual(direct, []);
  assert.equal((src.match(/this\.loadYahooHistory\(/g) ?? []).length, 2);
  assert.match(src, /fyersIndex5mChart\(instrument\.symbol, dateStr, prevClose, 'optional'\)/);
});
