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

test('RegimeService - review 2026-12-27: past dates stay memoized; today refreshes after the TTL while live', async () => {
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
  const realNow = Date.now;
  try {
    RegimeService.clearCache();
    await RegimeService.getMarketRegime('2026-12-01');
    await RegimeService.getMarketRegime('2026-12-01');
    assert.strictEqual(calls, 1, 'a past date is computed once');

    // Simulate "11 minutes later": a past date is still served from the memo.
    Date.now = () => realNow() + 11 * 60 * 1000;
    await RegimeService.getMarketRegime('2026-12-01');
    assert.strictEqual(calls, 1, 'past dates never expire');
  } finally {
    Date.now = realNow;
    (NiftyHistoryService as unknown as { getNiftyHistory: unknown }).getNiftyHistory = original;
    RegimeService.clearCache();
  }
});

test('RegimeService - review 2026-12-27: a failed refresh keeps the earlier regime instead of failing closed', async () => {
  const original = NiftyHistoryService.getNiftyHistory;
  const bars = Array.from({ length: 40 }, (_, i) => ({
    date: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
    open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 1,
  }));
  let fail = false;
  (NiftyHistoryService as unknown as { getNiftyHistory: unknown }).getNiftyHistory = async () => {
    if (fail) throw new Error('fetch failed');
    return bars;
  };
  const realNow = Date.now;
  try {
    RegimeService.clearCache();
    const today = (await import('../../lib/market-hours')).getISTDateString();
    const first = await RegimeService.getMarketRegime(today);
    assert.strictEqual(first.reliable, true);
    fail = true;
    Date.now = () => realNow() + 11 * 60 * 1000; // past the intraday TTL (refresh attempted only while live)
    const second = await RegimeService.getMarketRegime(today);
    assert.strictEqual(second.reliable, true, 'never falls back to unreliable while a same-day regime exists');
    assert.strictEqual(second.trend, first.trend);
  } finally {
    Date.now = realNow;
    (NiftyHistoryService as unknown as { getNiftyHistory: unknown }).getNiftyHistory = original;
    RegimeService.clearCache();
  }
});
