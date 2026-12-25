/**
 * Pre-registered intraday candidate rules (research only; nothing here is wired into live signals).
 *
 * Written 2026-12-26 BEFORE running on the 95-day server dataset. Candidates and the pass rule are fixed here so
 * the test cannot be tuned to the result. Do not add candidates after seeing results without starting a new,
 * dated pre-registration.
 *
 * CPR breakout candidates (on top of the AFTER replay config: time-of-day volume gate, market entry at the alert
 * price, stop = tighter of production stop and 0.6 x daily ATR, target = first CPR level >= 1.5R):
 *   CPR_A   AFTER (reference)
 *   CPR_N   + NIFTY on the same side of its previous close at the alert (the one filter that passed on 2026-12-07)
 *   CPR_NV  + NIFTY aligned + price on the trade side of session VWAP
 *   CPR_NE  + NIFTY aligned + alert by 11:30
 *   CPR_NN  + NIFTY aligned + NARROW CPR (exploratory "watch" item from 2026-12-07)
 *
 * ORB candidates (opening range 09:15-09:30 from 5m bars; first 5m close beyond the range between 09:30 and 11:30,
 * one trade per direction per day; OR RVOL = OR volume / median OR volume of the last 10 sessions >= 1.5, the
 * FEATURE_ORB_RVOL rule; market entry at that close; production ORB stop/target from computeTradeSetup):
 *   ORB_A   base
 *   ORB_N   + NIFTY aligned
 *   ORB_NV  + NIFTY aligned + VWAP side
 *
 * Cost 0.12% round trip. Exit: stop / target / session end (production plan, BASE exit model).
 *
 * PASS (all must hold):
 *   - mean net > 0 in each period: DESIGN (first half of sessions before 2026-12-08), HOLDOUT (second half of
 *     those sessions) and FRESH (sessions from 2026-12-08, after the first study);
 *   - at least 30 trades in each period and 150 overall;
 *   - overall profit factor >= 1.10.
 */
import { calculateCPR } from '@/lib/cpr-engine';
import { calculateATR } from '@/lib/atr';
import { computeTradeSetup } from '@/lib/trade-setup';
import { computeOrRvol, isOrbBreakoutRvol, medianOpeningRangeVolume } from '@/lib/intraday-setups';
import {
  fnoCutoffMinute,
  isNiftyAligned,
  simulateExit,
  type Bar5,
  type DailyBar,
  type ReplayEvent,
  type SymbolDay,
} from '@/lib/intraday-replay';

export const FRESH_FROM = '2026-12-08';
export const ORB_LAST_SCAN_MINUTE = 690; // 11:30
export const EARLY_CUTOFF_MINUTE = 690;

export type CandidateName =
  | 'CPR_A'
  | 'CPR_N'
  | 'CPR_NV'
  | 'CPR_NE'
  | 'CPR_NN'
  | 'ORB_A'
  | 'ORB_N'
  | 'ORB_NV';

export interface CandidateTrade {
  candidate: CandidateName;
  symbol: string;
  date: string;
  direction: 'LONG' | 'SHORT';
  fireMinute: number;
  netPct: number;
}

/** Session VWAP at the end of bar index k (typical price weighted). */
export function vwapAt(bars: Bar5[], k: number): number | null {
  let pv = 0;
  let v = 0;
  for (let i = 0; i <= k && i < bars.length; i++) {
    const b = bars[i]!;
    const vol = Math.max(0, b.v);
    pv += ((b.h + b.l + b.c) / 3) * vol;
    v += vol;
  }
  return v > 0 ? pv / v : null;
}

export function onVwapSide(direction: 'LONG' | 'SHORT', price: number, vwap: number | null): boolean {
  if (vwap === null) return false;
  return direction === 'LONG' ? price > vwap : price < vwap;
}

/** Index of the bar whose scan time (m + 5) equals the minute, or -1. */
export function barIndexAtScan(bars: Bar5[], scanMinute: number): number {
  for (let i = 0; i < bars.length; i++) if (bars[i]!.m + 5 === scanMinute) return i;
  return -1;
}

/** Applies the CPR candidate filters to filled AFTER replay events. */
export function cprCandidateTrades(
  afterEvents: ReplayEvent[],
  barsFor: (symbol: string, date: string) => Bar5[] | null,
  niftyAt: (date: string, minute: number) => number | null
): CandidateTrade[] {
  const out: CandidateTrade[] = [];
  for (const e of afterEvents) {
    if (e.netPct === null) continue;
    const base = { symbol: e.symbol, date: e.date, direction: e.direction, fireMinute: e.fireMinute, netPct: e.netPct };
    out.push({ candidate: 'CPR_A', ...base });
    if (!isNiftyAligned(e.direction, niftyAt(e.date, e.fireMinute))) continue;
    out.push({ candidate: 'CPR_N', ...base });
    const bars = barsFor(e.symbol, e.date);
    const k = bars ? barIndexAtScan(bars, e.fireMinute) : -1;
    if (bars && k >= 0 && onVwapSide(e.direction, e.firePrice, vwapAt(bars, k))) out.push({ candidate: 'CPR_NV', ...base });
    if (e.fireMinute <= EARLY_CUTOFF_MINUTE) out.push({ candidate: 'CPR_NE', ...base });
    if (e.cprClass === 'NARROW') out.push({ candidate: 'CPR_NN', ...base });
  }
  return out;
}

/** ORB replay for one symbol (see header). Returns ORB_A / ORB_N / ORB_NV trades. */
export function orbCandidateTrades(
  symbol: string,
  days: SymbolDay[],
  daily: DailyBar[],
  niftyAt: (date: string, minute: number) => number | null,
  cost = 0.0012
): CandidateTrade[] {
  const out: CandidateTrade[] = [];
  const dailyIdx = new Map(daily.map((d, i) => [d.date, i]));
  const sorted = [...days].sort((a, b) => (a.date < b.date ? -1 : 1));
  const orVolumes: number[] = []; // oldest first

  for (const { date, bars } of sorted) {
    const orBars = bars.filter((b) => b.m >= 555 && b.m < 570);
    const orVol = orBars.length === 3 ? orBars.reduce((a, b) => a + Math.max(0, b.v), 0) : null;
    const baseline = medianOpeningRangeVolume([...orVolumes].reverse());
    if (orVol !== null) orVolumes.push(orVol);
    if (orVol === null || !baseline || bars.length < 10) continue;
    const orRvol = computeOrRvol(orVol, baseline.median);

    const ti = dailyIdx.get(date);
    if (ti === undefined || ti < 21) continue;
    const prev = daily[ti - 1]!;
    const atr = calculateATR(daily.slice(ti - 15, ti), prev.close);
    const atrFrac = prev.close > 0 ? atr / prev.close : 0;
    if (!(atrFrac > 0)) continue;
    const cpr = calculateCPR({ high: prev.high, low: prev.low, close: prev.close }, atrFrac);

    const orHigh = Math.max(...orBars.map((b) => b.h));
    const orLow = Math.min(...orBars.map((b) => b.l));
    const openingRange = { orHigh, orLow, orMidpoint: (orHigh + orLow) / 2, orRange: orHigh - orLow };
    const exitBar = Math.max(915, fnoCutoffMinute(date));
    const done: Record<'LONG' | 'SHORT', boolean> = { LONG: false, SHORT: false };
    let hi = -Infinity;
    let lo = Infinity;

    for (let k = 0; k < bars.length; k++) {
      const b = bars[k]!;
      hi = Math.max(hi, b.h);
      lo = Math.min(lo, b.l);
      const scan = b.m + 5;
      if (b.m < 570) continue;
      if (scan > ORB_LAST_SCAN_MINUTE) break;
      const dir = isOrbBreakoutRvol(b.c, orHigh, orLow, orRvol);
      if (!dir || done[dir]) continue;
      done[dir] = true;
      const setup = computeTradeSetup({
        ltp: b.c,
        cprToday: cpr,
        dayHigh: hi,
        dayLow: lo,
        openingRange,
        orbWindowOpen: true,
        orbDirectionOverride: dir,
      });
      const fill = b.c;
      const okGeometry = dir === 'LONG' ? setup.sl < fill && setup.target > fill : setup.sl > fill && setup.target < fill;
      if (!okGeometry) continue;
      const gross = simulateExit(bars, k, k, dir, fill, setup.sl, setup.target, exitBar, 'BASE');
      const t = { symbol, date, direction: dir, fireMinute: scan, netPct: (gross - cost) * 100 };
      out.push({ candidate: 'ORB_A', ...t });
      if (!isNiftyAligned(dir, niftyAt(date, scan))) continue;
      out.push({ candidate: 'ORB_N', ...t });
      if (onVwapSide(dir, fill, vwapAt(bars, k))) out.push({ candidate: 'ORB_NV', ...t });
    }
  }
  return out;
}

export interface PeriodStats {
  n: number;
  winRate: number | null;
  meanNetPct: number | null;
  profitFactor: number | null;
}

export function periodStats(trades: CandidateTrade[]): PeriodStats {
  const net = trades.map((t) => t.netPct);
  if (!net.length) return { n: 0, winRate: null, meanNetPct: null, profitFactor: null };
  const gains = net.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const losses = -net.filter((x) => x <= 0).reduce((a, b) => a + b, 0);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    n: net.length,
    winRate: r3((net.filter((x) => x > 0).length / net.length) * 100),
    meanNetPct: r3(net.reduce((a, b) => a + b, 0) / net.length),
    profitFactor: losses > 0 ? r3(gains / losses) : null,
  };
}

/** DESIGN / HOLDOUT split point: the median session date among sessions before FRESH_FROM. */
export function splitDate(sessionDates: string[]): string | null {
  const pre = [...new Set(sessionDates.filter((d) => d < FRESH_FROM))].sort();
  if (pre.length < 2) return null;
  return pre[Math.floor(pre.length / 2)]!;
}

export interface CandidateResult {
  candidate: CandidateName;
  design: PeriodStats;
  holdout: PeriodStats;
  fresh: PeriodStats;
  overall: PeriodStats;
  pass: boolean;
  failReasons: string[];
}

export function evaluateCandidates(trades: CandidateTrade[], sessionDates: string[]): CandidateResult[] {
  const split = splitDate(sessionDates);
  const names = [...new Set(trades.map((t) => t.candidate))] as CandidateName[];
  const order: CandidateName[] = ['CPR_A', 'CPR_N', 'CPR_NV', 'CPR_NE', 'CPR_NN', 'ORB_A', 'ORB_N', 'ORB_NV'];
  return order
    .filter((n) => names.includes(n))
    .map((candidate) => {
      const ts = trades.filter((t) => t.candidate === candidate);
      const design = periodStats(split ? ts.filter((t) => t.date < split) : []);
      const holdout = periodStats(split ? ts.filter((t) => t.date >= split && t.date < FRESH_FROM) : []);
      const fresh = periodStats(ts.filter((t) => t.date >= FRESH_FROM));
      const overall = periodStats(ts);
      const failReasons: string[] = [];
      for (const [name, p] of [['design', design], ['holdout', holdout], ['fresh', fresh]] as const) {
        if (p.n < 30) failReasons.push(`${name}: n=${p.n} < 30`);
        if (!(p.meanNetPct !== null && p.meanNetPct > 0)) failReasons.push(`${name}: mean ${p.meanNetPct} <= 0`);
      }
      if (overall.n < 150) failReasons.push(`overall n=${overall.n} < 150`);
      if (!(overall.profitFactor !== null && overall.profitFactor >= 1.1)) failReasons.push(`overall PF ${overall.profitFactor} < 1.10`);
      return { candidate, design, holdout, fresh, overall, pass: failReasons.length === 0, failReasons };
    });
}
