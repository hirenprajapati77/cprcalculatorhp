/**
 * Parse and score "[IntradaySetupShadow]" lines (ORB with opening-range volume gate, gap-and-go).
 * Outcome = signed return from the logged ltp to the day's official close; false break = close back
 * through the OR level the setup broke (LONG: close <= orHigh; SHORT: close >= orLow).
 * NOT a stop/target simulation; no costs.
 */
export type IntradaySetup = 'ORB_RVOL' | 'GAP_GO';

export interface IntradaySetupEvent {
  setup: IntradaySetup;
  direction: 'LONG' | 'SHORT';
  symbol: string;
  date: string;
  minuteOfDay: number;
  windowOpen: boolean;
  ltp: number;
  orHigh: number;
  orLow: number;
  orRvol: number | null;
  gapPct: number | null;
  liveOrb: boolean;
}

const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

export function parseIntradaySetupShadowLines(text: string): { events: IntradaySetupEvent[]; badLines: number } {
  const best = new Map<string, IntradaySetupEvent>();
  let badLines = 0;
  for (const line of text.split('\n')) {
    const i = line.indexOf('[IntradaySetupShadow] ');
    if (i < 0) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line.slice(i + '[IntradaySetupShadow] '.length));
    } catch {
      badLines++;
      continue;
    }
    const setup = o.setup === 'ORB_RVOL' || o.setup === 'GAP_GO' ? o.setup : null;
    const direction = o.direction === 'LONG' || o.direction === 'SHORT' ? o.direction : null;
    const ltp = num(o.ltp);
    const orHigh = num(o.orHigh);
    const orLow = num(o.orLow);
    const minuteOfDay = num(o.minuteOfDay);
    if (!setup || !direction || typeof o.symbol !== 'string' || typeof o.date !== 'string' || !ltp || !orHigh || !orLow || minuteOfDay === null) {
      badLines++;
      continue;
    }
    const e: IntradaySetupEvent = {
      setup,
      direction,
      symbol: o.symbol,
      date: o.date,
      minuteOfDay,
      windowOpen: o.windowOpen === true,
      ltp,
      orHigh,
      orLow,
      orRvol: num(o.orRvol),
      gapPct: num(o.gapPct),
      liveOrb: o.liveOrb === true,
    };
    const key = `${e.symbol}|${e.date}|${e.setup}|${e.direction}`;
    const prev = best.get(key);
    if (!prev || e.minuteOfDay < prev.minuteOfDay) best.set(key, e);
  }
  return { events: [...best.values()], badLines };
}

export interface ScoredIntradaySetupEvent extends IntradaySetupEvent {
  retPct: number;
  falseBreak: boolean;
}

export function scoreIntradaySetupEvents(
  events: IntradaySetupEvent[],
  closeFor: (symbol: string, date: string) => number | undefined
): ScoredIntradaySetupEvent[] {
  const out: ScoredIntradaySetupEvent[] = [];
  for (const e of events) {
    const close = closeFor(e.symbol, e.date);
    if (!(close !== undefined && close > 0)) continue;
    const sign = e.direction === 'LONG' ? 1 : -1;
    out.push({
      ...e,
      retPct: ((sign * (close - e.ltp)) / e.ltp) * 100,
      falseBreak: e.direction === 'LONG' ? close <= e.orHigh : close >= e.orLow,
    });
  }
  return out;
}

export interface IntradaySetupRow {
  setup: IntradaySetup;
  bucket: string;
  n: number;
  sessions: number;
  meanRetPct: number | null;
  medianRetPct: number | null;
  winRate: number | null;
  falseBreakRate: number | null;
}

/** RVOL buckets: 1.5-2, 2-3, 3+ ; plus window-closed events (after the 11:30 ORB cut-off). */
export function rvolBucket(e: IntradaySetupEvent): string {
  if (!e.windowOpen) return 'after_cutoff';
  const r = e.orRvol ?? 0;
  if (r >= 3) return 'rvol_3+';
  if (r >= 2) return 'rvol_2-3';
  return 'rvol_1.5-2';
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function summarizeIntradaySetups(scored: ScoredIntradaySetupEvent[]): IntradaySetupRow[] {
  const rows: IntradaySetupRow[] = [];
  for (const setup of ['ORB_RVOL', 'GAP_GO'] as const) {
    for (const bucket of ['all_in_window', 'rvol_1.5-2', 'rvol_2-3', 'rvol_3+', 'after_cutoff']) {
      const xs = scored.filter(
        (e) => e.setup === setup && (bucket === 'all_in_window' ? e.windowOpen : rvolBucket(e) === bucket)
      );
      const rets = xs.map((e) => e.retPct);
      rows.push({
        setup,
        bucket,
        n: xs.length,
        sessions: new Set(xs.map((e) => e.date)).size,
        meanRetPct: rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : null,
        medianRetPct: rets.length ? median(rets) : null,
        winRate: rets.length ? rets.filter((r) => r > 0).length / rets.length : null,
        falseBreakRate: xs.length ? xs.filter((e) => e.falseBreak).length / xs.length : null,
      });
    }
  }
  return rows;
}
