import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeJournalKpis, type JournalKpiStats } from '@/lib/journal-kpis';

/**
 * Regression for the live journal header showing "44 settled / 130 open" when the API reported
 * 168 closed / 6 open: the strip summed only the loaded page (50 rows) and derived open as
 * total − closed-on-page.
 */
describe('journal KPI aggregation', () => {
  const serverStats: JournalKpiStats = {
    totalTrades: 168,
    winners: 85,
    winRate: 50.6,
    avgPnlPct: 5.33,
    openTrades: 6,
    aggregatesComplete: true,
    grossPnlSum: 4200.5,
    estimatedChargesSum: 300.25,
    estimatedNetPnlSum: 3900.25,
    avgEstimatedNetPnlPct: 4.9,
  };
  // One loaded page: 44 closed + 6 open
  const page = [
    ...Array.from({ length: 44 }, (_, i) => ({ pnl: i % 2 ? 10 : -5, pnlPct: i % 2 ? 5 : -2 })),
    ...Array.from({ length: 6 }, () => ({ pnl: null, pnlPct: null })),
  ];

  it('REGRESSION: uses full-set server aggregates, not the current page', () => {
    const k = computeJournalKpis(serverStats, page, false);
    assert.equal(k.scope, 'ALL');
    assert.equal(k.closedCount, 168);
    assert.equal(k.openCount, 6);
    assert.equal(k.winRate, 50.6);
    assert.equal(k.grossPnlSum, 4200.5);
    assert.equal(k.estimatedNetPnlSum, 3900.25);
    assert.equal(k.frictionImpact, 4200.5 - 3900.25);
  });

  it('client-side filter active → page scope, open = open rows on the page (never total − page closed)', () => {
    const k = computeJournalKpis(serverStats, page, true);
    assert.equal(k.scope, 'PAGE');
    assert.equal(k.closedCount, 44);
    assert.equal(k.openCount, 6);
    assert.equal(k.winCount, 22);
  });

  it('falls back to page scope when the API has no aggregates (older server)', () => {
    const k = computeJournalKpis({ totalTrades: 168, winners: 85, winRate: 50.6, avgPnlPct: 5.33 }, page, false);
    assert.equal(k.scope, 'PAGE');
    assert.equal(k.openCount, 6);
  });

  it('falls back to page scope when aggregatesComplete is false', () => {
    const k = computeJournalKpis({ ...serverStats, aggregatesComplete: false }, page, false);
    assert.equal(k.scope, 'PAGE');
    assert.equal(k.closedCount, 44);
    assert.equal(k.openCount, 6);
  });
});
