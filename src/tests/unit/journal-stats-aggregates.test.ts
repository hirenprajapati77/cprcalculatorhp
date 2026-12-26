import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

type Row = { id: string; signalType: string; symbol: string; optionContract: string; optionStrike: number; entryCmp: number; exitCmp: number | null; pnl: number | null; pnlPct: number | null; tradeDate: Date };
const all: Row[] = [
  ...Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, signalType: 'BTST', symbol: 'SBIN', optionContract: 'DEC 2026 800 CE', optionStrike: 800, entryCmp: 20, exitCmp: i % 2 ? 22 : 18, pnl: i % 2 ? 2 : -2, pnlPct: i % 2 ? 10 : -10, tradeDate: new Date() })),
  ...Array.from({ length: 4 }, (_, i) => ({ id: `o${i}`, signalType: 'BTST', symbol: 'SBIN', optionContract: 'DEC 2026 800 CE', optionStrike: 800, entryCmp: 20, exitCmp: null, pnl: null, pnlPct: null, tradeDate: new Date() })),
];

// lib/db.ts reuses globalThis.prisma when present.
(globalThis as unknown as { prisma: unknown }).prisma = {
  tradeJournal: {
    findMany: async (args: { take?: number; skip?: number; select?: unknown }) =>
      args.select ? all : all.slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? 50)),
    count: async () => all.length,
  },
};

describe('TradeJournalService.getEntries full-set aggregates', () => {
  it('REGRESSION: open/closed and P&L sums cover all filtered rows, not just the page', async () => {
    const { TradeJournalService } = await import('@/services/journal/trade-journal.service');
    const res = await TradeJournalService.getEntries({ page: 1, limit: 50 });
    assert.equal(res.entries.length, 50);
    assert.equal(res.stats.totalClosedTrades, 60);
    assert.equal(res.stats.openTrades, 4);
    assert.equal(res.stats.aggregatesComplete, true);
    assert.equal(res.stats.grossPnlSum, 0); // 30 × +2 and 30 × −2
    assert.ok(res.stats.estimatedChargesSum > 0, 'charges modeled for every closed trade');
    assert.ok(res.stats.estimatedNetPnlSum < 0, 'net = gross − charges');
  });
});

describe('TradeJournalService.getEntries net-of-charges headline stats', () => {
  it('net win rate and average subtract estimated charges; per-type net stats present', async () => {
    const { TradeJournalService } = await import('@/services/journal/trade-journal.service');
    const res = await TradeJournalService.getEntries({ page: 1, limit: 50 });
    // Gross: 30 winners of 60 (+10% / −10%) -> 50% win rate, 0% average.
    assert.equal(res.stats.winRate, 50);
    assert.equal(res.stats.avgPnlPct, 0);
    // Net: charges make the average negative; small winners can turn into losers, never the reverse.
    assert.ok(res.stats.avgNetPnlPct < 0, `avgNetPnlPct ${res.stats.avgNetPnlPct} must be below gross 0`);
    assert.ok(res.stats.netWinRate <= res.stats.winRate);
    assert.equal(res.stats.byType.BTST.count, 60);
    assert.equal(typeof res.stats.byType.BTST.netWinRate, 'number');
    assert.equal(res.stats.byType.BTST.avgNetPnlPct, res.stats.avgNetPnlPct);
  });
});
