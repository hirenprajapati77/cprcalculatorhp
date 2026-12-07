import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeOrRvol,
  detectGapAndGo,
  isOrbBreakoutRvol,
  medianOpeningRangeVolume,
} from '@/lib/intraday-setups';
import { OpeningRangeVolumeService } from '@/services/opening-range-volume.service';
import { extractOpeningRangeVolumesByDate } from '@/services/overnight/fyers-intraday.util';
import {
  parseIntradaySetupShadowLines,
  scoreIntradaySetupEvents,
  summarizeIntradaySetups,
} from '@/lib/intraday-setup-shadow-outcomes';
import { ScannerService } from '@/services/scanner.service';
import { SignalService } from '@/services/signal.service';
import type { MarketStockData } from '@/services/market.service';

test('baseline: median of the last 10 positive sessions, needs >= 5', () => {
  assert.equal(medianOpeningRangeVolume([100, 200, 300, 400]), null);
  assert.deepEqual(medianOpeningRangeVolume([100, 200, 300, 400, 500]), { median: 300, sessions: 5 });
  assert.deepEqual(medianOpeningRangeVolume([0, -1, 100, 200, 300, 400, 500, 600]), { median: 350, sessions: 6 });
  // Only the 10 most recent count (input is most recent first).
  const b = medianOpeningRangeVolume([...Array(10).fill(100), ...Array(10).fill(10_000)]);
  assert.deepEqual(b, { median: 100, sessions: 10 });
});

test('OR RVOL and the ORB gate', () => {
  assert.equal(computeOrRvol(300, 150), 2);
  assert.equal(computeOrRvol(0, 150), null);
  assert.equal(computeOrRvol(300, null), null);
  assert.equal(isOrbBreakoutRvol(105, 104, 100, 2), 'LONG');
  assert.equal(isOrbBreakoutRvol(99, 104, 100, 2), 'SHORT');
  assert.equal(isOrbBreakoutRvol(102, 104, 100, 2), null, 'inside the OR');
  assert.equal(isOrbBreakoutRvol(105, 104, 100, 1.2), null, 'opening volume not elevated');
  assert.equal(isOrbBreakoutRvol(105, 104, 100, null), null, 'no baseline');
});

test('REGRESSION 2026-12-07 (TECHM-like): the old full-day ratio could not confirm, OR RVOL can', () => {
  // At 10:00 the full-day ratio needs ~13x normal pace; a 2x opening range is a strong but normal ORB.
  const orRvol = computeOrRvol(400_000, 200_000);
  assert.equal(orRvol, 2);
  assert.equal(isOrbBreakoutRvol(925, 922, 915, orRvol), 'LONG');
});

test('gap-and-go: gap held through the OR, break in gap direction, VWAP side, OR RVOL', () => {
  const base = { prevClose: 913.9, sessionOpen: 919.5, ltp: 926, orHigh: 924, orLow: 916, vwap: 921, orRvol: 1.8 };
  assert.deepEqual(detectGapAndGo(base)?.direction, 'LONG');
  assert.ok(Math.abs(detectGapAndGo(base)!.gapPct - 0.6127) < 0.001);
  assert.equal(detectGapAndGo({ ...base, orLow: 913 }), null, 'gap filled inside the OR');
  assert.equal(detectGapAndGo({ ...base, sessionOpen: 915 }), null, 'gap < 0.5%');
  assert.equal(detectGapAndGo({ ...base, vwap: 930 }), null, 'below VWAP');
  assert.equal(detectGapAndGo({ ...base, vwap: null }), null, 'no VWAP');
  assert.equal(detectGapAndGo({ ...base, orRvol: 1.2 }), null, 'opening volume not elevated');
  const short = { prevClose: 100, sessionOpen: 99, ltp: 97.5, orHigh: 99.5, orLow: 98, vwap: 98.5, orRvol: 2 };
  assert.equal(detectGapAndGo(short)?.direction, 'SHORT');
});

test('OpeningRangeVolumeService: rows from the opening candle; baselines exclude today', () => {
  const rows = OpeningRangeVolumeService.buildRows(
    [
      { symbol: 'AAA', openingCandle15m: { open: 1, high: 1, low: 1, close: 1, volume: 1234.4 } },
      { symbol: 'BBB', openingCandle15m: { open: 1, high: 1, low: 1, close: 1, volume: 0 } },
      { symbol: 'CCC', openingCandle15m: null, sessionAggregated: true },
      { symbol: 'DDD', openingCandle15m: { open: 1, high: 1, low: 1, close: 1, volume: 50 }, sessionAggregated: false },
    ] as unknown as MarketStockData[],
    '2026-12-07'
  );
  assert.deepEqual(rows.map((r) => [r.symbol, r.volume, r.source]), [
    ['AAA', BigInt(1234), 'FYERS'],
    ['DDD', BigInt(50), 'YAHOO'],
  ]);
  const hist = [
    ...['01', '02', '03', '04', '05'].map((d, i) => ({ symbol: 'AAA', date: `2026-12-${d}`, volume: BigInt(100 * (i + 1)) })),
    { symbol: 'AAA', date: '2026-12-07', volume: BigInt(9_999_999) },
    ...['01', '02'].map((d) => ({ symbol: 'BBB', date: `2026-12-${d}`, volume: BigInt(100) })),
  ];
  const b = OpeningRangeVolumeService.buildBaselines(hist, '2026-12-07');
  assert.deepEqual(b.get('AAA'), { median: 300, sessions: 5 }, "today's row never leaks into its own baseline");
  assert.equal(b.has('BBB'), false, 'fewer than 5 sessions');
});

test('extractOpeningRangeVolumesByDate takes the 09:15 candle per IST date', () => {
  const ist = (d: string, hh: number, mm: number) => Date.parse(`${d}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`) / 1000;
  const m = extractOpeningRangeVolumesByDate([
    [ist('2026-12-03', 9, 15), 1, 1, 1, 1, 500],
    [ist('2026-12-03', 9, 30), 1, 1, 1, 1, 300],
    [ist('2026-12-04', 9, 15), 1, 1, 1, 1, 700],
    [ist('2026-12-04', 10, 0), 1, 1, 1, 1, 100],
  ]);
  assert.deepEqual([...m.entries()], [
    ['2026-12-03', 500],
    ['2026-12-04', 700],
  ]);
});

test('shadow analyzer: earliest event per setup, scored vs close and OR level, bucketed', () => {
  const line = (o: Record<string, unknown>) =>
    `[IntradaySetupShadow] ${JSON.stringify({ schema: 1, symbol: 'AAA', date: '2026-12-07', windowOpen: true, orHigh: 104, orLow: 100, ...o })}`;
  const { events, badLines } = parseIntradaySetupShadowLines(
    [
      line({ setup: 'ORB_RVOL', direction: 'LONG', minuteOfDay: 600, ltp: 105, orRvol: 2.4 }),
      line({ setup: 'ORB_RVOL', direction: 'LONG', minuteOfDay: 590, ltp: 104.5, orRvol: 2.4 }),
      line({ setup: 'GAP_GO', direction: 'LONG', minuteOfDay: 590, ltp: 104.5, orRvol: 2.4, gapPct: 0.8 }),
      line({ symbol: 'BBB', setup: 'ORB_RVOL', direction: 'SHORT', minuteOfDay: 700, ltp: 99, orRvol: 1.6, windowOpen: false }),
      '[IntradaySetupShadow] {bad',
    ].join('\n')
  );
  assert.equal(badLines, 1);
  assert.equal(events.length, 3);
  assert.equal(events.find((e) => e.setup === 'ORB_RVOL' && e.symbol === 'AAA')!.minuteOfDay, 590);
  const scored = scoreIntradaySetupEvents(events, (s) => (s === 'AAA' ? 107 : 100.5));
  const aaa = scored.find((e) => e.setup === 'ORB_RVOL' && e.symbol === 'AAA')!;
  assert.ok(aaa.retPct > 0);
  assert.equal(aaa.falseBreak, false);
  const bbb = scored.find((e) => e.symbol === 'BBB')!;
  assert.equal(bbb.falseBreak, true, 'short closed back above OR low');
  const rows = summarizeIntradaySetups(scored);
  assert.equal(rows.find((r) => r.setup === 'ORB_RVOL' && r.bucket === 'rvol_2-3')!.n, 1);
  assert.equal(rows.find((r) => r.setup === 'ORB_RVOL' && r.bucket === 'after_cutoff')!.n, 1);
  assert.equal(rows.find((r) => r.setup === 'GAP_GO' && r.bucket === 'all_in_window')!.n, 1);
});

test('computeTradeSetup: orbDirectionOverride drives the ORB entry; undefined keeps the legacy gate', () => {
  const args = {
    ltp: 105,
    cprToday: { pivot: 99, tc: 100, bc: 98, r1: 103, r2: 106, r3: 109, r4: 112, s1: 96, s2: 93, s3: 90, s4: 87, width: 2, classification: 'WIDE' } as never,
    dayHigh: 105.5,
    dayLow: 99.5,
    openingRange: { orHigh: 104, orLow: 100, orMidpoint: 102, orRange: 4 },
    volumeRatio: 0.2,
    rawVolumeRatio: 0.2,
    orbWindowOpen: true,
  };
  const legacy = ScannerService.computeTradeSetup(args);
  assert.notEqual(legacy.setupType, 'ORB_BREAKOUT', 'full-day ratio 0.2 cannot confirm');
  const rvol = ScannerService.computeTradeSetup({ ...args, orbDirectionOverride: 'LONG' });
  assert.equal(rvol.setupType, 'ORB_BREAKOUT');
  assert.equal(rvol.entry, 104);
  const none = ScannerService.computeTradeSetup({ ...args, volumeRatio: 3, orbDirectionOverride: null });
  assert.notEqual(none.setupType, 'ORB_BREAKOUT', 'RVOL gate said no → no ORB even with a high full-day ratio');
});

function withMockedNow<T>(iso: string, fn: () => T): T {
  const RealDate = globalThis.Date;
  const now = new RealDate(iso);
  // @ts-expect-error mocking Date
  globalThis.Date = class extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) super(now.getTime());
      // @ts-expect-error delegate
      else super(...args);
    }
    static now() {
      return now.getTime();
    }
  };
  try {
    return fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

test('SignalService ORB: flag off = legacy gate (unchanged); flag on + baseline = OR RVOL gate', () => {
  const stock: MarketStockData = {
    symbol: 'ORBTEST',
    market: 'NSE',
    sector: 'IT',
    open: 919,
    high: 926,
    low: 916,
    close: 925,
    ltp: 925,
    volume: 800_000, // raw ratio 0.16 vs 5M avg at 10:00
    avgVolume: 5_000_000,
    marketCap: 500000,
    rangeProvenance: 'INTRADAY_TODAY_BAR',
    candle15m: { open: 921, high: 926, low: 920, close: 925, volume: 200_000 },
    openingCandle15m: { open: 919, high: 922, low: 916, close: 921, volume: 400_000 },
    orVolumeBaseline: 200_000,
    orVolumeBaselineSessions: 10,
  };
  const prevFlag = process.env.FEATURE_ORB_RVOL;
  const prevPace = process.env.FEATURE_PACE_VOLUME;
  process.env.FEATURE_PACE_VOLUME = 'false';
  try {
    // 2026-12-07 10:00 IST (Monday)
    process.env.FEATURE_ORB_RVOL = 'false';
    const off = withMockedNow('2026-12-07T04:30:00.000Z', () => SignalService.getSignals(stock));
    assert.equal(off.orRvol, 2);
    assert.ok(!off.signals.includes('ORB_LONG'), 'legacy full-day gate cannot confirm at 10:00');

    process.env.FEATURE_ORB_RVOL = 'true';
    const on = withMockedNow('2026-12-07T04:30:00.000Z', () => SignalService.getSignals(stock));
    assert.ok(on.signals.includes('ORB_LONG'), 'OR RVOL 2.0 confirms the ORB');

    const noBaseline = withMockedNow('2026-12-07T04:30:00.000Z', () =>
      SignalService.getSignals({ ...stock, orVolumeBaseline: null })
    );
    assert.equal(noBaseline.orRvol, null);
    assert.ok(!noBaseline.signals.includes('ORB_LONG'), 'no baseline → legacy gate');
  } finally {
    process.env.FEATURE_ORB_RVOL = prevFlag;
    process.env.FEATURE_PACE_VOLUME = prevPace;
  }
});
