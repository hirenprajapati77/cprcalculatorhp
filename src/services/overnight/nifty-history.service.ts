import { getISTDateString } from '@/lib/market-hours';
import { fetchWithDeadline } from '../../lib/fetch-with-deadline';
import { requireFyersRateSlot, reportFyersRateLimitHit } from '@/lib/fyers-rate-limiter';
import { HistoricalProvider, OHLC } from '../backtest/historical.provider';
import { FyersAuthService } from '../fyers-auth.service';
import { isValidOhlcvGeometry } from '../market-tools/historical-window-validation';

export class NiftyHistoryService {
  private static memoryCache = new Map<string, OHLC[]>();
  private static readonly MAX_CACHE_ENTRIES = 10;

  /**
   * Fetches NIFTY 50 (^NSEI) history for the given date range.
   * Utilizes a memory cache to avoid redundant hits to Redis/network in the same process.
   *
   * Cache keys use IST calendar dates (not UTC toISOString) so overnight IST sessions
   * do not shift the day key.
   */
  static async getNiftyHistory(startDate: Date, endDate: Date): Promise<OHLC[]> {
    const startStr = getISTDateString(startDate);
    const endStr = getISTDateString(endDate);
    const cacheKey = `${startStr}:${endStr}`;

    if (this.memoryCache.has(cacheKey)) {
      return this.memoryCache.get(cacheKey)!;
    }

    let history: OHLC[] = [];
    try {
      history = await HistoricalProvider.getHistory('^NSEI', startDate, endDate);
    } catch (err) {
      console.warn('[NiftyHistory] Yahoo primary fetch failed:', err);
    }

    if (history.length < 21 && process.env.REGIME_FYERS_FALLBACK === 'true') {
      console.warn(
        `[NiftyHistory] Yahoo returned ${history.length} candles (need >= 21), attempting Fyers fallback`
      );
      try {
        const fyersHistory = await this.fetchFromFyers(startStr, endStr);
        if (fyersHistory.length >= 21) {
          console.info(`[NiftyHistory] Fyers fallback succeeded (${fyersHistory.length} candles)`);
          history = fyersHistory;
        }
      } catch (err) {
        console.warn('[NiftyHistory] Fyers fallback failed:', err);
      }
    }

    if (history.length >= 21) {
      this.memoryCache.set(cacheKey, history);
      if (this.memoryCache.size > this.MAX_CACHE_ENTRIES) {
        const oldest = this.memoryCache.keys().next().value;
        if (oldest) this.memoryCache.delete(oldest);
      }
    }
    return history;
  }

  /**
   * Fetches NIFTY 50 daily history from Fyers API v3 (NSE:NIFTY50-INDEX).
   */
  static async fetchFromFyers(fromDate: string, toDate: string): Promise<OHLC[]> {
    const token = await FyersAuthService.getAccessToken();
    const appId = process.env.FYERS_APP_ID;
    if (!token || !appId) {
      throw new Error('Fyers credentials unavailable');
    }

    const url =
      `https://api-t1.fyers.in/data/history?` +
      `symbol=${encodeURIComponent('NSE:NIFTY50-INDEX')}` +
      `&resolution=D&date_format=1&range_from=${fromDate}&range_to=${toDate}`;

    // Count against the shared Fyers rate/daily budget like every other Fyers call.
    await requireFyersRateSlot({ priority: 'reserved' });
    const res = await fetchWithDeadline(
      url,
      {
        headers: {
          Authorization: `${appId}:${token}`,
          Accept: 'application/json',
        },
      },
      10_000
    );

    if (!res.ok) {
      if (res.status === 429) reportFyersRateLimitHit('nifty-history');
      throw new Error(`Fyers API HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      s?: string;
      code?: number;
      message?: string;
      candles?: Array<[number, number, number, number, number, number?]>;
    };

    if (json.s !== 'ok' || !Array.isArray(json.candles)) {
      throw new Error(json.message ?? `Fyers API error: ${json.code ?? 'unknown'}`);
    }

    return json.candles
      .filter((c) => Array.isArray(c) && c.length >= 5 && Number.isFinite(c[0]) && c[0] > 0)
      .map((c) => ({
        date: getISTDateString(new Date(c[0] * 1000)),
        open: c[1],
        high: c[2],
        low: c[3],
        close: c[4],
        volume: c[5] ?? 0,
      }))
      .filter((candle) => isValidOhlcvGeometry(candle));
  }

  /**
   * Clears the in-memory cache. Useful for test suites.
   */
  static clearCache(): void {
    this.memoryCache.clear();
  }
}
