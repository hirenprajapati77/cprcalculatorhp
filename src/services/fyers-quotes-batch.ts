/**
 * Fyers Quotes API helpers — multi-symbol batching (max 50 per request).
 * Used by LiveFeed to cut per-symbol quote HTTP during scanner/overnight runs.
 */

export const FYERS_QUOTES_MAX_PER_REQUEST = 50;

export interface FyersQuoteFields {
  lp: number;
  open_price?: number | undefined;
  high_price?: number | undefined;
  low_price?: number | undefined;
  prev_close_price?: number | undefined;
  atp?: number | undefined;
  volume?: number | undefined;
  /**
   * Trading-session date (YYYY-MM-DD, IST) decoded from the Fyers `tt` field.
   * `tt` is a session-date stamp (epoch seconds at 00:00 UTC of the trading day), not a tick time,
   * so it can only detect quotes that belong to an EARLIER session — which is exactly the case
   * that must never be treated as live (suspended scrip, provider serving yesterday's snapshot).
   */
  tradeDate?: string | undefined;
}

export type FyersQuotesApiRow = {
  n?: string;
  s?: string;
  v?: {
    lp?: number;
    open_price?: number;
    high_price?: number;
    low_price?: number;
    prev_close_price?: number;
    atp?: number;
    volume?: number;
    tt?: number | string;
  };
};

export type FyersQuotesApiResponse = {
  s?: string;
  code?: number;
  message?: string;
  d?: FyersQuotesApiRow[];
};

export const FYERS_SYMBOL_ALIASES: Record<string, string> = {
  ICICIPRULI: 'ICICILIFE',
};

export const FYERS_REVERSE_SYMBOL_ALIASES: Record<string, string> = Object.entries(
  FYERS_SYMBOL_ALIASES
).reduce<Record<string, string>>((acc, [canonical, fyers]) => {
  acc[fyers.toUpperCase()] = canonical.toUpperCase();
  return acc;
}, {});

export function toFyersUnderlyingSymbol(cleanSymbol: string): string {
  const sym = cleanSymbol.trim().toUpperCase().replace('-EQ', '');
  return FYERS_SYMBOL_ALIASES[sym] || sym;
}

export function fromFyersUnderlyingSymbol(fyersUnderlying: string): string {
  const sym = fyersUnderlying.trim().toUpperCase().replace('-EQ', '');
  return FYERS_REVERSE_SYMBOL_ALIASES[sym] || sym;
}

export function toFyersEquitySymbol(cleanSymbol: string, market: 'NSE' | 'BSE' = 'NSE'): string {
  const sym = cleanSymbol.trim().toUpperCase();
  if (sym === 'NIFTY' || sym === 'NIFTY50' || sym === 'NIFTY 50') return 'NSE:NIFTY50-INDEX';
  if (sym === 'BANKNIFTY' || sym === 'NIFTYBANK' || sym === 'BANK NIFTY') return 'NSE:NIFTYBANK-INDEX';
  if (sym === 'SENSEX') return 'BSE:SENSEX-INDEX';
  if (sym === 'FINNIFTY') return 'NSE:FINNIFTY-INDEX';
  if (sym === 'MIDCPNIFTY') return 'NSE:MIDCPNIFTY-INDEX';
  const mapped = FYERS_SYMBOL_ALIASES[sym] || sym;
  return market === 'NSE' ? `NSE:${mapped}-EQ` : `BSE:${mapped}-EQ`;
}

/** Strip `NSE:RELIANCE-EQ` / `BSE:FOO-EQ` / `NSE:NIFTY50-INDEX` → `RELIANCE` / `FOO` / `NIFTY`. */
export function fromFyersEquitySymbol(fyersSymbol: string): string | null {
  const trimmed = fyersSymbol.trim().toUpperCase();
  if (trimmed === 'NSE:NIFTY50-INDEX') return 'NIFTY';
  if (trimmed === 'NSE:NIFTYBANK-INDEX') return 'BANKNIFTY';
  if (trimmed === 'BSE:SENSEX-INDEX') return 'SENSEX';
  if (trimmed === 'NSE:FINNIFTY-INDEX') return 'FINNIFTY';
  if (trimmed === 'NSE:MIDCPNIFTY-INDEX') return 'MIDCPNIFTY';
  const m = /^[A-Z]+:([A-Z0-9&.-]+)-EQ$/i.exec(trimmed);
  if (!m) return null;
  const raw = m[1]!.toUpperCase();
  return FYERS_REVERSE_SYMBOL_ALIASES[raw] || raw;
}

export function chunkSymbols<T>(items: T[], chunkSize: number): T[][] {
  const size = Math.max(1, Math.min(FYERS_QUOTES_MAX_PER_REQUEST, Math.floor(chunkSize) || FYERS_QUOTES_MAX_PER_REQUEST));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function isPositivePrice(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

/**
 * Parse a Fyers quotes JSON body into cleanSymbol → quote fields.
 * Invalid / errored rows are skipped (partial success is OK for batch scans).
 */
export function parseFyersQuotesResponse(
  json: FyersQuotesApiResponse,
  expectedMarket: 'NSE' | 'BSE' = 'NSE'
): Map<string, FyersQuoteFields> {
  const out = new Map<string, FyersQuoteFields>();
  if (json.s !== 'ok' || !Array.isArray(json.d)) return out;

  for (const row of json.d) {
    if (!row || row.s !== 'ok' || !row.v || !isPositivePrice(row.v.lp)) continue;
    const fromN = row.n ? fromFyersEquitySymbol(row.n) : null;
    const clean = fromN ?? null;
    if (!clean) continue;
    // Ignore cross-market rows if the API ever mixes them
    if (row.n && expectedMarket === 'NSE' && !row.n.toUpperCase().startsWith('NSE:')) continue;
    if (row.n && expectedMarket === 'BSE' && !row.n.toUpperCase().startsWith('BSE:')) continue;

    const v = row.v;
    out.set(clean, {
      lp: v.lp!,
      open_price: isPositivePrice(v.open_price) ? v.open_price : undefined,
      high_price: isPositivePrice(v.high_price) ? v.high_price : undefined,
      low_price: isPositivePrice(v.low_price) ? v.low_price : undefined,
      prev_close_price: isPositivePrice(v.prev_close_price) ? v.prev_close_price : undefined,
      atp: isPositivePrice(v.atp) ? v.atp : undefined,
      volume:
        typeof v.volume === 'number' && Number.isFinite(v.volume) && v.volume >= 0
          ? v.volume
          : undefined,
      tradeDate: fyersTradeDateFromTt(v.tt),
    });
  }
  return out;
}

/** Decode Fyers `tt` (epoch seconds, number or numeric string) to an IST YYYY-MM-DD, else undefined. */
export function fyersTradeDateFromTt(tt: unknown): string | undefined {
  const n = typeof tt === 'string' && /^\d+$/.test(tt.trim()) ? Number(tt) : tt;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined;
  const ms = n > 1e12 ? n : n * 1000; // tolerate millisecond stamps
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/** NSE continuous session in IST minutes-of-day (09:15–15:30). */
const SESSION_OPEN_MIN = 9 * 60 + 15;
const SESSION_CLOSE_MIN = 15 * 60 + 30;

/**
 * Fail-closed staleness check: during a live NSE session, a quote stamped with an earlier
 * session date must not be used as live data. Outside the session (pre-open, post-close,
 * holidays) yesterday's stamp is expected and is not flagged. A quote without `tt` is not
 * flagged (no evidence either way — other freshness guards still apply).
 */
export function isStaleSessionQuote(
  quote: Pick<FyersQuoteFields, 'tradeDate'>,
  ist: { dateString: string; isTradingDay: boolean; totalMinutes: number }
): boolean {
  if (!quote.tradeDate) return false;
  if (!ist.isTradingDay) return false;
  if (ist.totalMinutes < SESSION_OPEN_MIN || ist.totalMinutes >= SESSION_CLOSE_MIN) return false;
  return quote.tradeDate < ist.dateString;
}

export function buildFyersQuotesUrl(fyersSymbols: string[]): string {
  return (
    `https://api-t1.fyers.in/data/quotes?` +
    new URLSearchParams({ symbols: fyersSymbols.join(',') }).toString()
  );
}
