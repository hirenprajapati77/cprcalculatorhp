/**
 * Journal KPI aggregation (pure; shared by JournalKpiStrip and tests).
 *
 * Uses the API's full filtered-set aggregates whenever possible. Page-level sums are used only
 * when a client-side-only filter is active (those filters see just the loaded page) or the API
 * predates the aggregates; `scope` tells the UI which one it is.
 */
export interface JournalKpiStats {
  totalTrades: number;
  winners: number;
  winRate: number;
  avgPnlPct: number;
  openTrades?: number;
  aggregatesComplete?: boolean;
  grossPnlSum?: number;
  estimatedChargesSum?: number;
  estimatedNetPnlSum?: number;
  avgEstimatedNetPnlPct?: number;
}

export interface JournalKpiEntry {
  pnl: number | null;
  pnlPct: number | null;
  estimatedCharges?: number | null | undefined;
  estimatedNetPnl?: number | null | undefined;
  estimatedNetPnlPct?: number | null | undefined;
}

export function computeJournalKpis(stats: JournalKpiStats | null, entries: JournalKpiEntry[], clientFiltered: boolean) {
  let closedCount = 0;
  let winCount = 0;
  let grossPnlSum = 0;
  let grossPnlPctSum = 0;
  let estimatedChargesSum = 0;
  let estimatedNetPnlSum = 0;
  let estimatedNetPnlPctSum = 0;

  for (const e of entries) {
    if (e.pnl !== null && e.pnl !== undefined) {
      closedCount++;
      grossPnlSum += e.pnl;
      if (e.pnl > 0) winCount++;
      if (e.pnlPct !== null && e.pnlPct !== undefined) {
        grossPnlPctSum += e.pnlPct;
      }

      if (e.estimatedCharges !== null && e.estimatedCharges !== undefined) {
        estimatedChargesSum += e.estimatedCharges;
      }

      if (e.estimatedNetPnl !== null && e.estimatedNetPnl !== undefined) {
        estimatedNetPnlSum += e.estimatedNetPnl;
      } else {
        // Fallback if net pnl not explicitly populated
        estimatedNetPnlSum += (e.pnl - (e.estimatedCharges ?? 0));
      }

      if (e.estimatedNetPnlPct !== null && e.estimatedNetPnlPct !== undefined) {
        estimatedNetPnlPctSum += e.estimatedNetPnlPct;
      }
    }
  }

  // Prefer full-set server aggregates (all pages). Page-level sums are used only when a
  // client-side filter is active or the API predates the aggregates. Previously the strip
  // always summed the current page (50 rows) but labelled the figures as totals, and derived
  // "open" as total − closed-on-this-page (174 − 44 = 130 open when only 6 were open).
  const useServer =
    !clientFiltered &&
    stats !== null &&
    stats.aggregatesComplete !== false &&
    stats.grossPnlSum !== undefined &&
    stats.openTrades !== undefined &&
    stats.estimatedNetPnlSum !== undefined;
  if (useServer && stats) {
    const net = stats.estimatedNetPnlSum ?? 0;
    return {
      scope: 'ALL' as const,
      closedCount: stats.totalTrades,
      openCount: stats.openTrades ?? 0,
      winCount: stats.winners,
      lossCount: stats.totalTrades - stats.winners,
      winRate: stats.winRate,
      grossPnlSum: stats.grossPnlSum ?? 0,
      avgGrossPct: stats.avgPnlPct,
      estimatedChargesSum: stats.estimatedChargesSum ?? 0,
      estimatedNetPnlSum: net,
      avgNetPct: stats.avgEstimatedNetPnlPct ?? 0,
      frictionImpact: (stats.grossPnlSum ?? 0) - net,
    };
  }

  const winRate = closedCount > 0 ? (winCount / closedCount) * 100 : 0;
  const avgGrossPct = closedCount > 0 ? grossPnlPctSum / closedCount : 0;
  const avgNetPct = closedCount > 0 ? estimatedNetPnlPctSum / closedCount : 0;
  const frictionImpact = grossPnlSum - estimatedNetPnlSum;

  return {
    scope: 'PAGE' as const,
    closedCount,
    openCount: entries.length - closedCount,
    winCount,
    lossCount: closedCount - winCount,
    winRate,
    grossPnlSum,
    avgGrossPct,
    estimatedChargesSum,
    estimatedNetPnlSum,
    avgNetPct,
    frictionImpact,
  };
}
