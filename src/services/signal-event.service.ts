import { prisma } from '@/lib/db';

export const RECORDED_SIGNALS = ['BREAKOUT', 'BREAKDOWN', 'ORB_LONG', 'ORB_SHORT'] as const;

export interface SignalEventInput {
  symbol: string;
  signals: string[];
  ltp: number;
  entry?: number | null;
  sl?: number | null;
  target?: number | null;
  score?: number | null;
  volumeRatio?: number | null;
  rawVolumeRatio?: number | null;
  setupType?: string | null;
  setupFreshness?: string | null;
}

export interface SignalEventRow {
  symbol: string;
  date: string;
  signal: string;
  source: string;
  minuteOfDay: number;
  price: number;
  entry: number | null;
  sl: number | null;
  target: number | null;
  score: number | null;
  volumeRatio: number | null;
  rawVolumeRatio: number | null;
  setupType: string | null;
  freshness: string | null;
}

const fin = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** One row per recorded signal present on a scan result (pure). The unique key keeps only the first firing. */
export function buildSignalEventRows(results: SignalEventInput[], date: string, minuteOfDay: number, source = 'LIVE'): SignalEventRow[] {
  const rows: SignalEventRow[] = [];
  for (const r of results) {
    if (!r.symbol || !(r.ltp > 0)) continue;
    for (const signal of RECORDED_SIGNALS) {
      if (!r.signals?.includes(signal)) continue;
      rows.push({
        symbol: r.symbol.trim(),
        date,
        signal,
        source,
        minuteOfDay,
        price: r.ltp,
        entry: fin(r.entry),
        sl: fin(r.sl),
        target: fin(r.target),
        score: fin(r.score),
        volumeRatio: fin(r.volumeRatio),
        rawVolumeRatio: fin(r.rawVolumeRatio),
        setupType: r.setupType ?? null,
        freshness: r.setupFreshness ?? null,
      });
    }
  }
  return rows;
}

export class SignalEventService {
  /** Records first firings (skipDuplicates on symbol+date+signal+source). Durable Postgres, not Redis. */
  static async record(results: SignalEventInput[], date: string, minuteOfDay: number): Promise<number> {
    const data = buildSignalEventRows(results, date, minuteOfDay);
    if (data.length === 0) return 0;
    return (await prisma.signalEvent.createMany({ data, skipDuplicates: true })).count;
  }
}
