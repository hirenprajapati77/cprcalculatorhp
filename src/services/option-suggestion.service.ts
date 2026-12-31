import { OptionChainService, OptionChainResult } from './option-chain.service';
import { CacheService } from './cache.service';
import { getISTDateString, isNseTradingDay } from '@/lib/market-hours';
import { safeRatio } from '@/lib/math';
import { EventCalendarService } from './overnight/event.service';
import { OPTION_PCR } from '@/config/trading-constants';
import { toFyersUnderlyingSymbol } from './fyers-quotes-batch';
import { fetchWithDeadline } from '@/lib/fetch-with-deadline';
import { bsPrice, bsDelta, impliedVol, yearFraction, RISK_FREE_RATE } from '@/lib/black-scholes';

export interface OptionSuggestion {
  symbol?: string;
  strike?: number;
  type?: 'CE' | 'PE';
  ltp?: number;
  itmDepth?: number;
  momentumScore?: number;
  scoreBreakdown?: {
    oiScore: number;
    pcrContextScore: number;
    volumeScore: number;
    spreadScore: number;
    itmDepthScore: number;
  };
  pcr?: number | null;
  underlyingLtp?: number;
  formattedName?: string;
  lotSize?: number;
  cost?: number;
  oi?: number;
  volume?: number;
  sl?: number;
  target?: number;
  /** Bid-ask spread of the selected contract as % of ask; null when no two-sided quote. */
  spreadPct?: number | null;
  /** Set when the contract has no two-sided quote (bid or ask missing) — spread cost unknown. */
  liquidityWarning?: 'NO_TWO_SIDED_QUOTE';
  /** Implied volatility (annualised) solved from the contract LTP; null when unsolvable. */
  iv?: number | null;
  /** Option delta used for SL/target (Black-Scholes at iv, or the depth table fallback). */
  delta?: number;
  /** BS = Black-Scholes repricing at next-session time to expiry; DEPTH_TABLE = legacy fallback. */
  pricingModel?: 'BS' | 'DEPTH_TABLE';
  /** Model time decay (₹ per unit) from now to the next session at an unchanged spot (BS only). */
  overnightDecay?: number;
  /** Trading days to expiry (inclusive) of the suggested contract. */
  dte?: number | null;
  /** Where lotSize came from: exact contract row in the Fyers symbol master, underlying-level, or fallback table. */
  lotSizeSource?: 'CONTRACT' | 'UNDERLYING';
  error?: string;
}

/**
 * Minimum NSE trading days to expiry (today and expiry both counted) for a contract suggested for
 * an overnight hold. 3 means a BTST taken on T is never in a contract expiring on T+1: that hold
 * carries the steepest time decay and gamma of the contract's life and exits on expiry morning.
 * Override: OPTION_MIN_DTE_OVERNIGHT.
 */
export const DEFAULT_OPTION_MIN_DTE_OVERNIGHT = 3;

export function resolveMinDteOvernight(raw: string | undefined = process.env.OPTION_MIN_DTE_OVERNIGHT): number {
  const n = raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_OPTION_MIN_DTE_OVERNIGHT;
}

/** Default hard cap on bid-ask spread (% of ask) for a suggested contract. Override: OPTION_MAX_SPREAD_PCT. */
export const DEFAULT_OPTION_MAX_SPREAD_PCT = 10;

export function resolveMaxSpreadPct(raw: string | undefined = process.env.OPTION_MAX_SPREAD_PCT): number {
  const n = raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_OPTION_MAX_SPREAD_PCT;
}

/** Spread as % of ask; null when the quote is not two-sided (bid/ask missing) or crossed. */
export function computeSpreadPct(bid: number | undefined, ask: number | undefined): number | null {
  const b = bid ?? 0;
  const a = ask ?? 0;
  if (!(a > 0) || !(b > 0) || b >= a) return null;
  return ((a - b) / a) * 100;
}

/**
 * Lot size for the EXACT contract when the Fyers symbol master has it, else the underlying-level
 * value. During an NSE lot-size transition the near and next-month contracts of one stock trade
 * with different lots (e.g. Oct 2026 revision: Dec 2026 old lot, Jan 2027 new lot), so an
 * underlying-level number can be wrong for the contract actually suggested.
 */
export function resolveContractLotSize(
  lotSizes: Map<string, number>,
  contractSymbol: string,
  underlyingKeys: string[]
): { lotSize: number; source: 'CONTRACT' | 'UNDERLYING' } | null {
  const exact = lotSizes.get(contractSymbol);
  if (exact && exact > 0) return { lotSize: exact, source: 'CONTRACT' };
  for (const k of underlyingKeys) {
    const v = lotSizes.get(k);
    if (v && v > 0) return { lotSize: v, source: 'UNDERLYING' };
  }
  return null;
}

interface ItmCandidate {
  option: OptionChainResult['optionsChain'][0];
  itmDepth: 1 | 2 | 3;
}

interface ScoredCandidate extends ItmCandidate {
  score: number;
  scoreBreakdown: {
    oiScore: number;
    pcrContextScore: number;
    volumeScore: number;
    spreadScore: number;
    itmDepthScore: number;
  };
}

/**
 * Cycle identifier for the last SEBI/NSE lot-size revision applied to FALLBACK_LOT_SIZES.
 * Update this string every time lot sizes are revised (typically May and November each year).
 * The CI test `option-lot-size-staleness.test.ts` asserts this matches the comment in source
 * so that a code edit without a corresponding test/cycle update causes a test failure.
 *
 * NSE_OCT2026_PARTIAL (deep audit, 2026-12-03): the 43 stocks in NSE's October 2026 revision
 * (7 downward from Nov 2026 expiries; 27 upward + 9 non-multiple from Jan 2027 expiries) and
 * SENSEX (20, BSE; changes from Jan 2027) are set to the lot valid for DECEMBER 2026 contracts.
 * Other entries were NOT re-verified and may predate the April 2026 revision. Upward/special
 * entries become stale again with January 2027 expiries. Live suggestions resolve the exact
 * contract's lot from the Fyers symbol master first (resolveContractLotSize); this table is
 * only the last-resort fallback.
 */
export const LOT_SIZE_LAST_VERIFIED_CYCLE = 'NSE_OCT2026_PARTIAL';

/** @internal Exported for CI staleness test only — do not use in production logic. */
export const FALLBACK_LOT_SIZES: Record<string, number> = {
  // Lot sizes revised per NSE circular FAOP70616 (Oct 2025 cycle):
  // NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 60, MIDCPNIFTY: 120. SENSEX remains 10 (BSE).
  // Cross-check against NSE F&O lot size table
  // (https://www.nseindia.com/regulations/content/NSE_circular_FAOP.pdf or
  //  https://www.nseindia.com/products-services/equity-derivatives-lot-size)
  // before every revision cycle and update entries below.
  'NIFTY': 65, 'BANKNIFTY': 30, 'SENSEX': 20, 'FINNIFTY': 60, 'MIDCPNIFTY': 120,
  'HDFCBANK': 650, 'RELIANCE': 250, 'ICICIBANK': 700, 'INFY': 400,
  'ITC': 1725, 'TCS': 225, 'LT': 300, 'SBIN': 750, 'BAJFINANCE': 125,
  'BHARTIARTL': 950, 'KOTAKBANK': 400, 'AXISBANK': 625, 'M&M': 350,
  'MARUTI': 50, 'TATAMOTORS': 1425, 'SUNPHARMA': 700, 'ASIANPAINT': 200,
  'TITAN': 175, 'HINDUNILVR': 300, 'BAJAJFINSV': 500, 'WIPRO': 1500,
  'HCLTECH': 700, 'ULTRACEMCO': 100,
  'NTPC': 1500,      // per NSE Oct 2026 revision, unverified
  'TATASTEEL': 4125, // L-3 fix: was 5500; revised to 4125 in SEBI Nov 2025 cycle
  'POWERGRID': 3600, 'INDUSINDBK': 500, 'NESTLEIND': 400, 'GRASIM': 475,
  'TECHM': 600, 'ADANIENT': 300, 'ADANIPORTS': 800, 'ONGC': 3850,
  'HINDALCO': 1400, 'JSWSTEEL': 675, 'DRREDDY': 125, 'CIPLA': 650,
  'DIVISLAB': 200, 'APOLLOHOSP': 125, 'EICHERMOT': 175, 'HEROMOTOCO': 300,
  'BAJAJ-AUTO': 125, 'BRITANNIA': 200, 'TATACONSUM': 900, 'COALINDIA': 4200,
  'BPCL': 1800, 'SHRIRAMFIN': 300, 'TRENT': 400, 'BEL': 3800, 'HAL': 300,
  // Mid-cap FNO stocks (30+) — prevents LOT_SIZE_UNAVAILABLE when Fyers CDN CSV times out
  'SIEMENS': 225, 'ABB': 250, 'DLF': 1100, 'VEDL': 1150, 'NMDC': 4500,
  'GAIL': 5750, 'IOC': 9750, 'HDFCLIFE': 1100, 'SBICARD': 800,
  'ZOMATO': 4500, 'IRCTC': 875, 'NAUKRI': 125, 'LTIM': 150, 'PERSISTENT': 125,
  'MUTHOOTFIN': 375, 'CHOLAFIN': 625, 'TATAPOWER': 2700, 'ADANIGREEN': 500,
  'JSWENERGY': 1350, 'NHPC': 6750, 'PIDILITIND': 200, 'DMART': 75, 'GODREJPROP': 225,
  'BHEL': 2625, 'CANBK': 2700, 'HINDPETRO': 2100, 'JINDALSTEL': 900, 'INDIGO': 150,
  'MARICO': 1200, 'MOTHERSON': 5000, 'LUPIN': 300, 'AUROPHARMA': 1100, 'POLYCAB': 125,
  // Additional active NSE F&O stocks (broadening coverage for Trade Journal & offline mode)
  '360ONE': 500, 'ABCAPITAL': 1550, 'ADANIENSOL': 675, 'ADANIPOWER': 3550, 'ALKEM': 125,
  'AMBER': 100, 'AMBUJACEM': 1200, 'ANGELONE': 2500, 'APLAPOLLO': 350, 'ASHOKLEY': 5000,
  'ASTRAL': 425, 'AUBANK': 500, 'BAJAJHLDNG': 75, 'BANDHANBNK': 3600, 'BANKBARODA': 2925,
  'BANKINDIA': 5200, 'BDL': 425, 'BHARATFORG': 500, 'BIOCON': 2500, 'BLUESTARCO': 325,
  'BOSCHLTD': 25, 'BSE': 200, 'CAMS': 825, 'CDSL': 475, 'CGPOWER': 850,
  'COCHINSHIP': 400, 'COFORGE': 475, 'COLPAL': 275, 'CONCOR': 1250, 'CROMPTON': 2150,
  'CUMMINSIND': 100, 'DABUR': 1250, 'DALBHARAT': 500, 'DELHIVERY': 2075, 'DIXON': 50,
  'ETERNAL': 2425, 'EXIDEIND': 1800, 'FEDERALBNK': 2500, 'FORCEMOT': 25, 'FORTIS': 775,
  'GLENMARK': 375, 'GMRAIRPORT': 6975, 'GODFRYPHLP': 275, 'GODREJCP': 500, 'GVT&D': 125,
  'HAVELLS': 500, 'HDFCAMC': 300, 'HINDZINC': 1225, 'HYUNDAI': 275, 'ICICIGI': 325,
  'ICICIPRULI': 925, 'IDEA': 71475, 'IDFCFIRSTB': 9275, 'IEX': 4350, 'INDHOTEL': 1000,
  'INDIANB': 1000, 'INDUSTOWER': 1700, 'INOXWIND': 6400, 'IREDA': 4525, 'IRFC': 5425,
  'JIOFIN': 2350, 'JUBLFOOD': 1250, 'KALYANKJIL': 1350, 'KAYNES': 150, 'KEI': 175,
  'KFINTECH': 575, 'KPITTECH': 775, 'LAURUSLABS': 425, 'LICHSGFIN': 1000, 'LICI': 1400,
  'LODHA': 625, 'LTF': 2250, 'LTM': 150, 'MANAPPURAM': 3000, 'MANKIND': 250,
  'MAXHEALTH': 525, 'MAZDOCK': 225, 'MCX': 225, 'MFSL': 400, 'MOTILALOFS': 775,
  'MPHASIS': 275, 'NAM-INDIA': 625, 'NATIONALUM': 1875, 'NBCC': 6500, 'NUVAMA': 150,
  'NYKAA': 3125, 'OBEROIRLTY': 350, 'OFSS': 50, 'OIL': 1400, 'PAGEIND': 20,
  'PATANJALI': 1075, 'PAYTM': 725, 'PETRONET': 1900, 'PFC': 1300, 'PGEL': 950,
  'PHOENIXLTD': 350, 'PIIND': 175, 'PNB': 8000, 'PNBHOUSING': 650, 'POLICYBZR': 350,
  'POWERINDIA': 25, 'PREMIERENE': 650, 'PRESTIGE': 450, 'RADICO': 150, 'RBLBANK': 3175,
  'RECLTD': 1575, 'RVNL': 1925, 'SAIL': 4700, 'SAMMAANCAP': 4300, 'SBILIFE': 375,
  'SHREECEM': 25, 'SOLARINDS': 25, 'SONACOMS': 1225, 'SRF': 200, 'SUPREMEIND': 175,
  'SUZLON': 12700, 'SWIGGY': 1825, 'TATAELXSI': 125, 'TIINDIA': 200, 'TMPV': 1600,
  'TORNTPHARM': 125, 'TVSMOTOR': 175, 'UNIONBANK': 4425, 'UNITDSPR': 400, 'UNOMINDA': 550,
  'UPL': 1355, 'VBL': 1275, 'VMM': 4850, 'VOLTAS': 375, 'WAAREEENER': 175,
  'YESBANK': 31100, 'ZYDUSLIFE': 450,
};

export class OptionSuggestionService {
  /**
   * When true, suggestOptionForBtst (Index BTST path only) biases strike selection toward
   * itmDepth === 2 (second-closest ITM strike) instead of the default itmDepth === 1.
   * Rationale: shallower ITM (depth=1) carries more extrinsic/theta value relative to intrinsic;
   * depth=2 has higher intrinsic fraction, reducing overnight theta drag.
   *
   * Currently set to false (reverts to itmDepth=1 preference) after evaluation showed
   * depth=1 performed acceptably across tested expiry cycles. Set to true to re-enable
   * the deeper ITM preference without any further code changes.
   * Does NOT affect suggestOption (stock BTST/STBT path) — that always uses the original scoring.
   */
  public static readonly INDEX_BTST_PREFER_DEEPER_ITM = false;
  /**
   * Constructs the Fyers option symbol expiry token for both BSE (SENSEX) and NSE (NIFTY/BANKNIFTY) index options.
   * 
   * Format rules:
   * - Monthly contracts (last expiry of calendar month): YY + 3-letter month (e.g., 26JUL, 26AUG, 26SEP, 26DEC).
   * - Weekly contracts (non-last expiry): YY + monthChar + DD (e.g., 26723, 26804, 26811).
   * 
   * Note: Weekly O/N/D encoding for Oct/Nov/Dec (month 10 -> 'O', 11 -> 'N', 12 -> 'D') follows Fyers
   * standard symbology convention, unverified against live data since weeklies >5 weeks out are not
   * currently issued by the exchange.
   */
  private static getFyersSymbolExpiryToken(date: Date, isMonthly: boolean): string {
    const yy = date.getFullYear().toString().slice(2);
    const month = date.getMonth() + 1; // 1-12
    const day = date.getDate().toString().padStart(2, '0');
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

    if (isMonthly) {
      return `${yy}${months[date.getMonth()]}`;
    } else {
      const monthChar = month === 10 ? 'O' : month === 11 ? 'N' : month === 12 ? 'D' : month.toString();
      return `${yy}${monthChar}${day}`;
    }
  }

  static extractFyersOptionExpiry(
    optionSymbol: string,
    underlying: string,
    strikePrice: number,
    optionType: 'CE' | 'PE'
  ): string {
    const cleanUnderlying = underlying.toUpperCase().trim().replace('-EQ', '');
    const fyersUnderlying = toFyersUnderlyingSymbol(cleanUnderlying);
    const candidateUnderlyings = cleanUnderlying === fyersUnderlying
      ? [cleanUnderlying]
      : [cleanUnderlying, fyersUnderlying];
    const prefixes = candidateUnderlyings.flatMap(u => [`NSE:${u}`, `BSE:${u}`]);
    const suffix = `${strikePrice}${optionType}`;

    for (const prefix of prefixes) {
      if (!optionSymbol.startsWith(prefix)) continue;
      const remainder = optionSymbol.substring(prefix.length);
      if (remainder.endsWith(suffix)) {
        const rawExpiry = remainder.substring(0, remainder.length - suffix.length);

        // Monthly contract (e.g. "26JUL" -> "JUL 2026")
        const monthlyMatch = rawExpiry.match(/^(\d{2})([A-Z]{3})$/);
        if (monthlyMatch) {
          const [, yy, mmm] = monthlyMatch;
          return `${mmm} 20${yy}`;
        }

        // Weekly contract (e.g. "26730" -> "30 JUL 2026")
        // Fyers month codes: 1-9 (Jan-Sep), O/N/D (Oct/Nov/Dec). No 'E'.
        const weeklyMatch = rawExpiry.match(/^(\d{2})([1-9OND])(\d{2})$/);
        if (weeklyMatch) {
          const [, yy, mToken, dd] = weeklyMatch;
          const monthMap: Record<string, string> = {
            '1': 'JAN', '2': 'FEB', '3': 'MAR', '4': 'APR', '5': 'MAY', '6': 'JUN',
            '7': 'JUL', '8': 'AUG', '9': 'SEP', 'O': 'OCT', 'N': 'NOV', 'D': 'DEC'
          };
          const mmm = monthMap[mToken] || mToken;
          return `${dd} ${mmm} 20${yy}`;
        }

        return rawExpiry;
      }
    }

    return '';
  }

  /**
   * Computes trading Days-To-Expiry (DTE) for an option symbol by parsing its expiry from
   * the Fyers symbology and counting business days to today (Saturday/Sunday excluded).
   * Used by the theta risk buffer in the dynamic delta SL calculation.
   * Returns null if the expiry cannot be parsed (fail-safe: no theta buffer applied).
   */
  /** @internal exported for tests */
  static computeDTE(
    optionSymbol: string,
    underlying: string,
    todayStr: string
  ): number | null {
    try {
      const expiryDate = OptionSuggestionService.parseOptionExpiryDate(optionSymbol, underlying);
      if (!expiryDate) return null;
      return OptionSuggestionService.countTradingDaysInclusive(todayStr, expiryDate);
    } catch {
      return null;
    }
  }

  /** Expiry date (UTC midnight) encoded in a Fyers option symbol, or null if unparseable. */
  static parseOptionExpiryDate(optionSymbol: string, underlying: string): Date | null {
      const cleanUnderlying = underlying.toUpperCase().trim().replace('-EQ', '');
      const fyersUnderlying = toFyersUnderlyingSymbol(cleanUnderlying);
      const candidateUnderlyings = cleanUnderlying === fyersUnderlying
        ? [cleanUnderlying]
        : [cleanUnderlying, fyersUnderlying];
      const prefixes = candidateUnderlyings.flatMap(u => [`NSE:${u}`, `BSE:${u}`]);
      const monthMap: Record<string, number> = {
        JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
        JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
      };

      let expiryDate: Date | null = null;

      for (const prefix of prefixes) {
        if (!optionSymbol.startsWith(prefix)) continue;
        const remainder = optionSymbol.substring(prefix.length);

        // Monthly: 26AUG790CE → Aug 2026 (last Tuesday on NSE / last Thursday on BSE, or the
        // previous trading day if that is a holiday). Per NSE Circulars 108/2025 and 111/2025,
        // effective Sep 1, 2025 NSE derivatives expire on Tuesday; BSE (SENSEX, BANKEX, SENSEX50)
        // monthly contracts expire on the last Thursday. Previously the Tuesday rule was applied
        // to BSE too, understating SENSEX monthly DTE by two days.
        const monthlyMatch = remainder.match(/^(\d{2})([A-Z]{3})\d+(?:\.\d+)?(?:CE|PE)$/);
        if (monthlyMatch) {
          const yy = parseInt(monthlyMatch[1], 10) + 2000;
          const mo = monthMap[monthlyMatch[2]];
          if (mo !== undefined) {
            const expiryWeekday = prefix.startsWith('BSE:') ? 4 : 2; // 4 = Thursday, 2 = Tuesday
            const lastDay = new Date(Date.UTC(yy, mo + 1, 0));
            const dayOfWeek = lastDay.getUTCDay();
            const diffToExpiryDay = (dayOfWeek - expiryWeekday + 7) % 7;
            lastDay.setUTCDate(lastDay.getUTCDate() - diffToExpiryDay);

            // If the last Tuesday is an exchange trading holiday, roll back to the previous trading day
            while (!isNseTradingDay(lastDay)) {
              lastDay.setUTCDate(lastDay.getUTCDate() - 1);
            }
            expiryDate = lastDay;
          }
        }

        // Weekly: 2682025000CE → 20 Aug 2026
        const weeklyMatch = remainder.match(/^(\d{2})([1-9OND])(\d{2})\d+(?:\.\d+)?(?:CE|PE)$/);
        if (weeklyMatch) {
          const yy = parseInt(weeklyMatch[1], 10) + 2000;
          const mCode = weeklyMatch[2];
          const dd = parseInt(weeklyMatch[3], 10);
          const moMap: Record<string, number> = {
            '1': 0, '2': 1, '3': 2, '4': 3, '5': 4, '6': 5,
            '7': 6, '8': 7, '9': 8, 'O': 9, 'N': 10, 'D': 11,
          };
          const mo = moMap[mCode];
          if (mo !== undefined) {
            expiryDate = new Date(Date.UTC(yy, mo, dd));
          }
        }
        if (expiryDate) break;
      }

      return expiryDate;
  }

  /** NSE trading days from todayStr (YYYY-MM-DD) to expiry, both inclusive. */
  static countTradingDaysInclusive(todayStr: string, expiryDate: Date): number {
    const [y, m, d] = todayStr.split('-').map(Number);
    const cursor = new Date(Date.UTC(y, m - 1, d));
    let dte = 0;
    while (cursor <= expiryDate) {
      if (isNseTradingDay(cursor)) dte++;
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return dte;
  }

  /** Calendar days from todayStr to the next NSE trading session (Fri → Mon = 3). */
  static calendarDaysToNextSession(todayStr: string): number {
    const [y, m, d] = todayStr.split('-').map(Number);
    const cursor = new Date(Date.UTC(y, m - 1, d));
    for (let i = 1; i <= 10; i++) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      if (isNseTradingDay(cursor)) return i;
    }
    return 1;
  }

  /**
   * Pre-open refresh of the Fyers symbol master (08:40 warm-up). Without it the first option lookup after the
   * Redis entry expired downloads ~91k symbols inline and the 2.5 s breakout budget times out (seen
   * 2026-12-28, SONACOMS). Returns the number of symbols cached (0 when the refresh failed). Never throws.
   */
  static async prewarmLotSizes(): Promise<number> {
    try {
      this.lastLotSizeDownloadCount = 0;
      await this.loadLotSizes(true);
      // Only a real download counts: on failure loadLotSizes still returns the hardcoded fallback map.
      return this.lastLotSizeDownloadCount;
    } catch (err) {
      console.warn('[OptionSuggestion] symbol master prewarm failed:', err);
      return 0;
    }
  }

  /** Symbols parsed by the most recent successful symbol-master download (0 if none yet / failed). */
  private static lastLotSizeDownloadCount = 0;

  private static async loadLotSizes(forceRefresh = false): Promise<Map<string, number>> {
    const cacheKey = 'fyers_lot_sizes_map';
    let cachedUpstreamMap: Map<string, number> | null = null;

    try {
      const cached = forceRefresh ? null : await CacheService.get<Record<string, number>>(cacheKey);
      if (cached && typeof cached === 'object') {
        cachedUpstreamMap = new Map(Object.entries(cached));
      }
    } catch (e) {
      console.warn('[OptionSuggestion] Failed to get lot sizes from cache, fetching...', e);
    }

    let downloadedMap: Map<string, number> | null = null;
    let refreshFailureReason: string | null = null;

    // Refresh Policy Trade-Off:
    // When a valid upstream map is present in Redis (24h TTL), we bypass the 5s network download
    // to preserve CPU/memory on the 1GB VM and protect market-open latency. The map will re-fetch
    // when the 24h Redis TTL expires, or if the cache is empty/flushed.
    if (!cachedUpstreamMap || cachedUpstreamMap.size === 0) {
      try {
        console.log('[OptionSuggestion] Downloading Fyers symbol master for lot sizes...');
        // 5s timeout prevents hanging the first enrichment call if Fyers CDN is slow at market open.
        // Deadline covers the multi-MB body too (the previous 5s timer was cleared as soon as
        // headers arrived, leaving res.text() unbounded). 15s total for headers + body.
        try {
          const res: Response | undefined = await fetchWithDeadline(
            'https://public.fyers.in/sym_details/NSE_FO.csv',
            {},
            15_000
          );
          if (res && res.ok) {
            const text = await res.text();
            const lines = text.split('\n');
            const parsedMap = new Map<string, number>();
            for (const line of lines) {
              const parts = line.split(',');
              if (parts.length > 10) {
                const symbol = parts[9]?.trim();
                const lotSize = parseInt(parts[3]?.trim(), 10);
                if (symbol && !isNaN(lotSize) && lotSize > 0) {
                  parsedMap.set(symbol, lotSize);
                  const match = symbol.match(/(?:NSE|BSE):([A-Z0-9_\-&]+)\d{2}[A-Z]{3}/);
                  if (match) {
                    parsedMap.set(match[1], lotSize);
                  }
                  const futMatch = symbol.match(/(?:NSE|BSE):([A-Z0-9_\-&]+)\d{2}[A-Z]{3}FUT/);
                  if (futMatch) {
                    parsedMap.set(futMatch[1], lotSize);
                  }
                }
              }
            }
            if (parsedMap.size > 0) {
              // Cache ONLY upstream data (unpolluted by hardcoded fallbacks)
              const cacheObj = Object.fromEntries(parsedMap);
              // 30 h, so the daily 08:40 refresh always lands before the entry expires mid-session.
              await CacheService.set(cacheKey, cacheObj, 30 * 3600);
              console.log(`[OptionSuggestion] Cached ${parsedMap.size} symbols lot sizes.`);
              downloadedMap = parsedMap;
              OptionSuggestionService.lastLotSizeDownloadCount = parsedMap.size;
            } else {
              refreshFailureReason = 'empty or unparseable CSV body';
            }
          } else if (res) {
            refreshFailureReason = `HTTP ${res.status}`;
          } else {
            refreshFailureReason = 'aborted before response';
          }
        } catch (innerErr) {
          if (innerErr instanceof Error && (innerErr.name === 'AbortError' || /aborted|deadline/.test(innerErr.message))) {
            refreshFailureReason = 'download timed out after 15s';
          } else {
            refreshFailureReason = `network/parsing error: ${innerErr instanceof Error ? innerErr.message : String(innerErr)}`;
          }
        }
      } catch (err) {
        if (err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'))) {
          refreshFailureReason = 'download timed out';
        } else {
          refreshFailureReason = `download error: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    }

    // Determine effective upstream map: downloaded wins if successful; otherwise preserve warm cache
    let effectiveMap: Map<string, number> | null = null;
    if (downloadedMap && downloadedMap.size > 0) {
      effectiveMap = downloadedMap;
    } else if (cachedUpstreamMap && cachedUpstreamMap.size > 0) {
      effectiveMap = cachedUpstreamMap;
      if (refreshFailureReason) {
        console.warn(`[OptionSuggestion] Lot-size refresh failed (${refreshFailureReason}) — serving warm cached lot sizes.`);
      }
    } else if (refreshFailureReason) {
      console.warn(`[OptionSuggestion] Lot-size refresh failed (${refreshFailureReason}) and no cache available — falling back to hardcoded lot sizes.`);
    }

    // Merge on read: Start with effective upstream map (if available), then fill missing symbols with FALLBACK_LOT_SIZES.
    // Upstream official values take precedence over fallbacks; fallbacks provide resilient coverage for missing or offline symbols.
    const resultMap = new Map<string, number>(effectiveMap ?? []);
    for (const [sym, size] of Object.entries(FALLBACK_LOT_SIZES)) {
      if (!resultMap.has(sym)) {
        resultMap.set(sym, size);
      }
    }

    return resultMap;
  }

  /**
   * Compute PCR (Put-Call Ratio) across ALL strikes in the option chain.
   * PCR = totalPutOI / totalCallOI
   * PCR > OPTION_PCR.BULLISH_MIN → bullish bias building (CE trades favoured)
   * PCR < OPTION_PCR.BEARISH_MAX → bearish bias building (PE trades favoured)
   * between the two → neutral
   */
  private static computePCR(allOptions: OptionChainResult['optionsChain']): number | null {
    const totalPutOI = allOptions
      .filter(o => o.optionType === 'PE')
      .reduce((sum, o) => sum + (o.open_interest || 0), 0);
    const totalCallOI = allOptions
      .filter(o => o.optionType === 'CE')
      .reduce((sum, o) => sum + (o.open_interest || 0), 0);
    return totalCallOI > 0 ? parseFloat((totalPutOI / totalCallOI).toFixed(4)) : null;
  }

  /**
   * Score a single ITM candidate using OI, PCR context, volume, bid-ask spread, and ITM depth.
   * Max 100 points total.
   */
  private static scoreCandidate(
    candidate: ItmCandidate,
    allItmCandidates: ItmCandidate[],
    pcr: number | null,
    type: 'CE' | 'PE',
    preferDeeperItm: boolean = false
  ): ScoredCandidate {
    const opt = candidate.option;

    // 1. OI Level Score (max 30): relative among ITM candidates
    const maxOI = Math.max(...allItmCandidates.map(c => c.option.open_interest || 0));
    const oiScore = maxOI > 0
      ? Math.round(((opt.open_interest || 0) / maxOI) * 30)
      : 0;

    // 2. PCR Context Score (max 20): does chain PCR agree with the trade direction?
    let pcrContextScore: number;
    if (pcr === null) {
      pcrContextScore = 0; // Missing / zero-call-OI PCR provides no bias confirmation
    } else if (type === 'CE' && pcr > OPTION_PCR.BULLISH_MIN) {
      pcrContextScore = 20; // bullish bias confirms CE entry
    } else if (type === 'PE' && pcr < OPTION_PCR.BEARISH_MAX) {
      pcrContextScore = 20; // bearish bias confirms PE entry
    } else if (pcr >= OPTION_PCR.BEARISH_MAX && pcr <= OPTION_PCR.BULLISH_MIN) {
      pcrContextScore = 10; // neutral — partial credit
    } else {
      pcrContextScore = 0; // PCR contradicts direction
    }

    // 3. Volume Score (max 20): relative among ITM candidates
    const maxVolume = Math.max(...allItmCandidates.map(c => c.option.volume || 0));
    const volumeScore = maxVolume > 0
      ? Math.round(((opt.volume || 0) / maxVolume) * 20)
      : 0;

    // 4. Spread Score (max 20): tighter spread = better execution quality.
    // Crossed markets (bid >= ask) are untradeable — treat as infinite spread
    // so they never win the max liquidity score via a negative spreadPct.
    const bid = opt.bid || 0;
    const ask = opt.ask || 0;
    let spreadScore: number;
    if (ask <= 0 || bid >= ask) {
      spreadScore = 0;
    } else {
      const spreadPct = safeRatio(ask - bid, ask, Number.POSITIVE_INFINITY) * 100;
      spreadScore = spreadPct <= 1 ? 20
        : spreadPct <= 2 ? 15
        : spreadPct < 4.01 ? 10
        : spreadPct < 8.01 ? 5
        : 0;
    }

    // 5. ITM Depth Score (max 10):
    //    Default (preferDeeperItm=false): prefer depth 1 (closest-to-spot, most liquid)
    //    Deeper ITM (preferDeeperItm=true): prefer depth 2 (higher intrinsic fraction,
    //    lower theta-to-intrinsic ratio — used for Index BTST CE path only)
    const itmDepthScore = preferDeeperItm
      ? (candidate.itmDepth === 2 ? 10 : candidate.itmDepth === 1 ? 6 : 3)
      : (candidate.itmDepth === 1 ? 10 : candidate.itmDepth === 2 ? 6 : 3);

    const score = oiScore + pcrContextScore + volumeScore + spreadScore + itmDepthScore;

    return {
      ...candidate,
      score,
      scoreBreakdown: { oiScore, pcrContextScore, volumeScore, spreadScore, itmDepthScore },
    };
  }

  public static async buildSuggestion(
    symbol: string,
    ltp: number,
    type: 'CE' | 'PE',
    stockEntry: number,
    stockSl: number,
    stockTarget: number,
    preferDeeperItm: boolean = false,
    signalDate?: string
  ): Promise<OptionSuggestion> {
    const cleanSym = symbol.toUpperCase().trim().replace('-EQ', '');

    if (!Number.isFinite(ltp) || ltp <= 0) {
      return { error: 'INVALID_SPOT' };
    }

    const isProductionLike = process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'development';
    if (isProductionLike) {
      const today = signalDate || getISTDateString();
      try {
        const eventRisk = await EventCalendarService.getEventRisk(cleanSym, today);
        if (eventRisk.severity >= 80) {
          console.warn(`[OptionSuggestion] Suppressing option suggestion for ${cleanSym} due to high event risk: ${eventRisk.reason || 'severity ' + eventRisk.severity}`);
          return { error: 'EVENT_RISK_GATE' };
        }
      } catch (err) {
        console.error(`[OptionSuggestion] Error checking event risk for ${cleanSym}:`, err);
      }
    }

    // 1. Fetch Option Chain
    let chainRes = await OptionChainService.getOptionChain(cleanSym);
    if ('error' in chainRes) {
      return { error: chainRes.error };
    }

    if (!chainRes.optionsChain || chainRes.optionsChain.length === 0) {
      return { error: 'EMPTY_CHAIN' };
    }

    // 2. Fetch Lot Size
    const lotSizes = await this.loadLotSizes();
    let lotSizeKey = cleanSym;
    if (lotSizeKey === 'SENSEX') lotSizeKey = 'BSESENSEX';
    // Downloaded lot sizes use the current NSE symbol (e.g. ICICILIFE, not ICICIPRULI).
    const lotSize = lotSizes.get(toFyersUnderlyingSymbol(cleanSym)) || lotSizes.get(cleanSym) || lotSizes.get(lotSizeKey);
    if (!lotSize) {
      return { error: 'LOT_SIZE_UNAVAILABLE' };
    }

    // 3. Find the nearest valid expiry after today (weekly or monthly — closest date wins)
    let targetExpiryStr = '';
    if (chainRes.expiryData && chainRes.expiryData.length > 0) {
      const todayIst = signalDate || getISTDateString();
      // M-2 fix: new Date("YYYY-MM-DD") parses as UTC midnight, not IST midnight.
      // On the IST side of midnight (00:00–05:30 UTC) this makes "today" appear to
      // be yesterday, causing today's expiry to fail the parsedDate > today check and
      // the next weekly contract to be selected instead.
      // Fix: construct from numeric parts so the Date is in local (server) time.
      const [todayY, todayM, todayD] = todayIst.split('-').map(Number);
      const today = new Date(todayY, todayM - 1, todayD); // local midnight
      // Collect every future expiry, then take the nearest one with enough trading days left for
      // an overnight hold (resolveMinDteOvernight). Previously the nearest expiry was always used,
      // including contracts expiring the next session.
      const futureExpiries: Date[] = [];
      for (const exObj of chainRes.expiryData) {
        const exStr = typeof exObj === 'string' ? exObj : ((exObj as {date?: string, expiryDate?: string, expiry?: string}).date || (exObj as {date?: string, expiryDate?: string, expiry?: string}).expiryDate || (exObj as {date?: string, expiryDate?: string, expiry?: string}).expiry);
        if (!exStr) continue;
        let parsedDate: Date | null = null;
        if (exStr.match(/^\d{4}-\d{2}-\d{2}$/)) parsedDate = new Date(exStr);
        else if (exStr.match(/^\d{2}-\d{2}-\d{4}$/)) {
          const [d, m, y] = exStr.split('-');
          parsedDate = new Date(`${y}-${m}-${d}`);
        } else {
          const d = new Date(exStr);
          if (!isNaN(d.getTime())) {
            parsedDate = d;
          } else {
            console.warn(`[OptionSuggestion] Unknown expiry date format: "${exStr}" — skipping. Update parser if Fyers API format changed.`);
          }
        }
        if (parsedDate && !isNaN(parsedDate.getTime())) {
          parsedDate.setHours(0, 0, 0, 0);
          if (parsedDate.getTime() > today.getTime()) futureExpiries.push(parsedDate);
        }
      }
      futureExpiries.sort((x, y) => x.getTime() - y.getTime());
      const minDte = resolveMinDteOvernight();
      const signalDay = signalDate || todayIst;
      let nearestExpiry: Date | null = null;
      for (const ex of futureExpiries) {
        const exUtc = new Date(Date.UTC(ex.getFullYear(), ex.getMonth(), ex.getDate()));
        if (OptionSuggestionService.countTradingDaysInclusive(signalDay, exUtc) >= minDte) {
          nearestExpiry = ex;
          break;
        }
      }
      if (futureExpiries.length > 0 && !nearestExpiry) {
        console.warn(`[OptionSuggestion] ${cleanSym}: no listed expiry has >= ${minDte} trading days left.`);
        return { error: 'NO_EXPIRY_WITH_MIN_DTE' };
      }
      if (nearestExpiry && nearestExpiry.getTime() !== futureExpiries[0]!.getTime()) {
        console.log(`[OptionSuggestion] ${cleanSym}: skipping expiry ${futureExpiries[0]!.toDateString()} (< ${minDte} trading days) → ${nearestExpiry.toDateString()}`);
      }
      if (nearestExpiry) {
        // Derive isMonthly: nearestExpiry is monthly if it equals the max expiry date in its (year, month) group
        const targetYear = nearestExpiry.getFullYear();
        const targetMonth = nearestExpiry.getMonth();
        let maxTimeInMonth = -1;

        for (const exObj of chainRes.expiryData) {
          const exStr = typeof exObj === 'string' ? exObj : ((exObj as {date?: string, expiryDate?: string, expiry?: string}).date || (exObj as {date?: string, expiryDate?: string, expiry?: string}).expiryDate || (exObj as {date?: string, expiryDate?: string, expiry?: string}).expiry);
          if (!exStr) continue;
          let parsedDate: Date | null = null;
          if (exStr.match(/^\d{4}-\d{2}-\d{2}$/)) parsedDate = new Date(exStr);
          else if (exStr.match(/^\d{2}-\d{2}-\d{4}$/)) {
            const [d, m, y] = exStr.split('-');
            parsedDate = new Date(`${y}-${m}-${d}`);
          } else {
            const d = new Date(exStr);
            if (!isNaN(d.getTime())) parsedDate = d;
          }
          if (parsedDate && !isNaN(parsedDate.getTime())) {
            parsedDate.setHours(0, 0, 0, 0);
            if (parsedDate.getFullYear() === targetYear && parsedDate.getMonth() === targetMonth) {
              if (parsedDate.getTime() > maxTimeInMonth) {
                maxTimeInMonth = parsedDate.getTime();
              }
            }
          }
        }

        const isMonthly = maxTimeInMonth > 0 && nearestExpiry.getTime() === maxTimeInMonth;
        targetExpiryStr = this.getFyersSymbolExpiryToken(nearestExpiry, isMonthly);

        // The default chain holds the nearest expiry only. When a later expiry was chosen, fetch
        // that expiry explicitly (same label format the journal uses: "DEC 2026" / "08 DEC 2026").
        if (targetExpiryStr && !chainRes.optionsChain.some(o => o.symbol.includes(targetExpiryStr))) {
          const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
          const label = isMonthly
            ? `${MONTHS[nearestExpiry.getMonth()]} ${nearestExpiry.getFullYear()}`
            : `${String(nearestExpiry.getDate()).padStart(2, '0')} ${MONTHS[nearestExpiry.getMonth()]} ${nearestExpiry.getFullYear()}`;
          const targetChain = await OptionChainService.getOptionChain(cleanSym, false, label);
          if (!('error' in targetChain) && targetChain.optionsChain && targetChain.optionsChain.length > 0) {
            chainRes = targetChain;
          }
        }
      }
    }

    // 4. Filter valid options for this type
    // Exclude equity row, require target expiry, LTP > 0.50 (exclude penny/dead contracts),
    // and strike price within 15% of stock spot price (exclude illiquid deep ITM/OTM strikes).
    let validOptions = chainRes.optionsChain
      .filter(o =>
        o.optionType === type &&
        o.strikePrice > 0 &&
        o.ltp > 0.50 &&
        safeRatio(Math.abs(o.strikePrice - ltp), ltp, Number.POSITIVE_INFINITY) <= 0.15 &&
        (!targetExpiryStr || o.symbol.includes(targetExpiryStr))
      )
      .sort((a, b) => a.strikePrice - b.strikePrice);

    // Fallback if 15% distance filter returned nothing (e.g. illiquid stock option)
    // Relax distance to 20% and ltp > 0.10, but DO NOT remove it completely!
    if (validOptions.length === 0) {
      validOptions = chainRes.optionsChain
        .filter(o => 
          o.optionType === type && 
          o.strikePrice > 0 && 
          o.ltp > 0.10 &&
          safeRatio(Math.abs(o.strikePrice - ltp), ltp, Number.POSITIVE_INFINITY) <= 0.20 &&
          (!targetExpiryStr || o.symbol.includes(targetExpiryStr))
        )
        .sort((a, b) => a.strikePrice - b.strikePrice);
    }

    if (validOptions.length === 0) {
      return { error: 'EMPTY_CHAIN' };
    }

    // 4. Compute PCR from the full chain (all strikes, both types, excluding equity row)
    const allValidOptions = chainRes.optionsChain.filter(o => o.strikePrice > 0);
    const pcr = this.computePCR(allValidOptions);
    console.log(
      `[OptionSuggestion] ${cleanSym} chain PCR: ${pcr !== null ? pcr : 'N/A'} (${
        pcr !== null
          ? (pcr > OPTION_PCR.BULLISH_MIN ? 'Bullish bias' : pcr < OPTION_PCR.BEARISH_MAX ? 'Bearish bias' : 'Neutral')
          : 'Zero call OI / No bias'
      })`
    );

    // 5. Build ITM candidate pool (up to 3 strikes)
    //    CE ITM = strikes BELOW spot (sorted ascending → highest below spot = last before spot)
    //    PE ITM = strikes ABOVE spot (sorted ascending → lowest above spot = first after spot)
    const itmCandidates: ItmCandidate[] = [];

    if (type === 'CE') {
      // Strikes below LTP, sorted descending (closest first)
      const itmStrikes = validOptions
        .filter(o => o.strikePrice < ltp)
        .sort((a, b) => b.strikePrice - a.strikePrice)
        .slice(0, 3);
      itmStrikes.forEach((opt, idx) => {
        itmCandidates.push({ option: opt, itmDepth: (idx + 1) as 1 | 2 | 3 });
      });
    } else {
      // Strikes above LTP, sorted ascending (closest first)
      const itmStrikes = validOptions
        .filter(o => o.strikePrice > ltp)
        .sort((a, b) => a.strikePrice - b.strikePrice)
        .slice(0, 3);
      itmStrikes.forEach((opt, idx) => {
        itmCandidates.push({ option: opt, itmDepth: (idx + 1) as 1 | 2 | 3 });
      });
    }

    if (itmCandidates.length === 0) {
      return { error: 'EMPTY_CHAIN' };
    }

    // 6. Score all ITM candidates, then drop any with a two-sided quote wider than the spread cap.
    //    A wide spread is paid on entry AND exit; on an overnight hold it can exceed the expected
    //    move. Candidates without a two-sided quote are kept but flagged (cost unknown).
    const maxSpreadPct = resolveMaxSpreadPct();
    const allScored: ScoredCandidate[] = itmCandidates
      .map(c => this.scoreCandidate(c, itmCandidates, pcr, type, preferDeeperItm))
      .sort((a, b) => b.score - a.score);
    const scored = allScored.filter(c => {
      const sp = computeSpreadPct(c.option.bid, c.option.ask);
      return sp === null || sp <= maxSpreadPct;
    });
    if (scored.length === 0) {
      console.warn(`[OptionSuggestion] ${cleanSym} ${type}: every ITM candidate exceeds the ${maxSpreadPct}% spread cap.`);
      return { error: 'ILLIQUID_STRIKE' };
    }

    console.log(`[OptionSuggestion] ${cleanSym} ${type} scored candidates:`, scored.map(c => ({
      strike: c.option.strikePrice, depth: c.itmDepth, score: c.score, breakdown: c.scoreBreakdown
    })));

    // 7. Select highest-scoring candidate — verify it actually has meaningful data
    const selected = scored[0];
    if (!selected) {
      return { error: 'NO_VIABLE_STRIKES' };
    }
    
    // If both scores are zero it usually means Fyers returned no liquidity data at all (e.g. pre-market,
    // exchange holiday, or a non-F&O equity slipping through). A zero-liquidity strike is not tradeable.
    if ((selected.scoreBreakdown.oiScore + selected.scoreBreakdown.volumeScore) === 0) {
      console.warn(`[OptionSuggestion] Rejected candidate ${selected.option.symbol}: OI and Volume scores are both 0. Missing data?`);
      return { error: 'NO_VIABLE_STRIKES' };
    }

    // 8. Estimate SL / Target using depth-calibrated, DTE-aware delta proxy.
    //
    // Rationale for depth-specific deltas:
    //   Depth 1 (closest ITM, near-ATM): actual delta ≈ 0.45–0.55 — more extrinsic, more theta.
    //   Depth 2 (1 strike deeper):       actual delta ≈ 0.60–0.70 — balanced.
    //   Depth 3 (2 strikes deeper):      actual delta ≈ 0.75–0.85 — more intrinsic, lower theta.
    // Using 0.7 for depth-1 overstated sensitivity (understated % risk), causing premature SL triggers.
    const DELTA_BY_DEPTH: Record<number, number> = { 1: 0.52, 2: 0.65, 3: 0.80 };
    const delta = DELTA_BY_DEPTH[selected.itmDepth] ?? 0.65;

    // Theta risk buffer: options with DTE ≤ 4 trading days suffer accelerated time decay.
    // A 0.78% adverse spot move on a 5-DTE option caused -32% option loss (FORTIS, Aug 2026).
    // Tighten the SL by 10% of its distance to protect capital during expiry week.
    const today = signalDate || getISTDateString();
    const dte = OptionSuggestionService.computeDTE(selected.option.symbol, cleanSym, today);
    const thetaBuffer = dte !== null && dte <= 4 ? 0.10 : 0;

    // Measure expected underlying move from current spot LTP rather than morning stockEntry.
    // The option's current LTP already reflects the stock's move up to this point.
    const refSpot = ltp > 0 ? ltp : stockEntry;
    const stockMoveTarget = Math.max(0, type === 'CE' ? stockTarget - refSpot : refSpot - stockTarget);
    const stockMoveSl = Math.max(0, type === 'CE' ? refSpot - stockSl : stockSl - refSpot);

    let optionTarget = parseFloat((selected.option.ltp + stockMoveTarget * delta).toFixed(2));
    // thetaBuffer shrinks the distance between ltp and SL so we exit earlier in expiry week.
    const rawSlDistance = stockMoveSl * delta;
    const adjustedSlDistance = rawSlDistance * (1 - thetaBuffer);
    let optionSl = parseFloat(Math.max(0.05, selected.option.ltp - adjustedSlDistance).toFixed(2));

    // Preferred model: Black-Scholes at the contract's own implied volatility. SL and target are
    // the option's model value when the underlying reaches stockSl / stockTarget at the NEXT
    // session (time to expiry reduced by the overnight gap, Fri → Mon = 3 days), so time decay is
    // priced in instead of a fixed 10% buffer. Falls back to the depth table if IV is unsolvable.
    let pricingModel: 'BS' | 'DEPTH_TABLE' = 'DEPTH_TABLE';
    let iv: number | null = null;
    let usedDelta = delta;
    let overnightDecay: number | undefined;
    const expiryDate = OptionSuggestionService.parseOptionExpiryDate(selected.option.symbol, cleanSym);
    const [ty, tm, td] = today.split('-').map(Number);
    // Expired or same-day contracts never go through the model (no meaningful time value).
    if (expiryDate && expiryDate.getTime() > Date.UTC(ty, tm - 1, td)) {
      const T0 = yearFraction(today, expiryDate);
      const dt = OptionSuggestionService.calendarDaysToNextSession(today) / 365;
      const T1 = Math.max(T0 - dt, 1 / (365 * 24));
      const K = selected.option.strikePrice;
      iv = impliedVol(type, selected.option.ltp, refSpot, K, T0, RISK_FREE_RATE);
      if (iv !== null) {
        const bsTarget = bsPrice(type, type === 'CE' ? Math.max(stockTarget, 0.01) : stockTarget, K, T1, RISK_FREE_RATE, iv);
        const bsSl = bsPrice(type, stockSl, K, T1, RISK_FREE_RATE, iv);
        if (Number.isFinite(bsTarget) && Number.isFinite(bsSl)) {
          pricingModel = 'BS';
          usedDelta = Math.abs(bsDelta(type, refSpot, K, T0, RISK_FREE_RATE, iv));
          overnightDecay = parseFloat((bsPrice(type, refSpot, K, T0, RISK_FREE_RATE, iv) - bsPrice(type, refSpot, K, T1, RISK_FREE_RATE, iv)).toFixed(2));
          optionTarget = parseFloat(bsTarget.toFixed(2));
          optionSl = parseFloat(Math.max(0.05, Math.min(bsSl, selected.option.ltp)).toFixed(2));
          // A target that does not beat overnight decay is not a trade worth suggesting.
          if (optionTarget <= selected.option.ltp) {
            console.warn(
              `[OptionSuggestion] ${cleanSym} ${type}: model target ${optionTarget} <= premium ${selected.option.ltp} after overnight decay — rejected.`
            );
            return { error: 'THETA_EXCEEDS_TARGET' };
          }
        }
      }
    }

    console.log(
      `[OptionSuggestion] ${cleanSym} ${type} depth=${selected.itmDepth} model=${pricingModel} ` +
      `iv=${iv !== null ? iv.toFixed(3) : 'n/a'} delta=${usedDelta.toFixed(3)} ` +
      `dte=${dte ?? 'unknown'} thetaBuffer=${pricingModel === 'BS' ? 'priced' : thetaBuffer} → SL=${optionSl} target=${optionTarget}`
    );

    const contractLot = resolveContractLotSize(lotSizes, selected.option.symbol, [cleanSym, lotSizeKey]);
    const effectiveLotSize = contractLot?.lotSize ?? lotSize;
    const cost = parseFloat((selected.option.ltp * effectiveLotSize).toFixed(2));
    const spreadPct = computeSpreadPct(selected.option.bid, selected.option.ask);

    const expiryStr = this.extractFyersOptionExpiry(
      selected.option.symbol,
      cleanSym,
      selected.option.strikePrice,
      type
    );
    const finalFormattedName = expiryStr 
      ? `${cleanSym} ${expiryStr} ${selected.option.strikePrice} ${type}` 
      : `${cleanSym} ${selected.option.strikePrice} ${type}`;

    return {
      symbol: selected.option.symbol,
      strike: selected.option.strikePrice,
      type,
      ltp: selected.option.ltp,
      itmDepth: selected.itmDepth,
      momentumScore: selected.score,
      scoreBreakdown: selected.scoreBreakdown,
      pcr,
      underlyingLtp: ltp,
      formattedName: finalFormattedName,
      lotSize: effectiveLotSize,
      lotSizeSource: contractLot?.source ?? 'UNDERLYING',
      cost,
      spreadPct: spreadPct === null ? null : Number(spreadPct.toFixed(2)),
      ...(spreadPct === null ? { liquidityWarning: 'NO_TWO_SIDED_QUOTE' as const } : {}),
      oi: selected.option.open_interest ?? 0,
      volume: selected.option.volume ?? 0,
      sl: optionSl,
      target: optionTarget,
      iv: iv !== null ? Number(iv.toFixed(4)) : null,
      delta: Number(usedDelta.toFixed(3)),
      pricingModel,
      ...(overnightDecay !== undefined ? { overnightDecay } : {}),
      dte,
    };
  }

  /**
   * Stock BTST/STBT path — uses original itmDepth=1 preference (preferDeeperItm=false).
   * Do not change this default; stock liquidity favours the closest ITM strike.
   */
  public static async suggestOption(
    symbol: string,
    ltp: number,
    bias: 'BULLISH' | 'BEARISH',
    stockEntry: number,
    stockSl: number,
    stockTarget: number,
    signalDate?: string
  ): Promise<OptionSuggestion> {
    const type = bias === 'BEARISH' ? 'PE' : 'CE';
    return this.buildSuggestion(symbol, ltp, type, stockEntry, stockSl, stockTarget, false, signalDate);
  }

  /**
   * Index BTST path — applies INDEX_BTST_PREFER_DEEPER_ITM flag.
   * When true (default): biases toward itmDepth=2 to reduce theta drag on overnight holds.
   * When false: reverts to original itmDepth=1 preference, identical to suggestOption behaviour.
   */
  public static async suggestOptionForBtst(
    symbol: string,
    ltp: number,
    tag: 'LONG' | 'SHORT',
    stockEntry: number,
    stockSl: number,
    stockTarget: number,
    signalDate?: string
  ): Promise<OptionSuggestion> {
    const type = tag === 'SHORT' ? 'PE' : 'CE';
    return this.buildSuggestion(
      symbol, ltp, type, stockEntry, stockSl, stockTarget,
      OptionSuggestionService.INDEX_BTST_PREFER_DEEPER_ITM,
      signalDate
    );
  }
}
