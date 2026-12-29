/**
 * Fyers backup for index data (NIFTY / BANKNIFTY / SENSEX) used by IndexDiscoverService when Yahoo fails.
 *
 * Index BTST/STBT at 15:10 previously depended on Yahoo alone (daily history + 5m chart). If Yahoo was down or
 * rate-limited, both indexes were IGNOREd for the day. These helpers fetch the same data from Fyers and shape the
 * 5m bars like a Yahoo chart response so the existing parsers (live session, VWAP / last-15m) work unchanged.
 *
 * Every call goes through the shared limiter: 'reserved' for the 15:10 run (keeps the last 8% of the daily
 * budget), 'optional' for the on-demand intraday index screen. Failures return null / [] and never throw.
 */
import { requireFyersRateSlot, reportFyersRateLimitHit, type FyersRatePriority } from '@/lib/fyers-rate-limiter';
import { fetchWithDeadline } from '@/lib/fetch-with-deadline';
import { getISTDateString } from '@/lib/market-hours';
import { isValidOhlcvGeometry } from '@/services/market-tools/historical-window-validation';
import { FyersAuthService } from '@/services/fyers-auth.service';
import { toFyersEquitySymbol } from '@/services/fyers-quotes-batch';
import type { OHLC } from '@/services/backtest/historical.provider';
import type { YahooFinanceChartResponse } from './index-intraday.util';

type FyersCandle = [number, number, number, number, number, number?];

const FYERS_HISTORY_URL = 'https://api-t1.fyers.in/data/history';

/** Fyers index symbol for a platform index name (NIFTY -> NSE:NIFTY50-INDEX). */
export function fyersIndexSymbol(symbol: string): string {
  return toFyersEquitySymbol(symbol, symbol.trim().toUpperCase() === 'SENSEX' ? 'BSE' : 'NSE');
}

async function fetchCandles(
  symbol: string,
  resolution: 'D' | '5',
  fromDate: string,
  toDate: string,
  priority: FyersRatePriority
): Promise<FyersCandle[]> {
  try {
    const token = await FyersAuthService.getAccessToken();
    if (!token) return [];
    const { appId } = FyersAuthService.getCredentials();
    if (!appId) return [];
    const url =
      `${FYERS_HISTORY_URL}?symbol=${encodeURIComponent(fyersIndexSymbol(symbol))}` +
      `&resolution=${resolution}&date_format=1&range_from=${fromDate}&range_to=${toDate}&cont_flag=1`;
    await requireFyersRateSlot({ priority });
    const res = await fetchWithDeadline(
      url,
      { headers: { Authorization: `${appId}:${token}`, Accept: 'application/json' }, cache: 'no-store' },
      10_000
    );
    if (!res.ok) {
      if (res.status === 429) reportFyersRateLimitHit('index-fallback');
      console.warn(`[IndexFyersFallback] ${symbol} ${resolution} history HTTP ${res.status}`);
      return [];
    }
    const json = (await res.json()) as { s?: string; message?: string; candles?: FyersCandle[] };
    if (json.s !== 'ok' || !Array.isArray(json.candles)) {
      console.warn(`[IndexFyersFallback] ${symbol} ${resolution} history error: ${json.message ?? 'unknown'}`);
      return [];
    }
    return json.candles.filter(
      (c) => Array.isArray(c) && c.length >= 5 && Number.isFinite(c[0]) && c[0] > 0 && [c[1], c[2], c[3], c[4]].every((x) => Number.isFinite(x) && x > 0)
    );
  } catch (err) {
    console.warn(`[IndexFyersFallback] ${symbol} ${resolution} history failed:`, err instanceof Error ? err.message : err);
    return [];
  }
}

/** Daily index history from Fyers (oldest first). */
export async function fyersIndexDailyHistory(
  symbol: string,
  start: Date,
  end: Date,
  priority: FyersRatePriority = 'reserved'
): Promise<OHLC[]> {
  const candles = await fetchCandles(symbol, 'D', getISTDateString(start), getISTDateString(end), priority);
  return candles
    .map((c) => ({
      date: getISTDateString(new Date(c[0] * 1000)),
      open: c[1],
      high: c[2],
      low: c[3],
      close: c[4],
      volume: c[5] ?? 0,
    }))
    .filter((c) => isValidOhlcvGeometry(c))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** Converts Fyers 5m candles to the Yahoo chart shape the index parsers already understand. */
export function fyersCandlesToYahooChart(candles: FyersCandle[], previousClose: number | null): YahooFinanceChartResponse | null {
  if (candles.length === 0) return null;
  const sorted = [...candles].sort((a, b) => a[0] - b[0]);
  return {
    chart: {
      result: [
        {
          meta: previousClose !== null && previousClose > 0 ? { chartPreviousClose: previousClose } : {},
          timestamp: sorted.map((c) => c[0]),
          indicators: {
            quote: [
              {
                open: sorted.map((c) => c[1]),
                high: sorted.map((c) => c[2]),
                low: sorted.map((c) => c[3]),
                close: sorted.map((c) => c[4]),
                volume: sorted.map((c) => c[5] ?? 0),
              },
            ],
          },
        },
      ],
    },
  };
}

/** Today's 5m index bars from Fyers, shaped as a Yahoo chart (null when unavailable). */
export async function fyersIndex5mChart(
  symbol: string,
  dateStr: string,
  previousClose: number | null,
  priority: FyersRatePriority = 'reserved'
): Promise<YahooFinanceChartResponse | null> {
  const candles = await fetchCandles(symbol, '5', dateStr, dateStr, priority);
  return fyersCandlesToYahooChart(candles, previousClose);
}
