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

test('RegimeService - #446 follow-up: during the session the regime uses completed bars only; after close it includes today', async () => {
  const original = NiftyHistoryService.getNiftyHistory;
  const originalClock = RegimeService.clock;
  const today = '2026-12-28'; // Monday
  // 40 rising sessions before today, then a deep crash bar dated today.
  const prior = Array.from({ length: 40 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const c = 1000 + i * 10;
    return { date: d.toISOString().slice(0, 10), open: c - 5, high: c + 5, low: c - 10, close: c, volume: 1 };
  });
  const todayBar = { date: today, open: 1390, high: 1390, low: 700, close: 700, volume: 1 };
  const history = [...prior, todayBar];
  (NiftyHistoryService as unknown as { getNiftyHistory: unknown }).getNiftyHistory = async () => history;
  try {
    RegimeService.clearCache();
    // 11:00 IST, session open: today's forming bar must be ignored.
    RegimeService.clock = () => new Date('2026-12-28T05:30:00Z');
    const during = await RegimeService.getMarketRegime(today);
    const expectedDuring = RegimeService.computeRegimeFromHistory(prior);
    assert.strictEqual(during.trend, expectedDuring.trend);
    assert.strictEqual(during.score, expectedDuring.score);

    // 16:30 IST, after close: today's completed bar is included (separate memo key, not the pre-close value).
    RegimeService.clock = () => new Date('2026-12-28T11:00:00Z');
    const after = await RegimeService.getMarketRegime(today);
    const expectedAfter = RegimeService.computeRegimeFromHistory(history);
    assert.strictEqual(after.trend, expectedAfter.trend);
    assert.strictEqual(after.score, expectedAfter.score);
    assert.notStrictEqual(expectedDuring.trend, expectedAfter.trend, 'fixture: the crash bar must change the regime');
  } finally {
    RegimeService.clock = originalClock;
    (NiftyHistoryService as unknown as { getNiftyHistory: unknown }).getNiftyHistory = original;
    RegimeService.clearCache();
  }
});
