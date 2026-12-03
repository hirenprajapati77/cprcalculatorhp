/**
 * Pattern Breakout forward-return validation.
 *
 * Replays the production PatternBreakoutService (detectAllPatterns / selectPrimaryPattern /
 * computeScore) over NSE daily history and measures what happened next, so tiers A+/A/B/C, the
 * BREAKOUT vs NEAR_HIGH status and each pattern type can be judged on evidence.
 *
 * Per stock-day t (inputs use bars ≤ t only, mirroring computePatternBreakoutReport):
 *   - historyDays ≥ 250, 52W high = max high of the prior 249 sessions (rn 2..250)
 *   - status BREAKOUT (close ≥ 52W high) or NEAR_HIGH (within −5%)
 *   - candles = last 105 sessions (≈150 calendar days), RVOL vs prior-20 average volume
 * Labels (entry at the NEXT session's open, so no look-ahead into day t's decision):
 *   ret_h = close(t+h) / open(t+1) − 1 for h = 5, 10, 20 sessions
 *   excess_h = ret_h − equal-weighted universe return over the same window
 *
 * Usage: npx tsx scripts/validation/pattern-breakout-forward-returns.ts <eod2Dir> [out.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { PatternBreakoutService, type OhlcvCandle, type BreakoutStatus } from '@/services/market-tools/pattern-breakout.service';
import { computeRvol, computeClv, computeRangePct, classifyBreakoutVpa } from '@/services/vpa/vpa.math';
import { parseEod2Csv, type Bar } from './btst-daily-walkforward';

export const HORIZONS = [5, 10, 20] as const;
const ROUND_TRIP_COST = 0.0025; // cash delivery all-in ≈ 0.24% (STT 0.1% each side + stamp + exchange + DP)

export interface PatternObservation {
  symbol: string;
  date: string;
  status: BreakoutStatus;
  pattern: string;
  tier: string;
  score: number;
  breakdown: { proximity: number; volume: number; pattern: number; momentum: number; vpa: number };
  ret: Record<number, number>;
  excess: Record<number, number>;
}

/** Equal-weighted universe return from open(t+1) to close(t+h) for every date index. */
function universeReturns(all: Map<string, Bar[]>, dates: string[]): Map<string, Record<number, number>> {
  const idx = new Map<string, Map<string, number>>();
  for (const [sym, bars] of all) idx.set(sym, new Map(bars.map((b, i) => [b.date, i])));
  const out = new Map<string, Record<number, number>>();
  for (const d of dates) {
    const rec: Record<number, number> = {};
    for (const h of HORIZONS) {
      let sum = 0, n = 0;
      for (const [sym, bars] of all) {
        const i = idx.get(sym)!.get(d);
        if (i === undefined || i + h >= bars.length) continue;
        const r = bars[i + h]!.close / bars[i + 1]!.open - 1;
        if (Number.isFinite(r) && Math.abs(r) < 1) { sum += r; n++; }
      }
      if (n > 20) rec[h] = sum / n;
    }
    out.set(d, rec);
  }
  return out;
}

export function evaluateStockDay(
  bars: Bar[],
  t: number
): { status: BreakoutStatus; pattern: string; tier: string; score: number; breakdown: PatternObservation['breakdown'] } | null {
  if (t < 250) return null;
  const today = bars[t]!;
  let high52w = -Infinity;
  for (let i = t - 249; i <= t - 1; i++) high52w = Math.max(high52w, bars[i]!.high);
  if (!(high52w > 0)) return null;
  const distanceToHighPct = ((today.close - high52w) / high52w) * 100;
  let status: BreakoutStatus | null = null;
  if (today.close >= high52w) status = 'BREAKOUT';
  else if (distanceToHighPct >= -5) status = 'NEAR_HIGH';
  if (!status) return null;

  const candles: OhlcvCandle[] = bars.slice(Math.max(0, t - 104), t + 1).map((b) => ({
    date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
  }));
  let vsum = 0;
  for (let i = t - 20; i <= t - 1; i++) vsum += bars[i]!.volume;
  const avgVol20 = vsum / 20;
  const rvolRaw = avgVol20 > 0 ? computeRvol(today.volume, avgVol20) : null;
  const rvol20d = rvolRaw !== null ? Number(rvolRaw.toFixed(2)) : null;
  const clvRaw = computeClv(today.close, today.high, today.low);
  const clv = clvRaw !== null ? Number(clvRaw.toFixed(2)) : null;
  const vpaFootprint = classifyBreakoutVpa(rvol20d, clv, computeRangePct(today.high, today.low, today.close));

  const detected = PatternBreakoutService.detectAllPatterns(candles, high52w);
  const primary = PatternBreakoutService.selectPrimaryPattern(detected);
  const score = PatternBreakoutService.computeScore({
    status,
    distanceToHighPct: Number(distanceToHighPct.toFixed(2)),
    rvol20d,
    primaryPattern: primary,
    patternDetails: detected.find((p) => p.type === primary) ?? null,
    candles,
    vpaFootprint,
  });
  return {
    status,
    pattern: primary,
    tier: score.qualityTier,
    score: score.totalScore,
    breakdown: {
      proximity: score.proximityScore,
      volume: score.volumeScore,
      pattern: score.patternScore,
      momentum: score.momentumScore,
      vpa: score.vpaModifier,
    },
  };
}

function stats(xs: number[]) {
  const n = xs.length;
  if (n === 0) return { n: 0, mean: 0, hit: 0, t: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, mean, hit: xs.filter((x) => x > 0).length / n, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0 };
}

const PERIODS = [
  { name: '2016-2020', from: '2016-01-01', to: '2020-12-31' },
  { name: '2021-2022', from: '2021-01-01', to: '2022-12-31' },
  { name: '2023-2026', from: '2023-01-01', to: '9999-12-31' },
] as const;

function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: pattern-breakout-forward-returns.ts <eod2Dir> [out.json]');
  const all = new Map<string, Bar[]>();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.csv') && x !== 'nifty 50.csv')) {
    const bars = parseEod2Csv(fs.readFileSync(path.join(dir, f), 'utf8')).filter((b) => b.date >= '2015-01-01');
    if (bars.length > 300) all.set(f.replace(/\.csv$/, '').toUpperCase(), bars);
  }
  const dates = [...new Set([...all.values()].flatMap((b) => b.map((x) => x.date)))].filter((d) => d >= '2016-01-01').sort();
  const uni = universeReturns(all, dates);

  const obs: PatternObservation[] = [];
  for (const [symbol, bars] of all) {
    for (let t = 250; t < bars.length - 21; t++) {
      if (bars[t]!.date < '2016-01-01') continue;
      const ev = evaluateStockDay(bars, t);
      if (!ev) continue;
      const u = uni.get(bars[t]!.date) ?? {};
      const ret: Record<number, number> = {};
      const excess: Record<number, number> = {};
      for (const h of HORIZONS) {
        const r = bars[t + h]!.close / bars[t + 1]!.open - 1;
        ret[h] = r;
        if (u[h] !== undefined) excess[h] = r - u[h]!;
      }
      obs.push({ symbol, date: bars[t]!.date, ...ev, ret, excess });
    }
  }

  const group = (key: (o: PatternObservation) => string) => {
    const out: Record<string, Record<string, unknown>> = {};
    for (const p of PERIODS) {
      const inP = obs.filter((o) => o.date >= p.from && o.date <= p.to);
      const keys = [...new Set(inP.map(key))].sort();
      for (const k of keys) {
        const g = inP.filter((o) => key(o) === k);
        const row: Record<string, unknown> = {};
        for (const h of HORIZONS) {
          row[`net${h}`] = stats(g.map((o) => o.ret[h]! - ROUND_TRIP_COST));
          row[`excess${h}`] = stats(g.filter((o) => o.excess[h] !== undefined).map((o) => o.excess[h]!));
        }
        out[`${p.name}|${k}`] = row;
      }
    }
    return out;
  };

  const report = {
    generatedAt: new Date().toISOString(),
    symbols: all.size,
    observations: obs.length,
    roundTripCost: ROUND_TRIP_COST,
    byTier: group((o) => o.tier),
    byStatus: group((o) => o.status),
    byPattern: group((o) => o.pattern),
    byScoreBucket: group((o) => (o.score >= 85 ? '85+' : o.score >= 70 ? '70-84' : o.score >= 50 ? '50-69' : '<50')),
    byStatusTier: group((o) => `${o.status}:${o.tier}`),
  };
  const json = JSON.stringify(report, null, 2);
  if (process.argv[3]) fs.writeFileSync(process.argv[3], json);
  if (process.argv[4]) fs.writeFileSync(process.argv[4], obs.map((o) => JSON.stringify(o)).join('\n'));
  else console.log(json);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (invokedDirectly) main();
