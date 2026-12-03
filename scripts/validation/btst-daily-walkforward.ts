/**
 * BTST / STBT daily-component walk-forward validation.
 *
 * Purpose: measure whether the parts of the Advanced Overnight Engine (0–130) that can be
 * computed from DAILY bars carry out-of-sample predictive value for the next session,
 * net of realistic Indian statutory costs and slippage.
 *
 * Uses the production math directly (calculateCPR / classifyCprWidth / calculateATR) so the
 * harness tests the code that ships, not a re-implementation.
 *
 * What is evaluated (mirrors BtstRankingService / StbtRankingService):
 *   R1 vdu            25  session volume >= 2.0 × 20-day average (prior sessions only)
 *   R2 cprNarrow      30  tomorrow CPR (from today HLC) classified NARROW (ATR-14 aware)
 *   R3 higher/lower   20  tomorrow BC & TC both above (BTST) / below (STBT) today's BC & TC
 *   R4 closeVsCpr     20  close > today TC (BTST) / < today BC (STBT)   ** VWAP leg NOT available **
 *   R6 closeStrength  15  (C-L)/(H-L) > 0.70 (BTST) / < 0.30 (STBT)
 * Not evaluated (needs intraday data this dataset lacks):
 *   R4 VWAP leg, R5 last-15m liquidity (20 pts). Max daily-computable score is therefore 110.
 *
 * Look-ahead protection: every feature for day t uses bars <= t only. Labels use t+1 only.
 * Known optimism: production decides at ~15:25 IST with partial session volume; this uses the
 * full-day close/volume (5 minutes later). Reported as a limitation.
 *
 * Usage:
 *   npx tsx scripts/validation/btst-daily-walkforward.ts <dataDir> [outJson]
 * dataDir holds one CSV per symbol in eod2_data format
 * (Date,Open,High,Low,Close,Volume,...) plus "nifty 50.csv" for the regime filter.
 * Source used for the audit: https://github.com/BennyThadikaran/eod2_data (split-adjusted prices).
 */
import fs from 'node:fs';
import path from 'node:path';
import { calculateCPR } from '@/lib/cpr-engine';
import { calculateATR } from '@/lib/atr';
import { calculateIndexBtstFriction } from '@/lib/friction-calculator';

export interface Bar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type Direction = 'LONG' | 'SHORT';

export interface ComponentFlags {
  vdu: boolean;
  cprNarrow: boolean;
  value: boolean;
  closeVsCpr: boolean;
  closeStrength: boolean;
}

export const COMPONENT_POINTS: Record<keyof ComponentFlags, number> = {
  vdu: 25,
  cprNarrow: 30,
  value: 20,
  closeVsCpr: 20,
  closeStrength: 15,
};

export interface Observation {
  symbol: string;
  date: string;
  direction: Direction;
  flags: ComponentFlags;
  score: number;
  /** Gross next-open return in the trade direction (fraction). */
  retNextOpen: number;
  /** Gross next-close return in the trade direction (fraction). */
  retNextClose: number;
  regimeTrend: 'UP' | 'DOWN' | 'UNKNOWN';
  regimeVol: 'HIGH' | 'LOW' | 'UNKNOWN';
}

export function parseEod2Csv(text: string): Bar[] {
  const lines = text.trim().split(/\r?\n/);
  const out: Bar[] = [];
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(',');
    const bar: Bar = {
      date: c[0],
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volume: Number(c[5]),
    };
    // Data-quality gate: drop malformed bars rather than let them poison CPR/ATR.
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(bar.date) ||
      ![bar.open, bar.high, bar.low, bar.close].every((v) => Number.isFinite(v) && v > 0) ||
      !Number.isFinite(bar.volume) || bar.volume < 0 ||
      bar.high < bar.low || bar.high < Math.max(bar.open, bar.close) - 1e-9 || bar.low > Math.min(bar.open, bar.close) + 1e-9
    ) {
      continue;
    }
    out.push(bar);
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

const ATR_LOOKBACK = 15; // calculateATR uses the last period+1 bars
const VOL_LOOKBACK = 20;

/**
 * Daily component flags for day index t (bars[t] is "today", already closed).
 * Uses bars[0..t] only.
 */
export function evaluateDay(bars: Bar[], t: number, direction: Direction): { flags: ComponentFlags; score: number } | null {
  if (t < Math.max(ATR_LOOKBACK, VOL_LOOKBACK) + 1) return null;
  const today = bars[t];
  const yesterday = bars[t - 1];

  const hist = bars.slice(t - ATR_LOOKBACK, t + 1);
  const atr = calculateATR(hist, today.close);
  const atrPct = today.close > 0 ? atr / today.close : 0;
  if (!(atrPct > 0)) return null;

  const todayCpr = calculateCPR({ high: yesterday.high, low: yesterday.low, close: yesterday.close }, atrPct);
  const tomorrowCpr = calculateCPR({ high: today.high, low: today.low, close: today.close }, atrPct);

  const prior = bars.slice(t - VOL_LOOKBACK, t);
  const avgVol = prior.reduce((a, b) => a + b.volume, 0) / prior.length;
  const range = today.high - today.low;
  const strength = range > 0 ? (today.close - today.low) / range : 0.5;

  const flags: ComponentFlags =
    direction === 'LONG'
      ? {
          vdu: avgVol > 0 && today.volume >= 2.0 * avgVol,
          cprNarrow: tomorrowCpr.classification === 'NARROW',
          value: tomorrowCpr.bc > todayCpr.bc && tomorrowCpr.tc > todayCpr.tc,
          closeVsCpr: today.close > todayCpr.tc,
          closeStrength: range > 0 && strength > 0.7,
        }
      : {
          vdu: avgVol > 0 && today.volume >= 2.0 * avgVol,
          cprNarrow: tomorrowCpr.classification === 'NARROW',
          value: tomorrowCpr.bc < todayCpr.bc && tomorrowCpr.tc < todayCpr.tc,
          closeVsCpr: today.close < todayCpr.bc,
          closeStrength: range > 0 && strength < 0.3,
        };

  let score = 0;
  for (const k of Object.keys(flags) as (keyof ComponentFlags)[]) {
    if (flags[k]) score += COMPONENT_POINTS[k];
  }
  return { flags, score };
}

interface RegimeSeries {
  trend: Map<string, 'UP' | 'DOWN'>;
  vol: Map<string, 'HIGH' | 'LOW'>;
}

/** NIFTY regime per date using only data <= that date. */
export function buildRegime(nifty: Bar[]): RegimeSeries {
  const trend = new Map<string, 'UP' | 'DOWN'>();
  const vol = new Map<string, 'HIGH' | 'LOW'>();
  const atrPcts: number[] = [];
  for (let t = 0; t < nifty.length; t++) {
    if (t >= 50) {
      const sma50 = nifty.slice(t - 49, t + 1).reduce((a, b) => a + b.close, 0) / 50;
      trend.set(nifty[t].date, nifty[t].close >= sma50 ? 'UP' : 'DOWN');
    }
    if (t >= ATR_LOOKBACK) {
      const a = calculateATR(nifty.slice(t - ATR_LOOKBACK, t + 1), nifty[t].close) / nifty[t].close;
      atrPcts.push(a);
      if (atrPcts.length >= 250) {
        const window = atrPcts.slice(-250).sort((x, y) => x - y);
        const median = window[Math.floor(window.length / 2)];
        vol.set(nifty[t].date, a >= median ? 'HIGH' : 'LOW');
      }
    }
  }
  return { trend, vol };
}

export function buildObservations(symbol: string, bars: Bar[], regime: RegimeSeries, startDate: string): Observation[] {
  const out: Observation[] = [];
  for (let t = 0; t < bars.length - 1; t++) {
    if (bars[t].date < startDate) continue;
    const next = bars[t + 1];
    // Guard against data gaps (> 7 calendar days) — would not be an overnight hold.
    const gapDays = (Date.parse(next.date) - Date.parse(bars[t].date)) / 86_400_000;
    if (gapDays > 7) continue;
    for (const direction of ['LONG', 'SHORT'] as Direction[]) {
      const ev = evaluateDay(bars, t, direction);
      if (!ev) continue;
      const sign = direction === 'LONG' ? 1 : -1;
      out.push({
        symbol,
        date: bars[t].date,
        direction,
        flags: ev.flags,
        score: ev.score,
        retNextOpen: sign * (next.open / bars[t].close - 1),
        retNextClose: sign * (next.close / bars[t].close - 1),
        regimeTrend: regime.trend.get(bars[t].date) ?? 'UNKNOWN',
        regimeVol: regime.vol.get(bars[t].date) ?? 'UNKNOWN',
      });
    }
  }
  return out;
}

/** Round-trip statutory futures cost as a fraction of entry notional (production friction calculator). */
export function statutoryCostFraction(notional = 500_000): number {
  const f = calculateIndexBtstFriction(100, 100, notional / 100, 'STATUTORY_FUTURES', 'LONG');
  return f.totalFriction / notional;
}

export interface Metrics {
  trades: number;
  tradingDays: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  expectancy: number;
  profitFactor: number;
  maxDrawdown: number;
  maxConsecutiveLosses: number;
  sharpe: number;
  sortino: number;
  meanGross: number;
  tStatGross: number;
}

export function computeMetrics(obs: Observation[], costPerTrade: number, label: 'retNextOpen' | 'retNextClose'): Metrics {
  const sorted = [...obs].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.symbol < b.symbol ? -1 : 1));
  const net = sorted.map((o) => o[label] - costPerTrade);
  const gross = sorted.map((o) => o[label]);
  const wins = net.filter((r) => r > 0);
  const losses = net.filter((r) => r <= 0);
  const sumW = wins.reduce((a, b) => a + b, 0);
  const sumL = losses.reduce((a, b) => a + b, 0);

  let maxConsec = 0;
  let cur = 0;
  for (const r of net) {
    if (r <= 0) {
      cur++;
      maxConsec = Math.max(maxConsec, cur);
    } else cur = 0;
  }

  // Equal-weight daily portfolio of that day's signals.
  const byDay = new Map<string, number[]>();
  sorted.forEach((o, i) => {
    const arr = byDay.get(o.date) ?? [];
    arr.push(net[i]);
    byDay.set(o.date, arr);
  });
  const daily = [...byDay.values()].map((a) => a.reduce((x, y) => x + y, 0) / a.length);
  let equity = 0;
  let peak = 0;
  let mdd = 0;
  for (const r of daily) {
    equity += r;
    peak = Math.max(peak, equity);
    mdd = Math.max(mdd, peak - equity);
  }
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const sd = (a: number[]) => {
    if (a.length < 2) return 0;
    const m = mean(a);
    return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1));
  };
  const dm = mean(daily);
  const dsd = sd(daily);
  const downside = Math.sqrt(mean(daily.map((r) => Math.min(0, r) ** 2)));
  const gm = mean(gross);
  const gsd = sd(gross);

  return {
    trades: net.length,
    tradingDays: daily.length,
    winRate: net.length ? wins.length / net.length : 0,
    avgWin: wins.length ? sumW / wins.length : 0,
    avgLoss: losses.length ? sumL / losses.length : 0,
    expectancy: mean(net),
    profitFactor: sumL < 0 ? sumW / Math.abs(sumL) : wins.length ? Infinity : 0,
    maxDrawdown: mdd,
    maxConsecutiveLosses: maxConsec,
    // Annualised on days with at least one signal (not calendar days) — stated in the report.
    sharpe: dsd > 0 ? (dm / dsd) * Math.sqrt(252) : 0,
    sortino: downside > 0 ? (dm / downside) * Math.sqrt(252) : 0,
    meanGross: gm,
    tStatGross: gsd > 0 ? gm / (gsd / Math.sqrt(gross.length)) : 0,
  };
}

export function welchT(a: number[], b: number[]): number {
  if (a.length < 2 || b.length < 2) return 0;
  const m = (x: number[]) => x.reduce((p, q) => p + q, 0) / x.length;
  const v = (x: number[], mu: number) => x.reduce((p, q) => p + (q - mu) ** 2, 0) / (x.length - 1);
  const ma = m(a), mb = m(b);
  const se = Math.sqrt(v(a, ma) / a.length + v(b, mb) / b.length);
  return se > 0 ? (ma - mb) / se : 0;
}

export const SPLITS = {
  train: { from: '2016-01-01', to: '2020-12-31' },
  validation: { from: '2021-01-02', to: '2022-12-31' }, // 1-day embargo after train
  test: { from: '2023-01-03', to: '9999-12-31' }, // 1-day embargo after validation
} as const;

function inRange(o: Observation, r: { from: string; to: string }) {
  return o.date >= r.from && o.date <= r.to;
}

function main() {
  const dataDir = process.argv[2];
  const outJson = process.argv[3];
  if (!dataDir) {
    console.error('usage: tsx scripts/validation/btst-daily-walkforward.ts <dataDir> [outJson]');
    process.exit(2);
  }
  const files = fs.readdirSync(dataDir).filter((f) => f.endsWith('.csv'));
  const niftyFile = files.find((f) => f.toLowerCase() === 'nifty 50.csv');
  if (!niftyFile) throw new Error('nifty 50.csv required for regime segmentation');
  const regime = buildRegime(parseEod2Csv(fs.readFileSync(path.join(dataDir, niftyFile), 'utf8')));

  const all: Observation[] = [];
  let symbols = 0;
  for (const f of files) {
    if (f === niftyFile) continue;
    const bars = parseEod2Csv(fs.readFileSync(path.join(dataDir, f), 'utf8'));
    if (bars.length < 300) continue;
    symbols++;
    all.push(...buildObservations(f.replace(/\.csv$/, '').toUpperCase(), bars, regime, SPLITS.train.from));
  }

  const statCost = statutoryCostFraction();
  const slippages = [0, 0.0005, 0.001, 0.002]; // round-trip slippage, fraction of notional
  const thresholds = [50, 65, 80, 95];
  const labels = ['retNextOpen', 'retNextClose'] as const;

  // ── 1. Threshold selection on TRAIN only (no peeking) ─────────────────────
  const selection: Record<string, { threshold: number; trainExpectancy: number }> = {};
  for (const dir of ['LONG', 'SHORT'] as Direction[]) {
    for (const label of labels) {
      let best = { threshold: thresholds[0], trainExpectancy: -Infinity };
      for (const th of thresholds) {
        const s = all.filter((o) => o.direction === dir && inRange(o, SPLITS.train) && o.score >= th);
        if (s.length < 200) continue; // minimum sample to be eligible
        const m = computeMetrics(s, statCost + 0.0005, label);
        if (m.expectancy > best.trainExpectancy) best = { threshold: th, trainExpectancy: m.expectancy };
      }
      selection[`${dir}:${label}`] = best;
    }
  }

  // ── 2. Evaluate selected threshold on each split ─────────────────────────
  const splitResults: Record<string, unknown> = {};
  for (const dir of ['LONG', 'SHORT'] as Direction[]) {
    for (const label of labels) {
      const th = selection[`${dir}:${label}`].threshold;
      for (const [name, range] of Object.entries(SPLITS)) {
        const s = all.filter((o) => o.direction === dir && inRange(o, range) && o.score >= th);
        const baseline = all.filter((o) => o.direction === dir && inRange(o, range));
        splitResults[`${dir}:${label}:${name}`] = {
          threshold: th,
          signal: Object.fromEntries(slippages.map((sl) => [`slip${sl * 10000}bps`, computeMetrics(s, statCost + sl, label)])),
          unconditionalBaselineGrossMean: computeMetrics(baseline, 0, label).meanGross,
        };
      }
    }
  }

  // ── 3. Walk-forward by year (fixed rules, threshold re-selected on all prior years) ──
  const years = [...new Set(all.map((o) => o.date.slice(0, 4)))].sort();
  const walkForward: Record<string, unknown>[] = [];
  for (const dir of ['LONG', 'SHORT'] as Direction[]) {
    for (let yi = 2; yi < years.length; yi++) {
      const y = years[yi];
      const prior = all.filter((o) => o.direction === dir && o.date.slice(0, 4) < y);
      let best = { th: thresholds[0], e: -Infinity };
      for (const th of thresholds) {
        const s = prior.filter((o) => o.score >= th);
        if (s.length < 200) continue;
        const e = computeMetrics(s, statCost + 0.0005, 'retNextOpen').expectancy;
        if (e > best.e) best = { th, e };
      }
      const oos = all.filter((o) => o.direction === dir && o.date.slice(0, 4) === y && o.score >= best.th);
      const m = computeMetrics(oos, statCost + 0.0005, 'retNextOpen');
      walkForward.push({ direction: dir, year: y, threshold: best.th, ...m });
    }
  }

  // ── 4. Component diagnostics on TEST: marginal value + correlation (double counting) ──
  const keys = Object.keys(COMPONENT_POINTS) as (keyof ComponentFlags)[];
  const components: Record<string, unknown> = {};
  const correlations: Record<string, Record<string, number>> = {};
  for (const dir of ['LONG', 'SHORT'] as Direction[]) {
    const s = all.filter((o) => o.direction === dir && inRange(o, SPLITS.test));
    for (const k of keys) {
      const on = s.filter((o) => o.flags[k]);
      const off = s.filter((o) => !o.flags[k]);
      components[`${dir}:${k}`] = {
        frequency: on.length / s.length,
        meanNextOpenOn: computeMetrics(on, 0, 'retNextOpen').meanGross,
        meanNextOpenOff: computeMetrics(off, 0, 'retNextOpen').meanGross,
        /** Welch t-statistic of (on − off): marginal value of the component, not mean vs zero. */
        tStatOnMinusOff: welchT(on.map((o) => o.retNextOpen), off.map((o) => o.retNextOpen)),
        meanNextCloseOn: computeMetrics(on, 0, 'retNextClose').meanGross,
        meanNextCloseOff: computeMetrics(off, 0, 'retNextClose').meanGross,
      };
    }
    for (const a of keys) {
      for (const b of keys) {
        if (a >= b) continue;
        // phi coefficient between binary components
        let n11 = 0, n10 = 0, n01 = 0, n00 = 0;
        for (const o of s) {
          const x = o.flags[a], y = o.flags[b];
          if (x && y) n11++; else if (x) n10++; else if (y) n01++; else n00++;
        }
        const den = Math.sqrt((n11 + n10) * (n01 + n00) * (n11 + n01) * (n10 + n00));
        (correlations[dir] ??= {})[`${a}~${b}`] = den > 0 ? (n11 * n00 - n10 * n01) / den : 0;
      }
    }
  }

  // ── 5. Score-bucket monotonicity on TEST ────────────────────────────────
  const buckets: Record<string, unknown>[] = [];
  for (const dir of ['LONG', 'SHORT'] as Direction[]) {
    const s = all.filter((o) => o.direction === dir && inRange(o, SPLITS.test));
    for (const [lo, hi] of [[0, 30], [30, 50], [50, 65], [65, 80], [80, 95], [95, 111]]) {
      const b = s.filter((o) => o.score >= lo && o.score < hi);
      const mo = computeMetrics(b, 0, 'retNextOpen');
      const mc = computeMetrics(b, 0, 'retNextClose');
      buckets.push({ direction: dir, bucket: `${lo}-${hi - 1}`, n: b.length, meanNextOpen: mo.meanGross, tNextOpen: mo.tStatGross, meanNextClose: mc.meanGross, tNextClose: mc.tStatGross });
    }
  }

  // ── 6. Regime segmentation on TEST at the selected threshold ───────────────
  const regimes: Record<string, unknown>[] = [];
  for (const dir of ['LONG', 'SHORT'] as Direction[]) {
    const th = selection[`${dir}:retNextOpen`].threshold;
    const s = all.filter((o) => o.direction === dir && inRange(o, SPLITS.test) && o.score >= th);
    for (const t of ['UP', 'DOWN'] as const) {
      for (const v of ['HIGH', 'LOW'] as const) {
        const seg = s.filter((o) => o.regimeTrend === t && o.regimeVol === v);
        regimes.push({ direction: dir, trend: t, vol: v, threshold: th, ...computeMetrics(seg, statCost + 0.0005, 'retNextOpen') });
      }
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    symbols,
    observations: all.length,
    firstDate: all.reduce((a, o) => (o.date < a ? o.date : a), '9999'),
    lastDate: all.reduce((a, o) => (o.date > a ? o.date : a), '0000'),
    statutoryRoundTripCost: statCost,
    selection,
    splitResults,
    walkForward,
    components,
    correlations,
    buckets,
    regimes,
  };
  const json = JSON.stringify(report, (_k, v) => (v === Infinity ? 'Infinity' : v), 2);
  if (outJson) fs.writeFileSync(outJson, json);
  else console.log(json);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (invokedDirectly) main();
