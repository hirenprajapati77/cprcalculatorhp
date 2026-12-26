/**
 * Golden-days regression snapshot.
 *
 * Runs the signal engines' pure decision code over a fixed set of real NSE daily bars
 * (daily-fixture.json: 11 F&O stocks + NIFTY, 140 sessions to 2026-12-04) and returns every decision they
 * make: CPR levels and width class, BTST / STBT scores and classes, long/short conflict result, index
 * BTST/STBT scores, trade-setup entry/stop/target, watchlist trigger levels, alert entry context, and the
 * intraday CPR breakout replay (BEFORE / AFTER configs) on deterministic 5m bars derived from each day.
 *
 * Any code change that alters a single decision changes this snapshot, so CI fails until the change is
 * reviewed and the snapshot is regenerated on purpose:  npm run golden:update
 *
 * Inputs that need live data (VWAP, last-15m, intraday volume) come from the deterministic 5m bars.
 */
import fixture from './daily-fixture.json';
import { calculateCPR } from '@/lib/cpr-engine';
import { getAtrPct } from '@/lib/atr';
import { calculateRSI } from '@/lib/rsi';
import { detectEmaCross } from '@/lib/ema';
import { computeTradeSetup } from '@/lib/trade-setup';
import { buildTriggerLevels } from '@/lib/watch-trigger';
import { assessAlertEntry } from '@/lib/alert-entry-context';
import { REPLAY_CONFIGS, replaySymbol, type Bar5, type DailyBar, type SymbolDay } from '@/lib/intraday-replay';
import { BtstRankingService } from '@/services/overnight/btst-ranking.service';
import { StbtRankingService } from '@/services/overnight/stbt-ranking.service';
import { IndexRankingService } from '@/services/overnight/index-ranking.service';
import { resolveOvernightConflict } from '@/services/overnight/overnight-conflict';

type Row = [string, number, number, number, number, number];

export const GOLDEN_DAYS = 60;

function r4(x: number | null | undefined): number | null {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  return Math.round(x * 10_000) / 10_000;
}

/** Small deterministic PRNG seeded from a string (FNV-1a + LCG). */
function seeded(key: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let s = h || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 75 deterministic 5m bars (09:15-15:25) that respect the day's open/high/low/close and volume. */
export function syntheticBars(symbol: string, d: DailyBar): Bar5[] {
  const rnd = seeded(`${symbol}:${d.date}`);
  const n = 75;
  const highFirst = rnd() < 0.5;
  const iA = 5 + Math.floor(rnd() * 25);
  const iB = 40 + Math.floor(rnd() * 25);
  const first = highFirst ? d.high : d.low;
  const second = highFirst ? d.low : d.high;
  const anchors: Array<[number, number]> = [[0, d.open], [iA, first], [iB, second], [n - 1, d.close]];
  const path: number[] = [];
  for (let k = 0; k < anchors.length - 1; k++) {
    const [i0, p0] = anchors[k]!;
    const [i1, p1] = anchors[k + 1]!;
    for (let i = i0; i < i1; i++) path[i] = p0 + ((p1 - p0) * (i - i0)) / (i1 - i0);
  }
  path[n - 1] = d.close;
  const weights = Array.from({ length: n }, (_, i) => 1 + 1.5 * Math.pow((i - (n - 1) / 2) / ((n - 1) / 2), 2) + rnd() * 0.3);
  const wSum = weights.reduce((a, b) => a + b, 0);
  const bars: Bar5[] = [];
  for (let i = 0; i < n; i++) {
    const o = i === 0 ? d.open : path[i - 1]!;
    const c = path[i]!;
    const wig = Math.abs(c - o) * 0.2 + (d.high - d.low) * 0.01 * rnd();
    const h = Math.min(d.high, Math.max(o, c) + wig);
    const l = Math.max(d.low, Math.min(o, c) - wig);
    bars.push({ m: 555 + i * 5, o, h: i === iA || i === iB ? Math.max(h, c) : h, l: i === iA || i === iB ? Math.min(l, c) : l, c, v: Math.round((d.volume * weights[i]!) / wSum) });
  }
  // The day's extremes are touched exactly at the anchors.
  bars[iA]![highFirst ? 'h' : 'l'] = first;
  bars[iB]![highFirst ? 'l' : 'h'] = second;
  return bars;
}

function intradayProxies(bars: Bar5[]) {
  let pv = 0;
  let v = 0;
  for (const b of bars) {
    pv += ((b.h + b.l + b.c) / 3) * b.v;
    v += b.v;
  }
  const last3 = bars.slice(-3);
  return {
    vwap: v > 0 ? pv / v : null,
    intradayVolume: v,
    last15mHigh: Math.max(...last3.map((b) => b.h)),
    last15mLow: Math.min(...last3.map((b) => b.l)),
  };
}

export interface GoldenSnapshot {
  fixtureLastDate: string;
  days: number;
  records: Record<string, unknown>;
}

export function buildGoldenSnapshot(): GoldenSnapshot {
  const bars = (fixture as unknown as { bars: Record<string, Row[]> }).bars;
  const records: Record<string, unknown> = {};
  let lastDate = '';

  for (const [symbol, rows] of Object.entries(bars)) {
    const daily: DailyBar[] = rows.map(([date, open, high, low, close, volume]) => ({ date, open, high, low, close, volume }));
    lastDate = daily[daily.length - 1]!.date;
    const isIndex = symbol === 'NIFTY';
    const start = daily.length - GOLDEN_DAYS;

    for (let t = start; t < daily.length; t++) {
      const today = daily[t]!;
      const yesterday = daily[t - 1]!;
      const completed = daily.slice(0, t); // strictly before today
      const atrPct = getAtrPct(completed, yesterday.close);
      const todayCpr = calculateCPR({ high: yesterday.high, low: yesterday.low, close: yesterday.close }, atrPct);
      const tomorrowCpr = calculateCPR({ high: today.high, low: today.low, close: today.close }, atrPct);
      const sb = syntheticBars(symbol, today);
      const px = intradayProxies(sb);
      const rsi14 = calculateRSI(completed);
      const emaCross = detectEmaCross(completed);
      const avgVolume = completed.slice(-20).reduce((a, b) => a + b.volume, 0) / Math.min(20, completed.length);
      const rec: Record<string, unknown> = {
        cpr: {
          today: [r4(todayCpr.pivot), r4(todayCpr.tc), r4(todayCpr.bc), todayCpr.classification],
          tomorrow: [r4(tomorrowCpr.pivot), r4(tomorrowCpr.tc), r4(tomorrowCpr.bc), tomorrowCpr.classification, r4(tomorrowCpr.width)],
        },
        rsi14: r4(rsi14),
        emaCross: emaCross ? [emaCross.cross, emaCross.isBullishAlignment] : null,
      };

      if (isIndex) {
        const common = {
          tomorrowCprNarrow: tomorrowCpr.classification === 'NARROW',
          tomorrowBc: tomorrowCpr.bc,
          tomorrowTc: tomorrowCpr.tc,
          todayBc: todayCpr.bc,
          todayTc: todayCpr.tc,
          close: today.close,
          high: today.high,
          low: today.low,
          vwap: px.vwap,
          hasConfirmationCandles: true,
        };
        const long = IndexRankingService.calculateScoreDetails({ ...common, last15mHigh: px.last15mHigh, vixCalm: true });
        const short = IndexRankingService.calculateShortScoreDetails({ ...common, last15mLow: px.last15mLow, vixElevated: false });
        rec.index = {
          long: [long.score, IndexRankingService.getClassification(long.score)],
          short: [short.score, IndexRankingService.getShortClassification(short.score)],
        };
      } else {
        const common = {
          symbol,
          volume: today.volume,
          avgVolume,
          open: today.open,
          tomorrowCprNarrow: tomorrowCpr.classification === 'NARROW',
          tomorrowBc: tomorrowCpr.bc,
          tomorrowTc: tomorrowCpr.tc,
          todayBc: todayCpr.bc,
          todayTc: todayCpr.tc,
          close: today.close,
          high: today.high,
          low: today.low,
          vwap: px.vwap,
          intradayVolume: px.intradayVolume,
          hasConfirmationCandles: true,
          rsi14,
          emaCross,
        };
        const btst = BtstRankingService.calculateScoreDetails({ ...common, last15mHigh: px.last15mHigh });
        const stbt = StbtRankingService.calculateScoreDetails({ ...common, last15mLow: px.last15mLow });
        const btstCls = BtstRankingService.getClassification(btst.score);
        const stbtCls = StbtRankingService.getClassification(stbt.score);
        const conflict = resolveOvernightConflict(
          { score: btst.score, cls: btstCls, sl: 0, target: 0 },
          { score: stbt.score, cls: stbtCls, sl: 0, target: 0 }
        );
        rec.overnight = {
          btst: [btst.score, btstCls],
          stbt: [stbt.score, stbtCls],
          final: [conflict.finalDir, conflict.finalCls],
        };
        const setup = computeTradeSetup({ ltp: today.close, cprToday: todayCpr, dayHigh: today.high, dayLow: today.low });
        rec.setup = [setup.setupType, setup.bias, r4(setup.entry), r4(setup.sl), r4(setup.target), setup.rr];
        const dir = setup.bias === 'BEARISH' ? 'SHORT' : 'LONG';
        const ctx = assessAlertEntry({ direction: dir, ltp: today.close, entry: setup.entry, sl: setup.sl, target: setup.target, nowMinute: 750 });
        rec.alertEntry = [ctx.state, ctx.distancePct, ctx.rrAtCmp, ctx.watchOnly];
        const trig = buildTriggerLevels(today.high, today.low);
        rec.watchTrigger = trig ? [trig.triggerPrice, trig.stopPrice, trig.riskPct, trig.stopCapped] : null;
      }
      records[`${symbol}:${today.date}`] = rec;
    }

    if (!isIndex) {
      // Intraday CPR breakout replay over the last GOLDEN_DAYS sessions on deterministic 5m bars.
      const days: SymbolDay[] = daily.slice(daily.length - GOLDEN_DAYS - 15).map((d) => ({ date: d.date, bars: syntheticBars(symbol, d) }));
      for (const [name, cfg] of [['BEFORE', REPLAY_CONFIGS.BEFORE], ['AFTER', REPLAY_CONFIGS.AFTER]] as const) {
        const ev = replaySymbol(symbol, days, daily, cfg).filter((e) => e.date >= daily[start]!.date);
        records[`${symbol}:replay:${name}`] = ev.map((e) => [e.date, e.fireMinute, e.direction, r4(e.firePrice), r4(e.netPct)]);
      }
    }
  }
  return { fixtureLastDate: lastDate, days: GOLDEN_DAYS, records };
}
