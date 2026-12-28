/**
 * Intraday CPR breakout/breakdown replay on 5-minute bars (pure; no I/O).
 *
 * Replays the production decision path scan by scan (every 5 minutes) with the production functions:
 *   calculateCPR / calculateATR, applyBreakoutSignals (15m first pass + hold/reclaim second pass with the
 *   cross-age rule of BullishStateService), computeTradeSetup, the alert price gate
 *   (evaluateCprSetupPriceStaleness) and target exhaustion (TARGET_REACHED enforced), the 1h alert/suppression
 *   cooldown and the F&O continuous-session cut-off.
 * Then simulates the trade on later bars (stop first when stop and target share a bar) to the 15:20 exit.
 *
 * Two knobs are compared (docs/validation/signal-quality-before-after-2026-12-07.md):
 *   gate:  FULL_DAY_RAW = session volume / 20-day average daily volume (production today)
 *          TIME_OF_DAY  = session volume / median session volume at the same time over the last 10 sessions
 *   entry: CPR_LEVEL = production alert entry (TC/BC) as a limit order (fills only if price returns)
 *          MARKET_AT_LEVEL_STOPS = market fill at the alert price, production stop/target (reference)
 *          REALISTIC = market fill at the alert price, stop = tighter of production stop and 0.6 x daily ATR,
 *                      target = first CPR level >= 1.5R beyond the fill (else 1.5R)
 */
import { calculateCPR } from '@/lib/cpr-engine';
import { calculateATR } from '@/lib/atr';
import { applyBreakoutSignals } from '@/lib/breakout-confirm';
import { computeTradeSetup } from '@/lib/trade-setup';
import { evaluateCprSetupPriceStaleness } from '@/services/alert/breakout-price-gate';
import { evaluateTargetExhaustion } from '@/lib/cpr-setup-staleness';

export interface Bar5 {
  /** Bar start, minutes from IST midnight (555 = 09:15). */
  m: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface DailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type VolumeGate = 'FULL_DAY_RAW' | 'TIME_OF_DAY';
export type EntryModel = 'CPR_LEVEL' | 'MARKET_AT_LEVEL_STOPS' | 'REALISTIC';

export interface ReplayConfig {
  gate: VolumeGate;
  entry: EntryModel;
  /** Round-trip cost + slippage as a fraction of entry (default 0.0012). */
  cost?: number;
  /** Exit at the close of the bar starting at this minute (default 915 = 15:15 bar, exit 15:20). */
  exitBarMinute?: number;
  /** Stop distance cap for REALISTIC entries as a multiple of daily ATR (default 0.6). */
  realisticAtrStop?: number;
}

export const TIME_OF_DAY_RVOL_MIN = 1.5;
export const TOD_BASELINE_SESSIONS = 10;
export const TOD_MIN_SESSIONS = 5;
/** BREAKOUT_ALERT_COOLDOWN_MS (1h) and BREAKOUT_MISS_DEBOUNCE_THRESHOLD (2) in BreakoutWatcherService. */
const COOLDOWN_MIN = 60;
const MISS_DEBOUNCE = 2;

export type ExitReason = 'TARGET' | 'STOP' | 'EOD' | 'NO_FILL';

/**
 * Exit rules compared on the same fills (research; production exits are unchanged). R = |fill - stop|.
 *   BASE       production plan: stop / target / 15:15 bar close (what netPct reports).
 *   NO_TARGET  stop or 15:15 close only (let winners run).
 *   BE_1R      BASE, but once +1R is reached the stop moves to entry (from the next bar).
 *   TRAIL_1R   no target; once +1R is reached the stop trails 1R behind the best price (from the next bar).
 *   HALF_1R    half exits at +1R; the rest moves its stop to entry and keeps the BASE target / 15:15 exit.
 *   TIME_1330  BASE, but flat at the 13:30 close (trades filled after 13:30 are unchanged).
 * Intra-bar order is pessimistic: a bar that touches both the stop and a favourable level counts the stop.
 */
export type ExitModel = 'BASE' | 'NO_TARGET' | 'BE_1R' | 'TRAIL_1R' | 'HALF_1R' | 'TIME_1330';
export const EXIT_MODELS: ExitModel[] = ['BASE', 'NO_TARGET', 'BE_1R', 'TRAIL_1R', 'HALF_1R', 'TIME_1330'];
/** Bar 13:25–13:30; TIME_1330 exits at its close. */
export const TIME_EXIT_BAR = 805;

/**
 * Gross directional return (fraction, before cost) of one filled trade under an exit model.
 * `signalIdx` is the alert bar; a market fill happens at its close, so the walk starts on the next bar.
 * A limit fill at `fillIdx` > signalIdx can stop out inside the fill bar; favourable extremes of the fill bar are
 * ignored (they may have printed before the fill).
 */
export function simulateExit(
  bars: Bar5[],
  signalIdx: number,
  fillIdx: number,
  direction: 'LONG' | 'SHORT',
  fillPx: number,
  sl: number,
  target: number,
  exitBar: number,
  model: ExitModel
): number {
  const sign = direction === 'LONG' ? 1 : -1;
  const R = Math.abs(fillPx - sl);
  const fav = (px: number) => (sign * (px - fillPx)) / fillPx;
  const useTarget = model !== 'NO_TARGET' && model !== 'TRAIL_1R';
  const lastBar = model === 'TIME_1330' && bars[fillIdx]!.m < TIME_EXIT_BAR ? Math.min(TIME_EXIT_BAR, exitBar) : exitBar;
  let stop = sl;
  let best = fillPx;
  let partialPx: number | null = null;
  const done = (px: number) => (partialPx === null ? fav(px) : 0.5 * fav(partialPx) + 0.5 * fav(px));
  for (let j = fillIdx === signalIdx ? signalIdx + 1 : fillIdx; j < bars.length; j++) {
    const x = bars[j]!;
    // Gap through the stop (evaluation memo Amendment 2): a bar after the fill bar that OPENS at or beyond
    // the stop exits at its open — a real stop order cannot fill at the stop once price has jumped past it.
    if (j !== fillIdx && (sign > 0 ? x.o <= stop : x.o >= stop)) return done(x.o);
    if (sign > 0 ? x.l <= stop : x.h >= stop) return done(stop);
    if (useTarget && j !== fillIdx && (sign > 0 ? x.h >= target : x.l <= target)) {
      if (model === 'HALF_1R' && partialPx === null) partialPx = fillPx + sign * R; // 1R is passed on the way
      return done(target);
    }
    if (x.m >= lastBar) return done(x.c);
    if (j !== fillIdx) best = sign > 0 ? Math.max(best, x.h) : Math.min(best, x.l);
    if (R > 0 && sign * (best - fillPx) >= R) {
      if (model === 'HALF_1R' && partialPx === null) partialPx = fillPx + sign * R;
      if (model === 'BE_1R' || model === 'HALF_1R') stop = sign > 0 ? Math.max(stop, fillPx) : Math.min(stop, fillPx);
      if (model === 'TRAIL_1R') {
        const t = best - sign * R;
        stop = sign > 0 ? Math.max(stop, t) : Math.min(stop, t);
      }
    }
  }
  return done(bars[bars.length - 1]!.c);
}

export interface ReplayEvent {
  symbol: string;
  date: string;
  direction: 'LONG' | 'SHORT';
  /** Scan minute when the signal was first present (bar end). */
  fireMinute: number;
  firePrice: number;
  volumeMetric: number;
  /** Alert decision: null = sent; otherwise the suppression reason. */
  suppressed: string | null;
  entry: number;
  sl: number;
  target: number;
  filled: boolean;
  exitReason: ExitReason | null;
  /** Net return in the trade direction after cost, percent (null when not filled / suppressed). */
  netPct: number | null;
  rMultiple: number | null;
  /** Directional move from the alert price to the day's close, percent (signal quality, trade-independent). */
  closeMovePct: number;
  /** Max favourable / adverse excursion after the alert, percent from the alert price. */
  mfePct: number;
  maePct: number;
  /** Today's CPR width class (production classifyCprWidth, ATR-aware). */
  cprClass: string;
  /** LTP vs previous close at the alert, percent (signed, not directional). */
  dayReturnPct: number;
  /** Net % after cost under each exit model (filled trades only; BASE equals netPct). */
  exitNetPct?: Record<ExitModel, number>;
  /** Risk per share as % of fill (|fill - stop| / fill). */
  riskPct?: number;
}

/** Cumulative session volume at the end of each bar index. */
function cumulative(bars: Bar5[]): number[] {
  const out: number[] = [];
  let s = 0;
  for (const b of bars) {
    s += Math.max(0, b.v);
    out.push(s);
  }
  return out;
}

/** Cumulative volume at bar-end minute `endMinute` (last bar with m + 5 <= endMinute). */
function cumAt(bars: Bar5[], cum: number[], endMinute: number): number | null {
  let idx = -1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i]!.m + 5 <= endMinute) idx = i;
    else break;
  }
  return idx >= 0 ? cum[idx]! : null;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const k = Math.floor(s.length / 2);
  return s.length % 2 ? s[k]! : (s[k - 1]! + s[k]!) / 2;
}

/** F&O continuous-session cut-off for breakout alerts (15:15 until 2026-12-04; 15:30 from 2026-12-07). */
export function fnoCutoffMinute(date: string): number {
  return date >= '2026-12-07' ? 930 : 915;
}

export interface SymbolDay {
  date: string;
  bars: Bar5[];
}

/**
 * Replays one symbol over its intraday days. `daily` must contain the official daily bars (any range covering
 * the intraday days plus >= 20 prior sessions). Features for day D use daily bars strictly before D.
 */
export function replaySymbol(symbol: string, days: SymbolDay[], daily: DailyBar[], cfg: ReplayConfig): ReplayEvent[] {
  const cost = cfg.cost ?? 0.0012;
  const atrStopMult = cfg.realisticAtrStop ?? 0.6;
  const dailyIdx = new Map(daily.map((d, i) => [d.date, i]));
  const events: ReplayEvent[] = [];
  const sortedDays = [...days].sort((a, b) => (a.date < b.date ? -1 : 1));

  for (let di = 0; di < sortedDays.length; di++) {
    const { date, bars } = sortedDays[di]!;
    if (bars.length < 10) continue;
    const ti = dailyIdx.get(date);
    if (ti === undefined || ti < 21) continue;
    const prev = daily[ti - 1]!;
    const hist = daily.slice(ti - 15, ti);
    const atr = calculateATR(hist, prev.close);
    const atrFrac = prev.close > 0 ? atr / prev.close : 0;
    if (!(atrFrac > 0)) continue;
    const cpr = calculateCPR({ high: prev.high, low: prev.low, close: prev.close }, atrFrac);
    const avgVol = daily.slice(ti - 20, ti).reduce((a, b) => a + b.volume, 0) / 20;
    if (!(avgVol > 0)) continue;

    // Time-of-day baseline from the previous sessions' 5m bars (strictly before today).
    const priorDays = sortedDays.slice(Math.max(0, di - TOD_BASELINE_SESSIONS), di).filter((d) => d.bars.length >= 10);
    const priorCum = priorDays.map((d) => ({ bars: d.bars, cum: cumulative(d.bars) }));

    const cum = cumulative(bars);
    const dayClose = bars[bars.length - 1]!.c;
    const cutoff = fnoCutoffMinute(date);
    const exitBar = cfg.exitBarMinute ?? Math.max(915, cutoff);
    let stateDir: 'LONG' | 'SHORT' | null = null;
    let stateSince = 0;
    // Alert state per direction, as BreakoutAlertState: a SENT alert sets hadBreakout (one alert per episode,
    // cleared after 2 consecutive scans without the signal); sent or suppressed alerts start the 1h cooldown.
    const lastAlertAt: Record<'LONG' | 'SHORT', number> = { LONG: -Infinity, SHORT: -Infinity };
    const hadBreakout: Record<'LONG' | 'SHORT', boolean> = { LONG: false, SHORT: false };
    const missCount: Record<'LONG' | 'SHORT', number> = { LONG: 0, SHORT: 0 };
    let open = bars[0]!.o;
    let hi = -Infinity;
    let lo = Infinity;

    for (let k = 0; k < bars.length; k++) {
      const b = bars[k]!;
      if (k === 0) open = b.o;
      hi = Math.max(hi, b.h);
      lo = Math.min(lo, b.l);
      const scanMin = b.m + 5;
      if (scanMin > cutoff || b.m >= exitBar) break;
      const ltp = b.c;

      // Cross-age (BullishStateService): first time in the current directional state today; reset inside CPR.
      const dirNow = ltp > cpr.tc ? 'LONG' : ltp < cpr.bc ? 'SHORT' : null;
      if (dirNow !== stateDir) {
        stateDir = dirNow;
        stateSince = scanMin;
      }
      const crossAge = dirNow ? scanMin - stateSince : 0;

      // Forming 15m candle (production uses the latest candle with start <= now).
      const c15Start = 555 + Math.floor((b.m - 555) / 15) * 15;
      const c15Bars = bars.slice(0, k + 1).filter((x) => x.m >= c15Start);
      const candle15m = {
        open: c15Bars[0]!.o,
        high: Math.max(...c15Bars.map((x) => x.h)),
        low: Math.min(...c15Bars.map((x) => x.l)),
        close: ltp,
      };

      let volumeMetric: number | null;
      if (cfg.gate === 'FULL_DAY_RAW') {
        volumeMetric = cum[k]! / avgVol;
      } else {
        const base = priorCum.map((p) => cumAt(p.bars, p.cum, scanMin)).filter((x): x is number => x !== null && x > 0);
        volumeMetric = base.length >= TOD_MIN_SESSIONS ? cum[k]! / median(base) : null;
      }
      if (volumeMetric === null) continue;

      const signals: string[] = [];
      const session = { open, high: hi, low: lo, candle15m };
      applyBreakoutSignals(signals, volumeMetric, ltp, cpr.tc, cpr.bc, { ...session, holdMinutes: null, allowSessionReclaim: false });
      applyBreakoutSignals(signals, volumeMetric, ltp, cpr.tc, cpr.bc, { ...session, holdMinutes: crossAge, allowSessionReclaim: true });
      const direction = signals.includes('BREAKOUT') ? 'LONG' : signals.includes('BREAKDOWN') ? 'SHORT' : null;
      for (const d of ['LONG', 'SHORT'] as const) {
        if (d === direction) missCount[d] = 0;
        else if (hadBreakout[d] && ++missCount[d] >= MISS_DEBOUNCE) {
          hadBreakout[d] = false;
          missCount[d] = 0;
        }
      }
      if (!direction) continue;
      if (hadBreakout[direction] || scanMin - lastAlertAt[direction] < COOLDOWN_MIN) continue;

      const setup = computeTradeSetup({ ltp, cprToday: cpr, dayHigh: hi, dayLow: lo, openingRange: null, volumeRatio: volumeMetric });
      const setupDir = setup.bias === 'BULLISH' ? 'LONG' : setup.bias === 'BEARISH' ? 'SHORT' : null;
      if (setupDir !== direction) continue;

      // Alert gate (production): price staleness + TARGET_REACHED. REALISTIC entries are judged from the fill
      // price, so only the day-extension / chase guards can trip.
      const gateEntry = cfg.entry === 'REALISTIC' ? ltp : setup.entry;
      const gate = evaluateCprSetupPriceStaleness({
        entry: gateEntry,
        ltp,
        direction,
        todayHigh: hi,
        todayLow: lo,
        previousClose: prev.close,
        open,
        atrPct: atrFrac * 100,
        setupType: 'CPR_PULLBACK',
      });
      let suppressed: string | null = gate.stale ? gate.reason : null;

      let entry = setup.entry;
      let sl = setup.sl;
      let target = setup.target;
      if (cfg.entry !== 'CPR_LEVEL') {
        entry = ltp;
      }
      if (cfg.entry === 'REALISTIC') {
        const atrAbs = atrFrac * ltp;
        if (direction === 'LONG') {
          sl = Math.max(setup.sl, ltp - atrStopMult * atrAbs);
          const risk = entry - sl;
          const lv = [cpr.r1, cpr.r2, cpr.r3, cpr.r4].find((t) => t > entry && risk > 0 && (t - entry) / risk >= 1.5);
          target = lv ?? entry + 1.5 * risk;
        } else {
          sl = Math.min(setup.sl, ltp + atrStopMult * atrAbs);
          const risk = sl - entry;
          const lv = [cpr.s1, cpr.s2, cpr.s3, cpr.s4].find((t) => t < entry && risk > 0 && (entry - t) / risk >= 1.5);
          target = lv ?? entry - 1.5 * risk;
        }
      }
      if (!suppressed) {
        const te = evaluateTargetExhaustion({ entry, ltp, target, direction });
        if (te.kind === 'TARGET_REACHED') suppressed = 'TARGET_REACHED';
      }
      if (!(direction === 'LONG' ? sl < entry && target > entry : sl > entry && target < entry)) suppressed = suppressed ?? 'BAD_GEOMETRY';
      lastAlertAt[direction] = scanMin;
      if (!suppressed) hadBreakout[direction] = true;

      // Trade-independent signal quality from the alert price.
      const sign = direction === 'LONG' ? 1 : -1;
      const after = bars.slice(k + 1);
      const mfe = after.length ? Math.max(...after.map((x) => sign * ((direction === 'LONG' ? x.h : x.l) - ltp))) : 0;
      const mae = after.length ? Math.min(...after.map((x) => sign * ((direction === 'LONG' ? x.l : x.h) - ltp))) : 0;
      const ev: ReplayEvent = {
        symbol,
        date,
        direction,
        fireMinute: scanMin,
        firePrice: ltp,
        volumeMetric: Math.round(volumeMetric * 1000) / 1000,
        suppressed,
        entry,
        sl,
        target,
        filled: false,
        exitReason: null,
        netPct: null,
        rMultiple: null,
        closeMovePct: ((sign * (dayClose - ltp)) / ltp) * 100,
        mfePct: (mfe / ltp) * 100,
        maePct: (mae / ltp) * 100,
        cprClass: cpr.classification,
        dayReturnPct: ((ltp - prev.close) / prev.close) * 100,
      };

      if (!suppressed) {
        // Fill
        let fillIdx = -1;
        let fillPx = entry;
        if (cfg.entry === 'CPR_LEVEL') {
          const alreadyThere = direction === 'LONG' ? ltp <= entry : ltp >= entry;
          if (alreadyThere) {
            fillIdx = k;
            fillPx = ltp;
          } else {
            for (let j = k + 1; j < bars.length && bars[j]!.m <= exitBar; j++) {
              if (direction === 'LONG' ? bars[j]!.l <= entry : bars[j]!.h >= entry) {
                fillIdx = j;
                fillPx = entry;
                break;
              }
            }
          }
        } else {
          fillIdx = k;
          fillPx = ltp;
        }
        if (fillIdx < 0) {
          ev.exitReason = 'NO_FILL';
        } else {
          ev.filled = true;
          let exitPx = NaN;
          let reason: ExitReason = 'EOD';
          // Fill bar itself: for a limit fill the stop can also trade inside that bar (stop first).
          for (let j = fillIdx === k ? k + 1 : fillIdx; j < bars.length; j++) {
            const x = bars[j]!;
            const hitStop = direction === 'LONG' ? x.l <= sl : x.h >= sl;
            const hitTgt = direction === 'LONG' ? x.h >= target : x.l <= target;
            if (hitStop) {
              exitPx = sl;
              reason = 'STOP';
              break;
            }
            if (hitTgt && j !== fillIdx) {
              exitPx = target;
              reason = 'TARGET';
              break;
            }
            if (x.m >= exitBar) {
              exitPx = x.c;
              reason = 'EOD';
              break;
            }
          }
          if (!Number.isFinite(exitPx)) exitPx = bars[bars.length - 1]!.c;
          const gross = (sign * (exitPx - fillPx)) / fillPx;
          ev.exitReason = reason;
          ev.netPct = (gross - cost) * 100;
          const risk = Math.abs(fillPx - sl);
          ev.rMultiple = risk > 0 ? (sign * (exitPx - fillPx) - cost * fillPx) / risk : null;
          ev.riskPct = (risk / fillPx) * 100;
          const exits = {} as Record<ExitModel, number>;
          for (const m of EXIT_MODELS) {
            exits[m] = (simulateExit(bars, k, fillIdx, direction, fillPx, sl, target, exitBar, m) - cost) * 100;
          }
          ev.exitNetPct = exits;
        }
      }
      events.push(ev);
    }
  }
  return events;
}

export interface ReplaySummary {
  signals: number;
  alerted: number;
  suppressed: Record<string, number>;
  filled: number;
  noFill: number;
  winRate: number | null;
  meanNetPct: number | null;
  meanNet95CI: [number, number] | null;
  profitFactor: number | null;
  avgR: number | null;
  medianFireTime: string | null;
  /** Share of signals where the close finished beyond the alert price in the signal direction. */
  directionHitRate: number | null;
  meanCloseMovePct: number | null;
  exits: Record<string, number>;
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

const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function summarizeReplay(events: ReplayEvent[]): ReplaySummary {
  const suppressed: Record<string, number> = {};
  const exits: Record<string, number> = {};
  for (const e of events) {
    if (e.suppressed) suppressed[e.suppressed] = (suppressed[e.suppressed] ?? 0) + 1;
    if (e.exitReason) exits[e.exitReason] = (exits[e.exitReason] ?? 0) + 1;
  }
  const traded = events.filter((e) => e.netPct !== null);
  const net = traded.map((e) => e.netPct!);
  let ci: [number, number] | null = null;
  if (net.length > 1) {
    const rnd = mulberry32(11);
    const boots: number[] = [];
    for (let b = 0; b < 2000; b++) {
      let s = 0;
      for (let i = 0; i < net.length; i++) s += net[Math.floor(rnd() * net.length)]!;
      boots.push(s / net.length);
    }
    boots.sort((a, b) => a - b);
    ci = [r3(boots[50]!), r3(boots[1949]!)];
  }
  const gains = net.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const losses = -net.filter((x) => x <= 0).reduce((a, b) => a + b, 0);
  const rs = traded.map((e) => e.rMultiple).filter((x): x is number => x !== null);
  const fm = events.map((e) => e.fireMinute).sort((a, b) => a - b);
  const mf = fm.length ? fm[Math.floor(fm.length / 2)]! : null;
  return {
    signals: events.length,
    alerted: events.filter((e) => !e.suppressed).length,
    suppressed,
    filled: traded.length,
    noFill: exits.NO_FILL ?? 0,
    winRate: net.length ? r3((net.filter((x) => x > 0).length / net.length) * 100) : null,
    meanNetPct: net.length ? r3(net.reduce((a, b) => a + b, 0) / net.length) : null,
    meanNet95CI: ci,
    profitFactor: losses > 0 ? r3(gains / losses) : null,
    avgR: rs.length ? r3(rs.reduce((a, b) => a + b, 0) / rs.length) : null,
    medianFireTime: mf === null ? null : `${String(Math.floor(mf / 60)).padStart(2, '0')}:${String(mf % 60).padStart(2, '0')}`,
    directionHitRate: events.length ? r3((events.filter((e) => e.closeMovePct > 0).length / events.length) * 100) : null,
    meanCloseMovePct: events.length ? r3(events.reduce((a, e) => a + e.closeMovePct, 0) / events.length) : null,
    exits,
  };
}

/** Configurations compared in docs/validation/signal-quality-before-after-2026-12-07.md. BEFORE = production today. */
export const REPLAY_CONFIGS: Record<'BEFORE' | 'BEFORE_MKT' | 'FIX1' | 'FIX2' | 'AFTER', ReplayConfig> = {
  BEFORE: { gate: 'FULL_DAY_RAW', entry: 'CPR_LEVEL' },
  BEFORE_MKT: { gate: 'FULL_DAY_RAW', entry: 'MARKET_AT_LEVEL_STOPS' },
  FIX1: { gate: 'TIME_OF_DAY', entry: 'CPR_LEVEL' },
  FIX2: { gate: 'FULL_DAY_RAW', entry: 'REALISTIC' },
  AFTER: { gate: 'TIME_OF_DAY', entry: 'REALISTIC' },
};

/** NIFTY alignment (the one pre-registered filter that passed): signal direction agrees with NIFTY vs its prior close. */
export function isNiftyAligned(direction: 'LONG' | 'SHORT', niftyRetPct: number | null): boolean {
  if (niftyRetPct === null || !Number.isFinite(niftyRetPct)) return false;
  return direction === 'LONG' ? niftyRetPct > 0 : niftyRetPct < 0;
}

/** NIFTY return vs previous close at each bar end (minute) per date, from NIFTY 5m bars (prev close = prior day's last bar). */
export function niftyReturnSeries(days: SymbolDay[]): (date: string, minute: number) => number | null {
  const sorted = [...days].sort((a, b) => (a.date < b.date ? -1 : 1));
  const byDate = new Map<string, Array<[number, number]>>();
  for (let i = 1; i < sorted.length; i++) {
    const prevBars = sorted[i - 1]!.bars;
    const pc = prevBars.length ? prevBars[prevBars.length - 1]!.c : 0;
    if (!(pc > 0)) continue;
    byDate.set(sorted[i]!.date, sorted[i]!.bars.map((b) => [b.m + 5, ((b.c - pc) / pc) * 100] as [number, number]));
  }
  return (date, minute) => {
    const s = byDate.get(date);
    if (!s) return null;
    let v: number | null = null;
    for (const [m, r] of s) if (m <= minute) v = r;
    return v;
  };
}
