/**
 * Market-data provenance carried on every live MarketStockData result.
 *
 * Fyers is the primary provider and Yahoo the fallback. The live quote and the daily history
 * used for CPR/ATR/avgVolume can come from DIFFERENT providers (e.g. Fyers quote + Yahoo daily
 * bars when Fyers history is rate-limited). That is allowed — both are NSE prints — but it must
 * never be silent: downstream gates and the UI can see exactly what was combined.
 */
export type DataProvider = 'fyers' | 'yahoo';

export interface DataProvenance {
  quoteProvider: DataProvider;
  historyProvider: DataProvider;
  /** Quote and daily history came from different providers. */
  mixedProviders: boolean;
  /** Any leg was served by the fallback provider (Yahoo). */
  fallbackActive: boolean;
  /** ISO timestamp when this snapshot was assembled (server clock). */
  assembledAt: string;
}

export function buildDataProvenance(
  quoteProvider: DataProvider,
  historyProvider: DataProvider,
  now: Date = new Date()
): DataProvenance {
  return {
    quoteProvider,
    historyProvider,
    mixedProviders: quoteProvider !== historyProvider,
    fallbackActive: quoteProvider === 'yahoo' || historyProvider === 'yahoo',
    assembledAt: now.toISOString(),
  };
}
