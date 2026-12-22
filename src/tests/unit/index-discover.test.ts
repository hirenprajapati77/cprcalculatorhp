import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { IndexDiscoverService, INDEX_INSTRUMENTS, resolveIndexAtrHistory } from '../../services/overnight/index-discover.service';
import { INDEX_INTRA_SCORE } from '../../services/overnight/index-intra-ranking.service';
import { env } from '../../config/env';

/**
 * These tests run against HistoricalProvider's deterministic mock mode
 * (HISTORICAL_MODE unset/!= 'live' in the test environment), which needs no
 * network access. VWAP / last15m / VIX have no live source in mock mode by
 * design, so every BTST result is expected to have a null score here — that's
 * the score-safety contract working correctly, not a bug. This suite verifies
 * structure/shape and that discovery never throws or silently fabricates a
 * score, not the live scoring path.
 */
describe('IndexDiscoverService.discover', () => {
  it('scans exactly the fixed instrument list (NIFTY, BANKNIFTY, SENSEX) in both directions (LONG/SHORT) — no F&O universe loop', async () => {
    const results = await IndexDiscoverService.discover(new Date('2026-07-21T10:00:00+05:30'));
    const symbols = results.map((r) => r.symbol).sort();
    const expectedSymbols = [...INDEX_INSTRUMENTS, ...INDEX_INSTRUMENTS].map((i) => i.symbol).sort();
    assert.deepEqual(symbols, expectedSymbols);
  });

  it('returns IGNORE classification with null score in mock mode (no live VWAP/VIX) for both directions', async () => {
    const results = await IndexDiscoverService.discover(new Date('2026-07-21T10:00:00+05:30'));
    for (const r of results) {
      assert.ok(r.direction === 'LONG' || r.direction === 'SHORT');
      assert.equal(r.score, null);
      assert.equal(r.confidence, null);
      assert.equal(r.classification, 'IGNORE');
      assert.equal(r.signalType, 'NO_TRADE');
      assert.equal(r.entry, null);
      assert.equal(r.stopLoss, null);
      assert.equal(r.target, null);
      assert.ok(Array.isArray(r.reasons));
      assert.ok(r.reasons.length > 0);
      assert.equal(r.riskReward, null);
    }
  });

  it('never throws on a weekend date — returns empty or safely skips non-trading days', async () => {
    // 2026-07-25 is a Saturday.
    await assert.doesNotReject(() => IndexDiscoverService.discover(new Date('2026-07-25T10:00:00+05:30')));
  });

  it('produces valid IST signalDate (YYYY-MM-DD) and stable discoveryStart signalTime', async () => {
    const results = await IndexDiscoverService.discover(new Date('2026-07-21T10:00:00+05:30'));
    for (const r of results) {
      assert.match(r.signalDate, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(r.signalTime, /^\d{2}:\d{2}$/);
      // Stable per-day time — not wall-clock minute — so upserts do not flood.
      assert.equal(r.signalTime, '15:10');
    }
  });
});

describe('IndexDiscoverService.getIndiaVixState', () => {
  it('returns vixCalm null in mock mode (score-safety INVALID path)', async () => {
    const state = await IndexDiscoverService.getIndiaVixState(new Date('2026-07-21T10:00:00+05:30'));
    assert.equal(state.elevated, false);
    assert.equal(state.vixCalm, null);
    assert.equal(state.latestClose, null);
  });
});

describe('resolveIndexAtrHistory', () => {
  const bars = [
    { date: '2026-07-20', high: 11, low: 9, close: 10 },
    { date: '2026-07-21', high: 12, low: 10, close: 11 },
    { date: '2026-07-22', high: 13, low: 11, close: 12 },
  ];

  it('returns only bars strictly before the replay date', () => {
    const result = resolveIndexAtrHistory(bars, '2026-07-22');
    assert.deepEqual(result.map((b) => b.date), ['2026-07-20', '2026-07-21']);
  });

  it('returns an empty list when the replay date is the earliest bar — no look-ahead fallback', () => {
    const result = resolveIndexAtrHistory(bars, '2026-07-20');
    assert.deepEqual(result, []);
  });

  it('keeps bars before the evaluated day and drops the evaluated day itself', () => {
    const result = resolveIndexAtrHistory(bars, '2026-07-21');
    assert.deepEqual(result.map((b) => b.date), ['2026-07-20']);
  });
});

describe('IndexDiscoverService.resolveIndexSessionCandles', () => {
  const history = [
    { date: '2026-07-18', open: 1, high: 2, low: 0.5, close: 1.5, volume: 0 },
    { date: '2026-07-21', open: 10, high: 12, low: 9, close: 11, volume: 0 },
  ];

  it('uses live session as today when hasLive', () => {
    const resolved = IndexDiscoverService.resolveIndexSessionCandles(
      history,
      {
        hasLive: true,
        ltp: 100,
        open: 98,
        high: 101,
        low: 97,
        previousClose: 99,
      },
      new Date('2026-07-22T10:00:00+05:30')
    );
    assert.ok(resolved);
    assert.equal(resolved!.today.close, 100);
    assert.equal(resolved!.yesterday.date, '2026-07-21');
    assert.equal(resolved!.usesLiveSession, true);
  });

  it('uses prior completed session as yesterday when live daily history already includes today', () => {
    const liveHistory = [
      ...history,
      { date: '2026-07-22', open: 20, high: 25, low: 19, close: 24, volume: 0 },
    ];
    const resolved = IndexDiscoverService.resolveIndexSessionCandles(
      liveHistory,
      {
        hasLive: true,
        ltp: 24.5,
        open: 20,
        high: 25,
        low: 19,
        previousClose: 11,
      },
      new Date('2026-07-22T10:00:00+05:30')
    );

    assert.ok(resolved);
    assert.equal(resolved!.today.close, 24.5);
    assert.equal(resolved!.yesterday.date, '2026-07-21');
    assert.equal(resolved!.usesLiveSession, true);
  });

  it('uses last completed bar as today after EOD when live unavailable', () => {
    const eodHistory = [
      ...history,
      { date: '2026-07-22', open: 20, high: 22, low: 19, close: 21, volume: 0 },
    ];
    const resolved = IndexDiscoverService.resolveIndexSessionCandles(
      eodHistory,
      { hasLive: false, ltp: null, open: null, high: null, low: null, previousClose: null },
      new Date('2026-07-22T18:00:00+05:30')
    );
    assert.ok(resolved);
    assert.equal(resolved!.today.close, 21);
    assert.equal(resolved!.yesterday.date, '2026-07-21');
    assert.equal(resolved!.usesLiveSession, false);
  });

  it('returns null mid-session without live feed (score-safety)', () => {
    const resolved = IndexDiscoverService.resolveIndexSessionCandles(
      history,
      { hasLive: false, ltp: null, open: null, high: null, low: null, previousClose: null },
      new Date('2026-07-22T10:00:00+05:30')
    );
    assert.equal(resolved, null);
  });
});

describe('IndexDiscoverService.resolvePreviousCompletedCandle', () => {
  it('returns n-2 when the latest daily candle is today', () => {
    const history = [
      { date: '2026-07-20', open: 1, high: 2, low: 0.5, close: 1.5, volume: 0 },
      { date: '2026-07-21', open: 10, high: 12, low: 9, close: 11, volume: 0 },
      { date: '2026-07-22', open: 20, high: 25, low: 19, close: 24, volume: 0 },
    ];

    const candle = IndexDiscoverService.resolvePreviousCompletedCandle(
      history,
      new Date('2026-07-22T10:00:00+05:30')
    );

    assert.equal(candle?.date, '2026-07-21');
  });

  it('returns the latest candle when history has not rolled into today yet', () => {
    const history = [
      { date: '2026-07-20', open: 1, high: 2, low: 0.5, close: 1.5, volume: 0 },
      { date: '2026-07-21', open: 10, high: 12, low: 9, close: 11, volume: 0 },
    ];

    const candle = IndexDiscoverService.resolvePreviousCompletedCandle(
      history,
      new Date('2026-07-22T10:00:00+05:30')
    );

    assert.equal(candle?.date, '2026-07-21');
  });
});

describe('IndexDiscoverService.mapIntraClassification', () => {
  it('maps scores onto INDEX_* using INTRA floors (75 / 60 / 40)', () => {
    assert.equal(IndexDiscoverService.mapIntraClassification(75), 'INDEX_STRONG');
    assert.equal(IndexDiscoverService.mapIntraClassification(INDEX_INTRA_SCORE.STRONG), 'INDEX_STRONG');
    assert.equal(IndexDiscoverService.mapIntraClassification(65), 'INDEX_READY');
    assert.equal(IndexDiscoverService.mapIntraClassification(INDEX_INTRA_SCORE.READY), 'INDEX_READY');
    assert.equal(IndexDiscoverService.mapIntraClassification(45), 'INDEX_WATCH');
    assert.equal(IndexDiscoverService.mapIntraClassification(INDEX_INTRA_SCORE.WATCH), 'INDEX_WATCH');
    assert.equal(IndexDiscoverService.mapIntraClassification(39), 'IGNORE');
    assert.equal(IndexDiscoverService.mapIntraClassification(10), 'IGNORE');
  });
});

describe('IndexDiscoverService.discoverIntraday', () => {
  it('returns empty on weekend — does not fabricate INTRA rows', async () => {
    // 2026-07-25 is a Saturday.
    const results = await IndexDiscoverService.discoverIntraday(new Date('2026-07-25T10:00:00+05:30'));
    assert.deepEqual(results, []);
  });

  it('never throws on a weekday and only emits INDEX_* classifications', async () => {
    const results = await IndexDiscoverService.discoverIntraday(new Date('2026-07-21T10:00:00+05:30'));
    for (const r of results) {
      assert.match(r.classification, /^(INDEX_STRONG|INDEX_READY|INDEX_WATCH|IGNORE)$/);
      assert.match(r.signalType, /^(CALL_BUY|PUT_BUY|NO_TRADE)$/);
      assert.ok(Array.isArray(r.reasons));
      // Mock mode never has a live tick (live.hasLive is always false here), so
      // every row must disclose it's using the daily-close LTP proxy - never
      // silently imply a real-time quote it doesn't have.
      assert.ok(
        r.reasons?.some((x: string) => x.startsWith('LTP proxy: last close')),
        `expected fallback-disclosure reason on row for ${r.symbol ?? '(unknown symbol)'}`
      );
      // IGNORE must never advertise trade levels (even if BULLISH/BEARISH fired).
      if (r.classification === 'IGNORE') {
        assert.equal(r.entry, null);
        assert.equal(r.stopLoss, null);
        assert.equal(r.target, null);
        assert.equal(r.signalType, 'NO_TRADE');
      }
    }
  });
});

describe('IndexDiscoverService.discover - Gating Flags', () => {
  const originalBtst = env.INDEX_BTST_ENABLED;
  const originalStbt = env.INDEX_STBT_ENABLED;

  afterEach(() => {
    env.INDEX_BTST_ENABLED = originalBtst;
    env.INDEX_STBT_ENABLED = originalStbt;
  });

  it('gating INDEX_BTST_ENABLED=false filters out all LONG results, leaves SHORT intact', async () => {
    env.INDEX_BTST_ENABLED = false;
    env.INDEX_STBT_ENABLED = true;
    const results = await IndexDiscoverService.discover(new Date('2026-07-21T10:00:00+05:30'));
    
    // B4 fix: kill switch now returns IGNORE signals (not empty array) so the upsert
    // can overwrite stale DB signals. Filter by IGNORE classification for LONG.
    const longSignals = results.filter(r => r.direction === 'LONG');
    const shortSignals = results.filter(r => r.direction === 'SHORT');
    
    // All LONG signals must be IGNORE (kill switch nullified them)
    assert.ok(longSignals.every(r => r.classification === 'IGNORE'),
      'All LONG signals must be IGNORE when INDEX_BTST_ENABLED=false');
    assert.equal(shortSignals.length, INDEX_INSTRUMENTS.length);
  });

  it('suppresses BTST LONG on Fridays due to weekend gap risk gate while allowing SHORT', async () => {
    // 2026-07-24 is a Friday
    const fridayDate = new Date('2026-07-24T10:00:00+05:30');
    const results = await IndexDiscoverService.discover(fridayDate);

    const longSignals = results.filter(r => r.direction === 'LONG');
    const shortSignals = results.filter(r => r.direction === 'SHORT');

    assert.equal(longSignals.length, INDEX_INSTRUMENTS.length);
    assert.ok(
      longSignals.every(r => r.classification === 'IGNORE'),
      'All Friday LONG signals must be IGNORE'
    );
    assert.ok(
      longSignals.every(r => r.reasons.some(reason => reason.includes('Friday gate active'))),
      'All Friday LONG signals must cite Friday gate active'
    );
    assert.equal(shortSignals.length, INDEX_INSTRUMENTS.length);
  });


  it('gating INDEX_STBT_ENABLED=false filters out all SHORT results, leaves LONG intact', async () => {
    env.INDEX_BTST_ENABLED = true;
    env.INDEX_STBT_ENABLED = false;
    const results = await IndexDiscoverService.discover(new Date('2026-07-21T10:00:00+05:30'));
    
    const longSignals = results.filter(r => r.direction === 'LONG');
    const shortSignals = results.filter(r => r.direction === 'SHORT');
    
    assert.equal(longSignals.length, INDEX_INSTRUMENTS.length);
    // All SHORT signals must be IGNORE (kill switch nullified them)
    assert.ok(shortSignals.every(r => r.classification === 'IGNORE'),
      'All SHORT signals must be IGNORE when INDEX_STBT_ENABLED=false');
  });

  it('gating both false filters out both directions entirely', async () => {
    env.INDEX_BTST_ENABLED = false;
    env.INDEX_STBT_ENABLED = false;
    const results = await IndexDiscoverService.discover(new Date('2026-07-21T10:00:00+05:30'));
    
    // All results must be IGNORE when both kill switches are off
    assert.ok(results.every(r => r.classification === 'IGNORE'),
      'All signals must be IGNORE when both kill switches are false');
  });

  it('both flags default to true and preserve existing behaviour', async () => {
    env.INDEX_BTST_ENABLED = true;
    env.INDEX_STBT_ENABLED = true;
    const results = await IndexDiscoverService.discover(new Date('2026-07-21T10:00:00+05:30'));
    
    const longSignals = results.filter(r => r.direction === 'LONG');
    const shortSignals = results.filter(r => r.direction === 'SHORT');
    
    assert.equal(longSignals.length, INDEX_INSTRUMENTS.length);
    assert.equal(shortSignals.length, INDEX_INSTRUMENTS.length);
  });

  it('resolvePreviousCompletedCandle handles empty history, matching today date, and prior dates', () => {
    assert.equal(IndexDiscoverService.resolvePreviousCompletedCandle([], new Date('2026-09-09T10:00:00+05:30')), null);

    const history = [
      { date: '2026-09-07', open: 100, high: 105, low: 95, close: 102, volume: 1000 },
      { date: '2026-09-08', open: 102, high: 108, low: 101, close: 106, volume: 1200 },
    ];
    // Today is 2026-09-09 (not in history) -> returns last element
    const res1 = IndexDiscoverService.resolvePreviousCompletedCandle(history, new Date('2026-09-09T10:00:00+05:30'));
    assert.equal(res1?.date, '2026-09-08');

    // If today (2026-09-08) is last in history -> returns history[n-2]
    const res2 = IndexDiscoverService.resolvePreviousCompletedCandle(history, new Date('2026-09-08T10:00:00+05:30'));
    assert.equal(res2?.date, '2026-09-07');

    // Single item where date matches today -> returns null
    const singleHistory = [{ date: '2026-09-08', open: 100, high: 105, low: 95, close: 102, volume: 1000 }];
    const res3 = IndexDiscoverService.resolvePreviousCompletedCandle(singleHistory, new Date('2026-09-08T10:00:00+05:30'));
    assert.equal(res3, null);
  });

  it('clearRequestMemo executes cleanly without throwing', () => {
    assert.doesNotThrow(() => IndexDiscoverService.clearRequestMemo());
  });
});

