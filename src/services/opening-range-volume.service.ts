import { prisma } from '@/lib/db';
import { ORB_BASELINE_SESSIONS, medianOpeningRangeVolume } from '@/lib/intraday-setups';
import type { MarketStockData } from '@/services/market.service';

export interface OpeningRangeVolumeRow {
  symbol: string;
  date: string;
  volume: bigint;
  source: string;
}

export interface OrBaseline {
  median: number;
  sessions: number;
}

/** Calendar days scanned for the last ORB_BASELINE_SESSIONS sessions (covers holidays/weekends). */
const BASELINE_LOOKBACK_DAYS = 21;
/** After a failed load (e.g. migration not applied yet), retry at most this often. */
const RETRY_AFTER_MS = 10 * 60 * 1000;
/** Record opening-range volume only from 09:35 IST (575) so the 09:15-09:30 candle is finalized. */
export const ORV_RECORD_START_MIN = 575;

export function shouldRecordOpeningRangeVolume(currentMin: number, isTradingDay: boolean): boolean {
  return isTradingDay && currentMin >= ORV_RECORD_START_MIN && currentMin <= 930;
}

function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Durable store (Postgres) for each session's opening-range volume, plus a per-day in-memory
 * baseline cache. Never throws into the scan path: failures leave baselines empty, which makes the
 * ORB RVOL gate report NO_BASELINE instead of firing.
 */
export class OpeningRangeVolumeService {
  private static cache: { date: string; map: Map<string, OrBaseline> } | null = null;
  private static lastFailureAt = 0;
  private static recordedForDate: { date: string; symbols: Map<string, string> } | null = null;

  /** Rows for symbols whose opening 15m candle (09:15-09:30, today) carries volume. */
  static buildRows(stocks: MarketStockData[], date: string): OpeningRangeVolumeRow[] {
    const rows: OpeningRangeVolumeRow[] = [];
    for (const s of stocks) {
      const symbol = s.symbol?.trim();
      const v = s.openingCandle15m?.volume;
      if (!symbol || !(typeof v === 'number' && Number.isFinite(v) && v > 0)) continue;
      const rounded = Math.round(v);
      if (rounded <= 0) continue;
      rows.push({
        symbol,
        date,
        volume: BigInt(rounded),
        source: s.sessionAggregated === undefined ? 'FYERS' : 'YAHOO',
      });
    }
    return rows;
  }

  /**
   * Insert today's rows once, and allow a FYERS or FYERS_5M row to upgrade an existing YAHOO row
   * for the same (symbol, date). Never replace FYERS or FYERS_5M with YAHOO.
   */
  static async record(rows: OpeningRangeVolumeRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const res = await prisma.openingRangeVolume.createMany({ data: rows, skipDuplicates: true });
    let upgraded = 0;
    const fyersRows = rows.filter((r) => r.source === 'FYERS' || r.source === 'FYERS_5M');
    if (fyersRows.length > 0) {
      for (const r of fyersRows) {
        const upd = await prisma.openingRangeVolume.updateMany({
          where: { symbol: r.symbol, date: r.date, source: 'YAHOO' },
          data: { volume: r.volume, source: r.source },
        });
        upgraded += upd.count;
      }
    }
    return res.count + upgraded;
  }

  /**
   * Records once per date per process after the opening range completes. The unique key keeps it
   * idempotent across processes/restarts; symbols missing from the first scan are added later,
   * and a later FYERS row upgrades an earlier YAHOO row.
   */
  static async recordIfNeeded(stocks: MarketStockData[], date: string): Promise<void> {
    const rows = OpeningRangeVolumeService.buildRows(stocks, date);
    if (rows.length === 0) return;
    if (!OpeningRangeVolumeService.recordedForDate || OpeningRangeVolumeService.recordedForDate.date !== date) {
      OpeningRangeVolumeService.recordedForDate = { date, symbols: new Map() };
    }
    const recorded = OpeningRangeVolumeService.recordedForDate.symbols;
    const pending = rows.filter((r) => {
      const prev = recorded.get(r.symbol);
      if (!prev) return true;
      return prev === 'YAHOO' && (r.source === 'FYERS' || r.source === 'FYERS_5M');
    });
    if (pending.length === 0) return;
    await OpeningRangeVolumeService.record(pending);
    for (const r of pending) recorded.set(r.symbol, r.source);
  }

  /** Groups rows (any order) into per-symbol baselines from sessions strictly before `date`. */
  static buildBaselines(rows: Array<{ symbol: string; date: string; volume: bigint | number }>, date: string): Map<string, OrBaseline> {
    const bySymbol = new Map<string, Array<{ date: string; v: number }>>();
    for (const r of rows) {
      if (r.date >= date) continue;
      const list = bySymbol.get(r.symbol) ?? [];
      list.push({ date: r.date, v: Number(r.volume) });
      bySymbol.set(r.symbol, list);
    }
    const out = new Map<string, OrBaseline>();
    for (const [symbol, list] of bySymbol) {
      list.sort((a, b) => (a.date < b.date ? 1 : -1));
      const b = medianOpeningRangeVolume(list.slice(0, ORB_BASELINE_SESSIONS).map((x) => x.v));
      if (b) out.set(symbol, b);
    }
    return out;
  }

  /** Baselines for `date` (YYYY-MM-DD, IST). Cached per date; empty map on failure. */
  static async getBaselines(date: string): Promise<Map<string, OrBaseline>> {
    const c = OpeningRangeVolumeService.cache;
    if (c && c.date === date && c.map.size > 0) return c.map;
    if (Date.now() - OpeningRangeVolumeService.lastFailureAt < RETRY_AFTER_MS && c?.date === date) return c.map;
    try {
      const rows = await prisma.openingRangeVolume.findMany({
        where: { date: { gte: shiftDate(date, -BASELINE_LOOKBACK_DAYS), lt: date } },
        select: { symbol: true, date: true, volume: true },
      });
      const map = OpeningRangeVolumeService.buildBaselines(rows, date);
      OpeningRangeVolumeService.cache = { date, map };
      if (map.size === 0) OpeningRangeVolumeService.lastFailureAt = Date.now();
      return map;
    } catch (err) {
      OpeningRangeVolumeService.lastFailureAt = Date.now();
      OpeningRangeVolumeService.cache = { date, map: new Map() };
      console.warn('[OpeningRangeVolume] Baseline load failed (ORB RVOL reports NO_BASELINE):', err instanceof Error ? err.message : err);
      return OpeningRangeVolumeService.cache.map;
    }
  }

  /** Test-only. */
  static __resetForTests(): void {
    OpeningRangeVolumeService.cache = null;
    OpeningRangeVolumeService.lastFailureAt = 0;
    OpeningRangeVolumeService.recordedForDate = null;
  }
}
