import { BTST_WINDOWS, MARKET_SESSION, ORB_CUTOFF_MINUTE, VOLUME_THRESHOLDS } from '@/config/trading-constants';
import {
  clocksForContext,
  toProfileTotalMinutes,
  type MarketSessionContext,
} from '@/config/market-profile';

// NSE Trading Holidays mapped by year
const NSE_HOLIDAYS_BY_YEAR: Record<string, string[]> = {
  '2025': [
    '2025-02-26', // Mahashivratri
    '2025-03-14', // Holi
    '2025-03-31', // Id-Ul-Fitr (Ramzan Eid)
    '2025-04-10', // Shri Mahavir Jayanti
    '2025-04-14', // Dr. Baba Saheb Ambedkar Jayanti
    '2025-04-18', // Good Friday
    '2025-05-01', // Maharashtra Day
    '2025-08-15', // Independence Day
    '2025-08-27', // Ganesh Chaturthi
    '2025-10-02', // Mahatma Gandhi Jayanti + Vijaya Dashami (Dussehra) — both fall on Oct 2, 2025 per NSE circular
    // NOTE: Dussehra (Vijaya Dashami) 2025 falls on Oct 2 — same day as Gandhi Jayanti.
    // NSE lists only one holiday for this date.
    '2025-10-21', // Diwali — Laxmi Pujan (NSE closed; Muhurat trading held separately per NSE circular CMTR65587)
    '2025-10-22', // Diwali — Balipratipada
    '2025-11-05', // Prakash Gurpurb Sri Guru Nanak Dev
    '2025-12-25', // Christmas
  ],
  '2026': [
    // Official 15 weekday trading holidays for 2026 per NSE circular NSE/CMTR/71775 (Dec 12, 2025).
    // Note: Weekend holidays (Mahashivratri Feb 15 Sun, Id-Ul-Fitr Mar 21 Sat, Independence Day Aug 15 Sat,
    // and Diwali Laxmi Pujan Nov 8 Sun) fall on Sat/Sun and are omitted from weekday closures.
    // Muhurat trading on Nov 8 (Sun) is conducted as a separate 1-hour special session.
    '2026-01-26', // Republic Day (Monday)
    '2026-03-03', // Holi (Tuesday)
    '2026-03-26', // Shri Ram Navami (Thursday)
    '2026-03-31', // Shri Mahavir Jayanti (Tuesday)
    '2026-04-03', // Good Friday (Friday)
    '2026-04-14', // Dr. Baba Saheb Ambedkar Jayanti (Tuesday)
    '2026-05-01', // Maharashtra Day (Friday)
    '2026-05-28', // Bakri Id (Thursday)
    '2026-06-26', // Muharram (Friday)
    '2026-09-14', // Ganesh Chaturthi (Monday)
    '2026-10-02', // Mahatma Gandhi Jayanti (Friday)
    '2026-10-20', // Dussehra / Vijaya Dashami (Tuesday)
    '2026-11-10', // Diwali-Balipratipada (Tuesday)
    '2026-11-24', // Prakash Gurpurb Sri Guru Nanak Dev (Tuesday)
    '2026-12-25', // Christmas (Friday)
  ],
  '2027': [
    // Official BSE 2027 Trading Holidays (Equity & Equity Derivatives Segments) — weekday holidays only.
    // Weekend holidays excluded: 2027-03-06 Mahashivratri (Sat), 2027-05-01 Maharashtra Day (Sat),
    // 2027-08-15 Independence Day (Sun), 2027-09-04 Ganesh Chaturthi (Sat), 2027-10-02 Gandhi Jayanti (Sat),
    // 2027-10-09 Dussehra (Sat), 2027-10-30 Diwali-Balipratipada (Sat), 2027-11-14 Guru Nanak Dev (Sun),
    // 2027-12-25 Christmas (Sat).
    '2027-01-26', // Republic Day (Tuesday)
    '2027-03-10', // Ramzan Id (Id-Ul-Fitr) (Wednesday)
    '2027-03-22', // Holi (Monday)
    '2027-03-26', // Good Friday (Friday)
    '2027-04-14', // Dr. Babasaheb Ambedkar Jayanti (Wednesday)
    '2027-04-15', // Shri Ram Navami (Thursday)
    '2027-04-19', // Shri Mahavir Jayanti (Monday)
    '2027-05-17', // Bakri Id (Monday)
    '2027-06-16', // Muharram (Wednesday)
    '2027-10-29', // Diwali Laxmi Pujan* / Muhurat Trading (Friday)
  ],
};

/**
 * Year holiday lists that are complete (from the official NSE circular).
 * A year that is present in NSE_HOLIDAYS_BY_YEAR but absent here is provisional
 * or partial (for example 2027, until NSE publishes its circular).
 */
const COMPLETE_HOLIDAY_YEARS = new Set(['2025', '2026', '2027']);

/** Years already warned about, so a missing list logs once and not on every call. */
const warnedMissingHolidayYears = new Set<string>();

/**
 * Returns the current date string (YYYY-MM-DD) in IST.
 * Uses Intl.DateTimeFormat (en-CA locale) to match the same approach as getISTTime()
 * and avoid the midnight boundary disagreement that manual UTC+5:30 arithmetic can cause.
 */
export function getISTDateString(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function getISTTime(date: Date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  
  const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
  const weekday = parts.find(p => p.type === 'weekday')?.value || '';
  const year = parts.find(p => p.type === 'year')?.value || '';
  const month = parts.find(p => p.type === 'month')?.value || '';
  const day = parts.find(p => p.type === 'day')?.value || '';
  
  const dateString = `${year}-${month}-${day}`;
  
  if (!NSE_HOLIDAYS_BY_YEAR[year] && !warnedMissingHolidayYears.has(year)) {
    warnedMissingHolidayYears.add(year);
    // Every trading-day check in the app (BTST execution window, journal snapshot
    // backfill, overnight signal freeze state) silently degrades to "every day is a
    // trading day" when this fires. NSE typically publishes next year's holiday circular
    // in Nov/Dec of the prior year — check https://www.nseindia.com/resources/exchange-communication-holidays
    // and add a new entry to NSE_HOLIDAYS_BY_YEAR above when it's out.
    console.warn(`[WARNING] No holiday list defined for year ${year}. Holiday calculations will be inaccurate.`);
  }
  const holidays = NSE_HOLIDAYS_BY_YEAR[year] || [];
  const isHoliday = holidays.includes(dateString);
  const isWeekend = weekday === 'Saturday' || weekday === 'Sunday';
  const isTradingDay = !isWeekend && !isHoliday;
  
  return {
    hour,
    minute,
    weekday,
    dateString,
    totalMinutes: hour * 60 + minute,
    isWeekend,
    isHoliday,
    isTradingDay
  };
}

export interface HolidayCalendarStatus {
  currentYear: string;
  currentYearStatus: 'complete' | 'partial' | 'missing';
  nextYear: string;
  nextYearStatus: 'complete' | 'partial' | 'missing';
  warnings: string[];
}

/**
 * Reports whether the NSE holiday list is complete for the current year and the
 * next year. Health checks use this to show missing or provisional holidays
 * before they make trading-day checks wrong.
 */
export function getHolidayCalendarStatus(date: Date = new Date()): HolidayCalendarStatus {
  const year = getISTTime(date).dateString.slice(0, 4);
  const nextYear = String(Number(year) + 1);
  const statusOf = (y: string): 'complete' | 'partial' | 'missing' =>
    COMPLETE_HOLIDAY_YEARS.has(y)
      ? 'complete'
      : NSE_HOLIDAYS_BY_YEAR[y]?.length
        ? 'partial'
        : 'missing';
  const currentYearStatus = statusOf(year);
  const nextYearStatus = statusOf(nextYear);
  const warnings: string[] = [];
  if (currentYearStatus !== 'complete') {
    warnings.push(`NSE holiday list for ${year} is ${currentYearStatus}. Trading-day checks may be wrong.`);
  }
  if (nextYearStatus !== 'complete') {
    warnings.push(`NSE holiday list for ${nextYear} is ${nextYearStatus}. Update it after NSE publishes the circular.`);
  }
  return { currentYear: year, currentYearStatus, nextYear, nextYearStatus, warnings };
}

/** Returns true if date is an NSE trading day (not a weekend and not an NSE holiday). */
export function isNseTradingDay(date: Date = new Date()): boolean {
  return getISTTime(date).isTradingDay;
}

/**
 * Returns the last `count` NSE trading days (YYYY-MM-DD strings) in chronological order
 * (oldest to newest), ending on or before `asOf` (inclusive of `asOf` if it is a trading day).
 */
export function getRecentNseTradingDays(count: number, asOf: Date = new Date()): string[] {
  if (count <= 0) return [];

  const tradingDays: string[] = [];
  const candidate = new Date(asOf.getTime());
  // Bounded iteration guard: allow enough calendar days to bridge long holiday clusters (e.g., 4x count, min 30)
  const maxIterations = Math.max(count * 4, 30);
  let iterations = 0;

  while (tradingDays.length < count && iterations < maxIterations) {
    const { isTradingDay, dateString } = getISTTime(candidate);
    if (isTradingDay) {
      tradingDays.push(dateString);
    }
    candidate.setDate(candidate.getDate() - 1);
    iterations++;
  }

  return tradingDays.reverse();
}

/**
 * Returns the next NSE trading day (YYYY-MM-DD string) strictly after `asOf`.
 * Skips weekends and official NSE holidays.
 * Accepts either a Date object or a YYYY-MM-DD string.
 */
export function getNextNseTradingDay(asOf: Date | string = new Date()): string {
  let candidate: Date;
  if (typeof asOf === 'string') {
    const [y, m, d] = asOf.split('-').map(Number);
    candidate = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  } else {
    const istDate = getISTDateString(asOf);
    const [y, m, d] = istDate.split('-').map(Number);
    candidate = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  }
  const maxIterations = 30; // Bridge long holiday clusters
  let iterations = 0;

  while (iterations < maxIterations) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
    const { isTradingDay, dateString } = getISTTime(candidate);
    if (isTradingDay) {
      return dateString;
    }
    iterations++;
  }

  // Fallback to next calendar day
  candidate.setUTCDate(candidate.getUTCDate() + 1);
  return getISTDateString(candidate);
}

/**
 * Returns true when `date` is an NSE trading day AND the next trading day is at least
 * 3 calendar days later (e.g. Fridays, or a Thursday before a Friday holiday such as
 * Thu 2026-12-24 before Christmas). Returns false on non-trading days and for 2-day
 * gaps such as a Monday before a Tuesday holiday.
 */
export function isWeekendGapDay(date: Date | string = new Date()): boolean {
  const dateStr = typeof date === 'string' ? date : getISTDateString(date);
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return false;
  const noonUtc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  if (!isNseTradingDay(noonUtc)) return false;

  const nextDateStr = getNextNseTradingDay(dateStr);
  const [ny, nm, nd] = nextDateStr.split('-').map(Number);
  if (!ny || !nm || !nd) return false;
  const diffDays = Math.round(
    (Date.UTC(ny, nm - 1, nd) - Date.UTC(y, m - 1, d)) / 86_400_000
  );
  return diffDays >= 3;
}

function toTotalMinutes(hour: number, minute: number): number {
  return hour * 60 + minute;
}

/** Format minute-of-day as HH:MM (values must come from BTST_WINDOWS / MARKET_SESSION). */
export function formatIstHm(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatIstClock(parts: { hour: number; minute: number }): string {
  return formatIstHm(toTotalMinutes(parts.hour, parts.minute));
}

const MARKET_PRE_OPEN_MIN = toTotalMinutes(
  MARKET_SESSION.PRE_OPEN.hour,
  MARKET_SESSION.PRE_OPEN.minute
);
const MARKET_OPEN_MIN = toTotalMinutes(MARKET_SESSION.OPEN.hour, MARKET_SESSION.OPEN.minute);
const MARKET_CLOSE_MIN = toTotalMinutes(MARKET_SESSION.CLOSE.hour, MARKET_SESSION.CLOSE.minute);

const DISCOVERY_START_MIN = toTotalMinutes(
  BTST_WINDOWS.DISCOVERY_START.hour,
  BTST_WINDOWS.DISCOVERY_START.minute
);
const CLOSING_WINDOW_START_MIN = toTotalMinutes(
  BTST_WINDOWS.CLOSING_WINDOW_START.hour,
  BTST_WINDOWS.CLOSING_WINDOW_START.minute
);
const RULE5_END_EXCLUSIVE_MIN = toTotalMinutes(
  BTST_WINDOWS.RULE5_END_EXCLUSIVE.hour,
  BTST_WINDOWS.RULE5_END_EXCLUSIVE.minute
);
const CONFIRM_START_MIN = toTotalMinutes(
  BTST_WINDOWS.CONFIRM_START.hour,
  BTST_WINDOWS.CONFIRM_START.minute
);
const DISCOVERY_END_MIN = toTotalMinutes(
  BTST_WINDOWS.DISCOVERY_END_EXCLUSIVE.hour,
  BTST_WINDOWS.DISCOVERY_END_EXCLUSIVE.minute
);
const JOURNAL_START_MIN = toTotalMinutes(
  BTST_WINDOWS.JOURNAL_START.hour,
  BTST_WINDOWS.JOURNAL_START.minute
);
const JOURNAL_END_MIN = toTotalMinutes(
  BTST_WINDOWS.JOURNAL_END_INCLUSIVE.hour,
  BTST_WINDOWS.JOURNAL_END_INCLUSIVE.minute
);

/** Derived IST minute-of-day bounds (from trading-constants only). */
export const BTST_WINDOW_MINUTES = {
  MARKET_PRE_OPEN: MARKET_PRE_OPEN_MIN,
  MARKET_OPEN: MARKET_OPEN_MIN,
  MARKET_CLOSE: MARKET_CLOSE_MIN,
  DISCOVERY_START: DISCOVERY_START_MIN,
  CLOSING_WINDOW_START: CLOSING_WINDOW_START_MIN,
  CONFIRM_START: CONFIRM_START_MIN,
  DISCOVERY_END: DISCOVERY_END_MIN,
  JOURNAL_START: JOURNAL_START_MIN,
  JOURNAL_END: JOURNAL_END_MIN,
} as const;

/**
 * True when a 5m bar's IST open minute-of-day falls in the profile Rule5 window
 * [rule5Start, rule5EndExclusive) — EOD liquidity for BTST/STBT Rule 5.
 * Under CONTINUOUS this is [15:15, 15:30); under CLOSING_AUCTION [15:00, 15:15).
 * Uses RULE5_END_EXCLUSIVE (not MARKET_CLOSE) so CAS profile cutover stays correct.
 */
export function isInClosingLiquidityWindow(barOpenMinuteOfDay: number): boolean {
  return barOpenMinuteOfDay >= CLOSING_WINDOW_START_MIN && barOpenMinuteOfDay < RULE5_END_EXCLUSIVE_MIN;
}

/**
 * Exchange session state (CAS-aware). Prefer this for new code.
 * Pass MarketSessionContext so ineligible symbols keep a continuous cash day
 * even when MARKET_PROFILE=CLOSING_AUCTION.
 *
 * Under CONTINUOUS (or ineligible ctx): never emits CAS / FNO_ONLY.
 */
export type SessionState = 'PREOPEN' | 'LIVE' | 'CAS' | 'FNO_ONLY' | 'CLOSED';

export function getSessionState(
  date: Date = new Date(),
  ctx?: MarketSessionContext
): SessionState {
  const { totalMinutes, isTradingDay } = getISTTime(date);
  if (!isTradingDay) return 'CLOSED';

  const clocks = clocksForContext(ctx);
  const preOpen = toProfileTotalMinutes(clocks.preOpen);
  const open = toProfileTotalMinutes(clocks.cashOpen);
  const contEnd = toProfileTotalMinutes(clocks.cashContinuousEnd);
  const casEnd = toProfileTotalMinutes(clocks.casEnd);
  const fnoEnd = toProfileTotalMinutes(clocks.fnoSessionEnd);

  const useCasPhases =
    clocks.id === 'CLOSING_AUCTION' && (ctx == null || ctx.supportsClosingAuction);

  if (totalMinutes >= open && totalMinutes < contEnd) return 'LIVE';
  if (totalMinutes >= preOpen && totalMinutes < open) return 'PREOPEN';

  if (useCasPhases) {
    if (totalMinutes >= contEnd && totalMinutes < casEnd) return 'CAS';
    if (totalMinutes >= casEnd && totalMinutes < fnoEnd) return 'FNO_ONLY';
  }

  return 'CLOSED';
}

/**
 * True when continuous breakout Telegram should be suppressed for this context.
 * Only active under CLOSING_AUCTION for symbols with supportsClosingAuction.
 */
export function shouldFreezeBreakouts(
  date: Date = new Date(),
  ctx?: MarketSessionContext
): boolean {
  const clocks = clocksForContext(ctx);
  if (!clocks.freezeBreakoutsAfterContinuousEnd) return false;
  if (ctx && !ctx.supportsClosingAuction) return false;

  const { totalMinutes, isTradingDay } = getISTTime(date);
  if (!isTradingDay) return true;
  return totalMinutes >= toProfileTotalMinutes(clocks.cashContinuousEnd);
}

/** IST minute-of-day for a Unix timestamp (seconds). */
export function istMinuteOfDayFromUnixSec(unixSec: number): number {
  const d = new Date(unixSec * 1000);
  const parts = getISTTime(d);
  return parts.totalMinutes;
}

/** Preformatted HH:MM labels for UI/cron messages (derived — no clock literals here). */
export const BTST_CLOCK = {
  preOpen: formatIstHm(MARKET_PRE_OPEN_MIN),
  marketOpen: formatIstHm(MARKET_OPEN_MIN),
  marketClose: formatIstHm(MARKET_CLOSE_MIN),
  discoveryStart: formatIstHm(DISCOVERY_START_MIN),
  confirmStart: formatIstHm(CONFIRM_START_MIN),
  discoveryEnd: formatIstHm(DISCOVERY_END_MIN),
  journalStart: formatIstHm(JOURNAL_START_MIN),
  journalEnd: formatIstHm(JOURNAL_END_MIN),
} as const;

/** HHMM integer form for UI comparisons (e.g. hour*100+minute). */
export const BTST_HHMM = {
  preOpen: MARKET_SESSION.PRE_OPEN.hour * 100 + MARKET_SESSION.PRE_OPEN.minute,
  marketOpen: MARKET_SESSION.OPEN.hour * 100 + MARKET_SESSION.OPEN.minute,
  /** Exclusive end of cash session — matches isMarketOpen [open, close). */
  marketClose: MARKET_SESSION.CLOSE.hour * 100 + MARKET_SESSION.CLOSE.minute,
  discoveryStart: BTST_WINDOWS.DISCOVERY_START.hour * 100 + BTST_WINDOWS.DISCOVERY_START.minute,
  confirmStart: BTST_WINDOWS.CONFIRM_START.hour * 100 + BTST_WINDOWS.CONFIRM_START.minute,
  discoveryEnd: BTST_WINDOWS.DISCOVERY_END_EXCLUSIVE.hour * 100 + BTST_WINDOWS.DISCOVERY_END_EXCLUSIVE.minute,
  journalEnd: BTST_WINDOWS.JOURNAL_END_INCLUSIVE.hour * 100 + BTST_WINDOWS.JOURNAL_END_INCLUSIVE.minute,
} as const;

/**
 * Site-wide NSE cash-session phase (IST):
 * - CLOSED: weekend / holiday / before 09:00 / at-or-after 15:30
 * - PRESESSION: [09:00, 09:15)
 * - LIVE: [09:15, 15:30)
 */
export type CashSessionState = 'CLOSED' | 'PRESESSION' | 'LIVE';

export function getCashSessionState(date: Date = new Date()): CashSessionState {
  const { totalMinutes, isTradingDay } = getISTTime(date);
  if (!isTradingDay) return 'CLOSED';
  if (totalMinutes >= MARKET_OPEN_MIN && totalMinutes < MARKET_CLOSE_MIN) return 'LIVE';
  if (totalMinutes >= MARKET_PRE_OPEN_MIN && totalMinutes < MARKET_OPEN_MIN) return 'PRESESSION';
  return 'CLOSED';
}

/** True during pre-session [09:00, 09:15) IST on a trading day. */
export function isPreSession(date: Date = new Date()): boolean {
  return getCashSessionState(date) === 'PRESESSION';
}

export function isMarketOpen(date: Date = new Date()): boolean {
  return getCashSessionState(date) === 'LIVE';
}

export function isTodayCandleClosed(date: Date = new Date()): boolean {
  const { isTradingDay, totalMinutes } = getISTTime(date);
  if (!isTradingDay) return true;
  return totalMinutes >= MARKET_CLOSE_MIN;
}

export type BtstWindowState = 'DISCOVERING' | 'ACTIVE' | 'FROZEN';

/**
 * Overnight / BTST phase for a trading day (from BTST_WINDOWS):
 * - DISCOVERING: [DISCOVERY_START, CONFIRM_START)
 * - ACTIVE: [CONFIRM_START, DISCOVERY_END_EXCLUSIVE)
 * - FROZEN: otherwise (or non-trading day)
 */
export function getBtstWindowState(date: Date = new Date()): BtstWindowState {
  const { isTradingDay, totalMinutes } = getISTTime(date);
  if (!isTradingDay) return 'FROZEN';
  if (totalMinutes >= DISCOVERY_START_MIN && totalMinutes < CONFIRM_START_MIN) {
    return 'DISCOVERING';
  }
  if (totalMinutes >= CONFIRM_START_MIN && totalMinutes < DISCOVERY_END_MIN) {
    return 'ACTIVE';
  }
  return 'FROZEN';
}

/** True during [DISCOVERY_START, DISCOVERY_END_EXCLUSIVE) on a trading day. */
export function isBtstDiscoveryOpen(date: Date = new Date()): boolean {
  const state = getBtstWindowState(date);
  return state === 'DISCOVERING' || state === 'ACTIVE';
}

/** True during [CONFIRM_START, DISCOVERY_END_EXCLUSIVE) on a trading day. */
export function isBtstConfirmOpen(date: Date = new Date()): boolean {
  return getBtstWindowState(date) === 'ACTIVE';
}

/** True during [JOURNAL_START, JOURNAL_END_INCLUSIVE] on a trading day. */
export function isBtstJournalWindowOpen(date: Date = new Date()): boolean {
  const { isTradingDay, totalMinutes } = getISTTime(date);
  if (!isTradingDay) return false;
  return totalMinutes >= JOURNAL_START_MIN && totalMinutes <= JOURNAL_END_MIN;
}

// ──────────────────────────────────────────────────────────────────────────────
// Step 2: Pace-Normalised Volume — session progress & expected-volume curve
// ──────────────────────────────────────────────────────────────────────────────

/** NSE equity cash session: 09:15–15:30 IST = minuteOfDay 555–930 = 375 minutes. */
export const EQUITY_SESSION_START_MIN = 555;
export const EQUITY_SESSION_END_MIN = 930;
export const EQUITY_SESSION_MINUTES = EQUITY_SESSION_END_MIN - EQUITY_SESSION_START_MIN; // 375

/** Opening range completes at 09:30 IST = minuteOfDay 570. Before this, pace adjustment is bypassed. */
export const OPENING_RANGE_COMPLETE_MIN = 570;

/**
 * Fraction of the NSE equity session elapsed at a given minute-of-day.
 * Returns null outside market hours; clamped to [0, 1] within.
 */
export function sessionProgress(minuteOfDay: number): number | null {
  if (minuteOfDay < EQUITY_SESSION_START_MIN || minuteOfDay > EQUITY_SESSION_END_MIN) return null;
  return (minuteOfDay - EQUITY_SESSION_START_MIN) / EQUITY_SESSION_MINUTES;
}

/**
 * Expected fraction of full-day volume consumed by a given minute-of-day.
 * Continuous piecewise-linear curve fitted to typical NSE intraday seasonality:
 *   - Progress <= 0.50 (09:15–12:22 IST): linear from floor (0.05) to middayFraction (0.48).
 *   - Progress > 0.50 (12:22–15:30 IST): linear from middayFraction (0.48) to 1.00.
 *   - Outside session: returns 1.0 (raw volume).
 *
 * Refit coefficients with telemetry-fitted values after >= 2 trading days of
 * VolumeTelemetry data:
 *   SELECT minuteOfDay, avg(rawRatio), count(*)
 *   FROM "VolumeTelemetry"
 *   WHERE rangeProvenance = 'FYERS_QUOTE'
 *   GROUP BY minuteOfDay ORDER BY minuteOfDay;
 */
export function expectedVolumeFraction(minuteOfDay: number): number {
  const progress = sessionProgress(minuteOfDay);
  if (progress === null) return 1.0;

  // Two linear segments (not a U-curve): continuous from 09:15, no step at 09:30. Against the empirical
  // v2 curve (src/lib/volume-curve-v2.ts) it under-states early volume (~0.05 vs ~0.13 at 09:35), so the v1
  // pace ratio is inflated ~2.5x in the first half hour. Reason FEATURE_PACE_VOLUME stays off.
  const floor = 0.05;          // expected fraction at session open (09:15 IST)
  const middayFraction = 0.48; // expected fraction at session midpoint (~12:22 IST)
  const middayProgress = 0.50; // progress at midpoint

  if (progress <= middayProgress) {
    return Math.max(floor, middayFraction * (progress / middayProgress));
  }
  return Math.min(
    1.0,
    middayFraction + (1.0 - middayFraction) * ((progress - middayProgress) / (1.0 - middayProgress)),
  );
}

/**
 * Returns history with the in-progress IST daily candle removed when the session
 * is still open. Completed-session ATR/CPR classification must not use today's
 * partial high/low/close.
 *
 * Historical replay (`asOfDate` provided): treats the asOfDate bar as final and
 * returns the full array unchanged. The early return is intentional — do NOT
 * remove it. The `todayStr` assignment above is kept for the live path's
 * end-of-function check only.
 */
export function getCompletedHistory<T extends { date: string }>(
  history: T[],
  asOfDate?: string
): T[] {
  if (!history.length) return history;
  const todayStr = asOfDate || getISTDateString();
  const last = history[history.length - 1];
  // H-2: Historical replay — asOfDate bar is the final candle; return as-is.
  // This is deliberate: backtests need the replay date's OHLC for CPR/ATR.
  if (asOfDate) return history;
  if (last.date === todayStr && !isTodayCandleClosed()) {
    return history.slice(0, -1);
  }
  return history;
}

/**
 * Returns only completed history bars strictly before `asOfDate` (`h.date < asOfDate`).
 * Used by replay/backtest paths to prevent look-ahead bias into the evaluated day's bar.
 */
export function getCompletedHistoryBefore<T extends { date: string }>(
  history: T[],
  asOfDate: string
): T[] {
  if (!history.length) return history;
  return history.filter((h) => h.date < asOfDate);
}

// ──────────────────────────────────────────────────────────────────────────────
// Step 3: Opening Range Breakout (ORB) Helpers
// ──────────────────────────────────────────────────────────────────────────────

export interface OpeningRange {
  orHigh: number;
  orLow: number;
  orMidpoint: number;
  orRange: number;
}

/**
 * Derives Opening Range from the first 15m candle of the session (09:15–09:30 IST).
 * - Returns null before 09:30 IST during a live trading day (range not complete yet).
 * - Returns null if the opening candle is missing or invalid (no session H/L fallback, preventing masking missing OR data).
 */
export function getOpeningRange(
  openingCandle15m?: { open: number; high: number; low: number; close: number } | null,
  now?: Date,
  asOfDate?: string
): OpeningRange | null {
  // Before 09:30 IST on a live trading day, the 15-minute Opening Range is not complete yet.
  if (!asOfDate && now) {
    const { isTradingDay, totalMinutes } = getISTTime(now);
    if (isTradingDay && totalMinutes < OPENING_RANGE_COMPLETE_MIN) {
      return null;
    }
  }

  if (
    openingCandle15m &&
    typeof openingCandle15m.high === 'number' &&
    typeof openingCandle15m.low === 'number' &&
    openingCandle15m.high > 0 &&
    openingCandle15m.low > 0 &&
    openingCandle15m.high >= openingCandle15m.low
  ) {
    const orHigh = openingCandle15m.high;
    const orLow = openingCandle15m.low;
    return {
      orHigh,
      orLow,
      orMidpoint: Number(((orHigh + orLow) / 2).toFixed(2)),
      orRange: Number((orHigh - orLow).toFixed(2)),
    };
  }

  return null;
}

/**
 * True while NEW ORB signals/setups may be generated. On a live trading day the window closes at
 * ORB_CUTOFF_MINUTE (11:30 IST): true for minutes < cut-off, false from 11:30 onward.
 * Replay (asOfDate set) and calls without a clock bypass the cut-off, matching getOpeningRange's convention.
 * This gates signal GENERATION only; ORB alerts sent earlier stay tracked by the staleness gate, and
 * opening-range levels (orHigh/orLow) are still populated on results.
 */
export function isOrbWindowOpen(now?: Date, asOfDate?: string): boolean {
  if (asOfDate || !now) return true;
  const { isTradingDay, totalMinutes } = getISTTime(now);
  if (!isTradingDay) return true;
  return totalMinutes < ORB_CUTOFF_MINUTE;
}

/**
 * Checks whether price has broken out of the Opening Range with dual volume confirmation:
 * 1. Pace-normalised volumeRatio >= minVolumeRatio (default BREAKOUT_RATIO = 1.5)
 * 2. Absolute sanity floor rawVolumeRatio >= minRawVolumeRatio (default 0.08, ~8% of 20D volume)
 *    to prevent low-liquidity stocks from triggering on 20x morning pace amplification.
 */
export function isOrbBreakout(
  ltp: number,
  orHigh: number,
  orLow: number,
  volumeRatio: number,
  minVolumeRatio: number = VOLUME_THRESHOLDS.BREAKOUT_RATIO,
  rawVolumeRatio?: number,
  minRawVolumeRatio: number = 0.08
): 'LONG' | 'SHORT' | null {
  if (volumeRatio < minVolumeRatio) return null;
  if (rawVolumeRatio !== undefined && rawVolumeRatio < minRawVolumeRatio) return null;
  if (orHigh <= 0 || orLow <= 0 || orHigh < orLow) return null;
  if (ltp > orHigh) return 'LONG';
  if (ltp < orLow) return 'SHORT';
  return null;
}
