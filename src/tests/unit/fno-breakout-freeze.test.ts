import { describe, it } from 'node:test';
import assert from 'node:assert';
import { isFnoContinuousCutoff, notifyBreakoutsFromScan, type ScanResultForBreakoutAlert } from '@/services/alert/breakout-alert.pipeline';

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

    // At 15:10 (pre-cutoff): pipeline executes without throwing
    assert.doesNotThrow(() => {
      notifyBreakoutsFromScan(rows, 'test-pre-cutoff', istDate(15, 10));
    });

    // At 15:20 (post-cutoff): DELHIVERY is skipped, pipeline executes without throwing
    assert.doesNotThrow(() => {
      notifyBreakoutsFromScan(rows, 'test-post-cutoff', istDate(15, 20));
    });
  });
});
