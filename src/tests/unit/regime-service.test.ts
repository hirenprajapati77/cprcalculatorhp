import test from 'node:test';
import assert from 'node:assert';
import { RegimeService } from '../../services/overnight/regime.service';
import { HistoricalProvider } from '../../services/backtest/historical.provider';
import { NiftyHistoryService } from '../../services/overnight/nifty-history.service';

test('RegimeService - EMA Edge Case Fix', async (t) => {
  const originalGetHistory = HistoricalProvider.getHistory;
  
  t.afterEach(() => {
    HistoricalProvider.getHistory = originalGetHistory;
    RegimeService.clearCache();
    NiftyHistoryService.clearCache();
  });

  await t.test('length=19 returns UNRELIABLE regime (fail-closed)', async () => {
    HistoricalProvider.getHistory = async () => Array.from({ length: 19 }).map((_, i) => ({
      date: `2026-07-${i+1 < 10 ? '0'+(i+1) : i+1}`, open: 100+i, high: 102+i, low: 98+i, close: 100+i, volume: 1000
    }));

    const regime = await RegimeService.getMarketRegime('2026-07-20');
    assert.strictEqual(regime.trend, 'CHOPPY');
    assert.strictEqual(regime.score, 50);
    assert.strictEqual(regime.reliable, false);
  });

  await t.test('length=20 returns UNRELIABLE regime instead of spurious BULL', async () => {
    HistoricalProvider.getHistory = async () => Array.from({ length: 20 }).map((_, i) => ({
      date: `2026-07-${i+1 < 10 ? '0'+(i+1) : i+1}`, open: 100+i, high: 102+i, low: 98+i, close: 100+i, volume: 1000
    }));

    const regime = await RegimeService.getMarketRegime('2026-07-20');
    assert.strictEqual(regime.trend, 'CHOPPY', 'Expected UNRELIABLE (CHOPPY) due to length < 21');
    assert.strictEqual(regime.score, 50);
    assert.strictEqual(regime.reliable, false);
  });

  await t.test('length=21 computes a genuine trend (reliable)', async () => {
    HistoricalProvider.getHistory = async () => Array.from({ length: 21 }).map((_, i) => ({
      date: `2026-07-${i+1 < 10 ? '0'+(i+1) : i+1}`, open: 100+i, high: 102+i, low: 98+i, close: 100+i, volume: 1000
    }));

    const regime = await RegimeService.getMarketRegime('2026-07-20');
    assert.strictEqual(regime.trend, 'BULL', 'Expected BULL trend due to rising prices and valid EMA');
    assert.strictEqual(regime.score, 80);
    assert.strictEqual(regime.reliable, true);
  });
});

test('RegimeService - review 2026-12-27: past dates are memoized (one fetch)', async () => {
  const original = NiftyHistoryService.getNiftyHistory;
  let calls = 0;
  const bars = Array.from({ length: 40 }, (_, i) => ({
    date: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
    open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 1,
  }));
  (NiftyHistoryService as unknown as { getNiftyHistory: unknown }).getNiftyHistory = async () => {
    calls++;
    return bars;
  };
  try {
    RegimeService.clearCache();
    await RegimeService.getMarketRegime('2026-12-01');
    await RegimeService.getMarketRegime('2026-12-01');
    assert.strictEqual(calls, 1, 'a past date is computed once');
  } finally {
    (NiftyHistoryService as unknown as { getNiftyHistory: unknown }).getNiftyHistory = original;
    RegimeService.clearCache();
  }
});

test('RegimeService - #446/#448 follow-ups: today\'s regime always uses bars before today, through the real NIFTY history cache', async () => {
  const { HistoricalProvider } = await import('../../services/backtest/historical.provider');
  const originalGetHistory = HistoricalProvider.getHistory;
  const originalClock = RegimeService.clock;
  const today = '2026-12-28'; // Monday
  const prior = Array.from({ length: 40 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const c = 1000 + i * 10;
    return { date: d.toISOString().slice(0, 10), open: c - 5, high: c + 5, low: c - 10, close: c, volume: 1 };
  });
  // Pre-close the provider serves a forming bar; post-close the completed bar (a deep crash).
  const formingBar = { date: today, open: 1390, high: 1395, low: 1380, close: 1392, volume: 1 };
  const completedBar = { date: today, open: 1390, high: 1390, low: 700, close: 700, volume: 1 };
  let providerCalls = 0;
  let serveCompleted = false;
  (HistoricalProvider as unknown as { getHistory: unknown }).getHistory = async () => {
    providerCalls++;
    return [...prior, serveCompleted ? completedBar : formingBar];
  };
  (NiftyHistoryService as unknown as { memoryCache: Map<string, unknown> }).memoryCache.clear();
  try {
    RegimeService.clearCache();
    const expected = RegimeService.computeRegimeFromHistory(prior);

    RegimeService.clock = () => new Date('2026-12-28T05:30:00Z'); // 11:00 IST
    const during = await RegimeService.getMarketRegime(today);
    assert.strictEqual(during.trend, expected.trend);
    assert.strictEqual(during.score, expected.score);

    // After the close the source changes, but the NIFTY history cache still holds the pre-close array
    // (no TTL). The regime must still be the bars-before-today regime, not a mix of stale data.
    serveCompleted = true;
    RegimeService.clock = () => new Date('2026-12-28T11:00:00Z'); // 16:30 IST
    const after = await RegimeService.getMarketRegime(today);
    assert.strictEqual(after.trend, expected.trend);
    assert.strictEqual(after.score, expected.score);
    assert.ok(providerCalls <= 1, 'served from the cache; the result does not depend on it');

    // The next day, today's completed bar is a prior bar: a fresh range key fetches it.
    RegimeService.clock = () => new Date('2026-12-29T05:30:00Z');
    const nextDay = await RegimeService.getMarketRegime('2026-12-29');
    const expectedNext = RegimeService.computeRegimeFromHistory([...prior, completedBar]);
    assert.strictEqual(nextDay.trend, expectedNext.trend);
    assert.notStrictEqual(expectedNext.trend, expected.trend, 'fixture: the completed crash bar changes the regime');
  } finally {
    RegimeService.clock = originalClock;
    (HistoricalProvider as unknown as { getHistory: unknown }).getHistory = originalGetHistory;
    (NiftyHistoryService as unknown as { memoryCache: Map<string, unknown> }).memoryCache.clear();
    RegimeService.clearCache();
  }
});
