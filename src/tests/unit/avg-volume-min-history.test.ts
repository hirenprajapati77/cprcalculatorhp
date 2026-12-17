import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeAvgDailyVolume } from '../../services/market.service';

function makeDays(count: number, volume = 200_000) {
  return Array.from({ length: count }, (_, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, '0')}`,
    volume,
  }));
}

describe('computeAvgDailyVolume min-history & deduplication', () => {
  it('returns 0 when fewer than 10 valid completed sessions exist, and averages at 10', () => {
    assert.equal(computeAvgDailyVolume(makeDays(9), '2026-12-01'), 0);
    assert.equal(computeAvgDailyVolume(makeDays(10, 250_000), '2026-12-01'), 250_000);
  });

  it('deduplicates entries by date keeping the last entry per date', () => {
    const entries = [
      ...makeDays(9, 100_000),
      { date: '2026-11-10', volume: 100_000 },
      { date: '2026-11-10', volume: 500_000 }, // last entry for 2026-11-10
    ];
    // 9 * 100_000 + 500_000 = 1_400_000 / 10 = 140_000
    assert.equal(computeAvgDailyVolume(entries, '2026-12-01'), 140_000);
  });

  it('excludes todayStr or later, and excludes negative or non-finite volumes', () => {
    const entries = [
      ...makeDays(9, 200_000),
      { date: '2026-12-01', volume: 999_999 }, // todayStr excluded -> only 9 valid -> 0
      { date: '2026-11-20', volume: -100 }, // negative excluded
      { date: '2026-11-21', volume: Number.NaN }, // non-finite excluded
    ];
    assert.equal(computeAvgDailyVolume(entries, '2026-12-01'), 0);
  });
});
