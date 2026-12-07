/**
 * READ-ONLY research. BTST sector concentration: does capping picks per sector per night reduce bad nights
 * without losing return? Base = the live 2026-12-07 policy (BTST only, production EMA20 regime rule,
 * current weights, READY >= 85/130, top 5 per night). Exit next open, statutory cost + 5 bp slippage.
 *
 * Variants: cap 1 / 2 / 3 per sector, each with BACKFILL (next-ranked eligible stock from another sector
 * fills the slot, still up to 5 picks) and DROP (slot left empty).
 *
 *   npx tsx scripts/validation/btst-sector-cap.ts <eod2 dataDir> <outDir>
 * Writes <outDir>/btst-sector-cap-summary.json and <outDir>/btst-picks-10y.csv (one row per eligible
 * candidate ranked in the top 25 of its night, with the variants that picked it).
 */
import fs from 'node:fs';
import path from 'node:path';
import { MarketService } from '../../src/services/market.service';
import { NSE_SECTOR_MAP, canonicalizeSector } from '../../src/services/market-tools/nse-sector-map';
import { buildObservations, buildRegime, parseEod2Csv, statutoryCostFraction, type Observation } from './btst-daily-walkforward';
import { BEFORE_POINTS, PERIODS, READY_SHARE, buildProdTrend, regimeBlocks, share } from './overnight-policy-before-after';

const TOP_N = 5;

export function sectorResolver(): (symbol: string) => string {
  const uni = new Map(
    MarketService.getUniverse('NIFTY_FNO' as never).map((s) => [s.symbol.trim().toUpperCase(), (s as { sector?: string }).sector ?? 'Other'])
  );
  return (symbol) => {
    let sec = uni.get(symbol) ?? 'Other';
    if (sec === 'Other') sec = canonicalizeSector(NSE_SECTOR_MAP[symbol]);
    // Unknown sector: treat as its own sector so it is never capped together with other unknowns.
    return sec === 'Other' ? `Other:${symbol}` : sec;
  };
}

export interface Candidate {
  o: Observation;
  rank: number;
  sector: string;
}

/** Ranked eligible BTST candidates per night (best first). */
export function nightlyCandidates(obs: Observation[], trend: Map<string, string>, sectorOf: (s: string) => string): Map<string, Candidate[]> {
  const by = new Map<string, Candidate[]>();
  for (const o of obs) {
    if (o.direction !== 'LONG' || regimeBlocks('LONG', trend.get(o.date) as never)) continue;
    const r = share(o.flags, BEFORE_POINTS);
    if (r < READY_SHARE) continue;
    const l = by.get(o.date) ?? [];
    l.push({ o, rank: r, sector: sectorOf(o.symbol) });
    by.set(o.date, l);
  }
  for (const l of by.values()) l.sort((a, b) => b.rank - a.rank || (a.o.symbol < b.o.symbol ? -1 : 1));
  return by;
}

/** Picks for one night: cap = Infinity is the uncapped production list. */
export function pickNight(cands: Candidate[], cap: number, backfill: boolean): Candidate[] {
  const out: Candidate[] = [];
  const per = new Map<string, number>();
  for (const c of backfill ? cands : cands.slice(0, TOP_N)) {
    if (out.length >= TOP_N) break;
    const n = per.get(c.sector) ?? 0;
    if (n >= cap) continue;
    per.set(c.sector, n + 1);
    out.push(c);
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

/** Per-trade and per-night stats. Night return = equal capital split over TOP_N slots (empty slot = cash). */
export function variantStats(nights: Array<{ date: string; picks: Candidate[] }>, cost: number, field: 'retNextOpen' | 'retNextClose') {
  const trades = nights.flatMap((n) => n.picks.map((c) => (c.o[field] - cost) * 100));
  const nightRet = nights.filter((n) => n.picks.length).map((n) => n.picks.reduce((s, c) => s + (c.o[field] - cost) * 100, 0) / TOP_N);
  const r = (x: number) => Math.round(x * 1000) / 1000;
  if (!trades.length) return null;
  const mean = trades.reduce((a, b) => a + b, 0) / trades.length;
  const rnd = mulberry32(7);
  const boots: number[] = [];
  for (let b = 0; b < 2000; b++) {
    let s = 0;
    for (let i = 0; i < trades.length; i++) s += trades[Math.floor(rnd() * trades.length)]!;
    boots.push(s / trades.length);
  }
  boots.sort((a, b) => a - b);
  const sortedN = [...nightRet].sort((a, b) => a - b);
  const nMean = nightRet.reduce((a, b) => a + b, 0) / nightRet.length;
  const nSd = Math.sqrt(nightRet.reduce((a, b) => a + (b - nMean) ** 2, 0) / Math.max(1, nightRet.length - 1));
  const sectorsPerNight = nights.filter((n) => n.picks.length).map((n) => new Set(n.picks.map((c) => c.sector)).size);
  return {
    trades: trades.length,
    nights: nightRet.length,
    winRate: r((trades.filter((x) => x > 0).length / trades.length) * 100),
    meanNetPct: r(mean),
    meanNet95CI: [r(boots[50]!), r(boots[1949]!)],
    nightMeanPct: r(nMean),
    nightSdPct: r(nSd),
    nightSharpeLike: r(nSd > 0 ? nMean / nSd : 0),
    worstNightPct: r(sortedN[0]!),
    p5NightPct: r(sortedN[Math.floor(sortedN.length * 0.05)]!),
    nightsBelowMinus1Pct: nightRet.filter((x) => x < -1).length,
    sumNetPct: r(nightRet.reduce((a, b) => a + b, 0)),
    avgSectorsPerNight: r(sectorsPerNight.reduce((a, b) => a + b, 0) / sectorsPerNight.length),
  };
}

export const VARIANTS: Array<{ name: string; cap: number; backfill: boolean }> = [
  { name: 'UNCAPPED (live)', cap: Infinity, backfill: false },
  { name: 'CAP3_BACKFILL', cap: 3, backfill: true },
  { name: 'CAP2_BACKFILL', cap: 2, backfill: true },
  { name: 'CAP1_BACKFILL', cap: 1, backfill: true },
  { name: 'CAP2_DROP', cap: 2, backfill: false },
];

function csvCell(v: unknown): string {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function main() {
  const [dataDir, outDir] = process.argv.slice(2);
  if (!dataDir || !outDir) {
    console.error('Usage: npx tsx scripts/validation/btst-sector-cap.ts <eod2 dataDir> <outDir>');
    process.exit(2);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const nifty = parseEod2Csv(fs.readFileSync(path.join(dataDir, 'nifty 50.csv'), 'utf8'));
  const regime = buildRegime(nifty);
  const trend = buildProdTrend(nifty);
  const all: Observation[] = [];
  for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.csv') && x !== 'nifty 50.csv' && x !== 'nifty50_index.csv')) {
    const bars = parseEod2Csv(fs.readFileSync(path.join(dataDir, f), 'utf8'));
    all.push(...buildObservations(f.replace(/\.csv$/, '').toUpperCase(), bars, regime, '2016-01-01').filter((o) => o.direction === 'LONG'));
  }
  const cost = statutoryCostFraction() + 0.0005;
  const sectorOf = sectorResolver();
  const cands = nightlyCandidates(all, trend, sectorOf);
  const dates = [...cands.keys()].sort();

  const picked = new Map<string, Map<string, Candidate[]>>(); // variant -> date -> picks
  for (const v of VARIANTS) {
    const m = new Map<string, Candidate[]>();
    for (const d of dates) m.set(d, pickNight(cands.get(d)!, v.cap, v.backfill));
    picked.set(v.name, m);
  }

  const summary: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    base: 'live policy 2026-12-07: BTST only, EMA20 regime rule, READY >= 85/130, top 5 per night',
    costPerTradePct: Math.round(cost * 100_000) / 1000,
    nightReturn: 'equal capital over 5 slots; an empty slot earns 0',
    periods: {} as Record<string, unknown>,
  };
  for (const p of PERIODS) {
    const row: Record<string, unknown> = {};
    for (const v of VARIANTS) {
      const nights = dates.filter((d) => d >= p.from && d <= p.to).map((d) => ({ date: d, picks: picked.get(v.name)!.get(d)! }));
      row[v.name] = { exitNextOpen: variantStats(nights, cost, 'retNextOpen'), exitNextClose: variantStats(nights, cost, 'retNextClose') };
    }
    (summary.periods as Record<string, unknown>)[p.name] = row;
  }
  fs.writeFileSync(path.join(outDir, 'btst-sector-cap-summary.json'), JSON.stringify(summary, null, 1));

  // Dataset: top-25 eligible candidates per night with flags, returns and which variants picked them.
  const head = [
    'date', 'symbol', 'sector', 'nightRank', 'scoreSharePct', 'vdu', 'cprNarrow', 'higherValue', 'closeVsCpr', 'closeStrength',
    'niftyTrend', 'netNextOpenPct', 'netNextClosePct', ...VARIANTS.map((v) => `picked_${v.name.split(' ')[0]}`),
  ];
  const lines = [head.join(',')];
  for (const d of dates) {
    const list = cands.get(d)!.slice(0, 25);
    list.forEach((c, i) => {
      const f = c.o.flags;
      lines.push(
        [
          d, c.o.symbol, c.sector.replace(/^Other:.*/, 'Other'), i + 1, Math.round(c.rank * 1000) / 10,
          +f.vdu, +f.cprNarrow, +f.value, +f.closeVsCpr, +f.closeStrength, trend.get(d) ?? '',
          Math.round((c.o.retNextOpen - cost) * 100_000) / 1000, Math.round((c.o.retNextClose - cost) * 100_000) / 1000,
          ...VARIANTS.map((v) => (picked.get(v.name)!.get(d)!.includes(c) ? 1 : 0)),
        ].map(csvCell).join(',')
      );
    });
  }
  fs.writeFileSync(path.join(outDir, 'btst-picks-10y.csv'), lines.join('\n') + '\n');
  console.log(JSON.stringify(summary, null, 1));
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (invokedDirectly) main();
