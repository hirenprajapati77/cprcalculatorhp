/**
 * BTST / STBT policy comparison on 10 years of NSE daily data (eod2). Same data, costs and top-5-per-day selection;
 * only the policy differs. All policies include production's regime rule (RegimeService: NIFTY vs EMA20 —
 * LONG is WATCHLIST in BEAR, SHORT is WATCHLIST in BULL):
 *   BEFORE     production today: weights vdu 25 / cprNarrow 30 / value 20 / closeVsCpr 20 / closeStrength 15,
 *              pick when score share >= 85/130 (READY); BTST and STBT both tradeable.
 *   AFTER      live 2026-12-07 policy: BEFORE with STBT watchlist-only (0 STBT trades).
 *   V2_SHADOW  AFTER + re-weighted BTST score (cprNarrow 0, value 0) — shadow only ([OvernightScoreV2Shadow]).
 *   SMA50_GATE AFTER + NIFTY >= 50-DMA for BTST — tested and dropped (no gain on top of the EMA20 rule).
 * The 20-pt last-15m rule and the VWAP leg are intraday-only and absent from all sides (same handicap).
 *
 * Periods: 2016-2023 (pre-audit), 2024-2025, 2026-01-01..2026-11-13 (audited),
 * 2026-11-14..2026-12-04 (unseen when the weights were chosen), and the 60-day intraday-replay window.
 *
 *   npx tsx scripts/validation/overnight-policy-before-after.ts <eod2 dataDir> [outJson]
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildObservations,
  buildRegime,
  parseEod2Csv,
  statutoryCostFraction,
  type ComponentFlags,
  type Observation,
} from './btst-daily-walkforward';

export const READY_SHARE = 85 / 130;
export const TOP_N_PER_DAY = 5;

export const BEFORE_POINTS: Record<keyof ComponentFlags, number> = { vdu: 25, cprNarrow: 30, value: 20, closeVsCpr: 20, closeStrength: 15 };
export const AFTER_POINTS_LONG: Record<keyof ComponentFlags, number> = { vdu: 25, cprNarrow: 0, value: 0, closeVsCpr: 20, closeStrength: 15 };

export function share(flags: ComponentFlags, pts: Record<keyof ComponentFlags, number>): number {
  let s = 0;
  let max = 0;
  for (const k of Object.keys(pts) as (keyof ComponentFlags)[]) {
    max += pts[k];
    if (flags[k]) s += pts[k];
  }
  return max > 0 ? s / max : 0;
}

export type Policy = 'BEFORE' | 'AFTER' | 'V2_SHADOW' | 'SMA50_GATE';
export const POLICIES: Policy[] = ['BEFORE', 'AFTER', 'V2_SHADOW', 'SMA50_GATE'];
export type ProdTrend = 'BULL' | 'BEAR' | 'CHOPPY';

/** Production regime fit: blocked (WATCHLIST) when direction opposes the NIFTY EMA20 trend. */
export function regimeBlocks(direction: 'LONG' | 'SHORT', trend: ProdTrend | undefined): boolean {
  return (direction === 'LONG' && trend === 'BEAR') || (direction === 'SHORT' && trend === 'BULL');
}

export function eligible(o: Observation, policy: Policy, prodTrend?: ProdTrend): { ok: boolean; rank: number } {
  if (regimeBlocks(o.direction, prodTrend)) return { ok: false, rank: 0 };
  if (policy !== 'BEFORE' && o.direction === 'SHORT') return { ok: false, rank: 0 };
  const r = share(o.flags, policy === 'V2_SHADOW' ? AFTER_POINTS_LONG : BEFORE_POINTS);
  if (policy === 'SMA50_GATE' && o.regimeTrend !== 'UP') return { ok: false, rank: r };
  return { ok: r >= READY_SHARE, rank: r };
}

/** RegimeService trend per date: EMA20 (SMA20 seed); BULL = close > EMA20 and EMA20 rising, BEAR = mirror. */
export function buildProdTrend(nifty: Array<{ date: string; close: number }>): Map<string, ProdTrend> {
  const out = new Map<string, ProdTrend>();
  const k = 2 / 21;
  let ema: number | null = null;
  let prev: number | null = null;
  let seed = 0;
  nifty.forEach((b, i) => {
    if (i < 20) {
      seed += b.close;
      if (i === 19) ema = seed / 20;
      return;
    }
    prev = ema;
    ema = b.close * k + ema! * (1 - k);
    out.set(b.date, b.close > ema && ema > prev! ? 'BULL' : b.close < ema && ema < prev! ? 'BEAR' : 'CHOPPY');
  });
  return out;
}

/** Top-N per date and direction by rank (ties: symbol), like the production pick list. */
export function selectPicks(
  obs: Observation[],
  policy: Policy,
  prodTrend: Map<string, ProdTrend> = new Map(),
  topN = TOP_N_PER_DAY
): Observation[] {
  const byKey = new Map<string, Array<{ o: Observation; rank: number }>>();
  for (const o of obs) {
    const e = eligible(o, policy, prodTrend.get(o.date));
    if (!e.ok) continue;
    const k = `${o.date}|${o.direction}`;
    const list = byKey.get(k) ?? [];
    list.push({ o, rank: e.rank });
    byKey.set(k, list);
  }
  const out: Observation[] = [];
  for (const list of byKey.values()) {
    list.sort((a, b) => b.rank - a.rank || (a.o.symbol < b.o.symbol ? -1 : 1));
    out.push(...list.slice(0, topN).map((x) => x.o));
  }
  return out;
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PolicyStats {
  trades: number;
  days: number;
  winRate: number | null;
  meanNetPct: number | null;
  meanNet95CI: [number, number] | null;
  profitFactor: number | null;
  sumNetPct: number;
  worstDayPct: number | null;
}

export function stats(picks: Observation[], cost: number, seed = 7): PolicyStats {
  const net = picks.map((o) => (o.retNextOpen - cost) * 100);
  const days = new Set(picks.map((o) => o.date)).size;
  if (net.length === 0) return { trades: 0, days, winRate: null, meanNetPct: null, meanNet95CI: null, profitFactor: null, sumNetPct: 0, worstDayPct: null };
  const mean = net.reduce((a, b) => a + b, 0) / net.length;
  const rnd = mulberry32(seed);
  const boots: number[] = [];
  for (let b = 0; b < 2000; b++) {
    let s = 0;
    for (let i = 0; i < net.length; i++) s += net[Math.floor(rnd() * net.length)]!;
    boots.push(s / net.length);
  }
  boots.sort((a, b) => a - b);
  const gains = net.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const losses = -net.filter((x) => x <= 0).reduce((a, b) => a + b, 0);
  const byDay = new Map<string, number>();
  picks.forEach((o, i) => byDay.set(o.date, (byDay.get(o.date) ?? 0) + net[i]! / TOP_N_PER_DAY));
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return {
    trades: net.length,
    days,
    winRate: r((net.filter((x) => x > 0).length / net.length) * 100),
    meanNetPct: r(mean),
    meanNet95CI: [r(boots[50]!), r(boots[1949]!)],
    profitFactor: losses > 0 ? r(gains / losses) : null,
    sumNetPct: r(net.reduce((a, b) => a + b, 0)),
    worstDayPct: r(Math.min(...byDay.values())),
  };
}

export const PERIODS: Array<{ name: string; from: string; to: string }> = [
  { name: '2016-2023 (pre-audit)', from: '2016-01-01', to: '2023-12-31' },
  { name: '2024-2025', from: '2024-01-01', to: '2025-12-31' },
  { name: '2026 to 13 Nov (audited)', from: '2026-01-01', to: '2026-11-13' },
  { name: '14 Nov-4 Dec 2026 (unseen)', from: '2026-11-14', to: '2026-12-04' },
  { name: '60-day window 8 Sep-4 Dec 2026', from: '2026-09-08', to: '2026-12-04' },
];

function main() {
  const [dataDir, outJson] = process.argv.slice(2);
  if (!dataDir) {
    console.error('Usage: npx tsx scripts/validation/overnight-policy-before-after.ts <dataDir> [outJson]');
    process.exit(2);
  }
  const nifty = parseEod2Csv(fs.readFileSync(path.join(dataDir, 'nifty 50.csv'), 'utf8'));
  const regime = buildRegime(nifty);
  const prodTrend = buildProdTrend(nifty);
  const all: Observation[] = [];
  for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.csv') && x !== 'nifty 50.csv' && x !== 'nifty50_index.csv')) {
    const bars = parseEod2Csv(fs.readFileSync(path.join(dataDir, f), 'utf8'));
    all.push(...buildObservations(f.replace(/\.csv$/, '').toUpperCase(), bars, regime, '2016-01-01'));
  }
  const cost = statutoryCostFraction() + 0.0005;
  const report: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    symbols: new Set(all.map((o) => o.symbol)).size,
    observations: all.length,
    costPerTradePct: Math.round(cost * 100_000) / 1000,
    exit: 'next open',
    selection: `top ${TOP_N_PER_DAY} per day and direction`,
    periods: {} as Record<string, unknown>,
  };
  for (const p of PERIODS) {
    const inP = all.filter((o) => o.date >= p.from && o.date <= p.to);
    const row: Record<string, unknown> = {};
    for (const policy of POLICIES) {
      const picks = selectPicks(inP, policy, prodTrend);
      row[policy] = {
        BTST: stats(picks.filter((o) => o.direction === 'LONG'), cost),
        STBT: stats(picks.filter((o) => o.direction === 'SHORT'), cost),
        ALL: stats(picks, cost),
      };
    }
    (report.periods as Record<string, unknown>)[p.name] = row;
  }
  const json = JSON.stringify(report, null, 1);
  if (outJson) fs.writeFileSync(outJson, json);
  console.log(json);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (invokedDirectly) main();
