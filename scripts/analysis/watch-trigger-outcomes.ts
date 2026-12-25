/**
 * READ-ONLY. Live results of Market Tools next-day BUY triggers (WatchTrigger rows) from official daily closes.
 *
 *   npx tsx scripts/analysis/watch-trigger-outcomes.ts [--from YYYY-MM-DD]
 *
 * Per triggered stock: entry = LTP at the alert; exit = first daily close below the stop, else the close after
 * 5 / 10 / 20 sessions. Cost 0.25% round trip (delivery). Grouped by watchlist module.
 */
import { prisma } from '../../src/lib/db';

const COST = 0.0025;
const HOLDS = [5, 10, 20] as const;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const from = arg('from') ?? '2026-01-01';
  const rows = await prisma.watchTrigger.findMany({ where: { status: 'TRIGGERED', sessionDate: { gte: from } } });
  const results: Array<{ module: string; hold: number; net: number; stopped: boolean; complete: boolean }> = [];
  for (const r of rows) {
    if (!r.triggerLtp) continue;
    const bars = await prisma.dailyOhlcv.findMany({
      where: { symbol: r.symbol, series: { in: ['EQ', 'BE'] }, date: { gte: r.sessionDate } },
      select: { date: true, close: true },
      orderBy: { date: 'asc' },
      take: 25,
    });
    for (const hold of HOLDS) {
      // bars[0] is the trigger day; the hold counts sessions after it.
      let exit: number | null = null;
      let stopped = false;
      for (let i = 0; i < bars.length && i <= hold; i++) {
        if (bars[i]!.close < r.stopPrice) {
          exit = bars[i]!.close;
          stopped = true;
          break;
        }
        if (i === hold) exit = bars[i]!.close;
      }
      const complete = exit !== null;
      if (exit === null && bars.length > 0) exit = bars[bars.length - 1]!.close; // still open: mark to market
      if (exit === null) continue;
      results.push({ module: r.module, hold, net: (exit / r.triggerLtp - 1 - COST) * 100, stopped, complete });
    }
  }
  const summary: Record<string, unknown>[] = [];
  for (const module of ['ALL', 'MOMENTUM', 'MULTI_YEAR', 'PATTERN']) {
    for (const hold of HOLDS) {
      const xs = results.filter((x) => x.hold === hold && (module === 'ALL' || x.module === module));
      if (!xs.length) continue;
      const done = xs.filter((x) => x.complete);
      summary.push({
        module,
        hold,
        trades: xs.length,
        completed: done.length,
        meanNetPct: Number((xs.reduce((a, x) => a + x.net, 0) / xs.length).toFixed(2)),
        winRatePct: Number(((xs.filter((x) => x.net > 0).length / xs.length) * 100).toFixed(1)),
        stoppedPct: Number(((xs.filter((x) => x.stopped).length / xs.length) * 100).toFixed(1)),
      });
    }
  }
  const all = await prisma.watchTrigger.groupBy({ by: ['status'], where: { sessionDate: { gte: from } }, _count: true });
  console.log(JSON.stringify({ from, statusCounts: all, summary }, null, 1));
  console.table(summary);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
