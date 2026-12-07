/**
 * READ-ONLY. Score "[IntradaySetupShadow]" events (ORB with the opening-range volume gate, gap-and-go).
 *
 *   npx tsx scripts/analysis/intraday-setup-shadow-outcomes.ts /home/ubuntu/intraday-setup-shadow.log [more...]
 *
 * Outcome = close-to-trigger return (official bhavcopy close in DailyOhlcv, series EQ; after ~18:30 IST)
 * and false-break rate against the OR level. NOT a stop/target simulation and before costs.
 * Promote FEATURE_ORB_RVOL only on >= 10 sessions and n >= 30 in-window ORB events with a positive
 * median return and a false-break rate below the legacy ORB baseline (see docs/decisions/orb-rvol-gap-go-2026-12-07.md).
 */
import fs from 'fs';
import { PrismaClient } from '@prisma/client';
import {
  parseIntradaySetupShadowLines,
  scoreIntradaySetupEvents,
  summarizeIntradaySetups,
} from '../../src/lib/intraday-setup-shadow-outcomes';

async function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('Usage: npx tsx scripts/analysis/intraday-setup-shadow-outcomes.ts <log-file> [more...]');
    process.exit(2);
  }
  const text = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const { events, badLines } = parseIntradaySetupShadowLines(text);
  console.log(`Parsed ${events.length} events (${badLines} malformed).`);
  if (events.length === 0) return;

  const prisma = new PrismaClient();
  try {
    const dates = [...new Set(events.map((e) => e.date))];
    const symbols = [...new Set(events.map((e) => e.symbol))];
    const rows = await prisma.dailyOhlcv.findMany({
      where: { series: 'EQ', date: { in: dates }, symbol: { in: symbols } },
      select: { symbol: true, date: true, close: true },
    });
    const closeBy = new Map(rows.map((r) => [`${r.symbol}|${r.date}`, r.close]));
    const scored = scoreIntradaySetupEvents(events, (s, d) => closeBy.get(`${s}|${d}`));
    console.log(`Scored ${scored.length} of ${events.length}; sessions: ${new Set(scored.map((e) => e.date)).size}`);
    const f = (x: number | null) => (x === null ? '-' : x.toFixed(2));
    const pct = (x: number | null) => (x === null ? '-' : `${(x * 100).toFixed(0)}%`);
    console.table(
      summarizeIntradaySetups(scored).map((r) => ({
        setup: r.setup,
        bucket: r.bucket,
        n: r.n,
        sessions: r.sessions,
        mean_ret_pct: f(r.meanRetPct),
        median_ret_pct: f(r.medianRetPct),
        win_rate: pct(r.winRate),
        false_break_rate: pct(r.falseBreakRate),
      }))
    );
    const missedByLive = scored.filter((e) => e.setup === 'ORB_RVOL' && e.windowOpen && !e.liveOrb).length;
    console.log(`In-window ORB_RVOL events the live (legacy) ORB gate did not fire: ${missedByLive}`);
    console.log('Treat rows with n < 30 or < 10 sessions as anecdotal.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
