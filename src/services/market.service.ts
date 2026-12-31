import { env } from '@/config/env';
import { CacheService } from './cache.service';
import { getISTDateString, getISTTime, getRecentNseTradingDays, OPENING_RANGE_COMPLETE_MIN } from '@/lib/market-hours';
import { alignedYahooSeriesLength } from '@/lib/yahoo-quote';
import { toYahooTicker } from './stock-candle.service';
import { FyersAuthService } from './fyers-auth.service';
import {
  buildFyersQuotesUrl,
  chunkSymbols,
  FYERS_QUOTES_MAX_PER_REQUEST,
  parseFyersQuotesResponse,
  isStaleSessionQuote,
  fyersTradeDateFromTt,
  toFyersEquitySymbol,
  toFyersUnderlyingSymbol,
  fromFyersUnderlyingSymbol,
  type FyersQuoteFields,
  type FyersQuotesApiResponse,
} from './fyers-quotes-batch';
import { parseFyers15mVwapAndCandle } from './overnight/fyers-intraday.util';
import { VolumeShadowMonitorService } from './monitor/volume-shadow-monitor.service';
import { fetchWithDeadline } from '@/lib/fetch-with-deadline';
import { acquireFyersRateSlot, requireFyersRateSlot, getFyersDailyUsage, reportFyersRateLimitHit } from '@/lib/fyers-rate-limiter';
import { buildDataProvenance, type DataProvenance } from '@/lib/data-provenance';
import { NSE_SECTOR_MAP, canonicalizeSector } from '@/services/market-tools/nse-sector-map';
import {
  resolveRangeProvenance,
  quoteSessionFields,
  type RangeProvenance,
} from '@/lib/range-provenance';

export interface HistoricalCandle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export const DAILY_CANDLES_CACHE_TTL_SEC = 8 * 3600; // 8 hours (28,800s)
export const YAHOO_DAILY_CANDLES_CACHE_TTL_SEC = 90 * 60; // 90 minutes (5,400s) base TTL for Yahoo fallback
export const YAHOO_DAILY_CANDLES_CACHE_TTL_MAX_JITTER_SEC = 60 * 60; // up to +60m jitter (5,400–9,000s = 90–150m) to spread retries
export const AVG_VOLUME_LOOKBACK_SESSIONS = 20;

export interface DailyVolumeEntry {
  date: string | null;
  volume: number | null | undefined;
}

/**
 * Compute unweighted arithmetic mean of daily volume over the last `lookback`
 * completed trading sessions strictly before `todayStr`.
 * Excludes missing dates (`null`/empty), `todayStr` or later (even after 15:30 IST),
 * and invalid/negative entries; sorts chronologically before taking the latest `lookback`.
 */
/** Minimum completed sessions required for avgVolume; fewer returns 0 (ineligible via avgVolume < 100000 gate). */
export const AVG_VOLUME_MIN_SESSIONS = 10;

export function computeAvgDailyVolume(
  entries: ReadonlyArray<DailyVolumeEntry>,
  todayStr: string,
  lookback: number = AVG_VOLUME_LOOKBACK_SESSIONS
): number {
  const byDate = new Map<string, number>();
  for (const e of entries) {
    if (!e.date || e.date >= todayStr) continue;
    if (typeof e.volume !== 'number' || !Number.isFinite(e.volume) || e.volume < 0) continue;
    byDate.set(e.date, e.volume);
  }
  const completed = Array.from(byDate.entries())
    .map(([date, volume]) => ({ date, volume }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const window = completed.slice(-lookback);
  if (window.length < AVG_VOLUME_MIN_SESSIONS) return 0;
  return window.reduce((sum, e) => sum + e.volume, 0) / window.length;
}

export const SMA200_CHUNK_SIZE = 8;
export const SMA200_CHUNK_DELAY_MS = 120;
export const SMA200_FAILURE_WARN_THRESHOLD = 0.2; // 20% failure rate threshold

export interface DailyHistoryBundle {
  history: HistoricalCandle[];
  sma20Slope: number;
  sma50Slope: number;
  lastCandle: HistoricalCandle;
  previousClose: number;
  avgVolume: number;
  source: 'fyers' | 'yahoo';
  regularMarketPrice?: number | undefined;
}

export interface MarketStockData {
  /** True when ATR fell back to the flat 2%-of-close default (fewer than 2 candles). Set by the overnight scan. */
  isSyntheticAtr?: boolean;
  /** Median opening-range (09:15-09:30) volume of the last sessions; set by ScannerController. */
  orVolumeBaseline?: number | null;
  /** Sessions behind orVolumeBaseline (5-10). */
  orVolumeBaselineSessions?: number;
  symbol: string;
  market: 'NSE' | 'BSE';
  sector: string;
  open: number;
  high: number;
  low: number;
  /** Latest candle close (may be today's in-progress close during market hours). */
  close: number;
  /**
   * Prior completed session close. Use for day-over-day % change / F&O build-up.
   * Falls back to `close` when only one session of history exists.
   */
  previousClose?: number;
  volume: number;
  avgVolume: number;
  marketCap: number; // INR Crores
  ltp: number;
  history?: HistoricalCandle[];
  vwap?: number;
  candle15m?: { open: number; high: number; low: number; close: number; volume: number } | null;
  openingCandle15m?: { open: number; high: number; low: number; close: number; volume?: number } | null;
  sma20Slope?: number;
  sma50Slope?: number;
  sma200?: number;
  sessionAggregated?: boolean;
  rangeProvenance?: RangeProvenance | undefined;
  /** Which provider served the live quote vs the daily history (see src/lib/data-provenance.ts). */
  dataProvenance?: DataProvenance | undefined;
}

export interface LiveStatus {
  mode: 'live' | 'mock' | 'paper';
  source: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// COMPLETE NSE F&O STOCK UNIVERSE (~202 stocks; base June 2025, symbol fixes Jul 2026)
// Updated quarterly by SEBI. isFnO = eligible for Futures & Options trading.
// ─────────────────────────────────────────────────────────────────────────────
const STOCK_UNIVERSE: {
  symbol: string;
  name: string;
  sector: string;
  marketCap: number; // INR Crores
  isNifty50: boolean;
  isNifty200: boolean;
  isFnO: boolean;
}[] = [
  // ── Existing Stocks ──
  { symbol: 'HDFCBANK    ', name: 'HDFC Bank                          ', sector: 'Financial Services       ', marketCap: 920000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'ICICIBANK   ', name: 'ICICI Bank                         ', sector: 'Financial Services       ', marketCap: 670000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'KOTAKBANK   ', name: 'Kotak Mahindra Bank                ', sector: 'Financial Services       ', marketCap: 350000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'AXISBANK    ', name: 'Axis Bank                          ', sector: 'Financial Services       ', marketCap: 310000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'SBIN        ', name: 'State Bank of India                ', sector: 'Financial Services       ', marketCap: 510000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'BAJFINANCE  ', name: 'Bajaj Finance                      ', sector: 'Financial Services       ', marketCap: 410000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'BAJAJFINSV  ', name: 'Bajaj Finserv                      ', sector: 'Financial Services       ', marketCap: 240000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'LICI        ', name: 'Life Insurance Corp                ', sector: 'Financial Services       ', marketCap: 580000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'SBILIFE     ', name: 'SBI Life Insurance                 ', sector: 'Financial Services       ', marketCap: 140000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'HDFCLIFE    ', name: 'HDFC Life Insurance                ', sector: 'Financial Services       ', marketCap: 130000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'ICICIGI     ', name: 'ICICI General Insurance            ', sector: 'Financial Services       ', marketCap: 85000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'BANDHANBNK  ', name: 'Bandhan Bank                       ', sector: 'Financial Services       ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'FEDERALBNK  ', name: 'Federal Bank                       ', sector: 'Financial Services       ', marketCap: 42000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'INDUSINDBK  ', name: 'IndusInd Bank                      ', sector: 'Financial Services       ', marketCap: 68000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'PNB         ', name: 'Punjab National Bank               ', sector: 'Financial Services       ', marketCap: 95000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'BANKBARODA  ', name: 'Bank of Baroda                     ', sector: 'Financial Services       ', marketCap: 96000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'CANBK       ', name: 'Canara Bank                        ', sector: 'Financial Services       ', marketCap: 72000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'IDFCFIRSTB  ', name: 'IDFC First Bank                    ', sector: 'Financial Services       ', marketCap: 35000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'MUTHOOTFIN  ', name: 'Muthoot Finance                    ', sector: 'Financial Services       ', marketCap: 75000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'CHOLAFIN    ', name: 'Cholamandalam Finance              ', sector: 'Financial Services       ', marketCap: 98000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'LICHSGFIN   ', name: 'LIC Housing Finance                ', sector: 'Financial Services       ', marketCap: 28000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'MANAPPURAM  ', name: 'Manappuram Finance                 ', sector: 'Financial Services       ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'RECLTD      ', name: 'REC Limited                        ', sector: 'Financial Services       ', marketCap: 115000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'PFC         ', name: 'Power Finance Corporation          ', sector: 'Financial Services       ', marketCap: 130000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'M&MFIN      ', name: 'M&M Financial Services             ', sector: 'Financial Services       ', marketCap: 22000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'SHRIRAMFIN  ', name: 'Shriram Finance                    ', sector: 'Financial Services       ', marketCap: 62000 , isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'TCS         ', name: 'Tata Consultancy Services          ', sector: 'IT                       ', marketCap: 1250000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'INFY        ', name: 'Infosys                            ', sector: 'IT                       ', marketCap: 620000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'WIPRO       ', name: 'Wipro Limited                      ', sector: 'IT                       ', marketCap: 230000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'HCLTECH     ', name: 'HCL Technologies                   ', sector: 'IT                       ', marketCap: 340000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'TECHM       ', name: 'Tech Mahindra                      ', sector: 'IT                       ', marketCap: 110000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'LTM         ', name: 'LTM Limited                        ', sector: 'IT                       ', marketCap: 140000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'PERSISTENT  ', name: 'Persistent Systems                 ', sector: 'IT                       ', marketCap: 72000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'MPHASIS     ', name: 'Mphasis                            ', sector: 'IT                       ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'COFORGE     ', name: 'Coforge                            ', sector: 'IT                       ', marketCap: 28000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'NAUKRI      ', name: 'Info Edge (Naukri)                 ', sector: 'IT                       ', marketCap: 62000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'OFSS        ', name: 'Oracle Financial Services          ', sector: 'IT                       ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'RELIANCE    ', name: 'Reliance Industries                ', sector: 'Energy                   ', marketCap: 1680000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'ONGC        ', name: 'Oil & Natural Gas Corp             ', sector: 'Energy                   ', marketCap: 260000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'BPCL        ', name: 'Bharat Petroleum                   ', sector: 'Energy                   ', marketCap: 95000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'IOC         ', name: 'Indian Oil Corporation             ', sector: 'Energy                   ', marketCap: 190000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'HINDPETRO   ', name: 'Hindustan Petroleum                ', sector: 'Energy                   ', marketCap: 70000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'GAIL        ', name: 'GAIL India                         ', sector: 'Energy                   ', marketCap: 130000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'OIL         ', name: 'Oil India                          ', sector: 'Energy                   ', marketCap: 65000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'MGL         ', name: 'Mahanagar Gas                      ', sector: 'Energy                   ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'IGL         ', name: 'Indraprastha Gas                   ', sector: 'Energy                   ', marketCap: 27000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'PETRONET    ', name: 'Petronet LNG                       ', sector: 'Energy                   ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ATGL        ', name: 'Adani Total Gas                    ', sector: 'Energy                   ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'SUNPHARMA   ', name: 'Sun Pharmaceutical                 ', sector: 'Healthcare               ', marketCap: 250000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'DRREDDY     ', name: 'Dr. Reddy\                         ', sector: 'Healthcare               ', marketCap: 95000 , isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'CIPLA       ', name: 'Cipla                              ', sector: 'Healthcare               ', marketCap: 90000 , isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'DIVISLAB    ', name: 'Divi                               ', sector: 'Healthcare               ', marketCap: 75000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'BIOCON      ', name: 'Biocon                             ', sector: 'Healthcare               ', marketCap: 32000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'AUROPHARMA  ', name: 'Aurobindo Pharma                   ', sector: 'Healthcare               ', marketCap: 45000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'LUPIN       ', name: 'Lupin                              ', sector: 'Healthcare               ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ALKEM       ', name: 'Alkem Laboratories                 ', sector: 'Healthcare               ', marketCap: 28000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'TORNTPHARM  ', name: 'Torrent Pharmaceuticals            ', sector: 'Healthcare               ', marketCap: 52000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'APOLLOHOSP  ', name: 'Apollo Hospitals                   ', sector: 'Healthcare               ', marketCap: 95000 , isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'MAXHEALTH   ', name: 'Max Healthcare                     ', sector: 'Healthcare               ', marketCap: 72000 , isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'FORTIS      ', name: 'Fortis Healthcare                  ', sector: 'Healthcare               ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'GRANULES    ', name: 'Granules India                     ', sector: 'Healthcare               ', marketCap: 8500  , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'IPCALAB     ', name: 'IPCA Laboratories                  ', sector: 'Healthcare               ', marketCap: 22000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'TATASTEEL   ', name: 'Tata Steel                         ', sector: 'Metals                   ', marketCap: 150000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'JSWSTEEL    ', name: 'JSW Steel                          ', sector: 'Metals                   ', marketCap: 175000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'HINDALCO    ', name: 'Hindalco Industries                ', sector: 'Metals                   ', marketCap: 115000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'VEDL        ', name: 'Vedanta                            ', sector: 'Metals                   ', marketCap: 145000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'NMDC        ', name: 'NMDC                               ', sector: 'Metals                   ', marketCap: 62000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'SAIL        ', name: 'Steel Authority of India           ', sector: 'Metals                   ', marketCap: 48000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'JINDALSTEL  ', name: 'Jindal Steel & Power               ', sector: 'Metals                   ', marketCap: 65000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'NATIONALUM  ', name: 'National Aluminium Co.             ', sector: 'Metals                   ', marketCap: 35000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'HINDCOPPER  ', name: 'Hindustan Copper                   ', sector: 'Metals                   ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'RATNAMANI   ', name: 'Ratnamani Metals & Tubes           ', sector: 'Metals                   ', marketCap: 9500  , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'APLAPOLLO   ', name: 'APL Apollo Tubes                   ', sector: 'Metals                   ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'M&M         ', name: 'Mahindra & Mahindra                ', sector: 'Automotive               ', marketCap: 190000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'MARUTI      ', name: 'Maruti Suzuki India                ', sector: 'Automotive               ', marketCap: 280000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'BAJAJ-AUTO  ', name: 'Bajaj Auto                         ', sector: 'Automotive               ', marketCap: 195000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'EICHERMOT   ', name: 'Eicher Motors                      ', sector: 'Automotive               ', marketCap: 115000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'HEROMOTOCO  ', name: 'Hero MotoCorp                      ', sector: 'Automotive               ', marketCap: 85000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'TVSMOTOR    ', name: 'TVS Motor Company                  ', sector: 'Automotive               ', marketCap: 82000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ASHOKLEY    ', name: 'Ashok Leyland                      ', sector: 'Automotive               ', marketCap: 52000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ESCORTS     ', name: 'Escorts Kubota                     ', sector: 'Automotive               ', marketCap: 22000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'MRF         ', name: 'MRF                                ', sector: 'Automotive               ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'APOLLOTYRE  ', name: 'Apollo Tyres                       ', sector: 'Automotive               ', marketCap: 28000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'CEATLTD     ', name: 'CEAT                               ', sector: 'Automotive               ', marketCap: 12000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'BALKRISIND  ', name: 'Balkrishna Industries              ', sector: 'Automotive               ', marketCap: 30000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'MOTHERSON   ', name: 'Samvardhana Motherson              ', sector: 'Automotive               ', marketCap: 85000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'BHARATFORG  ', name: 'Bharat Forge                       ', sector: 'Automotive               ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'HINDUNILVR  ', name: 'Hindustan Unilever                 ', sector: 'Consumer Goods           ', marketCap: 590000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'ITC         ', name: 'ITC Limited                        ', sector: 'Consumer Goods           ', marketCap: 480000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'BRITANNIA   ', name: 'Britannia Industries               ', sector: 'Consumer Goods           ', marketCap: 95000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'NESTLEIND   ', name: 'Nestle India                       ', sector: 'Consumer Goods           ', marketCap: 225000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'GODREJCP    ', name: 'Godrej Consumer Products           ', sector: 'Consumer Goods           ', marketCap: 110000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'DABUR       ', name: 'Dabur India                        ', sector: 'Consumer Goods           ', marketCap: 88000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'EMAMILTD    ', name: 'Emami                              ', sector: 'Consumer Goods           ', marketCap: 30000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'MARICO      ', name: 'Marico                             ', sector: 'Consumer Goods           ', marketCap: 65000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'COLPAL      ', name: 'Colgate Palmolive                  ', sector: 'Consumer Goods           ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'TITAN       ', name: 'Titan Company                      ', sector: 'Consumer Goods           ', marketCap: 270000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'TATACONSUM  ', name: 'Tata Consumer Products             ', sector: 'Consumer Goods           ', marketCap: 90000 , isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'VBL         ', name: 'Varun Beverages                    ', sector: 'Consumer Goods           ', marketCap: 115000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'UBL         ', name: 'United Breweries                   ', sector: 'Consumer Goods           ', marketCap: 32000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'UNITDSPR    ', name: 'United Spirits                     ', sector: 'Consumer Goods           ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'RADICO      ', name: 'Radico Khaitan                     ', sector: 'Consumer Goods           ', marketCap: 14000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'LT          ', name: 'Larsen & Toubro                    ', sector: 'Construction             ', marketCap: 390000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'ULTRACEMCO  ', name: 'UltraTech Cement                   ', sector: 'Construction             ', marketCap: 290000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'AMBUJACEM   ', name: 'Ambuja Cements                     ', sector: 'Construction             ', marketCap: 165000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ACC         ', name: 'ACC                                ', sector: 'Construction             ', marketCap: 52000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'SHREECEM    ', name: 'Shree Cement                       ', sector: 'Construction             ', marketCap: 90000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'GRASIM      ', name: 'Grasim Industries                  ', sector: 'Construction             ', marketCap: 150000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'DLF         ', name: 'DLF                                ', sector: 'Construction             ', marketCap: 195000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'OBEROIRLTY  ', name: 'Oberoi Realty                      ', sector: 'Construction             ', marketCap: 52000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'PRESTIGE    ', name: 'Prestige Estates                   ', sector: 'Construction             ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'PHOENIXLTD  ', name: 'Phoenix Mills                      ', sector: 'Construction             ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'GODREJPROP  ', name: 'Godrej Properties                  ', sector: 'Construction             ', marketCap: 72000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'LODHA       ', name: 'Macrotech Developers (Lodha)       ', sector: 'Construction             ', marketCap: 95000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'NCC         ', name: 'NCC                                ', sector: 'Construction             ', marketCap: 16000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'KNRCON      ', name: 'KNR Constructions                  ', sector: 'Construction             ', marketCap: 9000  , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'NTPC        ', name: 'NTPC Limited                       ', sector: 'Power                    ', marketCap: 220000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'POWERGRID   ', name: 'Power Grid Corporation             ', sector: 'Power                    ', marketCap: 210000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'TATAPOWER   ', name: 'Tata Power Company                 ', sector: 'Power                    ', marketCap: 115000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ADANIGREEN  ', name: 'Adani Green Energy                 ', sector: 'Power                    ', marketCap: 190000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'CESC        ', name: 'CESC                               ', sector: 'Power                    ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'TORNTPOWER  ', name: 'Torrent Power                      ', sector: 'Power                    ', marketCap: 42000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'NHPC        ', name: 'NHPC                               ', sector: 'Power                    ', marketCap: 65000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'JSWENERGY   ', name: 'JSW Energy                         ', sector: 'Power                    ', marketCap: 78000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'BHARTIARTL  ', name: 'Bharti Airtel                      ', sector: 'Telecom                  ', marketCap: 450000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'IDEA        ', name: 'Vodafone Idea                      ', sector: 'Telecom                  ', marketCap: 38000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'SIEMENS     ', name: 'Siemens                            ', sector: 'Capital Goods            ', marketCap: 145000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ABB         ', name: 'ABB India                          ', sector: 'Capital Goods            ', marketCap: 95000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'BHEL        ', name: 'BHEL                               ', sector: 'Capital Goods            ', marketCap: 72000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'HAVELLS     ', name: 'Havells India                      ', sector: 'Capital Goods            ', marketCap: 88000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'POLYCAB     ', name: 'Polycab India                      ', sector: 'Capital Goods            ', marketCap: 52000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'KEI         ', name: 'KEI Industries                     ', sector: 'Capital Goods            ', marketCap: 24000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'VOLTAS      ', name: 'Voltas                             ', sector: 'Capital Goods            ', marketCap: 28000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'BLUESTARCO  ', name: 'Blue Star                          ', sector: 'Capital Goods            ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'CUMMINSIND  ', name: 'Cummins India                      ', sector: 'Capital Goods            ', marketCap: 35000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'SCHAEFFLER  ', name: 'Schaeffler India                   ', sector: 'Capital Goods            ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'THERMAX     ', name: 'Thermax                            ', sector: 'Capital Goods            ', marketCap: 28000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'CGPOWER     ', name: 'CG Power & Industrial              ', sector: 'Capital Goods            ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'PIDILITIND  ', name: 'Pidilite Industries                ', sector: 'Materials                ', marketCap: 110000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ASIANPAINT  ', name: 'Asian Paints                       ', sector: 'Materials                ', marketCap: 190000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'BERGEPAINT  ', name: 'Berger Paints                      ', sector: 'Materials                ', marketCap: 58000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'AARTIIND    ', name: 'Aarti Industries                   ', sector: 'Materials                ', marketCap: 16000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'DEEPAKNTR   ', name: 'Deepak Nitrite                     ', sector: 'Materials                ', marketCap: 20000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'NAVINFLUOR  ', name: 'Navin Fluorine                     ', sector: 'Materials                ', marketCap: 14000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'SRF         ', name: 'SRF                                ', sector: 'Materials                ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'COROMANDEL  ', name: 'Coromandel International           ', sector: 'Materials                ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'UPL         ', name: 'UPL                                ', sector: 'Materials                ', marketCap: 32000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ADANIPORTS  ', name: 'Adani Ports & SEZ                  ', sector: 'Services                 ', marketCap: 160000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'ADANIENT    ', name: 'Adani Enterprises                  ', sector: 'Services                 ', marketCap: 280000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'COALINDIA   ', name: 'Coal India                         ', sector: 'Energy                   ', marketCap: 180000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'DMART       ', name: 'Avenue Supermarts (D-Mart)         ', sector: 'Consumer Goods           ', marketCap: 250000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'TRENT       ', name: 'Trent                              ', sector: 'Consumer Goods           ', marketCap: 110000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'ABFRL       ', name: 'Aditya Birla Fashion               ', sector: 'Consumer Goods           ', marketCap: 22000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'PAGEIND     ', name: 'Page Industries                    ', sector: 'Consumer Goods           ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'IRCTC       ', name: 'IRCTC                              ', sector: 'Services                 ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'CONCOR      ', name: 'Container Corp of India            ', sector: 'Services                 ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'INDIGO      ', name: 'IndiGo (InterGlobe Aviation)       ', sector: 'Services                 ', marketCap: 115000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'IRFC        ', name: 'Indian Railway Finance Corp        ', sector: 'Services                 ', marketCap: 165000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'RVNL        ', name: 'Rail Vikas Nigam                   ', sector: 'Services                 ', marketCap: 75000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'DELHIVERY   ', name: 'Delhivery                          ', sector: 'Services                 ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'NYKAA       ', name: 'FSN E-Commerce (Nykaa)             ', sector: 'Services                 ', marketCap: 28000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'PAYTM       ', name: 'One97 Communications (Paytm)       ', sector: 'Services                 ', marketCap: 32000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'POLICYBZR   ', name: 'PB Fintech (Policybazaar)          ', sector: 'Financial Services       ', marketCap: 38000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'HAL         ', name: 'Hindustan Aeronautics              ', sector: 'Capital Goods            ', marketCap: 225000, isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'BEL         ', name: 'Bharat Electronics                 ', sector: 'Capital Goods            ', marketCap: 195000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'COCHINSHIP  ', name: 'Cochin Shipyard                    ', sector: 'Capital Goods            ', marketCap: 28000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'MAZDOCK     ', name: 'Mazagon Dock Shipbuilders          ', sector: 'Capital Goods            ', marketCap: 58000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'HUDCO       ', name: 'Housing & Urban Development        ', sector: 'Financial Services       ', marketCap: 42000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'ABCAPITAL   ', name: 'Aditya Birla Capital               ', sector: 'Financial Services       ', marketCap: 45000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ANGELONE    ', name: 'Angel One                          ', sector: 'Financial Services       ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'BAJAJHFL    ', name: 'Bajaj Housing Finance              ', sector: 'Financial Services       ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'DIXON       ', name: 'Dixon Technologies                 ', sector: 'Capital Goods            ', marketCap: 42000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'FACT        ', name: 'FACT                               ', sector: 'Materials                ', marketCap: 12000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'GMRAIRPORT  ', name: 'GMR Airports                       ', sector: 'Services                 ', marketCap: 55000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'JSWINFRA    ', name: 'JSW Infrastructure                 ', sector: 'Services                 ', marketCap: 45000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'KAYNES      ', name: 'Kaynes Technology                  ', sector: 'Capital Goods            ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'LALPATHLAB  ', name: 'Dr Lal PathLabs                    ', sector: 'Healthcare               ', marketCap: 22000 , isNifty50: false, isNifty200: true , isFnO: false },
  { symbol: 'LAURUSLABS  ', name: 'Laurus Labs                        ', sector: 'Healthcare               ', marketCap: 18000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'TIINDIA     ', name: 'Tube Investments                   ', sector: 'Capital Goods            ', marketCap: 32000 , isNifty50: false, isNifty200: true , isFnO: true  },
  // ── F&O Additions from Excel ──
  { symbol: 'ADANIPOWER  ', name: 'ADANIPOWER                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'ASTRAL      ', name: 'ASTRAL                             ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'AUBANK      ', name: 'AUBANK                             ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'BALRAMCHIN  ', name: 'BALRAMCHIN                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'BATAINDIA   ', name: 'Bata India                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'BOSCHLTD    ', name: 'BOSCHLTD                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'BSE         ', name: 'BSE                                ', sector: 'Other                    ', marketCap: 20000 , isNifty50: true , isNifty200: false, isFnO: true  },
  { symbol: 'BSOFT       ', name: 'BSOFT                              ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'CDSL        ', name: 'CDSL                               ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'CHAMBLFERT  ', name: 'CHAMBLFERT                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'CONCORDBIO  ', name: 'CONCORDBIO                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'CROMPTON    ', name: 'CROMPTON                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'CYIENT      ', name: 'CYIENT                             ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'DALBHARAT   ', name: 'DALBHARAT                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'ENDURANCE   ', name: 'ENDURANCE                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'ETERNAL     ', name: 'Eternal (Zomato)                   ', sector: 'Services                 ', marketCap: 190000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'EXIDEIND    ', name: 'EXIDEIND                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'FSL         ', name: 'FSL                                ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'GLENMARK    ', name: 'GLENMARK                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'GUJGASLTD   ', name: 'GUJGASLTD                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'HDFCAMC     ', name: 'HDFCAMC                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'HFCL        ', name: 'HFCL                               ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'HINDZINC    ', name: 'HINDZINC                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'ICICIPRULI  ', name: 'ICICIPRULI                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'IEX         ', name: 'IEX                                ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'INDHOTEL    ', name: 'INDHOTEL                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'INDIAMART   ', name: 'INDIAMART                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'INDIANB     ', name: 'INDIANB                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'INDUSTOWER  ', name: 'INDUSTOWER                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'IRB         ', name: 'IRB                                ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'JIOFIN      ', name: 'JIOFIN                             ', sector: 'Other                    ', marketCap: 20000 , isNifty50: true , isNifty200: false, isFnO: true  },
  { symbol: 'JKCEMENT    ', name: 'JKCEMENT                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'JUBLFOOD    ', name: 'JUBLFOOD                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'KALYANKJIL  ', name: 'KALYANKJIL                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'KPITTECH    ', name: 'KPITTECH                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'LTFOODS     ', name: 'LTFOODS                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'MANKIND     ', name: 'MANKIND                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'MCX         ', name: 'MCX                                ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'NBCC        ', name: 'NBCC                               ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'NLCINDIA    ', name: 'NLCINDIA                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'PATANJALI   ', name: 'PATANJALI                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'PIRAMALFIN  ', name: 'Piramal Finance                    ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'PIIND       ', name: 'PIIND                              ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'PVRINOX     ', name: 'PVRINOX                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'RAINBOW     ', name: 'RAINBOW                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'RAMCOCEM    ', name: 'RAMCOCEM                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'RBLBANK     ', name: 'RBLBANK                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'RHIM        ', name: 'RHIM                               ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'RPOWER      ', name: 'RPOWER                             ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'SBFC        ', name: 'SBFC                               ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'SBICARD     ', name: 'SBICARD                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'SKFINDIA    ', name: 'SKFINDIA                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'SOBHA       ', name: 'SOBHA                              ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'SOLARINDS   ', name: 'SOLARINDS                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'SONACOMS    ', name: 'SONACOMS                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'STAR        ', name: 'STAR                               ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'SUPREMEIND  ', name: 'SUPREMEIND                         ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'SUZLON      ', name: 'SUZLON                             ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'SYNGENE     ', name: 'SYNGENE                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'TATACHEM    ', name: 'TATACHEM                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'TATACOMM    ', name: 'TATACOMM                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'TATAELXSI   ', name: 'TATAELXSI                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'TATATECH    ', name: 'TATATECH                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'UCOBANK     ', name: 'UCOBANK                            ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'UNIONBANK   ', name: 'UNIONBANK                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'UNOMINDA    ', name: 'UNOMINDA                           ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'VARROC      ', name: 'VARROC                             ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'VMM         ', name: 'VMM                                ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'YESBANK     ', name: 'Yes Bank                           ', sector: 'Financial Services       ', marketCap: 60000 , isNifty50: false, isNifty200: true , isFnO: true  },
  { symbol: 'ZENSARTECH  ', name: 'Zensar Technologies                ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: false },
  { symbol: 'ZYDUSLIFE   ', name: 'ZYDUSLIFE                          ', sector: 'Other                    ', marketCap: 20000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: '360ONE      ', name: '360ONE                             ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'ADANIENSOL  ', name: 'ADANIENSOL                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'AMBER       ', name: 'AMBER                              ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'BAJAJHLDNG  ', name: 'BAJAJHLDNG                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'BANKINDIA   ', name: 'BANKINDIA                          ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'BDL         ', name: 'BDL                                ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'CAMS        ', name: 'CAMS                               ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'FORCEMOT    ', name: 'FORCEMOT                           ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'GODFRYPHLP  ', name: 'GODFRYPHLP                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'GVT&D       ', name: 'GVT&D                              ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'HYUNDAI     ', name: 'HYUNDAI                            ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'INOXWIND    ', name: 'INOXWIND                           ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'IREDA       ', name: 'IREDA                              ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'KFINTECH    ', name: 'KFINTECH                           ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'LTF         ', name: 'LTF                                ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'MFSL        ', name: 'MFSL                               ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'MOTILALOFS  ', name: 'MOTILALOFS                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'NAM-INDIA   ', name: 'NAM-INDIA                          ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'NUVAMA      ', name: 'NUVAMA                             ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'PGEL        ', name: 'PGEL                               ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'PNBHOUSING  ', name: 'PNBHOUSING                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'POWERINDIA  ', name: 'POWERINDIA                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'PREMIERENE  ', name: 'PREMIERENE                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'SAMMAANCAP  ', name: 'SAMMAANCAP                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'SWIGGY      ', name: 'SWIGGY                             ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
  { symbol: 'TMPV        ', name: 'Tata Motors Passenger Vehicles     ', sector: 'Automotive               ', marketCap: 280000, isNifty50: true , isNifty200: true , isFnO: true  },
  { symbol: 'WAAREEENER  ', name: 'WAAREEENER                         ', sector: 'Other                    ', marketCap: 30000 , isNifty50: false, isNifty200: false, isFnO: true  },
];

/**
 * 63 of the 212 F&O stocks in STOCK_UNIVERSE carry sector 'Other' (e.g. ICICIPRULI, AUBANK, GLENMARK), so the
 * sector heatmap, sector regime and alerts show them as "Other". Resolve those from the NSE sector map
 * (canonical platform names); keep every explicit sector as it is.
 */
function resolveSector(symbol: string, staticSector: string): string {
  const current = staticSector.trim();
  if (current && current !== 'Other') return staticSector;
  const mapped = NSE_SECTOR_MAP[symbol.trim().toUpperCase()];
  return mapped ? canonicalizeSector(mapped) : staticSector;
}

function withResolvedSector<T extends { symbol: string; sector: string }>(s: T): T {
  const sector = resolveSector(s.symbol, s.sector);
  return sector === s.sector ? s : { ...s, sector };
}

/** A symbol that fails this many warm-up fetches in a day is given up (others still retry). */
const WARMUP_MAX_ATTEMPTS = 3;

/** Status-probe cache lifetimes (see probeFyersDataApi). */
const FYERS_PROBE_CACHE_OK_MS = 5 * 60_000;
const FYERS_PROBE_CACHE_FAIL_MS = 60_000;

export class MarketService {
  private static providerErrorLastLoggedAtMs = new Map<string, number>();
  /** Account-level Data API permission block (403). Global — not per-symbol. */
  private static fyersPermissionBlockedUntilMs = 0;
  /** Account-level rate-limit block (HTTP 429). Global — skip Fyers until cooldown. */
  private static fyersRateLimitedUntilMs = 0;
  /** Isolated 15m enrichment backoff (HTTP 429). Skips 15m calls only; never sets global cooldown. */
  private static fyers15mBackoffUntilMs = 0;
  /** In-process fallback cache for 09:15–09:30 opening candles (keyed by symbol + date). */
  private static fyersOpeningCandleCache = new Map<string, MarketStockData['openingCandle15m']>();
  /** Per-scan in-memory counters for [ScanSummary] observability. */
  private static scanMetrics = { fyersCalls: 0, fyers429s: 0, fyersServed: 0, yahooFallback: 0, fyers15mSkipped: 0, startedAtMs: 0 };
  /** Tracks symbols already given an optional 15m fetch in the current rotation cycle. */
  private static fyers15mRotationServed = new Set<string>();
  private static fyers15mRotationDate = '';
  private static fyers15mGrantedThisScan = 0;
  private static fyers15mUnservedRefusedThisScan = 0;

  static resetScanMetrics(): void {
    const today = getISTDateString();
    const cycleComplete = this.fyers15mGrantedThisScan === 0 && this.fyers15mUnservedRefusedThisScan === 0;
    if (this.fyers15mRotationDate !== today || cycleComplete) {
      this.fyers15mRotationServed.clear();
      this.fyers15mRotationDate = today;
    }
    this.fyers15mGrantedThisScan = 0;
    this.fyers15mUnservedRefusedThisScan = 0;
    this.scanMetrics = { fyersCalls: 0, fyers429s: 0, fyersServed: 0, yahooFallback: 0, fyers15mSkipped: 0, startedAtMs: Date.now() };
  }

  static getScanSummary(): { fyers_calls: number; fyers_429s: number; fyers_served: number; yahoo_fallback: number; fyers_15m_skipped: number; scan_duration_ms: number } {
    return {
      fyers_calls: this.scanMetrics.fyersCalls,
      fyers_429s: this.scanMetrics.fyers429s,
      fyers_served: this.scanMetrics.fyersServed,
      yahoo_fallback: this.scanMetrics.yahooFallback,
      fyers_15m_skipped: this.scanMetrics.fyers15mSkipped,
      scan_duration_ms: this.scanMetrics.startedAtMs > 0 ? Date.now() - this.scanMetrics.startedAtMs : 0,
    };
  }

  static formatScanSummaryLine(): string {
    const s = this.getScanSummary();
    return `[ScanSummary] fyers_calls=${s.fyers_calls} fyers_429s=${s.fyers_429s} fyers_served=${s.fyers_served} yahoo_fallback=${s.yahoo_fallback} fyers_15m_skipped=${s.fyers_15m_skipped} scan_duration_ms=${s.scan_duration_ms} ${this.formatFyersDayUsage()}`;
  }

  /** `fyers_day=used/budget refused=n` for today's IST day (see fyers-rate-limiter daily budget). */
  static formatFyersDayUsage(): string {
    const u = getFyersDailyUsage();
    return `fyers_day=${u.used}/${u.budget} fyers_day_refused=${u.refused}`;
  }

  static recordScanProvider(provider: 'FYERS' | 'YAHOO'): void {
    if (provider === 'FYERS') this.scanMetrics.fyersServed++;
    else this.scanMetrics.yahooFallback++;
  }
  /**
   * Short-lived in-process quote seed from prefetchFyersQuotes.
   * Avoids N per-symbol quotes HTTP during scanner/overnight (Redis stays for full stock_data).
   */
  private static fyersQuoteCache = new Map<string, { quote: FyersQuoteFields; expiresAt: number }>();

  /** Clears the Fyers Data API permission cooldown (e.g. after re-login or successful probe). */
  static clearFyersPermissionBlock(): void {
    this.fyersProbeCache = null;
    this.fyersPermissionBlockedUntilMs = 0;
  }

  /** Clears the Fyers rate limit cooldown (tests / manual reset). */
  static clearFyersRateLimitCooldown(): void {
    this.fyersRateLimitedUntilMs = 0;
    this.fyers15mBackoffUntilMs = 0;
  }

  /** Drop in-process quote seeds (cron memory purge / tests). */
  static clearFyersQuoteCache(): void {
    this.fyersQuoteCache.clear();
  }

  private static quoteCacheKey(cleanSymbol: string, market: 'NSE' | 'BSE'): string {
    return `${market}:${cleanSymbol.trim().toUpperCase()}`;
  }

  private static quoteCacheTtlMs(): number {
    // H4 fix: default is 90s (was 20s) to cover a full NSE_FNO universe scan
    // on the 1GB Oracle VM. With batchSize=5 and ~200 symbols, a scan takes
    // 60–90s. At 20s, symbols 100–200 had expired quotes and each fired an
    // individual Fyers HTTP request — defeating the prefetch and risking 429s.
    // Override via FYERS_QUOTE_CACHE_TTL_MS if a shorter TTL is needed.
    return Math.max(5_000, env.FYERS_QUOTE_CACHE_TTL_MS);
  }

  private static quotesBatchSize(): number {
    const n = env.FYERS_QUOTES_BATCH_SIZE || FYERS_QUOTES_MAX_PER_REQUEST;
    return Math.max(1, Math.min(FYERS_QUOTES_MAX_PER_REQUEST, n));
  }

  static getCachedFyersQuote(cleanSymbol: string, market: 'NSE' | 'BSE' = 'NSE'): FyersQuoteFields | null {
    const key = this.quoteCacheKey(cleanSymbol, market);
    const hit = this.fyersQuoteCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      this.fyersQuoteCache.delete(key);
      return null;
    }
    return hit.quote;
  }

  static seedFyersQuoteCache(
    cleanSymbol: string,
    market: 'NSE' | 'BSE',
    quote: FyersQuoteFields,
    ttlMs?: number
  ): void {
    this.fyersQuoteCache.set(this.quoteCacheKey(cleanSymbol, market), {
      quote,
      expiresAt: Date.now() + (ttlMs ?? this.quoteCacheTtlMs()),
    });
  }

  /**
   * Batch-fetch Fyers quotes (≤50 symbols/request) and seed the in-process quote cache.
   * Call before scanner/overnight getStockData loops so tryFyersPrimary skips per-symbol quotes.
   * Returns how many symbols were seeded. No-op when Fyers is unavailable / not connected.
   */
  static async prefetchFyersQuotes(
    symbols: string[],
    market: 'NSE' | 'BSE' = 'NSE'
  ): Promise<{ seeded: number; batches: number }> {
    const unique = [...new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))];
    if (unique.length === 0) return { seeded: 0, batches: 0 };

    if (this.isFyersTemporarilyUnavailable()) {
      return { seeded: 0, batches: 0 };
    }

    const token = await FyersAuthService.getAccessToken();
    if (!token) return { seeded: 0, batches: 0 };

    let appId: string;
    try {
      appId = FyersAuthService.getCredentials().appId;
    } catch {
      return { seeded: 0, batches: 0 };
    }

    const authHeaders = {
      Authorization: `${appId}:${token}`,
      Accept: 'application/json',
    };

    const chunks = chunkSymbols(unique, this.quotesBatchSize());
    let seeded = 0;

    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const chunk = chunks[cIdx];
      if (this.fyersRateLimitedUntilMs > Date.now() || this.fyersPermissionBlockedUntilMs > Date.now()) {
        break;
      }

      const fyersSymbols = chunk.map((s) => toFyersEquitySymbol(s, market));
      const url = buildFyersQuotesUrl(fyersSymbols);

      try {
        const res = await this.fetchWithTimeout(
          url,
          { cache: 'no-store', headers: authHeaders },
          env.FYERS_REQUEST_TIMEOUT_MS
        );

        if (res.status === 401) {
          if (this.shouldLogProviderError('fyers-401:quotes-batch')) {
            console.warn('[LiveFeed] Fyers 401 on quotes batch; clearing token');
          }
          await FyersAuthService.clearToken();
          break;
        }

        const json = (await res.json()) as FyersQuotesApiResponse;

        if (!res.ok || json.s !== 'ok') {
          if (this.markFyersRateLimited(res.status, json.message, json.code)) {
            break;
          }
          const msg = typeof json.message === 'string' ? json.message.toLowerCase() : '';
          if (
            res.status === 403 ||
            msg.includes('additional permission required') ||
            msg.includes('do not have permission')
          ) {
            this.fyersPermissionBlockedUntilMs = Date.now() + 10 * 60 * 1000;
            if (this.shouldLogProviderError('fyers-permission-remediation')) {
              console.warn(
                `[LiveFeed] Fyers quotes batch permission denied (${json.message ?? `HTTP ${res.status}`}). ` +
                  `Skipping Fyers for 10m; Yahoo Fallback remains active.`
              );
            }
            break;
          }
          if (this.shouldLogProviderError(`fyers-quotes-batch:${res.status}:${json.code ?? 'na'}`)) {
            console.warn(
              `[LiveFeed] Fyers quotes batch failed: HTTP ${res.status} code=${json.code} msg=${json.message ?? ''} (size=${chunk.length})`
            );
          }
          continue;
        }

        const parsed = parseFyersQuotesResponse(json, market);
        const ttl = this.quoteCacheTtlMs();
        const ist = getISTTime();
        let stale = 0;
        for (const [sym, quote] of parsed) {
          // Fail closed: never cache a previous-session quote as live during market hours.
          if (isStaleSessionQuote(quote, ist)) {
            stale++;
            continue;
          }
          this.seedFyersQuoteCache(sym, market, quote, ttl);
          seeded++;
        }
        if (stale > 0 && this.shouldLogProviderError('fyers-quotes-batch-stale-session')) {
          console.warn(`[LiveFeed] Fyers quotes batch: skipped ${stale} quote(s) stamped with an earlier session date (tt)`);
        }

        // Pacing delay between batch chunks to respect standard plan 5 req/s limit
        if (env.FYERS_BATCH_DELAY_MS > 0 && cIdx < chunks.length - 1) {
          await new Promise((r) => setTimeout(r, env.FYERS_BATCH_DELAY_MS));
        }
      } catch (err) {
        if (this.shouldLogProviderError('fyers-quotes-batch-exception')) {
          console.warn(
            `[LiveFeed] Fyers quotes batch exception: ${this.summarizeProviderError(err)}`
          );
        }
      }
    }

    if (seeded > 0) {
      console.log(
        `[LiveFeed] Prefetched ${seeded}/${unique.length} Fyers quotes in ${chunks.length} batch(es) (${market})`
      );
    }
    return { seeded, batches: chunks.length };
  }

  /** True while permission or rate-limit cooldown is active — callers should use Yahoo. */
  static isFyersTemporarilyUnavailable(): boolean {
    const now = Date.now();
    return this.fyersPermissionBlockedUntilMs > now || this.fyersRateLimitedUntilMs > now;
  }

  private static markFyersRateLimited(status: number, message?: string, code?: number): boolean {
    const msg = typeof message === 'string' ? message.toLowerCase() : '';
    const hit =
      status === 429 ||
      code === 429 ||
      msg.includes('request limit') ||
      msg.includes('rate limit') ||
      msg.includes('too many requests');
    if (!hit) return false;
    this.fyersRateLimitedUntilMs = Date.now() + 60_000;
    reportFyersRateLimitHit('market-body');
    try {
      VolumeShadowMonitorService.recordFyersCooldown();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      VolumeShadowMonitorService.warnOnce('fyers-cooldown-record-err', `Failed to record Fyers cooldown: ${msg}`);
    }
    if (this.shouldLogProviderError('fyers-rate-limit-cooldown')) {
      console.warn(
        `[LiveFeed] Fyers rate limited (${message ?? `HTTP ${status}`}). Skipping Fyers for 60s; Yahoo fallback active.`
      );
    }
    return true;
  }

  /** Public hook for other services (overnight 5m) to share the global Fyers cooldown. */
  static noteFyersHttpFailure(status: number, message?: string, code?: number): void {
    if (this.markFyersRateLimited(status, message, code)) return;
  }

  /**
   * Helper to ensure price is positive and finite.
   * Semantic twin of pure isPositivePrice in @/lib/range-provenance.
   */
  static isPositivePrice(n: unknown): n is number {
    return typeof n === 'number' && Number.isFinite(n) && n > 0;
  }

  private static markPermissionCooldown(status: number, message: string | undefined): void {
    const msg = typeof message === 'string' ? message.toLowerCase() : '';
    const isPermissionError =
      status === 403 ||
      msg.includes('additional permission required') ||
      msg.includes('do not have permission');
    if (!isPermissionError) return;
    this.fyersPermissionBlockedUntilMs = Date.now() + 10 * 60 * 1000;
    if (this.shouldLogProviderError('fyers-permission-remediation')) {
      console.warn(
        `[LiveFeed] Fyers Data API permission denied (${message ?? `HTTP ${status}`}). ` +
          `Fix: myapi.fyers.in → edit app → enable Quotes & Market Data + Historical Data ` +
          `(Fyers often requires all permission checkboxes) → Save → Reconnect Fyers in Settings. ` +
          `Skipping Fyers for 10m; Yahoo Fallback remains active.`
      );
    }
  }

  static dailyCandlesCacheKey(cleanSymbol: string, market: 'NSE' | 'BSE' = 'NSE', todayStr?: string): string {
    const dateStr = todayStr || getISTDateString();
    return `daily_candles_${cleanSymbol.trim().toUpperCase()}_${market}_${dateStr}`;
  }

  /**
   * Fetches and caches daily historical candles (~22 bars for CPR/ATR + 6mo for slopes).
   * Session cache TTL is 8 hours (28,800s). The cache key includes today's IST date string
   * so date rollovers automatically miss and refresh.
   * Fail-open: cache errors fall back transparently to upstream providers.
   * Provider fallback: Fyers daily history -> daily candle cache -> Yahoo fallback.
   */
  static async fetchDailyHistoryBundle(
    cleanSymbol: string,
    market: 'NSE' | 'BSE' = 'NSE',
    todayStr?: string
  ): Promise<DailyHistoryBundle | null> {
    const cleanSym = cleanSymbol.trim().toUpperCase();
    const effectiveToday = todayStr || getISTDateString();
    const cacheKey = this.dailyCandlesCacheKey(cleanSym, market, effectiveToday);

    // 1. Try session cache
    try {
      const cached = await CacheService.get<DailyHistoryBundle>(cacheKey);
      if (cached && Array.isArray(cached.history) && cached.history.length > 0) {
        return cached;
      }
    } catch (err) {
      if (this.shouldLogProviderError(`daily-cache-read:${cleanSym}`)) {
        console.warn(`[MarketService] Daily candle cache read failed for ${cleanSym}:`, err);
      }
    }

    // 2. Cache miss: Try Fyers daily history first (if available)
    let bundle = await this.fetchFyersDailyHistory(cleanSym, market, effectiveToday);

    // 3. Fallback: Try Yahoo daily chart if Fyers failed / blocked / unavailable
    if (!bundle) {
      bundle = await this.fetchYahooDailyHistory(cleanSym, market, effectiveToday);
    }

    // 4. Cache on success (8-hour TTL for Fyers, 90–150m jittered TTL for Yahoo fallback, fail-open)
    if (bundle) {
      const ttlSec = bundle.source === 'yahoo'
        ? YAHOO_DAILY_CANDLES_CACHE_TTL_SEC + Math.floor(Math.random() * (YAHOO_DAILY_CANDLES_CACHE_TTL_MAX_JITTER_SEC + 1))
        : DAILY_CANDLES_CACHE_TTL_SEC;
      try {
        await CacheService.set(cacheKey, bundle, ttlSec);
      } catch (err) {
        if (this.shouldLogProviderError(`daily-cache-write:${cleanSym}`)) {
          console.warn(`[MarketService] Daily candle cache write failed for ${cleanSym}:`, err);
        }
      }
    }

    return bundle;
  }

  /**
   * Pre-open warm-up (scheduler, 08:40–08:58 IST): fill today's daily-candle cache from Fyers so the
   * 09:15 scan does not start on Yahoo bundles. Yahoo daily volume is unreliable for NSE names
   * (docs/decisions/rvol-20d-denominator-2026-12-11.md: ADANIPOWER volume ~12x low on 8 Dec), which
   * inflates RVOL at the open. Symbols already cached from Fyers are skipped, so a re-run resumes.
   * Cost: about one Fyers call per universe symbol per day, paced by the shared limiter.
   */
  /** Per-day warm-up attempts per symbol (caps retries of a symbol that keeps failing). */
  private static warmupAttempts = new Map<string, number>();

  static async warmDailyHistoryCache(
    symbols: string[],
    market: 'NSE' | 'BSE' = 'NSE',
    options: { deadlineMs?: number; todayStr?: string } = {}
  ): Promise<{
    success: boolean;
    total: number;
    warmed: number;
    alreadyCached: number;
    failed: number;
    message?: string;
  }> {
    const todayStr = options.todayStr || getISTDateString();
    const deadline = Date.now() + (options.deadlineMs ?? 4 * 60_000);
    const unique = [...new Set(symbols.map((sym) => sym.split(':')[0].trim().toUpperCase()).filter(Boolean))];
    let warmed = 0;
    let alreadyCached = 0;
    let failed = 0;
    let givenUp = 0;
    let message: string | undefined;
    if (this.warmupAttempts.size > 5000) this.warmupAttempts.clear();

    if (!(await FyersAuthService.getAccessToken())) {
      return { success: false, total: unique.length, warmed, alreadyCached, failed, message: 'Fyers not connected' };
    }

    for (const sym of unique) {
      const cacheKey = this.dailyCandlesCacheKey(sym, market, todayStr);
      try {
        const cached = await CacheService.get<DailyHistoryBundle>(cacheKey);
        if (cached && cached.source !== 'yahoo' && Array.isArray(cached.history) && cached.history.length > 0) {
          alreadyCached++;
          continue;
        }
      } catch {
        /* cache read failure: fetch anyway */
      }
      if (Date.now() > deadline) {
        message = 'deadline reached';
        break;
      }
      if (this.isFyersTemporarilyUnavailable()) {
        message = 'Fyers cooling down';
        break;
      }
      const usage = getFyersDailyUsage();
      // Leave at least 60% of the day's budget for the trading session.
      if (usage.used >= Math.floor(usage.budget * 0.4)) {
        message = `daily budget guard (${usage.used}/${usage.budget})`;
        break;
      }
      const attemptKey = `${todayStr}:${sym}`;
      const prior = this.warmupAttempts.get(attemptKey) ?? 0;
      if (prior >= WARMUP_MAX_ATTEMPTS) {
        // Already given up today: skip without fetching so resumed runs spend time/budget on the tail.
        givenUp++;
        continue;
      }
      const attempts = prior + 1;
      this.warmupAttempts.set(attemptKey, attempts);
      const bundle = await this.fetchFyersDailyHistory(sym, market, todayStr);
      if (!bundle) {
        failed++;
        if (attempts >= WARMUP_MAX_ATTEMPTS) givenUp++;
        continue;
      }
      try {
        await CacheService.set(cacheKey, bundle, DAILY_CANDLES_CACHE_TTL_SEC);
        warmed++;
      } catch {
        failed++;
      }
    }

    const done = alreadyCached + warmed;
    // Terminal (keep the claim) only when every symbol is warmed/cached or has used its attempts. Otherwise
    // release the claim so the next minute retries the remaining symbols (cached ones are skipped).
    const success = done + givenUp >= unique.length;
    return { success, total: unique.length, warmed, alreadyCached, failed, ...(message ? { message } : {}) };
  }

  private static async fetchFyersDailyHistory(
    cleanSymbol: string,
    market: 'NSE' | 'BSE',
    todayStr: string
  ): Promise<DailyHistoryBundle | null> {
    const blockedUntil = this.fyersPermissionBlockedUntilMs;
    if (blockedUntil > Date.now()) {
      return null;
    }

    if (this.fyersRateLimitedUntilMs > Date.now()) {
      return null;
    }

    const token = await FyersAuthService.getAccessToken();
    if (!token) {
      return null;
    }

    let appId: string;
    try {
      appId = FyersAuthService.getCredentials().appId;
    } catch {
      return null;
    }

    const fyersSymbol = toFyersEquitySymbol(cleanSymbol, market);
    const authHeaders = {
      Authorization: `${appId}:${token}`,
      Accept: 'application/json',
    };

    const rangeTo = todayStr;
    const fromDate = new Date();
    fromDate.setUTCDate(fromDate.getUTCDate() - 250);
    const rangeFrom = getISTDateString(fromDate);

    const historyUrl =
      `https://api-t1.fyers.in/data/history?` +
      new URLSearchParams({
        symbol: fyersSymbol,
        resolution: 'D',
        date_format: '1',
        range_from: rangeFrom,
        range_to: rangeTo,
        cont_flag: '1',
      }).toString();

    try {
      const res = await this.fetchWithTimeout(
        historyUrl,
        {
          cache: 'no-store',
          headers: authHeaders,
        },
        env.FYERS_REQUEST_TIMEOUT_MS
      );

      if (res.status === 401) {
        if (this.shouldLogProviderError(`fyers-401:${fyersSymbol}`)) {
          console.warn(`[LiveFeed] Fyers 401 for ${fyersSymbol}; clearing token`);
        }
        await FyersAuthService.clearToken();
        return null;
      }

      const data = (await res.json()) as {
        s?: string;
        code?: number;
        message?: string;
        candles?: Array<[number, number, number, number, number, number]>;
      };

      if (!res.ok || data.s !== 'ok' || !Array.isArray(data.candles) || data.candles.length === 0) {
        if (this.markFyersRateLimited(res.status, data.message, data.code)) {
          return null;
        }
        this.markPermissionCooldown(res.status, data.message);
        if (this.shouldLogProviderError(`fyers-history:${fyersSymbol}:${res.status}:${data.code ?? 'na'}`)) {
          console.warn(
            `[LiveFeed] Fyers history failed for ${fyersSymbol}: HTTP ${res.status} code=${data.code} msg=${data.message ?? ''}`
          );
        }
        return null;
      }

      const history: HistoricalCandle[] = [];
      for (const candle of data.candles) {
        if (!Array.isArray(candle) || candle.length < 6) continue;
        const [epoch, open, high, low, close, volume] = candle;
        if (
          [open, high, low, close, volume].some((n) => typeof n !== 'number' || Number.isNaN(n)) ||
          high <= 0 ||
          low <= 0 ||
          close <= 0 ||
          open <= 0 ||
          volume < 0 ||
          high < low ||
          close > high ||
          close < low
        ) {
          continue;
        }
        history.push({
          date: getISTDateString(new Date(epoch * 1000)),
          open,
          high,
          low,
          close,
          volume,
        });
      }

      if (history.length === 0) {
        if (this.shouldLogProviderError(`fyers-empty-history:${fyersSymbol}`)) {
          console.warn(`[LiveFeed] Fyers history empty after validation for ${fyersSymbol}`);
        }
        return null;
      }

      const closesForSlopes = history.map((c) => c.close);
      let sma20Slope = 0;
      let sma50Slope = 0;
      if (closesForSlopes.length >= 40) {
        const sma20 = closesForSlopes.slice(-20).reduce((a, b) => a + b, 0) / 20;
        const sma20prev = closesForSlopes.slice(-40, -20).reduce((a, b) => a + b, 0) / 20;
        sma20Slope = sma20 - sma20prev;
      }
      if (closesForSlopes.length >= 100) {
        const sma50 = closesForSlopes.slice(-50).reduce((a, b) => a + b, 0) / 50;
        const sma50prev = closesForSlopes.slice(-100, -50).reduce((a, b) => a + b, 0) / 50;
        sma50Slope = sma50 - sma50prev;
      }

      const slicedHistory = history.slice(-22);
      const last = slicedHistory[slicedHistory.length - 1];

      const previousClose =
        last.date === todayStr && slicedHistory.length >= 2
          ? slicedHistory[slicedHistory.length - 2].close
          : last.close;

      const avgVolume = computeAvgDailyVolume(history, todayStr);

      return {
        history: slicedHistory,
        sma20Slope,
        sma50Slope,
        lastCandle: last,
        previousClose,
        avgVolume,
        source: 'fyers',
      };
    } catch (err) {
      if (this.shouldLogProviderError(`fyers-history-exception:${fyersSymbol}`)) {
        console.warn(`[LiveFeed] Fyers history exception for ${fyersSymbol}: ${this.summarizeProviderError(err)}`);
      }
      return null;
    }
  }

  private static async fetchYahooDailyHistory(
    cleanSymbol: string,
    market: 'NSE' | 'BSE',
    todayStr: string
  ): Promise<DailyHistoryBundle | null> {
    const ticker = toYahooTicker(cleanSymbol, market);

    try {
      const res = await this.fetchWithTimeout(
        `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1d&range=6mo`,
        {
          cache: 'no-store',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept': 'application/json',
          },
        },
        env.YAHOO_REQUEST_TIMEOUT_MS
      );

      if (!res.ok) {
        throw new Error(`Yahoo Finance HTTP ${res.status} for ${ticker}`);
      }

      const json = await res.json();
      const result = json?.chart?.result?.[0];

      if (!result) {
        throw new Error(`No chart result from Yahoo Finance for ${ticker}`);
      }

      const meta = result.meta;
      const quote = result.indicators?.quote?.[0];

      if (!quote || !quote.high || quote.high.length === 0) {
        throw new Error(`Invalid quote data from Yahoo Finance for ${ticker}`);
      }

      const timestamps = result.timestamp as number[] | undefined;
      const len = alignedYahooSeriesLength(timestamps, quote, ['high', 'low', 'close']);
      if (len === 0) {
        throw new Error(`Misaligned Yahoo quote arrays for ${ticker}`);
      }

      let idx = len - 1;
      while (
        idx >= 0 &&
        (quote.high[idx] === null || quote.low[idx] === null || quote.close[idx] === null)
      ) {
        idx--;
      }

      if (idx < 0) {
        throw new Error(`No valid candles from Yahoo Finance for ${ticker}`);
      }

      const prevHigh   = quote.high[idx] as number;
      const prevLow    = quote.low[idx] as number;
      const prevClose  = quote.close[idx] as number;
      const prevOpen   = (quote.open?.[idx] as number) ?? prevClose;
      const rawVol = quote.volume?.[idx];
      const prevVolume =
        typeof rawVol === 'number' && Number.isFinite(rawVol) && rawVol >= 0
          ? rawVol
          : 0;

      const safeLength = Math.min(
        quote.volume?.length ?? 0,
        timestamps?.length ?? 0,
        len
      );

      const volumeEntries: DailyVolumeEntry[] = (quote.volume as (number | null | undefined)[])
        .slice(0, safeLength)
        .map((v, i) => {
          const isNullOhlc =
            quote.high[i] === null && quote.low[i] === null && quote.close[i] === null;
          const ts = timestamps?.[i];
          return {
            volume: isNullOhlc ? null : v,
            date:
              typeof ts === 'number' && Number.isFinite(ts) && ts > 0
                ? getISTDateString(new Date(ts * 1000))
                : null,
          };
        });
      const avgVolume = computeAvgDailyVolume(volumeEntries, todayStr);

      const regularMarketPrice =
        typeof meta?.regularMarketPrice === 'number' && Number.isFinite(meta.regularMarketPrice)
          ? meta.regularMarketPrice
          : undefined;

      const history: HistoricalCandle[] = [];
      for (let i = 0; i < len; i++) {
        const h = quote.high[i];
        const l = quote.low[i];
        const c = quote.close[i];
        const o = quote.open?.[i] ?? c;
        const v = quote.volume?.[i] || 0;

        const isNullOhlcPlaceholder =
          h === null &&
          l === null &&
          c === null &&
          o === null &&
          (v === 0 || v === null);

        if (
          h === null || l === null || c === null || o === null || v === null ||
          isNaN(h) || isNaN(l) || isNaN(c) || isNaN(o) || isNaN(v) ||
          h <= 0 || l <= 0 || c <= 0 || o <= 0 || v < 0 ||
          h < l || c > h || c < l
        ) {
          if (!isNullOhlcPlaceholder) {
            console.warn(`[MarketService] Validation failed for ${cleanSymbol} candle ${i}: H=${h}, L=${l}, C=${c}, O=${o}, V=${v}. Skipping candle.`);
          }
          continue;
        }

        const timestamp = result.timestamp?.[i];
        if (
          timestamp === null ||
          timestamp === undefined ||
          typeof timestamp !== 'number' ||
          !Number.isFinite(timestamp) ||
          timestamp <= 0
        ) {
          if (!isNullOhlcPlaceholder) {
            console.warn(`[MarketService] Skipping candle ${i} for ${cleanSymbol}: missing or invalid timestamp (${timestamp}).`);
          }
          continue;
        }

        const dateStr = getISTDateString(new Date(timestamp * 1000));
        history.push({
          date: dateStr,
          open: o,
          high: h,
          low: l,
          close: c,
          volume: v,
        });
      }

      if (history.length === 0) {
        throw new Error(`Zero valid historical candles for ${ticker}`);
      }

      const closesForSlopes = history.map(c => c.close);
      let sma20Slope = 0, sma50Slope = 0;
      if (closesForSlopes.length >= 40) {
        const sma20 = closesForSlopes.slice(-20).reduce((a,b)=>a+b,0)/20;
        const sma20prev = closesForSlopes.slice(-40,-20).reduce((a,b)=>a+b,0)/20;
        sma20Slope = sma20 - sma20prev;
      }
      if (closesForSlopes.length >= 100) {
        const sma50 = closesForSlopes.slice(-50).reduce((a,b)=>a+b,0)/50;
        const sma50prev = closesForSlopes.slice(-100,-50).reduce((a,b)=>a+b,0)/50;
        sma50Slope = sma50 - sma50prev;
      }

      const slicedHistory = history.slice(-22);
      const lastHist = slicedHistory[slicedHistory.length - 1];
      const previousClose =
        lastHist?.date === todayStr && slicedHistory.length >= 2
          ? slicedHistory[slicedHistory.length - 2].close
          : prevClose;

      return {
        history: slicedHistory,
        sma20Slope,
        sma50Slope,
        lastCandle: {
          open: prevOpen,
          high: prevHigh,
          low: prevLow,
          close: prevClose,
          volume: prevVolume,
          date: lastHist?.date ?? todayStr,
        },
        previousClose,
        avgVolume,
        source: 'yahoo',
        regularMarketPrice,
      };
    } catch (err) {
      if (this.shouldLogProviderError(`yahoo-daily:${ticker}`)) {
        console.warn(`[LiveFeed] Yahoo daily history failed for ${ticker}: ${this.summarizeProviderError(err)}`);
      }
      return null;
    }
  }

  private static readonly MAX_PROVIDER_ERROR_LOG_KEYS = 500;

  private static shouldLogProviderError(key: string): boolean {
    const now = Date.now();
    const cooldownMs = Math.max(1000, env.PROVIDER_ERROR_LOG_COOLDOWN_MS || 300000);
    const prev = this.providerErrorLastLoggedAtMs.get(key) ?? 0;
    if (now - prev < cooldownMs) return false;

    // Prune stale entries if the map grows excessively on 1GB VM
    if (this.providerErrorLastLoggedAtMs.size >= this.MAX_PROVIDER_ERROR_LOG_KEYS) {
      for (const [k, timestamp] of this.providerErrorLastLoggedAtMs.entries()) {
        if (now - timestamp >= cooldownMs) {
          this.providerErrorLastLoggedAtMs.delete(k);
        }
      }
      // If still exceeding cap, drop oldest insertion (FIFO)
      if (this.providerErrorLastLoggedAtMs.size >= this.MAX_PROVIDER_ERROR_LOG_KEYS) {
        const oldest = this.providerErrorLastLoggedAtMs.keys().next().value;
        if (oldest) this.providerErrorLastLoggedAtMs.delete(oldest);
      }
    }

    this.providerErrorLastLoggedAtMs.set(key, now);
    return true;
  }

  private static summarizeProviderError(err: unknown): string {
    if (err instanceof Error) {
      const anyErr = err as Error & { cause?: unknown };
      if (anyErr.cause && typeof anyErr.cause === 'object' && anyErr.cause !== null) {
        const causeObj = anyErr.cause as { code?: unknown; message?: unknown };
        const code = typeof causeObj.code === 'string' ? causeObj.code : '';
        const message = typeof causeObj.message === 'string' ? causeObj.message : '';
        if (code || message) return `${err.message}${code ? ` [${code}]` : ''}${message ? `: ${message}` : ''}`;
      }
      return err.message;
    }
    return String(err);
  }

  /**
   * Deadline covers headers AND body (fetchWithDeadline buffers the body before the timer is
   * cleared). Previously the timer was cleared when headers arrived, so a stalled body left
   * `await res.json()` unbounded.
   */
  private static async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    skipRateLimit = false
  ): Promise<Response> {
    const isFyers = url.includes('api-t1.fyers.in');
    if (isFyers && !skipRateLimit) {
      // Throws FyersBudgetExhaustedError when today's budget is used up; every caller already
      // treats a throw as a Fyers failure and falls back (Yahoo / cache / skip).
      await requireFyersRateSlot();
      this.scanMetrics.fyersCalls++;
    } else if (isFyers && skipRateLimit) {
      this.scanMetrics.fyersCalls++;
    }
    const res = await fetchWithDeadline(url, init, Math.max(1000, timeoutMs));
    if (isFyers && res.status === 429) {
      this.scanMetrics.fyers429s++;
      reportFyersRateLimitHit('market');
    }
    return res;
  }

  /**
   * Returns the current data mode (live/mock/paper) for the UI status badge.
   */
  static getLiveStatus(): LiveStatus {
    const dataMode = (env.MARKET_DATA_MODE || 'live').toLowerCase();
    if (dataMode === 'live') return { mode: 'live', source: 'Fyers Primary / Yahoo Fallback' };
    if (dataMode === 'paper') return { mode: 'paper', source: 'Paper Trading (Simulated)' };
    return { mode: 'mock', source: 'Mock Data (Static)' };
  }

  private static dynamicFnoSymbols: Set<string> | null = null;

  /**
   * Updates the runtime F&O eligibility set derived from the authoritative NSE list.
   * Only symbols in STOCK_UNIVERSE that match these symbols will have isFnO = true.
   * If null or empty is passed, dynamic overrides are cleared and MarketService falls back to static isFnO.
   */
  static setDynamicFnoSymbols(symbols: Set<string> | string[] | null): void {
    if (!symbols) {
      this.dynamicFnoSymbols = null;
      return;
    }
    const cleanSet = new Set<string>();
    for (const s of symbols) {
      // NSE lists renamed stocks under their new symbol (ICICILIFE); the app's canonical
      // symbol is the old one (ICICIPRULI, aliased for Fyers/Yahoo). Map back so the stock
      // keeps isFnO and is not appended a second time under the new name.
      const clean = s.trim() ? fromFyersUnderlyingSymbol(s) : '';
      if (clean) cleanSet.add(clean);
    }
    this.dynamicFnoSymbols = cleanSet.size > 0 ? cleanSet : null;
  }

  /**
   * Returns a copy of the current dynamic F&O symbols set, or null if using static fallback.
   */
  static getDynamicFnoSymbols(): Set<string> | null {
    return this.dynamicFnoSymbols ? new Set(this.dynamicFnoSymbols) : null;
  }

  /**
   * Test / reset helper to clear dynamic F&O state.
   */
  static clearDynamicFnoSymbols(): void {
    this.dynamicFnoSymbols = null;
  }

  /**
   * Returns the static, un-overridden raw stock universe baseline.
   */
  static getStaticRawUniverse() {
    return [...STOCK_UNIVERSE];
  }

  /**
   * Attempts to load cached authoritative F&O symbols from Redis.
   * Returns true if dynamic F&O symbols were successfully loaded and applied.
   */
  static async loadDynamicFnoUniverse(): Promise<boolean> {
    try {
      const cached = await CacheService.get<string[]>('fno_universe:authoritative_symbols');
      if (cached && Array.isArray(cached) && cached.length > 0) {
        this.setDynamicFnoSymbols(cached);
        return true;
      }
    } catch (err) {
      console.warn('[MarketService] Failed to load dynamic F&O universe from cache:', err);
    }
    // Redis empty/expired: fall back to the durable Postgres copy (AppSettings.fnoSymbols).
    try {
      const { loadFnoListFromDb } = await import('./fno-universe-check.service');
      const fromDb = await loadFnoListFromDb();
      if (fromDb && fromDb.length > 0) {
        this.setDynamicFnoSymbols(fromDb);
        try {
          await CacheService.set('fno_universe:authoritative_symbols', fromDb, 35 * 24 * 3600);
        } catch {
          /* non-fatal */
        }
        return true;
      }
    } catch (err) {
      console.warn('[MarketService] Failed to load dynamic F&O universe from Postgres:', err);
    }
    return false;
  }

  /**
   * Returns stock universe metadata based on the selected universe.
   * Supports Auto, NSE_FNO, NIFTY50, NIFTY100, NIFTY200, ALL_NSE, WATCHLIST.
   * When dynamicFnoSymbols is active, isFnO is derived from the authoritative NSE list.
   * Otherwise, falls back to the static STOCK_UNIVERSE isFnO flags.
   */
  static getRawUniverse() {
    if (!this.dynamicFnoSymbols) {
      return STOCK_UNIVERSE.map(withResolvedSector);
    }
    const fnoSet = this.dynamicFnoSymbols;
    const existingSymbols = new Set<string>();
    const mapped = STOCK_UNIVERSE.map(s => {
      const cleanSym = s.symbol.trim().toUpperCase();
      existingSymbols.add(cleanSym);
      return {
        ...withResolvedSector(s),
        isFnO: fnoSet.has(cleanSym),
      };
    });

    // Append any dynamic F&O symbols that are in authoritative NSE list but not in static STOCK_UNIVERSE
    for (const fnoSym of fnoSet) {
      if (!existingSymbols.has(fnoSym)) {
        mapped.push({
          symbol: fnoSym,
          name: fnoSym,
          sector: resolveSector(fnoSym, 'Other'),
          marketCap: 0,
          isNifty50: false,
          isNifty200: false,
          isFnO: true,
        });
      }
    }

    return mapped;
  }

  static getUniverse(universe: 'NIFTY50' | 'NIFTY100' | 'NIFTY200' | 'NSE_FNO' | 'NIFTY_FNO' | 'ALL_NSE' | 'ALL' | 'Auto' | 'WATCHLIST' | string) {
    if (universe === 'WATCHLIST') return []; // Managed in caller by checking Watchlist database model

    const baseList = this.getRawUniverse();
    let list = baseList;
    if (universe.includes(',')) {
      const symbols = universe.split(',').map(s => s.trim().toUpperCase());
      list = baseList.filter(s => symbols.includes(s.symbol.trim()));
    }
    else if (universe === 'NIFTY50')    list = baseList.filter(s => s.isNifty50);
    else if (universe === 'NIFTY100') {
      list = baseList.filter(s => s.isNifty200)
        .sort((a, b) => b.marketCap - a.marketCap)
        .slice(0, 100);
    }
    else if (universe === 'NIFTY200')   list = baseList.filter(s => s.isNifty200);
    else if (universe === 'NSE_FNO' || universe === 'NIFTY_FNO')  list = baseList.filter(s => s.isFnO);
    else if (universe === 'WATCHLIST')  return []; // Managed in caller by checking Watchlist database model

    const mapped = list.map(s => ({
      ...s,
      symbol: s.symbol.trim(),
      name: s.name.trim(),
      sector: s.sector.trim(),
    }));

    const seen = new Set<string>();
    return mapped.filter(s => {
      if (seen.has(s.symbol)) return false;
      seen.add(s.symbol);
      return true;
    });
  }

  /**
   * Returns count of stocks per universe (for UI labels).
   */
  static getUniverseCount(universe: 'NIFTY50' | 'NIFTY100' | 'NIFTY200' | 'NSE_FNO' | 'NIFTY_FNO' | 'ALL_NSE' | 'ALL' | 'Auto' | 'WATCHLIST'): number {
    if (universe === 'WATCHLIST') return 0;
    return this.getUniverse(universe).length;
  }

  /**
   * Fetches daily OHLC, Volume, and LTP.
   * Live: Fyers quotes+history primary, Yahoo (incl. 15m VWAP) as fallback.
   * Paper/mock only when MARKET_DATA_MODE is explicitly 'paper' or 'mock'.
   */
  static async getStockData(symbol: string, market: 'NSE' | 'BSE' = 'NSE'): Promise<MarketStockData | null> {
    const cleanSymbol = symbol.trim();
    const dataMode = (env.MARKET_DATA_MODE || 'live').toLowerCase();
    const cacheKey = `stock_data_${cleanSymbol}_${market}_${dataMode}`;
    const cached = await CacheService.get<MarketStockData>(cacheKey);
    
    // Unconditional lookup for sma200, so it's attached even on primary cache hits
    const sma200 = await CacheService.get<number>(`sma200:${cleanSymbol}`) ?? undefined;

    if (cached) {
      if (sma200 !== undefined) {
        cached.sma200 = sma200;
      } else {
        delete cached.sma200;
      }
      return cached;
    }

    const ticker = toYahooTicker(cleanSymbol, market);

    // Look up metadata — works for all 200+ F&O stocks
    const staticMeta = STOCK_UNIVERSE.find(s => s.symbol.trim() === cleanSymbol);
    const sector = resolveSector(cleanSymbol, staticMeta?.sector || 'Other').trim();
    const marketCap = staticMeta?.marketCap || 50000;

    // ── LIVE MODE: Fyers quotes+history primary, Yahoo (incl. 15m) as fallback ─
    if (dataMode === 'live') {
      const fyersPrimary = await MarketService.tryFyersPrimary(
        cleanSymbol,
        market,
        sector,
        marketCap,
        sma200,
        cacheKey
      );
      if (fyersPrimary) return fyersPrimary;

      try {
        const bundle = await this.fetchDailyHistoryBundle(cleanSymbol, market);
        if (!bundle) {
          throw new Error(`Failed to acquire daily candle bundle for ${cleanSymbol}`);
        }

        const todayStr = getISTDateString();
        const prevOpen = bundle.lastCandle.open;
        const prevHigh = bundle.lastCandle.high;
        const prevLow = bundle.lastCandle.low;
        const prevClose = bundle.lastCandle.close;
        const prevVolume = bundle.lastCandle.volume;
        const previousClose = bundle.previousClose;
        const avgVolume = bundle.avgVolume;
        const history = bundle.history;
        const sma20Slope = bundle.sma20Slope;
        const sma50Slope = bundle.sma50Slope;

        // -- Fetch 15m intraday data for VWAP, candle15m, openingCandle15m, session OHLCV aggregation, and live price --
        let vwap = (prevHigh + prevLow + prevClose) / 3;
        let candle15m: MarketStockData['candle15m'] = null;
        let openingCandle15m: MarketStockData['openingCandle15m'] = null;
        let ltp = bundle.regularMarketPrice ?? prevClose;

        // Session OHLCV tracking for today's live activity
        let liveOpen = prevOpen;
        let liveHigh = prevHigh;
        let liveLow = prevLow;
        let liveClose = ltp;
        let liveVolume = prevVolume;
        let hasAggregatedIntraday = false;

        try {
          const res15m = await this.fetchWithTimeout(
            `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=15m&range=1d`,
            {
              cache: 'no-store',
              headers: {
                'User-Agent': 'Mozilla/5.0',
                'Accept': 'application/json',
              },
            },
            env.YAHOO_REQUEST_TIMEOUT_MS
          );
          if (res15m.ok) {
            const json15 = await res15m.json();
            const result15 = json15?.chart?.result?.[0];
            const meta15 = result15?.meta;
            if (typeof meta15?.regularMarketPrice === 'number' && Number.isFinite(meta15.regularMarketPrice)) {
              ltp = meta15.regularMarketPrice;
              liveClose = meta15.regularMarketPrice;
            }
            if (typeof meta15?.regularMarketVolume === 'number' && Number.isFinite(meta15.regularMarketVolume) && meta15.regularMarketVolume > 0) {
              liveVolume = meta15.regularMarketVolume;
            }
            const quotes15 = result15?.indicators?.quote?.[0];
            const rawTs15 = result15?.timestamp as number[] | undefined;
            const ts15 =
              rawTs15 && rawTs15.length > 0
                ? rawTs15
                : Array.from(
                    { length: Math.min(
                      quotes15?.close?.length ?? 0,
                      quotes15?.high?.length ?? 0,
                      quotes15?.low?.length ?? 0
                    ) },
                    (_, i) => i
                  );
            const len15 = alignedYahooSeriesLength(ts15, quotes15, ['high', 'low', 'close']);
            if (quotes15 && len15 > 0) {
              let sumPriceVol = 0;
              let sumVol = 0;
              let minLow = Infinity;
              let maxHigh = -Infinity;
              let firstOpen: number | null = null;
              let totalVolume15m = 0;
              // Yahoo range=1d returns the LAST session: before 09:15, on holidays or on a stale response
              // that is yesterday. Only bars stamped with today's IST date may feed today's session
              // high/low/volume/VWAP (otherwise yesterday is labelled INTRADAY_TODAY_BAR and bypasses the
              // STALE_RANGE_PROVENANCE quality gate). Bars without a timestamp keep the previous behaviour.
              const isTodayBar15 = (i: number): boolean => {
                const ts = rawTs15?.[i];
                return !(typeof ts === 'number' && ts > 0) || getISTDateString(new Date(ts * 1000)) === todayStr;
              };
              let staleBars15 = 0;

              for (let i = 0; i < len15; i++) {
                if (!isTodayBar15(i)) {
                  staleBars15++;
                  continue;
                }
                const h = quotes15.high[i];
                const l = quotes15.low[i];
                const c = quotes15.close[i];
                const o = quotes15.open?.[i];
                const v = quotes15.volume?.[i];
                if (
                  typeof h === 'number' && Number.isFinite(h) &&
                  typeof l === 'number' && Number.isFinite(l) &&
                  typeof c === 'number' && Number.isFinite(c)
                ) {
                  const typ = (h + l + c) / 3;
                  const vol = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
                  sumPriceVol += typ * vol;
                  sumVol += vol;
                  totalVolume15m += vol;

                  if (h > maxHigh) maxHigh = h;
                  if (l < minLow) minLow = l;
                  if (firstOpen === null && typeof o === 'number' && Number.isFinite(o)) {
                    firstOpen = o;
                  }
                }
              }
              if (sumVol > 0) {
                vwap = sumPriceVol / sumVol;
              }

              if (staleBars15 > 0 && !(Number.isFinite(maxHigh) && maxHigh > -Infinity)) {
                // Only previous-session bars: meta volume is that session's too.
                liveVolume = prevVolume;
              }
              if (Number.isFinite(maxHigh) && maxHigh > -Infinity && Number.isFinite(minLow) && minLow < Infinity) {
                liveHigh = maxHigh;
                liveLow = minLow;
                if (firstOpen !== null) {
                  liveOpen = firstOpen;
                }
                if (totalVolume15m > 0 && liveVolume === prevVolume) {
                  liveVolume = totalVolume15m;
                }
                hasAggregatedIntraday = true;
              }

              let lastValidIdx = len15 - 1;
              while (
                lastValidIdx >= 0 &&
                (!isTodayBar15(lastValidIdx) ||
                  quotes15.close[lastValidIdx] === null ||
                  quotes15.close[lastValidIdx] === undefined ||
                  !Number.isFinite(quotes15.close[lastValidIdx] as number))
              ) {
                lastValidIdx--;
              }
              if (lastValidIdx >= 0) {
                const c15 = quotes15.close[lastValidIdx] as number;
                const h15 = quotes15.high[lastValidIdx];
                const l15 = quotes15.low[lastValidIdx];
                const o15 = quotes15.open?.[lastValidIdx];
                const v15 = quotes15.volume?.[lastValidIdx];
                if (
                  typeof h15 === 'number' && Number.isFinite(h15) &&
                  typeof l15 === 'number' && Number.isFinite(l15)
                ) {
                  candle15m = {
                    open: typeof o15 === 'number' && Number.isFinite(o15) ? o15 : c15,
                    high: h15,
                    low: l15,
                    close: c15,
                    volume: typeof v15 === 'number' && Number.isFinite(v15) && v15 >= 0 ? v15 : 0,
                  };
                  if (!meta15?.regularMarketPrice) {
                    ltp = c15;
                    liveClose = c15;
                  }
                }
              }

              // First valid 15m candle of the session = 09:15–09:30 Opening Range Candle
              // Guard: Only capture once the 15-minute Opening Range candle has actually closed (>= 09:30 IST),
              // preventing partial/in-progress candles from being cached in Redis or evaluated as the complete range.
              const isOrClosed = getISTTime(new Date()).totalMinutes >= OPENING_RANGE_COMPLETE_MIN;
              let openingIdx = -1;
              if (isOrClosed) {
                for (let i = 0; i < len15; i++) {
                if (
                  quotes15.close[i] === null ||
                  quotes15.close[i] === undefined ||
                  !Number.isFinite(quotes15.close[i] as number)
                ) {
                  continue;
                }
                const rawTs = rawTs15?.[i];
                if (typeof rawTs === 'number' && rawTs > 0) {
                  const barIST = getISTTime(new Date(rawTs * 1000));
                  if (
                    barIST.dateString === todayStr &&
                    barIST.totalMinutes >= 555 &&
                    barIST.totalMinutes < 570
                  ) {
                    openingIdx = i;
                    break;
                  }
                }
              }

              if (openingIdx >= 0) {
                const c15First = quotes15.close[openingIdx] as number;
                const h15First = quotes15.high[openingIdx];
                const l15First = quotes15.low[openingIdx];
                const o15First = quotes15.open?.[openingIdx];
                const v15First = quotes15.volume?.[openingIdx];
                if (
                  typeof h15First === 'number' && Number.isFinite(h15First) &&
                  typeof l15First === 'number' && Number.isFinite(l15First)
                ) {
                  openingCandle15m = {
                    open: typeof o15First === 'number' && Number.isFinite(o15First) ? o15First : c15First,
                    high: h15First,
                    low: l15First,
                    close: c15First,
                    volume: typeof v15First === 'number' && Number.isFinite(v15First) && v15First >= 0 ? v15First : 0,
                  };
                }
              }
            }
            }
          }
        } catch (_err) {
          // Fallback handled by initial vwap/ltp assignment
        }

        if (!hasAggregatedIntraday) {
          try {
            VolumeShadowMonitorService.recordAggregationFailure(cleanSymbol);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            VolumeShadowMonitorService.warnOnce('agg-failure-record-err', `Failed to record aggregation failure: ${msg}`);
          }
          if (this.shouldLogProviderError(`yahoo-15m-aggregation-skipped:${ticker}`)) {
            console.warn(
              `[LiveFeed] Yahoo 15m session aggregation skipped for ${ticker}: using daily candle snapshot (sessionAggregated=false)`
            );
          }
        }

        const resultData: MarketStockData = {
          symbol: cleanSymbol,
          market,
          sector,
          open: hasAggregatedIntraday ? liveOpen : prevOpen,
          high: hasAggregatedIntraday ? liveHigh : prevHigh,
          low: hasAggregatedIntraday ? liveLow : prevLow,
          close: hasAggregatedIntraday ? liveClose : prevClose,
          previousClose,
          volume: liveVolume,
          avgVolume,
          marketCap,
          ltp,
          history,
          vwap,
          candle15m,
          openingCandle15m,
          sma20Slope,
          sma50Slope,
          sessionAggregated: hasAggregatedIntraday,
          rangeProvenance: resolveRangeProvenance({
            hasLiveQuotePrice: false,
            hasAggregatedIntraday,
            isTodayBar: bundle.lastCandle?.date === todayStr,
          }),
          dataProvenance: buildDataProvenance('yahoo', bundle.source),
        };
        if (sma200 !== undefined) {
          resultData.sma200 = sma200;
        }
        await CacheService.set(cacheKey, resultData, 60);
        console.log(`[LiveFeed] Yahoo Fallback OK for ${ticker}`);
        return resultData;

      } catch (err) {
        if (this.shouldLogProviderError(`yahoo-fallback:${ticker}`)) {
          console.warn(`[LiveFeed] Yahoo Fallback failed for ${ticker}: ${this.summarizeProviderError(err)}`);
        }
        return null;
      }
    }

    // ── PAPER/MOCK MODE: Deterministic Price Simulation ──
    const seed = symbol.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
    const basePrice = staticMeta?.marketCap
      ? Math.sqrt(staticMeta.marketCap) * 2
      : (seed % 15) * 200 + 150;

    const dateSeed = new Date().getDate();
    const pctChange = ((seed + dateSeed) % 10 - 5) / 100;

    const close = basePrice * (1 + pctChange);
    const open  = close * (1 - pctChange * 0.2);

    const isNarrow = seed % 5 === 0;
    const isNormal = seed % 5 === 1 || seed % 5 === 2;
    const narrowFactor = isNarrow ? 0.001 : isNormal ? 0.004 : 0.015;

    const high = Math.max(open, close) * (1 + narrowFactor);
    const low  = Math.min(open, close) * (1 - narrowFactor);

    const avgVolume = (seed % 9 + 1) * 1_000_000;
    let volume = avgVolume;
    if (seed % 4 === 0)      volume = avgVolume * 2.2; // Volume spike
    else if (seed % 3 === 0) volume = avgVolume * 1.6; // Breakout volume
    else                     volume = avgVolume * (0.8 + (seed % 5) * 0.1);

    let ltp = close;
    const biasSeed = (seed + dateSeed) % 3;
    if (biasSeed === 1)      ltp = high * 0.998;  // Bullish
    else if (biasSeed === 0) ltp = low * 1.002;   // Bearish
    else                     ltp = (open + close) / 2; // Range

    if (dataMode === 'paper') {
      const timeSeed = Math.floor(Date.now() / (5 * 60 * 1000));
      const intradayFluct = ((seed + timeSeed) % 8 - 4) / 400;
      ltp = ltp * (1 + intradayFluct);
      volume = volume * (0.8 + ((seed + timeSeed) % 5) / 10);
    }

    // Generate deterministic history of last 5 trading days
    const tradingDates = getRecentNseTradingDays(5);
    const history: { open: number; high: number; low: number; close: number; volume: number; date: string }[] = [];
    for (let day = 4; day >= 0; day--) {
      const daySeed = seed + dateSeed - day;
      const dayPctChange = ((daySeed) % 10 - 5) / 100;
      const dayClose = basePrice * (1 + dayPctChange);
      const dayOpen = dayClose * (1 - dayPctChange * 0.2);
      const dayHigh = Math.max(dayOpen, dayClose) * (1 + narrowFactor);
      const dayLow = Math.min(dayOpen, dayClose) * (1 - narrowFactor);
      const dayVolume = avgVolume * (0.8 + (daySeed % 5) * 0.1);
      const dateIndex = 4 - day;
      const dateStr = tradingDates[dateIndex] || getISTDateString();

      history.push({
        date: dateStr,
        open: dayOpen,
        high: dayHigh,
        low: dayLow,
        close: dayClose,
        volume: dayVolume,
      });
    }

    const sma200Mock = await CacheService.get<number>(`sma200:${cleanSymbol}`);
    const previousClose = history.length >= 2 ? history[history.length - 2].close : close;
    const resultData: MarketStockData = {
      symbol, market, sector, open, high, low, close, previousClose, volume, avgVolume, marketCap, ltp, history, sma20Slope: 0, sma50Slope: 0
    };
    if (sma200Mock !== undefined && sma200Mock !== null) {
      resultData.sma200 = sma200Mock;
    }
    await CacheService.set(cacheKey, resultData, 60);
    return resultData;
  }

  /**
   * Fyers primary live feed (Connected-only).
   * Quotes API for true LTP (`lp`) + daily history for ATR/CPR windows.
   * Prefer in-process quote seed from prefetchFyersQuotes (scanner/overnight)
   * to avoid per-symbol quotes HTTP; falls back to single-symbol quotes.
   * Enriches with Fyers 15m history for VWAP + candle15m (Yahoo parity); falls back
   * to quote `atp` / typical price when 15m is unavailable.
   * Returns null if not logged in, on auth/symbol errors, or if remap fails
   * so the caller can fall through to Yahoo Fallback.
   */
  static async tryFyersPrimary(
    cleanSymbol: string,
    market: 'NSE' | 'BSE',
    sector: string,
    marketCap: number,
    sma200: number | undefined,
    cacheKey: string
  ): Promise<MarketStockData | null> {
    const blockedUntil = this.fyersPermissionBlockedUntilMs;
    if (blockedUntil > Date.now()) {
      if (this.shouldLogProviderError(`fyers-permission-blocked:global`)) {
        const waitSec = Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000));
        console.warn(
          `[LiveFeed] Fyers Primary temporarily skipped (all symbols): Data API permission denied recently (${waitSec}s cooldown). ` +
            `Enable Quotes & Market Data + Historical Data on https://myapi.fyers.in then Reconnect Fyers.`
        );
      }
      return null;
    }

    if (this.fyersRateLimitedUntilMs > Date.now()) {
      return null;
    }

    const token = await FyersAuthService.getAccessToken();
    if (!token) {
      if (this.shouldLogProviderError(`fyers-not-connected:${cleanSymbol}`)) {
        console.warn(`[LiveFeed] Fyers Primary skipped for ${cleanSymbol}: not connected`);
      }
      return null;
    }

    let appId: string;
    try {
      appId = FyersAuthService.getCredentials().appId;
    } catch (e) {
      console.warn(`[LiveFeed] Fyers Primary skipped for ${cleanSymbol}: credentials missing`, e);
      return null;
    }

    const fyersSymbol = toFyersEquitySymbol(cleanSymbol, market);
    const authHeaders = {
      Authorization: `${appId}:${token}`,
      Accept: 'application/json',
    };

    const todayStr = getISTDateString();

    try {
      // ── Quotes: prefer prefetch cache, else single-symbol HTTP ──────────
      let qv: FyersQuoteFields | null = this.getCachedFyersQuote(cleanSymbol, market);

      if (!qv) {
        const quotesUrl = buildFyersQuotesUrl([fyersSymbol]);
        const quotesRes = await this.fetchWithTimeout(quotesUrl, {
          cache: 'no-store',
          headers: authHeaders,
        }, env.FYERS_REQUEST_TIMEOUT_MS);

        if (quotesRes.status === 401) {
          if (this.shouldLogProviderError(`fyers-401:${fyersSymbol}`)) {
            console.warn(`[LiveFeed] Fyers 401 for ${fyersSymbol}; clearing token`);
          }
          await FyersAuthService.clearToken();
          return null;
        }

        const quotesJson = (await quotesRes.json()) as FyersQuotesApiResponse;

        if (!quotesRes.ok || quotesJson.s !== 'ok' || !Array.isArray(quotesJson.d) || quotesJson.d.length === 0) {
          if (this.markFyersRateLimited(quotesRes.status, quotesJson.message, quotesJson.code)) {
            return null;
          }
          this.markPermissionCooldown(quotesRes.status, quotesJson.message);
          if (this.shouldLogProviderError(`fyers-quotes:${fyersSymbol}:${quotesRes.status}:${quotesJson.code ?? 'na'}`)) {
            console.warn(
              `[LiveFeed] Fyers quotes failed for ${fyersSymbol}: HTTP ${quotesRes.status} code=${quotesJson.code} msg=${quotesJson.message ?? ''}`
            );
          }
          return null;
        }

        const parsed = parseFyersQuotesResponse(quotesJson, market);
        qv = parsed.get(cleanSymbol.trim().toUpperCase()) ?? null;
        if (!qv) {
          // Fallback: first row if symbol key mismatch (e.g. alias)
          const first = quotesJson.d[0];
          if (first?.s === 'ok' && first.v && MarketService.isPositivePrice(first.v.lp)) {
            qv = {
              lp: first.v.lp,
              open_price: MarketService.isPositivePrice(first.v.open_price) ? first.v.open_price : undefined,
              high_price: MarketService.isPositivePrice(first.v.high_price) ? first.v.high_price : undefined,
              low_price: MarketService.isPositivePrice(first.v.low_price) ? first.v.low_price : undefined,
              prev_close_price: MarketService.isPositivePrice(first.v.prev_close_price)
                ? first.v.prev_close_price
                : undefined,
              atp: MarketService.isPositivePrice(first.v.atp) ? first.v.atp : undefined,
              volume:
                typeof first.v.volume === 'number' && Number.isFinite(first.v.volume) && first.v.volume >= 0
                  ? first.v.volume
                  : undefined,
              tradeDate: fyersTradeDateFromTt(first.v.tt),
            };
          }
        }

        if (!qv || !MarketService.isPositivePrice(qv.lp)) {
          if (this.shouldLogProviderError(`fyers-quotes-invalid:${fyersSymbol}`)) {
            console.warn(`[LiveFeed] Fyers quotes invalid LTP for ${fyersSymbol}`);
          }
          return null;
        }

        // Fail closed on previous-session quotes during market hours → caller falls back.
        if (isStaleSessionQuote(qv, getISTTime())) {
          if (this.shouldLogProviderError(`fyers-quotes-stale-session:${fyersSymbol}`)) {
            console.warn(`[LiveFeed] Fyers quote for ${fyersSymbol} is stamped ${qv.tradeDate} during today's session; rejecting as stale`);
          }
          return null;
        }

        this.seedFyersQuoteCache(cleanSymbol, market, qv);
      }

      const ltp = qv.lp;

      // ── Daily history: ATR/CPR window + slopes (cached 8h with session date key) ──
      const bundle = await MarketService.fetchDailyHistoryBundle(cleanSymbol, market);
      if (!bundle) {
        return null;
      }

      const last = bundle.lastCandle;
      const history = bundle.history;
      const sma20Slope = bundle.sma20Slope;
      const sma50Slope = bundle.sma50Slope;

      // Prefer quote session fields when valid; else last daily bar.
      const quoteFields = quoteSessionFields({
        high_price: qv.high_price,
        low_price: qv.low_price,
        volume: qv.volume,
      });

      const open = MarketService.isPositivePrice(qv.open_price) ? qv.open_price : last.open;
      const high = quoteFields.high ?? last.high;
      const low = quoteFields.low ?? last.low;
      const close = MarketService.isPositivePrice(qv.lp) ? qv.lp : last.close;
      const volume = quoteFields.volume ?? last.volume;

      // Prior completed session: quote prev_close when valid, else bundle previousClose.
      const previousClose = MarketService.isPositivePrice(qv.prev_close_price)
        ? qv.prev_close_price
        : bundle.previousClose;

      const avgVolume = bundle.avgVolume > 0 ? bundle.avgVolume : 0;

      const typical = (high + low + close) / 3;
      let vwap = MarketService.isPositivePrice(qv.atp) ? qv.atp : typical;
      let candle15m: MarketStockData['candle15m'] = null;
      let openingCandle15m: MarketStockData['openingCandle15m'] = null;

      // ── 15m history: VWAP + candle15m (parity with Yahoo fallback path) ──
      // Soft-fail: daily quotes+history already succeeded; missing 15m must not
      // discard the primary feed (ATP/typical VWAP remains).
      // Fetch fresh each scan (paced by fyers-rate-limiter) so forming candle15m.close
      // and VWAP are never frozen. Cache only the completed 09:15–09:30 opening candle
      // for the rest of the day.
      const nowFor15m = new Date();
      const ist15m = getISTTime(nowFor15m);
      const isOrClosed = ist15m.totalMinutes >= OPENING_RANGE_COMPLETE_MIN;
      const cacheKeyOr = `fyers_or15m:${cleanSymbol}:${todayStr}`;

      if (isOrClosed) {
        const memOr = this.fyersOpeningCandleCache.get(cacheKeyOr);
        if (memOr) {
          openingCandle15m = memOr;
        } else {
          try {
            const cachedOr = await CacheService.get<MarketStockData['openingCandle15m']>(cacheKeyOr);
            if (cachedOr) {
              openingCandle15m = cachedOr;
              this.fyersOpeningCandleCache.set(cacheKeyOr, cachedOr);
            }
          } catch { /* ignore cache read error */ }
        }
      }

      if (this.fyers15mBackoffUntilMs <= Date.now()) try {
        const alreadyServedInCycle = this.fyers15mRotationServed.has(cleanSymbol);
        const optionalGranted = alreadyServedInCycle
          ? false
          : await acquireFyersRateSlot({ priority: 'optional' });
        if (!optionalGranted) {
          this.scanMetrics.fyers15mSkipped++;
          if (!alreadyServedInCycle) {
            this.fyers15mUnservedRefusedThisScan++;
          }
        } else {
        this.fyers15mRotationServed.add(cleanSymbol);
        this.fyers15mGrantedThisScan++;
        const history15Url =
          `https://api-t1.fyers.in/data/history?` +
          new URLSearchParams({
            symbol: fyersSymbol,
            resolution: '15',
            date_format: '1',
            range_from: todayStr,
            range_to: todayStr,
            cont_flag: '1',
          }).toString();

        const res15 = await this.fetchWithTimeout(history15Url, {
          cache: 'no-store',
          headers: authHeaders,
        }, env.FYERS_REQUEST_TIMEOUT_MS, true);

        if (res15.status === 401) {
          if (this.shouldLogProviderError(`fyers-401:${fyersSymbol}`)) {
            console.warn(`[LiveFeed] Fyers 401 on 15m for ${fyersSymbol}; clearing token (keeping daily quote)`);
          }
          await FyersAuthService.clearToken();
          // Keep daily primary result; next calls fall to Yahoo until reconnect.
        } else if (res15.status === 429) {
          // Isolated 15m backoff: pauses only 15m calls for 60s. Does NOT set fyersRateLimitedUntilMs.
          this.fyers15mBackoffUntilMs = Date.now() + 60_000;
          if (this.shouldLogProviderError(`fyers-15m-429`)) {
            console.warn(
              `[LiveFeed] Fyers 15m HTTP failure for ${fyersSymbol} (HTTP 429): pausing 15m enrichment for 60s (keeping daily quote)`
            );
          }
        } else if (res15.ok) {
          const data15 = (await res15.json()) as {
            s?: string;
            code?: number;
            message?: string;
            candles?: Array<[number, number, number, number, number, number]>;
          };
          if (data15.s === 'ok' && Array.isArray(data15.candles) && data15.candles.length > 0) {
            const parsed15 = parseFyers15mVwapAndCandle(data15.candles, nowFor15m);
            if (parsed15.vwap != null && Number.isFinite(parsed15.vwap) && parsed15.vwap > 0) {
              vwap = parsed15.vwap;
            }
            if (parsed15.candle15m) {
              candle15m = parsed15.candle15m;
            }
            if (isOrClosed && parsed15.openingCandle15m) {
              openingCandle15m = parsed15.openingCandle15m;
              this.fyersOpeningCandleCache.set(cacheKeyOr, parsed15.openingCandle15m);
              void CacheService.set(cacheKeyOr, parsed15.openingCandle15m, 24 * 60 * 60).catch(() => {});
            }
          } else {
            // Soft-fail: non-critical enrichment field with typical-price VWAP fallback.
            // Do not trip global circuit breakers (rate-limit / permission) from 15m.
            if (this.shouldLogProviderError(`fyers-15m-non-ok:${fyersSymbol}`)) {
              console.warn(
                `[LiveFeed] Fyers 15m non-OK response for ${fyersSymbol} (status=${res15.status}, code=${data15.code ?? 'na'}, msg=${data15.message ?? ''}): keeping typical-price VWAP`
              );
            }
          }
        } else {
          // Soft-fail: non-critical enrichment field with typical-price VWAP fallback.
          // Do not trip global circuit breakers (rate-limit / permission) from 15m.
          if (this.shouldLogProviderError(`fyers-15m-http-fail:${fyersSymbol}`)) {
            console.warn(
              `[LiveFeed] Fyers 15m HTTP failure for ${fyersSymbol} (HTTP ${res15.status}): keeping typical-price VWAP`
            );
          }
        }
        }
      } catch (err15) {
        if (this.shouldLogProviderError(`fyers-15m:${fyersSymbol}`)) {
          console.warn(
            `[LiveFeed] Fyers 15m enrichment failed for ${fyersSymbol}: ${this.summarizeProviderError(err15)}`
          );
        }
      }

      const resultData: MarketStockData = {
        symbol: cleanSymbol,
        market,
        sector,
        open,
        high,
        low,
        close,
        previousClose,
        volume,
        avgVolume,
        marketCap,
        ltp,
        history,
        vwap,
        candle15m,
        openingCandle15m,
        sma20Slope,
        sma50Slope,
        rangeProvenance: resolveRangeProvenance({
          hasLiveQuotePrice: quoteFields.hasLiveQuotePrice,
          isTodayBar: last?.date === todayStr,
        }),
        dataProvenance: buildDataProvenance('fyers', bundle.source),
      };
      if (sma200 !== undefined) {
        resultData.sma200 = sma200;
      }

      await CacheService.set(cacheKey, resultData, 60);
      this.fyersPermissionBlockedUntilMs = 0;
      console.log(
        `[LiveFeed] Fyers Primary OK for ${fyersSymbol} (ltp=${ltp}, hist=${history.length}, bundleSource=${bundle.source})`
      );
      return resultData;
    } catch (err) {
      if (this.shouldLogProviderError(`fyers-primary-exception:${fyersSymbol}`)) {
        console.warn(`[LiveFeed] Fyers Primary exception for ${fyersSymbol}: ${this.summarizeProviderError(err)}`);
      }
      return null;
    }
  }

  /**
   * One-shot probe: can this Fyers session call Quotes?
   * Used by Settings / health to surface "Additional permission required" before scans.
   */
  static async probeFyersDataApi(): Promise<{
    ok: boolean;
    connected: boolean;
    message: string;
  }> {
    const token = await FyersAuthService.getAccessToken();
    if (!token) {
      return { ok: false, connected: false, message: 'Fyers not connected' };
    }
    // TopBar polls /api/broker/fyers/status every 60s per open tab. Without a cache each poll
    // spends a Fyers Quotes call (~1,400/day for 3 tabs over a trading day) out of the 5,000/day
    // free-plan budget. Reuse a result for 5 min (60s if it failed) for the same token.
    const cached = this.fyersProbeCache;
    if (cached && cached.token === token && cached.expiresAt > Date.now()) {
      return cached.result;
    }
    const result = await this.probeFyersDataApiUncached(token);
    if (result.connected) {
      this.fyersProbeCache = {
        token,
        result,
        expiresAt: Date.now() + (result.ok ? FYERS_PROBE_CACHE_OK_MS : FYERS_PROBE_CACHE_FAIL_MS),
      };
    } else {
      this.fyersProbeCache = null;
    }
    return result;
  }

  private static fyersProbeCache: {
    token: string;
    result: { ok: boolean; connected: boolean; message: string };
    expiresAt: number;
  } | null = null;

  static clearFyersProbeCache(): void {
    this.fyersProbeCache = null;
  }

  private static async probeFyersDataApiUncached(token: string): Promise<{
    ok: boolean;
    connected: boolean;
    message: string;
  }> {

    let appId: string;
    try {
      appId = FyersAuthService.getCredentials().appId;
    } catch {
      return { ok: false, connected: false, message: 'Fyers credentials missing from environment' };
    }

    const probeSymbol = 'NSE:SBIN-EQ';
    const url = buildFyersQuotesUrl([probeSymbol]);

    try {
      const res = await this.fetchWithTimeout(url, {
        cache: 'no-store',
        headers: {
          Authorization: `${appId}:${token}`,
          Accept: 'application/json',
        },
      }, env.FYERS_REQUEST_TIMEOUT_MS);

      if (res.status === 401) {
        await FyersAuthService.clearToken();
        return { ok: false, connected: false, message: 'Fyers token expired (401) — reconnect' };
      }

      const data = (await res.json()) as {
        s?: string;
        code?: number;
        message?: string;
        d?: Array<{ s?: string; v?: { lp?: number } }>;
      };

      if (res.ok && data.s === 'ok' && Array.isArray(data.d) && data.d[0]?.v?.lp && data.d[0].v.lp > 0) {
        this.fyersPermissionBlockedUntilMs = 0;
        return { ok: true, connected: true, message: `Quotes OK (SBIN lp=${data.d[0].v.lp})` };
      }

      const msg = data.message || `HTTP ${res.status} code=${data.code ?? 'na'}`;
      const lower = msg.toLowerCase();
      if (
        res.status === 403 ||
        lower.includes('additional permission') ||
        lower.includes('do not have permission')
      ) {
        this.fyersPermissionBlockedUntilMs = Date.now() + 10 * 60 * 1000;
        return {
          ok: false,
          connected: true,
          message:
            `Data API permission denied: ${msg}. ` +
            `On myapi.fyers.in enable Quotes & Market Data + Historical Data (enable all app permissions), Save, then Reconnect Fyers.`,
        };
      }

      return { ok: false, connected: true, message: `Quotes probe failed: ${msg}` };
    } catch (err) {
      return {
        ok: false,
        connected: true,
        message: `Quotes probe exception: ${this.summarizeProviderError(err)}`,
      };
    }
  }

  /**
   * Fetches 1y history for the provided universe and caches the 200 SMA values in Redis.
   * This is intended to be called by a low-frequency daily cron job (including weekends).
   */
  static async cache200SMA(universe: 'NIFTY50' | 'NIFTY100' | 'NIFTY200' | 'NSE_FNO' | 'NIFTY_FNO' | 'ALL_NSE' | 'ALL' | 'Auto' | 'WATCHLIST'): Promise<{ success: number; failed: number }> {
    const symbols = this.getUniverse(universe).map(s => s.symbol.trim());
    let successCount = 0;
    let failedCount = 0;

    for (let i = 0; i < symbols.length; i += SMA200_CHUNK_SIZE) {
      const chunk = symbols.slice(i, i + SMA200_CHUNK_SIZE);
      const chunkResults = await Promise.allSettled(
        chunk.map(async (sym) => {
          const ticker = `${toFyersUnderlyingSymbol(sym)}.NS`;
          const res = await this.fetchWithTimeout(
            `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1d&range=1y`,
            {
              cache: 'no-store',
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'application/json',
              },
            },
            env.YAHOO_REQUEST_TIMEOUT_MS
          );

          if (!res.ok) {
            throw new Error(`Yahoo Finance HTTP ${res.status}`);
          }

          const json = await res.json();
          const quote = json?.chart?.result?.[0]?.indicators?.quote?.[0];

          if (!quote || !quote.close || !Array.isArray(quote.close)) {
            throw new Error(`Invalid quote data`);
          }

          const validCloses = quote.close.filter((c: number | null): c is number => c !== null && !isNaN(c));
          
          if (validCloses.length >= 200) {
            const last200 = validCloses.slice(-200);
            const sma200 = last200.reduce((sum: number, val: number) => sum + val, 0) / 200;
            await CacheService.set(`sma200:${sym}`, sma200, 24 * 60 * 60); // 24h TTL
            return true;
          }
          throw new Error(`Insufficient history (${validCloses.length} < 200 bars)`);
        })
      );

      for (let j = 0; j < chunkResults.length; j++) {
        const result = chunkResults[j];
        if (result.status === 'fulfilled') {
          successCount++;
        } else {
          console.warn(
            `[MarketService] 200 SMA caching failed for ${chunk[j]}:`,
            result.reason instanceof Error ? result.reason.message : String(result.reason)
          );
          failedCount++;
        }
      }

      if (i + SMA200_CHUNK_SIZE < symbols.length && SMA200_CHUNK_DELAY_MS > 0) {
        await new Promise((resolve) => setTimeout(resolve, SMA200_CHUNK_DELAY_MS));
      }
    }

    const total = symbols.length;
    if (total > 0 && failedCount / total >= SMA200_FAILURE_WARN_THRESHOLD) {
      console.warn(
        `[MarketService] 200 SMA high failure rate: ${failedCount}/${total} failed (${((failedCount / total) * 100).toFixed(1)}% >= ${(SMA200_FAILURE_WARN_THRESHOLD * 100).toFixed(0)}% threshold)`
      );
    }

    return { success: successCount, failed: failedCount };
  }
}

