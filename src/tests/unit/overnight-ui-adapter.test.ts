import { describe, it } from 'node:test';
import { strict as assert } from 'assert';
import type { OvernightSignal } from '@prisma/client';
import {
  overnightSignalToBtstUi,
  buildInsightsFromOvernight,
  selectTradableOvernightPicks,
  compareOvernightPickRows,
  compareLatestScanBySymbol,
  filterOvernightByUniverse,
  OVERNIGHT_PICK_RULES,
  rowsFromLatestScan,
} from '../../services/overnight/overnight-ui-adapter';
import { BTST_CLOCK } from '../../lib/market-hours';

function makeSignal(partial: Partial<OvernightSignal>): OvernightSignal {
  return {
    id: '1',
    symbol: 'RELIANCE',
    signalDate: '2026-07-08',
    signalTime: BTST_CLOCK.confirmStart,
    direction: 'LONG',
    instrumentType: null,
    entry: 1000,
    stopLoss: 980,
    target: 1040,
    overnightScore: 90,
    expectedGap: 1.2,
    expectedMove: 2.4,
    confidence: 70,
    exitStrategy: 'EOD',
    actualExit: null,
    actualReturn: null,
    executed: false,
    classification: 'BTST_READY',
    freezeTime: null,
    rejectionReason: null,
    historyQuality: 100,
    liquidityQuality: 100,
    eventRisk: 0,
    regimeFit: 100,
    conflictConfidence: 100,
    qualityModelVersion: 1,
    qualityBucket: 'TRADEABLE',
    qualityReasons: null,
    eventRiskReason: null,
    relativeStrength: 1,
    slippageModelVersion: null,
    regimeSnapshot: null,
    createdAt: new Date('2026-07-08T09:50:00.000Z'),
    ...partial,
  };
}

describe('overnight-ui-adapter (Phase H)', () => {
  it('maps OvernightSignal into BTST UI DTO with advanced metadata', () => {
    const ui = overnightSignalToBtstUi(makeSignal({}));
    assert.strictEqual(ui.tag, 'LONG');
    assert.strictEqual(ui.longScore, 90);
    assert.strictEqual(ui.shortScore, 0);
    assert.strictEqual(ui.engine, 'advanced');
    assert.strictEqual(ui.classification, 'BTST_READY');
    assert.strictEqual(ui.rr, '2.00');
  });

  it('selects TRADEABLE READY+ picks and respects STBT suppression', () => {
    const signals = [
      makeSignal({ symbol: 'A', overnightScore: 100, classification: 'STRONG_BTST' }),
      makeSignal({
        symbol: 'B',
        direction: 'SHORT',
        overnightScore: 95,
        classification: 'STBT_READY',
      }),
      makeSignal({
        symbol: 'C',
        overnightScore: 70,
        classification: 'WATCH',
        qualityBucket: 'WATCHLIST',
      }),
    ];

    const open = selectTradableOvernightPicks(signals, { take: 5, suppressShort: false });
    assert.strictEqual(open.longs.length, 1);
    assert.strictEqual(open.shorts.length, 1);

    const suppressed = selectTradableOvernightPicks(signals, { take: 5, suppressShort: true });
    assert.strictEqual(suppressed.longs.length, 1);
    assert.strictEqual(suppressed.shorts.length, 0);

    const insights = buildInsightsFromOvernight(signals);
    assert.ok(insights.strongSignal >= 1);
    assert.strictEqual(insights.totalLong, 2);
    assert.strictEqual(insights.totalShort, 1);
  });

  it('compareOvernightPickRows prefers higher score then newer signalTime', () => {
    const highScore = makeSignal({ signalTime: '15:10', overnightScore: 110 });
    const freshLower = makeSignal({ signalTime: '15:25', overnightScore: 95 });
    assert.ok(compareOvernightPickRows(highScore, freshLower) < 0, '110 beats 95 regardless of time');
    assert.ok(compareOvernightPickRows(freshLower, highScore) > 0);
    const tieScoreA = makeSignal({ symbol: 'A', signalTime: '15:10', overnightScore: 90 });
    const tieScoreB = makeSignal({ symbol: 'B', signalTime: '15:25', overnightScore: 90 });
    assert.ok(compareOvernightPickRows(tieScoreB, tieScoreA) < 0, 'same score → fresher time wins');
  });

  it('compareLatestScanBySymbol prefers newer signalTime for same-symbol dedup', () => {
    const older = makeSignal({ signalTime: '15:10', overnightScore: 110 });
    const newer = makeSignal({ signalTime: '15:25', overnightScore: 95 });
    assert.ok(compareLatestScanBySymbol(newer, older) < 0, '15:25 rescan wins over 15:10');
  });

  it('ranks by score across symbols; fresher scan only breaks ties', () => {
    const signals = [
      makeSignal({
        id: '1',
        symbol: 'STALE_HIGH',
        signalTime: '15:10',
        overnightScore: 95,
        classification: 'STRONG_BTST',
      }),
      makeSignal({
        id: '2',
        symbol: 'FRESH_LOWER',
        signalTime: '15:25',
        overnightScore: 88,
        classification: 'BTST_READY',
      }),
    ];
    const { longs } = selectTradableOvernightPicks(signals, { take: 2, suppressShort: true });
    assert.deepEqual(
      longs.map((s) => s.symbol),
      ['STALE_HIGH', 'FRESH_LOWER'],
      'score-95 @ 15:10 outranks score-88 @ 15:25'
    );
  });

  it('dedupes by symbol so rescans cannot fill both top-N slots', () => {
    const signals = [
      makeSignal({
        id: '1',
        symbol: 'JIOFIN',
        signalTime: '15:10',
        overnightScore: 110,
        classification: 'STRONG_BTST',
      }),
      makeSignal({
        id: '2',
        symbol: 'JIOFIN',
        signalTime: '15:15',
        overnightScore: 105,
        classification: 'BTST_READY',
      }),
      makeSignal({
        id: '3',
        symbol: 'DIXON',
        signalTime: '15:10',
        overnightScore: 100,
        classification: 'BTST_READY',
      }),
      makeSignal({
        id: '4',
        symbol: 'RELIANCE',
        signalTime: '15:10',
        overnightScore: 92,
        classification: 'BTST_READY',
      }),
    ];

    const { longs } = selectTradableOvernightPicks(signals, { take: 2, suppressShort: true });
    assert.deepEqual(
      longs.map((s) => s.symbol),
      ['JIOFIN', 'DIXON'],
      'second slot must be the next distinct symbol, not a rescan of #1'
    );
    assert.strictEqual(longs[0].overnightScore, 105, 'keeps latest scan row for duplicate symbol');
    assert.strictEqual(longs[0].signalTime, '15:15');
  });

  it('review 2026-12-27: a later downgrade wins over an older TRADEABLE row (no stale pick)', () => {
    const signals = [
      makeSignal({ id: 'a1', symbol: 'ABC', signalTime: '15:25', overnightScore: 80, qualityBucket: 'WATCHLIST' }),
      makeSignal({ id: 'a2', symbol: 'ABC', signalTime: '15:10', overnightScore: 90, qualityBucket: 'TRADEABLE' }),
      makeSignal({ id: 'b1', symbol: 'XYZ', signalTime: '15:25', overnightScore: 88, classification: 'WATCH' }),
      makeSignal({ id: 'b2', symbol: 'XYZ', signalTime: '15:10', overnightScore: 95, classification: 'STRONG_BTST' }),
      makeSignal({ id: 'c1', symbol: 'DEF', signalTime: '15:10', overnightScore: 86 }),
    ];
    const { longs } = selectTradableOvernightPicks(signals, { minScore: 85, take: 5, suppressShort: true });
    assert.deepEqual(longs.map((s) => s.id), ['c1'], 'ABC (now WATCHLIST) and XYZ (now WATCH) must not be picked');
  });

  it('review 2026-12-31: a stock that flipped to SHORT in a later scan keeps no stale LONG pick', () => {
    // The stock scan writes one row per symbol (its final direction). This test previously asserted the
    // opposite (the older LONG row was picked), which let a stale opposite-direction signal through.
    const signals = [
      makeSignal({ id: 's', symbol: 'ABC', signalTime: '15:25', direction: 'SHORT', classification: 'STBT_READY', qualityBucket: 'TRADEABLE' }),
      makeSignal({ id: 'l', symbol: 'ABC', signalTime: '15:10', direction: 'LONG' }),
      makeSignal({ id: 'x', symbol: 'XYZ', signalTime: '15:10', direction: 'LONG' }),
    ];
    const { longs, shorts } = selectTradableOvernightPicks(signals, { take: 2 });
    assert.deepEqual(longs.map((s) => s.id), ['x'], 'ABC LONG from 15:10 is stale');
    assert.deepEqual(shorts.map((s) => s.id), ['s']);
  });

  it('review 2026-12-31: rows from the same (latest) scan in both directions are both kept', () => {
    const signals = [
      makeSignal({ id: 'l', symbol: 'ABC', signalTime: '15:25', direction: 'LONG' }),
      makeSignal({ id: 's', symbol: 'ABC', signalTime: '15:25', direction: 'SHORT', classification: 'STBT_READY' }),
      makeSignal({ id: 'old', symbol: 'ABC', signalTime: '15:10', direction: 'SHORT', classification: 'STRONG_STBT', overnightScore: 99 }),
    ];
    assert.deepEqual(rowsFromLatestScan(signals).map((s) => s.id).sort(), ['l', 's']);
  });

  it('owner decision 2026-12-27: alert and journal share one pick rule set (85, top 2)', () => {
    assert.deepEqual({ ...OVERNIGHT_PICK_RULES }, { minScore: 85, take: 2 });
  });

  it('filterOvernightByUniverse respects NSE_FNO, ALL, and specific universes', () => {
    const signals = [
      makeSignal({ symbol: 'NIFTY' }),
      makeSignal({ symbol: 'RELIANCE' }),
    ];
    assert.equal(filterOvernightByUniverse(signals, 'NSE_FNO').length, 2);
    assert.equal(filterOvernightByUniverse(signals, 'ALL').length, 2);
    assert.equal(filterOvernightByUniverse(signals, '').length, 2);
  });

  it('handles NEUTRAL_CONFLICT and weak tags in overnightSignalToBtstUi', () => {
    const uiConflict = overnightSignalToBtstUi(makeSignal({ classification: 'NEUTRAL_CONFLICT', direction: 'NEUTRAL_CONFLICT' }));
    assert.strictEqual(uiConflict.tag, 'NEUTRAL_CONFLICT');

    const uiWeak = overnightSignalToBtstUi(makeSignal({ direction: 'UNKNOWN_DIR' }));
    assert.strictEqual(uiWeak.tag, 'WEAK');

    const uiZeroRisk = overnightSignalToBtstUi(makeSignal({ entry: 100, stopLoss: 100, target: 120 }));
    assert.strictEqual(uiZeroRisk.rr, '0.00');
  });

  it('buildInsightsFromOvernight covers index ready, ignore, avoid, and conflict branches', () => {
    const signals = [
      makeSignal({ symbol: 'N1', classification: 'INDEX_STRONG', overnightScore: 85, direction: 'LONG' }),
      makeSignal({ symbol: 'N2', classification: 'INDEX_READY', overnightScore: 70, direction: 'LONG' }),
      makeSignal({ symbol: 'N3', classification: 'IGNORE', overnightScore: 50, direction: 'SHORT' }),
      makeSignal({ symbol: 'N4', classification: 'NEUTRAL_CONFLICT', overnightScore: 55, direction: 'LONG' }),
      makeSignal({ symbol: 'N5', classification: 'WATCH', overnightScore: 35, direction: 'SHORT' }),
      makeSignal({ symbol: 'N6', classification: 'WATCH', overnightScore: 60, direction: 'LONG' }),
    ];
    const insights = buildInsightsFromOvernight(signals);
    assert.strictEqual(insights.strongSignal, 1);
    assert.strictEqual(insights.breakoutReady, 1);
    assert.strictEqual(insights.avoid, 3); // IGNORE + NEUTRAL_CONFLICT + score < 40
    assert.strictEqual(insights.totalConflict, 1);
  });

  it('selectTradableOvernightPicks respects suppressLong flag', () => {
    const signals = [
      makeSignal({ symbol: 'A', overnightScore: 100, classification: 'STRONG_BTST' }),
    ];
    const res = selectTradableOvernightPicks(signals, { suppressLong: true });
    assert.strictEqual(res.longs.length, 0);
  });

  it('compareOvernightPickRows breaks score+time tie with symbol name', () => {
    const pickA = { symbol: 'AAPL', signalTime: '15:15', overnightScore: 90 };
    const pickB = { symbol: 'MSFT', signalTime: '15:15', overnightScore: 90 };
    assert.ok(compareOvernightPickRows(pickA, pickB) < 0, 'AAPL should come before MSFT alphabetically');
  });

  it('compareLatestScanBySymbol breaks time tie with higher score', () => {
    const low = { symbol: 'TCS', signalTime: '15:15', overnightScore: 80 };
    const high = { symbol: 'TCS', signalTime: '15:15', overnightScore: 90 };
    assert.ok(compareLatestScanBySymbol(high, low) < 0, 'Higher score wins when signal times match');
  });
});
