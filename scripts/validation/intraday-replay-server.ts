/**
 * READ-ONLY. Intraday before/after replay on the server's own data:
 *   IntradayBars (Fyers 5m, captured daily 16:00 IST / backfilled) + DailyOhlcv (bhavcopy).
 * Same engine and configurations as the browser run (src/lib/intraday-replay.ts), so results are comparable over time.
 * Also checks replay fidelity: BEFORE first-fire times vs the LIVE SignalEvent rows the scanner recorded.
 *
 *   npx tsx scripts/validation/intraday-replay-server.ts [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--out file.json] [--csv trades.csv]
 * --csv writes one row per filled BEFORE/AFTER trade with net % under every exit model (EXIT_MODELS).
 */
import fs from 'node:fs';
import { prisma } from '../../src/lib/db';
import { IntradayBarsService, intradayBarSymbols } from '../../src/services/intraday-bars.service';
import {
  EXIT_MODELS,
  REPLAY_CONFIGS,
  isNiftyAligned,
  niftyReturnSeries,
  replaySymbol,
  summarizeReplay,
  type DailyBar,
  type ReplayEvent,
} from '../../src/lib/intraday-replay';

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
  const from = arg('from') ?? shift(to, -90);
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

  const events: Record<string, ReplayEvent[]> = {};
  for (const name of Object.keys(REPLAY_CONFIGS)) events[name] = [];
  let used = 0;
  for (const s of symbols) {
    const days = bars.get(s);
    const d = daily.get(s);
    if (!days?.length || !d?.length) continue;
    used++;
    for (const [name, cfg] of Object.entries(REPLAY_CONFIGS)) {
      events[name]!.push(...replaySymbol(s, days, d, cfg).filter((e) => e.date >= from && e.date <= to));
    }
  }
  const report: Record<string, unknown> = { from, to, symbolsWithData: used, configs: {} as Record<string, unknown> };
  for (const [name, evs] of Object.entries(events)) {
    (report.configs as Record<string, unknown>)[name] = summarizeReplay(evs);
  }
  (report.configs as Record<string, unknown>)['AFTER+NIFTY_ALIGNED'] = summarizeReplay(
    events.AFTER!.filter((e) => isNiftyAligned(e.direction, niftyAt(e.date, e.fireMinute)))
  );

  // Fidelity: does the replay's BEFORE first firing match what the live scanner recorded?
  const live = await prisma.signalEvent.findMany({
    where: { source: 'LIVE', date: { gte: from, lte: to }, signal: { in: ['BREAKOUT', 'BREAKDOWN'] } },
    select: { symbol: true, date: true, signal: true, minuteOfDay: true },
  });
  const firstBefore = new Map<string, number>();
  for (const e of events.BEFORE!) {
    const k = `${e.symbol}|${e.date}|${e.direction === 'LONG' ? 'BREAKOUT' : 'BREAKDOWN'}`;
    if (!firstBefore.has(k) || e.fireMinute < firstBefore.get(k)!) firstBefore.set(k, e.fireMinute);
  }
  const matched = live.filter((l) => {
    const m = firstBefore.get(`${l.symbol}|${l.date}|${l.signal}`);
    return m !== undefined && Math.abs(m - l.minuteOfDay) <= 10;
  }).length;
  report.fidelity = {
    liveEvents: live.length,
    replayBeforeEpisodes: firstBefore.size,
    liveMatchedWithin10Min: matched,
    note: 'Live uses quotes every 5 min and alert scores; the replay uses 5m bar closes. Expect close, not exact, agreement.',
  };
  const csvPath = arg('csv');
  if (csvPath) {
    const head = ['config', 'symbol', 'date', 'direction', 'fireMinute', 'firePrice', 'riskPct', 'cprClass', 'dayReturnPct', 'niftyReturnPct', 'volumeRatio', 'mfePct', 'maePct', ...EXIT_MODELS.map((m) => `netPct_${m}`)];
    const lines = [head.join(',')];
    for (const name of ['BEFORE', 'AFTER']) {
      for (const e of events[name]!) {
        if (!e.filled || !e.exitNetPct) continue;
        const n = niftyAt(e.date, e.fireMinute);
        lines.push(
          [name, e.symbol, e.date, e.direction, e.fireMinute, e.firePrice.toFixed(2), e.riskPct?.toFixed(3) ?? '', e.cprClass, e.dayReturnPct.toFixed(2), n === null ? '' : n.toFixed(2), e.volumeMetric, e.mfePct.toFixed(3), e.maePct.toFixed(3), ...EXIT_MODELS.map((m) => e.exitNetPct![m].toFixed(3))].join(',')
        );
      }
    }
    fs.writeFileSync(csvPath, lines.join('\n') + '\n');
  }
  const json = JSON.stringify(report, null, 1);
  const out = arg('out');
  if (out) fs.writeFileSync(out, json);
  console.log(json);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
