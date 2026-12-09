import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CA_RATIO_THRESHOLD,
  adjustedOhlcvCtes,
  buildMultiYearBreakoutQuery,
  buildPatternBreakoutCandidatesQuery,
  buildPatternBreakoutCandlesQuery,
  buildMarketBreadthQuery,
} from '@/services/market-tools/adjusted-ohlcv.sql';
import { computeUniverseBreadth } from '@/services/market-tools/market-breadth.service';
import { PatternBreakoutService, shiftIsoDate, evidenceTier } from '@/services/market-tools/pattern-breakout.service';

/**
 * Structural guards for the corporate-action adjustment SQL. Numerical correctness against a
 * ground-truth adjusted series is covered by src/tests/integration/market-tools-adjusted-ohlcv.test.ts
 * (runs on PostgreSQL in CI) and was verified at 5M rows during the audit (docs/MARKET_TOOLS_OPTIONS_REVIEW.md).
 */
describe('adjusted OHLCV SQL builders', () => {
  it('adjustment CTE: exchange prevClose ratio, adjacency guard, 5% threshold, ASC-only cumulative factor', () => {
    const sql = adjustedOhlcvCtes({ fromDate: '2024-01-01', toDate: '2026-11-30' });
    assert.match(sql.text, /"AdjustedOhlcv" AS/);
    assert.match(sql.text, /prev_di = di - 1/, 'gap rows (BE series, suspension) must not be treated as corporate actions');
    assert.match(sql.text, /LN\("prevClose" \/ prev_row_close\)/);
    assert.match(sql.text, /volume \/ adj_factor/);
    assert.doesNotMatch(sql.text, /ORDER BY date DESC/, 'factor must not need an extra DESC sort');
    assert.ok(sql.values.includes('2024-01-01') && sql.values.includes('2026-11-30'));
    assert.ok(sql.values.some((v) => typeof v === 'number' && Math.abs((v as number) - Math.log(1 + CA_RATIO_THRESHOLD)) < 1e-12));
  });

  it('symbol filter is parameterised, never interpolated', () => {
    const sql = adjustedOhlcvCtes({ fromDate: '2026-01-01', symbols: ["X'; DROP TABLE x;--", 'INFY'] });
    assert.doesNotMatch(sql.text, /DROP TABLE/);
    assert.ok(sql.values.includes("X'; DROP TABLE x;--"));
  });

  it('multi-year query: aggregate frames equal the previous "N PRECEDING AND 1 PRECEDING" windows', () => {
    const t = buildMultiYearBreakoutQuery('2017-01-02', '2026-11-30').text;
    for (const frame of ['rn BETWEEN 2 AND 21', 'rn BETWEEN 2 AND 250', 'rn BETWEEN 2 AND 500', 'rn BETWEEN 2 AND 750', 'rn BETWEEN 2 AND 1250', 'rn BETWEEN 2 AND 2500', 'rn >= 2']) {
      assert.ok(t.includes(frame), `missing frame ${frame}`);
    }
    assert.match(t, /FROM "AdjustedOhlcv"/);
    assert.doesNotMatch(t, /PRECEDING AND 1 PRECEDING/, 'per-row sliding MAX must not come back');
  });

  it('pattern and breadth queries read adjusted history', () => {
    assert.match(buildPatternBreakoutCandidatesQuery('2025-09-01', '2026-11-30').text, /FROM "AdjustedOhlcv"/);
    assert.match(buildPatternBreakoutCandlesQuery(['INFY'], '2026-07-03', '2026-11-30').text, /FROM "AdjustedOhlcv"/);
    const b = buildMarketBreadthQuery({ oldestDate: '2025-12-01', latestDate: '2026-11-30', d10: 'a', d20: 'b', d50: 'c', d200: 'd' }).text;
    assert.match(b, /FROM "AdjustedOhlcv" d/);
    assert.match(b, /FROM "DailyOhlcv" t/, "today's row stays raw (factor 1 on the latest bar)");
  });

  it('shiftIsoDate does calendar arithmetic without timezone drift', () => {
    assert.equal(shiftIsoDate('2026-11-30', -150), '2026-07-03');
    assert.equal(shiftIsoDate('2024-03-01', -1), '2024-02-29');
  });
});

describe('market breadth MA eligibility (deep audit fix)', () => {
  const base = { close: 100, prevClose: 99, changePct: 1.01, high52w: 150, low52w: 50 };

  it('REGRESSION: a symbol with history but no computable MA is not counted as eligible-and-below', () => {
    const r = computeUniverseBreadth('ALL_NSE', [
      { symbol: 'A', ...base, historyDays: 250, ma10: 90, ma20: 90, ma50: 90, ma200: 90 },
      // gaps inside the 50/200 windows → ma50/ma200 null although historyDays >= 200
      { symbol: 'B', ...base, historyDays: 250, ma10: 90, ma20: 90, ma50: null, ma200: null },
    ]);
    assert.equal(r.ma50EligibleCount, 1);
    assert.equal(r.aboveMa50Pct, 100);
    assert.equal(r.ma200EligibleCount, 1);
    assert.equal(r.ma10EligibleCount, 2);
  });
});

describe('pattern breakout volume score (deep audit fix)', () => {
  it('REGRESSION: unknown RVOL earns 0 volume points (was scored as RVOL 1.0 = 8 pts)', () => {
    const score = PatternBreakoutService.computeScore({
      status: 'BREAKOUT',
      distanceToHighPct: 1,
      rvol20d: null,
      primaryPattern: 'NONE',
      patternDetails: null,
      candles: [],
    });
    assert.equal(score.volumeScore, 0);
    const known = PatternBreakoutService.computeScore({
      status: 'BREAKOUT', distanceToHighPct: 1, rvol20d: 1.0, primaryPattern: 'NONE', patternDetails: null, candles: [],
    });
    assert.equal(known.volumeScore, 8);
  });
});

describe('pattern evidence tiers (EVIDENCE_V1)', () => {
  // 60 rising candles: 20-day return > 10% and close > SMA20 > SMA50 → full trend alignment.
  const rising = Array.from({ length: 60 }, (_, i) => {
    const c = 100 * Math.pow(1.006, i);
    return { date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000 };
  });
  const flat = Array.from({ length: 60 }, () => ({ date: '2026-01-01', open: 100, high: 101, low: 99, close: 100, volume: 1000 }));

  it('A+ requires all three validated signals: flag & pole, RVOL ≥ 2.5×, full trend alignment', () => {
    const s = PatternBreakoutService.computeScore({
      status: 'BREAKOUT', distanceToHighPct: 1, rvol20d: 3, primaryPattern: 'FLAG_POLE',
      patternDetails: { type: 'FLAG_POLE', label: 'f', baseDepthPct: 6, baseDays: 20, confidence: 90, description: '' },
      candles: rising,
    });
    assert.deepEqual(s.evidenceSignals, ['FLAG_POLE', 'RVOL_2_5X', 'TREND_ALIGNED']);
    assert.equal(s.qualityTier, 'A+');
  });

  it('REGRESSION: a high descriptive score with no validated signal is tier C (was A+ by score)', () => {
    const s = PatternBreakoutService.computeScore({
      status: 'BREAKOUT', distanceToHighPct: 1, rvol20d: 2.0, primaryPattern: 'CUP_AND_HANDLE',
      patternDetails: { type: 'CUP_AND_HANDLE', label: 'c', baseDepthPct: 10, baseDays: 40, confidence: 90, description: '' },
      candles: flat,
    });
    assert.equal(s.evidenceCount, 0);
    assert.equal(s.qualityTier, 'C');
  });

  it('tier mapping', () => {
    assert.deepEqual([0, 1, 2, 3].map(evidenceTier), ['C', 'B', 'A', 'A+']);
  });
});

describe('Data High label (ATH relabel)', () => {
  it('shows ATH as "Data High" while keeping the API value', async () => {
    const { breakoutWindowLabel, DATA_HIGH_DESCRIPTION } = await import('@/lib/breakout-labels');
    assert.equal(breakoutWindowLabel('ATH'), 'Data High');
    assert.equal(breakoutWindowLabel('5Y'), '5Y');
    assert.equal(breakoutWindowLabel(null), '—');
    assert.match(DATA_HIGH_DESCRIPTION, /not a true all-time high/);
  });
});

describe('adjustedOhlcvCtes clean-ratio guard', () => {
  it('includes the 2% clean-ratio EXISTS condition and common bonus/split ratios', async () => {
    const { adjustedOhlcvCtes, CA_CLEAN_RATIOS } = await import('@/services/market-tools/adjusted-ohlcv.sql');
    for (const expected of [10 / 11, 5 / 6, 6 / 7, 0.4, 0.05]) {
      assert.ok(CA_CLEAN_RATIOS.includes(expected), `missing ratio ${expected}`);
    }
    const sqlText = adjustedOhlcvCtes({ fromDate: '2025-01-01' }).strings.join('?');
    assert.match(sqlText, /AS cr\(r\)/);
    assert.match(sqlText, /<= 0\.02/);
  });
});
