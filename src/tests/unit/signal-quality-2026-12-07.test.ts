import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { overnightScoreV2, OVERNIGHT_V2_POINTS } from '../../lib/overnight-score-v2';
import { buildSignalEventRows } from '../../services/signal-event.service';
import { fyersCandlesToStoredBars, storedToBars } from '../../services/intraday-bars.service';
import { isNiftyAligned, niftyReturnSeries, REPLAY_CONFIGS } from '../../lib/intraday-replay';

const bd = (o: Partial<Record<string, number>>) =>
  ({ vdu: 0, cprNarrow: 0, higherValue: 0, vwap: 0, liquidity: 0, closeStrength: 0, trendConfluence: 0, ...o }) as never;

describe('overnightScoreV2 (shadow)', () => {
  it('all v2 rules firing = 130 for LONG and SHORT', () => {
    const all = bd({ vdu: 20, cprNarrow: 30, higherValue: 20, vwap: 20, liquidity: 20, closeStrength: 20 });
    assert.equal(overnightScoreV2(all, 'LONG'), 130);
    assert.equal(overnightScoreV2(all, 'SHORT'), 130);
  });
  it('narrow CPR and higher value carry no weight', () => {
    assert.equal(overnightScoreV2(bd({ cprNarrow: 30, higherValue: 20 }), 'LONG'), 0);
  });
  it('VDU counts for LONG only', () => {
    assert.equal(overnightScoreV2(bd({ vdu: 20 }), 'LONG'), Math.round((25 / 80) * 130));
    assert.equal(overnightScoreV2(bd({ vdu: 20 }), 'SHORT'), 0);
  });
  it('weights match the documented policy', () => {
    assert.deepEqual(OVERNIGHT_V2_POINTS.LONG, { vdu: 25, cprNarrow: 0, higherValue: 0, vwap: 20, liquidity: 20, closeStrength: 15 });
  });
});

describe('buildSignalEventRows', () => {
  it('records only BREAKOUT/BREAKDOWN/ORB signals with finite fields', () => {
    const rows = buildSignalEventRows(
      [
        { symbol: ' TCS ', signals: ['BREAKOUT', 'NARROW_CPR', 'ORB_LONG'], ltp: 4000, entry: 3990, sl: NaN, target: 4100, score: 72 },
        { symbol: 'INFY', signals: ['NARROW_CPR'], ltp: 1500 },
        { symbol: 'BAD', signals: ['BREAKDOWN'], ltp: 0 },
      ],
      '2026-12-07',
      600
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.signal), ['BREAKOUT', 'ORB_LONG']);
    assert.equal(rows[0]!.symbol, 'TCS');
    assert.equal(rows[0]!.sl, null);
    assert.equal(rows[0]!.source, 'LIVE');
    assert.equal(rows[0]!.minuteOfDay, 600);
  });
});

describe('fyersCandlesToStoredBars', () => {
  it('groups by IST date, keeps 09:15–15:25 only, sorts, drops bad rows', () => {
    // 2026-12-07 09:15 IST = 03:45 UTC
    const t0 = Date.UTC(2026, 11, 7, 3, 45) / 1000;
    const out = fyersCandlesToStoredBars([
      [t0 + 300, 101, 102, 100, 101.5, 900],
      [t0, 100, 101, 99, 100.5, 1000],
      [t0 - 300, 99, 99, 99, 99, 5], // 09:10 pre-open: dropped
      [t0 + 600, 0, 1, 1, 1, 1], // bad price: dropped
      [t0 + 6.25 * 3600, 1, 1, 1, 1, 1], // 15:30: dropped
    ]);
    const bars = out.get('2026-12-07')!;
    assert.equal(out.size, 1);
    assert.deepEqual(bars.map((b) => b[0]), [555, 560]);
    assert.equal(storedToBars(bars)[0]!.c, 100.5);
    assert.deepEqual(storedToBars('junk'), []);
  });
});

describe('NIFTY alignment helpers', () => {
  it('isNiftyAligned', () => {
    assert.equal(isNiftyAligned('LONG', 0.3), true);
    assert.equal(isNiftyAligned('LONG', -0.1), false);
    assert.equal(isNiftyAligned('SHORT', -0.1), true);
    assert.equal(isNiftyAligned('SHORT', null), false);
  });
  it('niftyReturnSeries uses prior day close and bar-end minutes (no look-ahead)', () => {
    const at = niftyReturnSeries([
      { date: '2026-12-04', bars: [{ m: 920, o: 100, h: 100, l: 100, c: 100, v: 1 }] },
      {
        date: '2026-12-07',
        bars: [
          { m: 555, o: 100, h: 102, l: 100, c: 101, v: 1 },
          { m: 560, o: 101, h: 101, l: 98, c: 99, v: 1 },
        ],
      },
    ]);
    assert.equal(at('2026-12-07', 559), null); // first bar not closed yet
    assert.equal(at('2026-12-07', 560), 1);
    assert.equal(at('2026-12-07', 600), -1);
    assert.equal(at('2026-12-04', 930), null); // no prior day
  });
  it('BEFORE config is production (full-day raw gate, CPR-level entry)', () => {
    assert.deepEqual(REPLAY_CONFIGS.BEFORE, { gate: 'FULL_DAY_RAW', entry: 'CPR_LEVEL' });
  });
});
