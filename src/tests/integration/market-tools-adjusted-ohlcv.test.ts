/**
 * Integration (PostgreSQL): corporate-action adjustment for Market Tools.
 *
 * Builds three synthetic symbols with a known economic price series:
 *   ITCA_PLAIN  — no corporate action (results must equal raw)
 *   ITCA_BONUS  — 1:1 bonus 40 sessions before the latest bar (raw pre-event prices are 2×)
 *   ITCA_GAP    — 5-day BE-series stint with a 20% move (must NOT be treated as an action)
 * and checks the 1Y high, MA50/MA200 and 52-week low against the ground truth.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../../lib/db';
import {
  buildMultiYearBreakoutQuery,
  buildMarketBreadthQuery,
} from '../../services/market-tools/adjusted-ohlcv.sql';

const N = 320;
const EV = N - 40;

function businessDays(n: number): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(2025, 0, 6));
  while (out.length < n) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

type Bar = { o: number; h: number; l: number; c: number; v: number };

function economicSeries(seed: number, start: number): Bar[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  let px = start;
  const out: Bar[] = [];
  for (let i = 0; i < N; i++) {
    const o = px * (1 + (rnd() - 0.5) * 0.01);
    const c = o * (1 + (rnd() - 0.5) * 0.03);
    out.push({ o, h: Math.max(o, c) * 1.005, l: Math.min(o, c) * 0.995, c, v: 100000 + Math.round(rnd() * 900000) });
    px = c;
  }
  return out;
}

test('Market Tools corporate-action adjustment (PostgreSQL)', async (t) => {
  const dates = businessDays(N);
  const latest = dates[N - 1]!;
  const plain = economicSeries(11, 500);
  const bonus = economicSeries(23, 800);
  const gap = economicSeries(37, 300);

  const rows: Array<Record<string, unknown>> = [];
  const push = (sym: string, series: Bar[], opts: { factor?: number; beFrom?: number }) => {
    let prevRaw = 0;
    series.forEach((b, i) => {
      const scale = opts.factor && i < EV ? 1 / opts.factor : 1;
      const raw = { o: b.o * scale, h: b.h * scale, l: b.l * scale, c: b.c * scale };
      let prevClose = i === 0 ? raw.o : prevRaw;
      if (opts.factor && i === EV) prevClose = prevRaw * opts.factor; // exchange-adjusted on ex-date
      const be = opts.beFrom !== undefined && i >= opts.beFrom && i < opts.beFrom + 5;
      rows.push({
        id: `${sym}-${dates[i]}`, symbol: sym, date: dates[i], open: raw.o, high: raw.h, low: raw.l, close: raw.c,
        prevClose, volume: BigInt(Math.round(b.v / scale)), series: be ? 'BE' : 'EQ',
      });
      prevRaw = raw.c;
    });
  };
  // Gap symbol: move economic price 20% during the BE stint so a naive ratio would "adjust" it.
  for (let i = EV; i < N; i++) {
    const k = i < EV + 5 ? 1 + 0.04 * (i - EV + 1) : 1.2;
    gap[i] = { ...gap[i]!, o: gap[i]!.o * k, h: gap[i]!.h * k, l: gap[i]!.l * k, c: gap[i]!.c * k };
  }
  push('ITCA_PLAIN', plain, {});
  push('ITCA_BONUS', bonus, { factor: 0.5 });
  push('ITCA_GAP', gap, { beFrom: EV });

  await prisma.dailyOhlcv.deleteMany({ where: { symbol: { startsWith: 'ITCA_' } } });
  await prisma.dailyOhlcv.createMany({ data: rows as never });

  try {
    await t.test('1Y high: unchanged without action, ground truth with bonus, gap not adjusted', async () => {
      const res = await prisma.$queryRaw<Array<{ symbol: string; high1Y: number; close: number }>>(
        buildMultiYearBreakoutQuery(dates[0]!, latest)
      );
      const by = new Map(res.filter((r) => r.symbol.startsWith('ITCA_')).map((r) => [r.symbol, r]));
      const prior = (s: Bar[]) => Math.max(...s.slice(N - 250, N - 1).map((b) => b.h));

      assert.ok(Math.abs(Number(by.get('ITCA_PLAIN')!.high1Y) - prior(plain)) < 1e-6);
      // Bonus: adjusted 1Y high equals the economic series' high (raw table would be ~2×).
      assert.ok(Math.abs(Number(by.get('ITCA_BONUS')!.high1Y) - prior(bonus)) / prior(bonus) < 1e-9);
      // Gap: raw rows only (no adjustment). The BE rows are excluded; the 1Y high is the raw EQ max.
      const gapEqHigh = Math.max(
        ...rows
          .filter((r) => r.symbol === 'ITCA_GAP' && r.series === 'EQ' && (r.date as string) < latest)
          .slice(-250)
          .map((r) => r.high as number)
      );
      assert.ok(Math.abs(Number(by.get('ITCA_GAP')!.high1Y) - gapEqHigh) < 1e-6);
    });

    await t.test('breadth MA50/MA200 and 52W low on adjusted closes', async () => {
      const res = await prisma.$queryRaw<Array<{ symbol: string; ma50: number; ma200: number; low52w: number }>>(
        buildMarketBreadthQuery({
          oldestDate: dates[N - 250]!, latestDate: latest,
          d10: dates[N - 10]!, d20: dates[N - 20]!, d50: dates[N - 50]!, d200: dates[N - 200]!,
        })
      );
      const r = res.find((x) => x.symbol === 'ITCA_BONUS')!;
      const ma = (k: number) => bonus.slice(-k).reduce((a, b) => a + b.c, 0) / k;
      assert.ok(Math.abs(Number(r.ma50) - ma(50)) / ma(50) < 1e-9);
      assert.ok(Math.abs(Number(r.ma200) - ma(200)) / ma(200) < 1e-9);
      const low = Math.min(...bonus.slice(N - 250, N - 1).map((b) => b.l));
      assert.ok(Math.abs(Number(r.low52w) - low) / low < 1e-9, 'no false 52W low after the bonus');
    });
  } finally {
    await prisma.dailyOhlcv.deleteMany({ where: { symbol: { startsWith: 'ITCA_' } } });
  }
});
