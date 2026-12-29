import { prisma } from '@/lib/db';
import { getISTDateString, getISTTime } from '@/lib/market-hours';
import { getUniverseSymbolMeta } from '@/lib/scanner-session';
import { FyersAuthService } from '@/services/fyers-auth.service';
import { toFyersEquitySymbol } from '@/services/fyers-quotes-batch';
import { acquireFyersRateSlot, reportFyersRateLimitHit } from '@/lib/fyers-rate-limiter';
import type { Bar5, SymbolDay } from '@/lib/intraday-replay';

/** Compact stored bar: [minuteOfDay(bar start), open, high, low, close, volume]. */
export type StoredBar = [number, number, number, number, number, number];

/** Index series captured with the stock universe (alignment filters, regime). */
export const INTRADAY_BAR_INDEXES = ['NIFTY', 'BANKNIFTY'] as const;
export const CAPTURE_TODAY_DEADLINE_MS = 480_000; // 8m: 214 * 1.25s = 267.5s pacing + ~60-110s network + margin
const FYERS_PACE_MS = 1250; // 48 req/min, safely under Fyers Standard Data API 50 req/min limit
const MAX_429_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 30_000;

function parseRetryAfterMs(header: string | null, attempt: number): number {
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(Math.round(secs * 1000), MAX_RETRY_AFTER_MS);
    }
    const atMs = Date.parse(header);
    if (Number.isFinite(atMs)) {
      const delta = atMs - Date.now();
      if (delta > 0) return Math.min(delta, MAX_RETRY_AFTER_MS);
    }
  }
  return 2000 * (attempt + 1);
}

type FyersCandle = [number, number, number, number, number, number];

/** Fyers 5m history candles → stored bars per IST date (session bars 09:15–15:25 only). */
export function fyersCandlesToStoredBars(candles: FyersCandle[] | null | undefined): Map<string, StoredBar[]> {
  const out = new Map<string, StoredBar[]>();
  for (const row of candles ?? []) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const [ts, o, h, l, c, v] = row;
    if (![ts, o, h, l, c].every((x) => typeof x === 'number' && Number.isFinite(x)) || !(o > 0 && h > 0 && l > 0 && c > 0)) continue;
    const t = getISTTime(new Date(ts * 1000));
    if (t.totalMinutes < 555 || t.totalMinutes > 925) continue;
    const list = out.get(t.dateString) ?? [];
    list.push([t.totalMinutes, o, h, l, c, typeof v === 'number' && v > 0 ? v : 0]);
    out.set(t.dateString, list);
  }
  for (const list of out.values()) list.sort((a, b) => a[0] - b[0]);
  return out;
}

export function storedToBars(stored: unknown): Bar5[] {
  if (!Array.isArray(stored)) return [];
  const bars: Bar5[] = [];
  for (const r of stored) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const [m, o, h, l, c, v] = r as number[];
    if ([m, o, h, l, c, v].every((x) => typeof x === 'number' && Number.isFinite(x))) bars.push({ m: m!, o: o!, h: h!, l: l!, c: c!, v: v! });
  }
  return bars;
}

export function intradayBarSymbols(): string[] {
  return [...new Set([...getUniverseSymbolMeta('NIFTY_FNO').map((m) => m.symbol.trim()), ...INTRADAY_BAR_INDEXES])];
}

export class IntradayBarsService {
  /**
   * Fetches Fyers 5m history for each symbol over [fromDate, toDate] and stores one row per symbol-day
   * (idempotent: existing rows are kept). Read-only against Fyers. Returns counts; never throws on one symbol.
   */
  static async capture(
    fromDate: string,
    toDate: string,
    opts: { symbols?: string[]; source?: string; deadlineMs?: number; paceMs?: number } = {}
  ): Promise<{
    success: boolean;
    symbols: number;
    rows: number;
    failed: number;
    captured: number;
    alreadyStored: number;
    incomplete: number;
    skipped: number;
    reason?: string;
  }> {
    const token = await FyersAuthService.getAccessToken();
    if (!token) {
      return {
        success: false,
        symbols: 0,
        rows: 0,
        failed: 0,
        captured: 0,
        alreadyStored: 0,
        incomplete: 0,
        skipped: 0,
        reason: 'no Fyers token',
      };
    }
    const { appId } = FyersAuthService.getCredentials();
    const headers = { Authorization: `${appId}:${token}`, Accept: 'application/json' };
    const allSymbols = opts.symbols ?? intradayBarSymbols();
    let symbols = allSymbols;
    if (fromDate === toDate && symbols.length > 0) {
      const existing = await prisma.intradayBars.findMany({
        where: { date: fromDate, resolution: 5, symbol: { in: symbols } },
        select: { symbol: true },
      });
      if (existing.length > 0) {
        const have = new Set(existing.map((e) => e.symbol));
        symbols = symbols.filter((s) => !have.has(s));
      }
      if (symbols.length === 0) {
        return {
          success: true,
          symbols: allSymbols.length,
          rows: 0,
          failed: 0,
          captured: 0,
          alreadyStored: allSymbols.length,
          incomplete: 0,
          skipped: 0,
        };
      }
    }
    const alreadyStored = allSymbols.length - symbols.length;
    const paceMs = opts.paceMs ?? FYERS_PACE_MS;
    const deadline = opts.deadlineMs ? Date.now() + opts.deadlineMs : Infinity;
    let rows = 0;
    let failed = 0;
    let captured = 0;
    let incomplete = 0;
    let skipped = 0;
    for (let i = 0; i < symbols.length; i++) {
      const symbol = symbols[i]!;
      if (Date.now() > deadline) {
        skipped = symbols.length - i;
        break;
      }
      try {
        const url =
          'https://api-t1.fyers.in/data/history?' +
          new URLSearchParams({
            symbol: toFyersEquitySymbol(symbol, 'NSE'),
            resolution: '5',
            date_format: '1',
            range_from: fromDate,
            range_to: toDate,
            cont_flag: '1',
          }).toString();
        if (!(await acquireFyersRateSlot({ priority: 'essential' }))) {
          // Daily Fyers budget used up: stop here; the next run resumes from what is stored.
          console.warn('[IntradayBars] Fyers daily budget exhausted; stopping capture early');
          skipped = symbols.length - i;
          break;
        }
        let res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
        // A retry after a 429 waits for the limiter's 60 s pause (acquireFyersRateSlot), so it cannot burst.
        for (let attempt = 0; res.status === 429 && attempt < MAX_429_RETRIES; attempt++) {
          reportFyersRateLimitHit('intraday-bars');
          const waitMs = parseRetryAfterMs(res.headers.get('retry-after'), attempt);
          if (Date.now() + waitMs > deadline) break;
          await new Promise((r) => setTimeout(r, waitMs));
          if (!(await acquireFyersRateSlot({ priority: 'essential' }))) break;
          res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
        }
        if (res.status === 429) {
          reportFyersRateLimitHit('intraday-bars');
          failed++;
          if (paceMs > 0) await new Promise((r) => setTimeout(r, paceMs));
          continue;
        }
        if (res.status === 401) {
          return {
            success: false,
            symbols: allSymbols.length,
            rows,
            failed: failed + 1,
            captured,
            alreadyStored,
            incomplete,
            skipped: symbols.length - i - 1,
            reason: 'Fyers 401',
          };
        }
        const body = (await res.json()) as { s?: string; candles?: FyersCandle[] };
        if (body.s !== 'ok') {
          failed++;
          if (paceMs > 0) await new Promise((r) => setTimeout(r, paceMs));
          continue;
        }
        const byDate = fyersCandlesToStoredBars(body.candles);
        const data = [...byDate.entries()]
          .filter(([d, bars]) => d >= fromDate && d <= toDate && bars.length >= 10)
          .map(([date, bars]) => ({ symbol, date, resolution: 5, bars, source: opts.source ?? 'FYERS' }));
        if (data.length) {
          rows += (await prisma.intradayBars.createMany({ data, skipDuplicates: true })).count;
          captured++;
        } else {
          incomplete++;
        }
      } catch (err) {
        failed++;
        console.warn(`[IntradayBars] ${symbol}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (paceMs > 0) await new Promise((r) => setTimeout(r, paceMs));
    }
    const success = skipped === 0 && failed === 0;
    const reason =
      skipped > 0 ? 'deadline' : failed > 0 ? 'partial_failure' : incomplete > 0 ? 'incomplete_bars' : undefined;
    return {
      success,
      symbols: allSymbols.length,
      rows,
      failed,
      captured,
      alreadyStored,
      incomplete,
      skipped,
      ...(reason ? { reason } : {}),
    };
  }

  /** After-close daily capture of today's session (scheduler, 16:00–16:30 IST). */
  static async captureToday(): Promise<{
    success: boolean;
    symbols: number;
    rows: number;
    failed: number;
    captured: number;
    alreadyStored: number;
    incomplete: number;
    skipped: number;
    reason?: string;
  }> {
    const today = getISTDateString();
    return IntradayBarsService.capture(today, today, { deadlineMs: CAPTURE_TODAY_DEADLINE_MS });
  }

  /** Stored days per symbol in [fromDate, toDate], oldest first. */
  static async load(symbols: string[], fromDate: string, toDate: string): Promise<Map<string, SymbolDay[]>> {
    const rows = await prisma.intradayBars.findMany({
      where: { symbol: { in: symbols }, resolution: 5, date: { gte: fromDate, lte: toDate } },
      select: { symbol: true, date: true, bars: true },
      orderBy: { date: 'asc' },
    });
    const out = new Map<string, SymbolDay[]>();
    for (const r of rows) {
      const list = out.get(r.symbol) ?? [];
      list.push({ date: r.date, bars: storedToBars(r.bars) });
      out.set(r.symbol, list);
    }
    return out;
  }
}
