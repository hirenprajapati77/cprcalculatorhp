import test from 'node:test';
import assert from 'node:assert/strict';
import { HistoricalProvider } from '../../services/backtest/historical.provider';
import { RegimeService } from '../../services/overnight/regime.service';
import { GET } from '../../app/api/market-regime/route';

function rising(n: number) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = 20000 + i * 50;
    out.push({ date: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`, open: c - 20, high: c + 60, low: c - 60, close: c, volume: 1 });
  }
  return out;
}

test('/api/market-regime reports live trend and does not seed RegimeService memo', async () => {
  const orig = HistoricalProvider.getHistory;
  const origMemo = RegimeService.getMarketRegime;
  let memoCalls = 0;
  RegimeService.getMarketRegime = (async (...args: Parameters<typeof origMemo>) => {
    memoCalls++;
    return origMemo.apply(RegimeService, args);
  }) as typeof origMemo;
  HistoricalProvider.getHistory = (async () => rising(60)) as typeof orig;
  try {
    const res = await GET();
    const body = await res.json();
    assert.equal(body.reliable, true);
    assert.equal(body.trend, 'BULL');
    assert.ok(body.niftyClose > body.ema20);
    assert.equal(memoCalls, 0, 'dashboard must not call the memoized alert regime');
  } finally {
    HistoricalProvider.getHistory = orig;
    RegimeService.getMarketRegime = origMemo;
  }
});

test('/api/market-regime ignores today\'s partial bar, like RegimeService (#448)', async () => {
  const { getISTDateString } = await import('../../lib/market-hours');
  const today = getISTDateString();
  const orig = HistoricalProvider.getHistory;
  const past = rising(60).map((b, i) => ({ ...b, date: `2026-0${1 + Math.floor(i / 28)}-${String((i % 28) + 1).padStart(2, '0')}` }));
  // A crash candle today would flip the trend if it were counted.
  const todayBar = { date: today, open: 10000, high: 10000, low: 5000, close: 5000, volume: 1 };
  HistoricalProvider.getHistory = (async () => [...past, todayBar]) as typeof orig;
  try {
    const res = await GET();
    const body = await res.json();
    assert.equal(body.reliable, true);
    assert.equal(body.trend, 'BULL', 'today\'s bar must not count');
    assert.notEqual(body.asOf, today);
    assert.equal(body.niftyClose, past[past.length - 1]!.close);
  } finally {
    HistoricalProvider.getHistory = orig;
  }
});
