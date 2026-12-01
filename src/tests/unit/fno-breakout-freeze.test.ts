import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  CAS_1530_REGIME_START,
  fnoContinuousEndMinute,
  isFnoContinuousCutoff,
  notifyBreakoutsFromScan,
  type ScanResultForBreakoutAlert,
} from '@/services/alert/breakout-alert.pipeline';

function istDate(hour: number, minute: number, day = 1): Date {
  // 2026-12-01 is Tuesday (trading day)
  // IST is UTC + 5:30
  const utcHour = hour - 5;
  const utcMinute = minute - 30;
  return new Date(Date.UTC(2026, 11, day, utcHour, utcMinute, 0));
}

describe('F&O Breakout Alert Freeze (15:15 IST)', () => {
  it('isFnoContinuousCutoff correctly identifies 15:15 IST boundary', () => {
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 10)), false);
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 14)), false);
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 15)), true);
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 20)), true);
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 30)), true);
  });

  it('notifyBreakoutsFromScan suppresses F&O stocks after 15:15 IST while allowing cash stocks', () => {
    // DELHIVERY is in F&O; NONFNO_TEST is cash-only
    const rows: ScanResultForBreakoutAlert[] = [
      {
        symbol: 'DELHIVERY',
        ltp: 460,
        signals: ['BREAKDOWN'],
        score: 75,
        tc: 460.77,
        bc: 460.59,
        entry: 460.59,
        sl: 470.45,
        target: 441.78,
      },
      {
        symbol: 'NONFNO_TEST_XYZ',
        ltp: 100,
        signals: ['BREAKOUT'],
        score: 75,
        tc: 99.5,
        bc: 99.0,
        entry: 99.5,
        sl: 98.0,
        target: 102.0,
      },
    ];

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
    try {
      // At 15:10 (pre-cutoff): no F&O row is skipped
      assert.doesNotThrow(() => notifyBreakoutsFromScan(rows, 'test-pre-cutoff', istDate(15, 10)));
      assert.ok(!logs.some((l) => l.includes('test-pre-cutoff') && l.includes('skipped')), 'nothing skipped at 15:10');

      // At 15:20 (post-cutoff): DELHIVERY is skipped and the log says so
      assert.doesNotThrow(() => notifyBreakoutsFromScan(rows, 'test-post-cutoff', istDate(15, 20)));
      assert.ok(
        logs.some((l) => l.includes('test-post-cutoff') && l.includes('skipped 1 F&O row(s)') && l.includes('15:15')),
        'DELHIVERY skipped at 15:20 under the 15:15 regime'
      );
    } finally {
      console.log = origLog;
    }
  });
});

describe('F&O continuous end follows the NSE regime by date (no time-bomb on 2026-12-07)', () => {
  it('uses 15:15 through 2026-12-04 and 15:30 from 2026-12-07', () => {
    assert.equal(CAS_1530_REGIME_START, '2026-12-07');
    assert.equal(fnoContinuousEndMinute('2026-11-27'), 15 * 60 + 15);
    assert.equal(fnoContinuousEndMinute('2026-12-04'), 15 * 60 + 15);
    assert.equal(fnoContinuousEndMinute('2026-12-07'), 15 * 60 + 30);
    assert.equal(fnoContinuousEndMinute('2027-01-05'), 15 * 60 + 30);
  });

  it('Dec 4 (last day of the 15:15 regime): cutoff at 15:15', () => {
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 14, 4)), false);
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 15, 4)), true);
  });

  it('Dec 7 onward: 15:15-15:29 is continuous trading again, cutoff at 15:30', () => {
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 15, 7)), false);
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 20, 7)), false);
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 29, 7)), false);
    assert.strictEqual(isFnoContinuousCutoff(istDate(15, 30, 7)), true);
  });

  it('non-trading days (weekend) always count as cut off', () => {
    assert.strictEqual(isFnoContinuousCutoff(istDate(11, 0, 5)), true); // Sat 2026-12-05
  });
});
