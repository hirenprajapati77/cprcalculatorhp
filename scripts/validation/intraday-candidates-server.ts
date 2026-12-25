/**
 * READ-ONLY. Tests the pre-registered intraday candidates in src/lib/intraday-candidates.ts on the server's own
 * 5m bars (IntradayBars) and daily bars (DailyOhlcv). Writes nothing to the database.
 *
 * First seed ~95 days of 5m bars (once; ~1 Fyers call per symbol, run outside market hours):
 *   npx tsx scripts/backfill-intraday-bars.ts --days 95
 * Then:
 *   npx tsx scripts/validation/intraday-candidates-server.ts --out ~/candidates.json --csv ~/candidate-trades.csv
 */
import fs from 'node:fs';
import { prisma } from '../../src/lib/db';
import { IntradayBarsService, intradayBarSymbols } from '../../src/services/intraday-bars.service';
import { REPLAY_CONFIGS, niftyReturnSeries, replaySymbol, type DailyBar } from '../../src/lib/intraday-replay';
import {
  FRESH_FROM,
  cprCandidateTrades,
  evaluateCandidates,
  orbCandidateTrades,
  splitDate,
  type CandidateTrade,
} from '../../src/lib/intraday-candidates';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function main() {
  const to = arg('to') ?? new Date().toISOString().slice(0, 10);
  const from = arg('from') ?? shift(to, -140);
  const symbols = intradayBarSymbols().filter((s) => s !== 'NIFTY' && s !== 'BANKNIFTY');
  const bars = await IntradayBarsService.load([...symbols, 'NIFTY'], shift(from, -21), to);
  const niftyAt = niftyReturnSeries(bars.get('NIFTY') ?? []);
  const dailyRows = await prisma.dailyOhlcv.findMany({
    where: { series: 'EQ', symbol: { in: symbols }, date: { gte: shift(from, -60), lte: to } },
    select: { symbol: true, date: true, open: true, high: true, low: true, close: true, volume: true },
    orderBy: { date: 'asc' },
  });
  const daily = new Map<string, DailyBar[]>();
  for (const r of dailyRows) {
    const l = daily.get(r.symbol) ?? [];
    l.push({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, volume: Number(r.volume) });
    daily.set(r.symbol, l);
  }

  const trades: CandidateTrade[] = [];
  const sessionDates = new Set<string>();
  let used = 0;
  for (const s of symbols) {
    const days = bars.get(s);
    const d = daily.get(s);
    if (!days?.length || !d?.length) continue;
    used++;
    const byDate = new Map(days.map((x) => [x.date, x.bars]));
    for (const x of days) if (x.date >= from && x.date <= to) sessionDates.add(x.date);
    const after = replaySymbol(s, days, d, REPLAY_CONFIGS.AFTER).filter((e) => e.date >= from && e.date <= to);
    trades.push(...cprCandidateTrades(after, (_sym, date) => byDate.get(date) ?? null, niftyAt));
    trades.push(...orbCandidateTrades(s, days, d, niftyAt).filter((t) => t.date >= from && t.date <= to));
  }

  const dates = [...sessionDates].sort();
  const report = {
    from,
    to,
    symbolsWithData: used,
    sessions: dates.length,
    firstSession: dates[0] ?? null,
    lastSession: dates[dates.length - 1] ?? null,
    designHoldoutSplit: splitDate(dates),
    freshFrom: FRESH_FROM,
    preRegistration: 'src/lib/intraday-candidates.ts header (2026-12-26)',
    results: evaluateCandidates(trades, dates),
  };
  const json = JSON.stringify(report, null, 1);
  const out = arg('out');
  if (out) fs.writeFileSync(out, json);
  const csv = arg('csv');
  if (csv) {
    const lines = ['candidate,symbol,date,direction,fireMinute,netPct'];
    for (const t of trades) lines.push([t.candidate, t.symbol, t.date, t.direction, t.fireMinute, t.netPct.toFixed(3)].join(','));
    fs.writeFileSync(csv, lines.join('\n') + '\n');
  }
  console.log(json);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
