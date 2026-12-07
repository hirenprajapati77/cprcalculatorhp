/**
 * Browser runner for the intraday replay (bundled with esbuild, run on https://query1.finance.yahoo.com so the
 * public chart API is same-origin). Fetches 5m (60d) and 1d (2y) bars per symbol, replays every config and keeps
 * compact rows in window.__rx. Validation only; not part of the app.
 */
import { EXIT_MODELS, REPLAY_CONFIGS, replaySymbol, type Bar5, type DailyBar, type SymbolDay } from '@/lib/intraday-replay';

declare global {
  interface Window {
    __rx: { rows: unknown[][]; done: string[]; errors: string[] };
    __replayConfigs?: string[];
    __runReplayBatch: (list: Array<[string, string]>) => Promise<{ done: number; rows: number; errors: string[] }>;
  }
}

export const CONFIGS = REPLAY_CONFIGS;

type Chart = { chart: { result: Array<{ timestamp: number[]; indicators: { quote: Array<Record<string, Array<number | null>>> } }> } };

async function chart(ticker: string, interval: string, range: string): Promise<Chart['chart']['result'][0] | null> {
  const r = await fetch(`/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}`);
  if (!r.ok) return null;
  const j = (await r.json()) as Chart;
  return j.chart?.result?.[0] ?? null;
}

const istDate = (t: number) => new Date((t + 19800) * 1000).toISOString().slice(0, 10);
const istMin = (t: number) => Math.floor(((t + 19800) % 86400) / 60);

/** NIFTY 50 return vs previous close at each (date, bar-end minute), for the alignment filter. */
let niftyRet: Map<string, Map<number, number>> | null = null;
async function loadNifty(): Promise<void> {
  if (niftyRet) return;
  const [i5, d1] = await Promise.all([chart('^NSEI', '5m', '60d'), chart('^NSEI', '1d', '2y')]);
  niftyRet = new Map();
  if (!i5 || !d1) return;
  const closes = new Map<string, number>();
  d1.timestamp.forEach((t, k) => {
    const c = d1.indicators.quote[0]!.close![k];
    if (c != null) closes.set(istDate(t), c);
  });
  const dates = [...closes.keys()].sort();
  const prevClose = (d: string) => {
    const i = dates.indexOf(d);
    return i > 0 ? closes.get(dates[i - 1]!)! : null;
  };
  const q = i5.indicators.quote[0]!;
  i5.timestamp.forEach((t, k) => {
    const c = q.close![k];
    if (c == null) return;
    const d = istDate(t);
    const pc = prevClose(d);
    if (!pc) return;
    const m = niftyRet!.get(d) ?? new Map<number, number>();
    m.set(istMin(t) + 5, ((c - pc) / pc) * 100);
    niftyRet!.set(d, m);
  });
}
function niftyAt(date: string, minute: number): number | null {
  const m = niftyRet?.get(date);
  if (!m) return null;
  let best: number | null = null;
  for (const [k, v] of m) if (k <= minute) best = v;
  return best;
}

async function oneSymbol(symbol: string, ticker: string): Promise<unknown[][]> {
  await loadNifty();
  const [i5, d1] = await Promise.all([chart(ticker, '5m', '60d'), chart(ticker, '1d', '2y')]);
  if (!i5 || !d1) throw new Error('no data');
  const q = i5.indicators.quote[0]!;
  const byDate = new Map<string, Bar5[]>();
  i5.timestamp.forEach((t, k) => {
    const [o, h, l, c, v] = [q.open![k], q.high![k], q.low![k], q.close![k], q.volume![k]];
    if (o == null || h == null || l == null || c == null) return;
    const m = istMin(t);
    if (m < 555 || m > 925) return;
    const d = istDate(t);
    const list = byDate.get(d) ?? [];
    list.push({ m, o, h, l, c, v: v ?? 0 });
    byDate.set(d, list);
  });
  const days: SymbolDay[] = [...byDate.entries()].map(([date, bars]) => ({ date, bars: bars.sort((a, b) => a.m - b.m) }));
  const dq = d1.indicators.quote[0]!;
  const daily: DailyBar[] = [];
  d1.timestamp.forEach((t, k) => {
    const [o, h, l, c, v] = [dq.open![k], dq.high![k], dq.low![k], dq.close![k], dq.volume![k]];
    if (o == null || h == null || l == null || c == null) return;
    daily.push({ date: istDate(t), open: o, high: h, low: l, close: c, volume: v ?? 0 });
  });
  const rows: unknown[][] = [];
  for (const [name, cfg] of Object.entries(CONFIGS).filter(([n]) => (window.__replayConfigs ?? Object.keys(CONFIGS)).includes(n))) {
    for (const e of replaySymbol(symbol, days, daily, cfg)) {
      rows.push([
        name, e.symbol, e.date, e.direction, e.fireMinute, +e.firePrice.toFixed(2), e.suppressed, e.filled ? 1 : 0, e.exitReason,
        e.netPct === null ? null : +e.netPct.toFixed(4), e.rMultiple === null ? null : +e.rMultiple.toFixed(3),
        +e.closeMovePct.toFixed(4), +e.mfePct.toFixed(4), +e.maePct.toFixed(4), e.volumeMetric,
        e.cprClass, +e.dayReturnPct.toFixed(3), (() => {
          const n = niftyAt(e.date, e.fireMinute);
          return n === null ? null : +n.toFixed(3);
        })(),
        e.riskPct === undefined ? null : +e.riskPct.toFixed(3),
        ...EXIT_MODELS.map((m) => (e.exitNetPct ? +e.exitNetPct[m].toFixed(4) : null)),
      ]);
    }
  }
  return rows;
}

window.__rx = window.__rx ?? { rows: [], done: [], errors: [] };
window.__runReplayBatch = async (list) => {
  const errors: string[] = [];
  for (const [symbol, ticker] of list) {
    if (window.__rx.done.includes(symbol)) continue;
    try {
      window.__rx.rows.push(...(await oneSymbol(symbol, ticker)));
      window.__rx.done.push(symbol);
    } catch (e) {
      const msg = `${symbol}: ${e instanceof Error ? e.message : String(e)}`;
      errors.push(msg);
      window.__rx.errors.push(msg);
    }
  }
  return { done: window.__rx.done.length, rows: window.__rx.rows.length, errors };
};
