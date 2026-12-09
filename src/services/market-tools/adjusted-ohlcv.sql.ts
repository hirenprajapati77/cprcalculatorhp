/**
 * Corporate-action-adjusted DailyOhlcv for Market Tools.
 *
 * WHY: DailyOhlcv stores raw NSE bhavcopy prints. After a split or bonus the pre-event bars stay
 * at the old price scale, so window maxima/minima and moving averages that span the ex-date are
 * wrong. Example: after a 1:1 bonus every prior high is 2× today's price, so the stock cannot show
 * a 52-week/multi-year breakout for years; its MA200 sits 2× above price; today's close can print
 * a false 52-week low. Reverse splits do the opposite (false breakouts).
 *
 * HOW: NSE's bhavcopy previous close (PrvsClsgPric → "prevClose") is exchange-adjusted on the
 * ex-date, while the prior row's raw close is not. Their ratio r_t = prevClose_t / close_{t−1}
 * is therefore the corporate-action factor (1.0 on ordinary days). Every bar s is back-adjusted by
 * the product of all later factors: adj(s) = Π_{t>s} r_t = exp(T − F(s)), where F is the running
 * sum of ln r and T its total — computed with ASC windows only (no extra DESC sort).
 *
 * Guards:
 *  - |ln r| must exceed ln(1 + CA_RATIO_THRESHOLD) (5%): ordinary dividends and rounding are
 *    ignored; the smallest common bonus (1:10, r = 0.909) is still caught.
 *  - The previous row must be the immediately preceding trading date of the EQ universe, so a
 *    per-symbol gap (series switched to BE/BZ, suspension) is never mistaken for a corporate action.
 *    Note: a wholly missing ingest day is NOT detected by the date-adjacency guard, so CaRatios
 *    also requires the ratio to be within 2% of a clean split/bonus ratio.
 *  - The most recent bar always has factor 1, so "today's" values are unchanged.
 *
 * Momentum Leaders already compounds returns from prevClose and needs no change.
 */
import { Prisma } from '@prisma/client';

/** Minimum |prevClose / previous close − 1| treated as a corporate action. */
export const CA_RATIO_THRESHOLD = 0.05;

/**
 * Clean split/bonus ratios (prevClose / prev_row_close) accepted within 2% tolerance:
 * - Splits: 1:2 (0.5), 1:3 (1/3), 1:4 (0.25), 1:5 (0.2), 1:10 (0.1), 1:20 (0.05)
 * - Reverse splits: 2:1 (2), 3:1 (3), 4:1 (4), 5:1 (5), 10:1 (10)
 * - Bonuses: 1:10 (10/11), 1:6 (6/7), 1:5 (5/6), 1:4 (4/5), 1:3 (3/4), 1:2 (2/3), 3:2 (0.4)
 * - Consolidations / odd ratios: 3:2 (1.5), 5:4 (1.25)
 */
export const CA_CLEAN_RATIOS = [
  0.5,
  1 / 3,
  0.25,
  0.2,
  0.1,
  0.05,
  2 / 3,
  0.75,
  0.8,
  5 / 6,
  6 / 7,
  10 / 11,
  0.4,
  2,
  3,
  4,
  5,
  10,
  1.5,
  1.25,
] as const;

const LN_UPPER = Math.log(1 + CA_RATIO_THRESHOLD);

/**
 * CTE list (without the leading WITH) exposing "AdjustedOhlcv":
 *   symbol, series, date, "prevClose", open, high, low, close, volume, adj_factor
 * where OHLC are back-adjusted (× adj_factor), volume is share-adjusted (÷ adj_factor) and
 * "prevClose" is the raw exchange value.
 */
export function adjustedOhlcvCtes(opts: { fromDate: string; toDate?: string; symbols?: string[] }): Prisma.Sql {
  const symbolFilter =
    opts.symbols && opts.symbols.length > 0 ? Prisma.sql`AND d.symbol IN (${Prisma.join(opts.symbols)})` : Prisma.empty;
  const toFilterDates = opts.toDate ? Prisma.sql`AND date <= ${opts.toDate}` : Prisma.empty;
  const toFilterRows = opts.toDate ? Prisma.sql`AND d.date <= ${opts.toDate}` : Prisma.empty;
  return Prisma.sql`
    "CaTradingDates" AS (
      SELECT date, ROW_NUMBER() OVER (ORDER BY date) AS di
      FROM (
        SELECT DISTINCT date FROM "DailyOhlcv"
        WHERE series = 'EQ' AND date >= ${opts.fromDate} ${toFilterDates}
      ) x
    ),
    "CaRawSeries" AS (
      SELECT
        d.symbol, d.series, d.date, d.open, d.high, d.low, d.close, d."prevClose", d.volume, t.di,
        LAG(d.close) OVER (PARTITION BY d.symbol ORDER BY d.date) AS prev_row_close,
        LAG(t.di)    OVER (PARTITION BY d.symbol ORDER BY d.date) AS prev_di
      FROM "DailyOhlcv" d
      JOIN "CaTradingDates" t ON t.date = d.date
      WHERE d.series = 'EQ' AND d.date >= ${opts.fromDate} ${toFilterRows} ${symbolFilter}
    ),
    "CaRatios" AS (
      SELECT *,
        CASE
          WHEN prev_di = di - 1
           AND prev_row_close > 0
           AND "prevClose" > 0
           AND ABS(LN("prevClose" / prev_row_close)) > ${LN_UPPER}
           AND EXISTS (
             SELECT 1
             FROM (VALUES ${Prisma.join(CA_CLEAN_RATIOS.map((r) => Prisma.sql`(${r})`))}) AS cr(r)
             WHERE ABS(("prevClose" / prev_row_close) / cr.r - 1) <= 0.02
           )
          THEN LN("prevClose" / prev_row_close)
          ELSE 0
        END AS ln_ca
      FROM "CaRawSeries"
    ),
    "AdjustedOhlcv" AS (
      SELECT
        symbol, series, date, "prevClose",
        open  * adj_factor AS open,
        high  * adj_factor AS high,
        low   * adj_factor AS low,
        close * adj_factor AS close,
        volume / adj_factor AS volume,
        adj_factor
      FROM (
        SELECT *,
          EXP(
            SUM(ln_ca) OVER (PARTITION BY symbol)
            - SUM(ln_ca) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
          ) AS adj_factor
        FROM "CaRatios"
      ) f
    )`;
}

/**
 * Multi-Year Breakout: trailing window highs on adjusted history (current day excluded).
 *
 * Only the latest bar per symbol is needed, so window maxima are computed as ONE aggregate pass
 * over a descending row number (rn = 1 is the latest bar) instead of sliding-window MAX() on
 * every historical row (PostgreSQL recomputes moving MAX per row: O(rows × window)). The frames
 * are identical to the previous "N PRECEDING AND 1 PRECEDING" windows evaluated at the latest row:
 *   249 PRECEDING..1 PRECEDING  ≡  rn BETWEEN 2 AND 250, etc.
 */
export function buildMultiYearBreakoutQuery(oldestDate: string, latestDate: string): Prisma.Sql {
  return Prisma.sql`
    WITH ${adjustedOhlcvCtes({ fromDate: oldestDate, toDate: latestDate })},
    "Ranked" AS (
      SELECT symbol, date, open, high, low, close, "prevClose", volume,
        ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY date DESC) AS rn
      FROM "AdjustedOhlcv"
    ),
    "Agg" AS (
      SELECT symbol,
        COUNT(*) AS "historyDays",
        AVG(volume) FILTER (WHERE rn BETWEEN 2 AND 21) AS "avgVol20",
        MAX(high) FILTER (WHERE rn BETWEEN 2 AND 250) AS "high1Y",
        MAX(high) FILTER (WHERE rn BETWEEN 2 AND 500) AS "high2Y",
        MAX(high) FILTER (WHERE rn BETWEEN 2 AND 750) AS "high3Y",
        MAX(high) FILTER (WHERE rn BETWEEN 2 AND 1250) AS "high5Y",
        MAX(high) FILTER (WHERE rn BETWEEN 2 AND 2500) AS "high10Y",
        MAX(high) FILTER (WHERE rn >= 2) AS "highATH"
      FROM "Ranked"
      GROUP BY symbol
    )
    SELECT r.symbol, r.open, r.high, r.low, r.close, r."prevClose", r.volume,
      a."avgVol20", a."historyDays", a."high1Y", a."high2Y", a."high3Y", a."high5Y", a."high10Y", a."highATH"
    FROM "Ranked" r
    JOIN "Agg" a ON a.symbol = r.symbol
    WHERE r.rn = 1 AND r.date = ${latestDate}`;
}

/** Pattern Breakout step 1: 52-week high (prior 249 sessions, as before) + 20-day avg volume on adjusted history. */
export function buildPatternBreakoutCandidatesQuery(oldestDate: string, latestDate: string): Prisma.Sql {
  return Prisma.sql`
    WITH ${adjustedOhlcvCtes({ fromDate: oldestDate, toDate: latestDate })},
    "Ranked" AS (
      SELECT symbol, date, close, "prevClose", volume, high,
        ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY date DESC) AS rn
      FROM "AdjustedOhlcv"
    ),
    "Agg" AS (
      SELECT symbol,
        COUNT(*) AS "historyDays",
        MAX(high) FILTER (WHERE rn BETWEEN 2 AND 250) AS "high52w",
        AVG(volume) FILTER (WHERE rn BETWEEN 2 AND 21) AS "avgVol20"
      FROM "Ranked"
      GROUP BY symbol
    )
    SELECT r.symbol, r.close, r."prevClose", r.volume, a."historyDays", a."high52w", a."avgVol20"
    FROM "Ranked" r
    JOIN "Agg" a ON a.symbol = r.symbol
    WHERE r.rn = 1 AND r.date = ${latestDate}`;
}

/** Pattern Breakout step 2: adjusted candle series for pattern detection (trailing ~150 calendar days). */
export function buildPatternBreakoutCandlesQuery(symbols: string[], fromDate: string, latestDate: string): Prisma.Sql {
  return Prisma.sql`
    WITH ${adjustedOhlcvCtes({ fromDate, toDate: latestDate, symbols })}
    SELECT symbol, date, open, high, low, close, volume
    FROM "AdjustedOhlcv"
    ORDER BY symbol ASC, date ASC`;
}

/** Market Breadth: SMA 10/20/50/200 and 52-week high/low per symbol on adjusted history. */
export function buildMarketBreadthQuery(p: {
  oldestDate: string;
  latestDate: string;
  d10: string;
  d20: string;
  d50: string;
  d200: string;
}): Prisma.Sql {
  return Prisma.sql`
    WITH ${adjustedOhlcvCtes({ fromDate: p.oldestDate, toDate: p.latestDate })}
    SELECT
      t.symbol, t.open, t.high, t.low, t.close, t."prevClose", t.volume,
      ((t.close - t."prevClose") / NULLIF(t."prevClose", 0)) * 100 as "changePct",
      a.history_days as "historyDays",
      CASE WHEN a.cnt10 >= 10 THEN a.ma10 ELSE NULL END as ma10,
      CASE WHEN a.cnt20 >= 20 THEN a.ma20 ELSE NULL END as ma20,
      CASE WHEN a.cnt50 >= 50 THEN a.ma50 ELSE NULL END as ma50,
      CASE WHEN a.cnt200 >= 200 THEN a.ma200 ELSE NULL END as ma200,
      a.high52w, a.low52w
    FROM "DailyOhlcv" t
    JOIN (
      SELECT
        d.symbol,
        COUNT(*) as history_days,
        COUNT(CASE WHEN d.date >= ${p.d10} THEN 1 END) as cnt10,
        AVG(CASE WHEN d.date >= ${p.d10} THEN d.close END) as ma10,
        COUNT(CASE WHEN d.date >= ${p.d20} THEN 1 END) as cnt20,
        AVG(CASE WHEN d.date >= ${p.d20} THEN d.close END) as ma20,
        COUNT(CASE WHEN d.date >= ${p.d50} THEN 1 END) as cnt50,
        AVG(CASE WHEN d.date >= ${p.d50} THEN d.close END) as ma50,
        COUNT(CASE WHEN d.date >= ${p.d200} THEN 1 END) as cnt200,
        AVG(CASE WHEN d.date >= ${p.d200} THEN d.close END) as ma200,
        MAX(CASE WHEN d.date < ${p.latestDate} THEN d.high END) as high52w,
        MIN(CASE WHEN d.date < ${p.latestDate} THEN d.low END) as low52w
      FROM "AdjustedOhlcv" d
      GROUP BY d.symbol
    ) a ON t.symbol = a.symbol
    WHERE t.date = ${p.latestDate} AND t.series = 'EQ'`;
}
