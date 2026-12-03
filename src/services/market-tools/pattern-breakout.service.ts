import { prisma } from '@/lib/db';
import { getISTDateString } from '@/lib/market-hours';
import { cache } from '@/lib/redis';
import { withTimeout } from '@/lib/with-timeout';
import { executeGuardedQuery } from '@/lib/db-query-guard';
import { MARKET_TOOLS_QUERY_TIMEOUTS } from '@/config/trading-constants';
import {
  tryAcquireDistributedLock,
  releaseDistributedLock,
  handleLockContentionWithStaleFallback,
} from '@/lib/distributed-lock';
import {
  computeRvol,
  computeClv,
  computeRangePct,
  classifyBreakoutVpa,
  type BreakoutVpaFootprint,
} from '@/services/vpa/vpa.math';
import { getSymbolSector } from './market-breadth.service';
import { isLikelyEtfOrFund } from '@/lib/nse-fund-exclusion';
import { isValidOhlcvGeometry } from './historical-window-validation';
import { buildPatternBreakoutCandidatesQuery, buildPatternBreakoutCandlesQuery } from './adjusted-ohlcv.sql';
import {
  MARKET_TOOLS_CACHE_TTL_MS,
  MARKET_TOOLS_CACHE_TTL_SEC,
  checkCachedReportFreshness,
} from '@/lib/cache-freshness';

export interface OhlcvCandle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PatternDetails {
  type: PatternType;
  label: string;
  baseDepthPct: number;
  baseDays: number;
  confidence: number;
  description: string;
}

export interface ScoreBreakdown {
  proximityScore: number;  // 0 - 30
  volumeScore: number;     // 0 - 25
  patternScore: number;    // 0 - 25
  momentumScore: number;   // 0 - 20
  vpaModifier: number;     // -10 to +5
  totalScore: number;      // 0 - 100 (descriptive; NOT used for the tier — see qualityTier)
  /**
   * Evidence tier (EVIDENCE_V1): A+ = all 3 validated signals, A = 2, B = 1, C = 0.
   * Signals were selected on 2016–2022 NSE F&O history and confirmed out of sample on
   * 2023–2026 (docs/PATTERN_TIER_VALIDATION.md). totalScore tiers were not predictive
   * (inverted in 2016–2020).
   */
  qualityTier: 'A+' | 'A' | 'B' | 'C';
  evidenceSignals: PatternEvidenceSignal[];
  evidenceCount: number;
  tierModel: 'EVIDENCE_V1';
}

/** Validated forward-return signals (see qualityTier). */
export type PatternEvidenceSignal = 'FLAG_POLE' | 'RVOL_2_5X' | 'TREND_ALIGNED';

export function evidenceTier(count: number): 'A+' | 'A' | 'B' | 'C' {
  return count >= 3 ? 'A+' : count === 2 ? 'A' : count === 1 ? 'B' : 'C';
}

export interface PatternBreakoutStock {
  symbol: string;
  sector: string;
  close: number;
  prevClose: number;
  changePct: number;
  volume: number;
  rvol20d: number | null;
  clv: number | null;
  historyDays: number;
  high52w: number;
  distanceToHighPct: number;
  status: BreakoutStatus;
  primaryPattern: PatternType;
  primaryPatternLabel: string;
  detectedPatterns: PatternDetails[];
  scoreBreakdown: ScoreBreakdown;
  patternDetails: PatternDetails | null;
  vpaFootprint: BreakoutVpaFootprint;
}

export type PatternType = 'FLAG_POLE' | 'VCP' | 'CUP_AND_HANDLE' | 'DOUBLE_BOTTOM' | 'FLAT_BASE' | 'NONE';
export type BreakoutStatus = 'BREAKOUT' | 'NEAR_HIGH';
export type PatternTier = 'A+' | 'A' | 'B' | 'C';

export interface PatternBreakoutReport {
  date: string;
  tradingDaysAvailable: number;
  totalScanned: number;
  qualifiedCount: number;
  countsByStatus: Record<BreakoutStatus, number>;
  countsByPattern: Record<PatternType, number>;
  countsByTier: Record<PatternTier, number>;
  stocks: PatternBreakoutStock[];
  computedAt: string;
  /**
   * 'pending' when Redis cache is cold and no report has been computed yet
   * (e.g. fresh deploy, restart before the 19:15 IST precompute cron has
   * run). Distinguishes "not computed yet" from a genuine zero-signal day.
   * 'stale' when cached report trading date is older than ingested Bhavcopy.
   * 'ready' when fresh report has been computed.
   */
  status?: 'ready' | 'pending' | 'stale';
  freshness?: 'FRESH' | 'STALE' | 'PENDING';
}

let cachedReport: PatternBreakoutReport | null = null;
let lastComputedTime = 0;
const CACHE_TTL_MS = MARKET_TOOLS_CACHE_TTL_MS; // 7-day safety window (ISSUE-008)
const REDIS_TTL_SEC = MARKET_TOOLS_CACHE_TTL_SEC; // 7 days (prevents weekend cold cache)
let inFlightCompute: Promise<PatternBreakoutReport> | null = null;

export class PatternBreakoutService {
  /**
   * Save computed report to Redis cache (7-day safety TTL) and in-memory cache.
   */
  static async saveCache(report: PatternBreakoutReport): Promise<void> {
    cachedReport = report;
    lastComputedTime = Date.now();
    try {
      await cache.set('market_tools:pattern_breakout:report', JSON.stringify(report), REDIS_TTL_SEC);
    } catch {
      // Ignore cache write errors
    }
  }

  /**
   * Invalidate cached pattern breakout report in Redis and process memory.
   */
  static async invalidateCache(): Promise<void> {
    cachedReport = null;
    lastComputedTime = 0;
    try {
      await cache.del('market_tools:pattern_breakout:report');
    } catch {
      // Non-critical eviction error
    }
  }

  /**
   * Main entrypoint to get precomputed / cached pattern breakout report.
   * Enforces 250-day history depth guard and deduplicated compute.
   */
  static async getPatternBreakoutReport(forceRefresh = false): Promise<PatternBreakoutReport> {
    const now = Date.now();

    if (!forceRefresh) {
      try {
        const redisCached = await cache.get('market_tools:pattern_breakout:report');
        if (redisCached) {
          const parsed = JSON.parse(redisCached) as PatternBreakoutReport;
          cachedReport = parsed;
          const parsedTime = parsed.computedAt ? new Date(parsed.computedAt).getTime() : NaN;
          lastComputedTime = Number.isFinite(parsedTime) ? parsedTime : 0;

          const freshness = await checkCachedReportFreshness(parsed.date, lastComputedTime);
          if (freshness === 'STALE') {
            console.log(
              `[PatternBreakoutService] Serving STALE cached report (date: ${parsed.date}) while background precompute refreshes`
            );
            return {
              ...parsed,
              status: 'stale',
              freshness: 'STALE',
            };
          }
          return {
            ...parsed,
            status: parsed.status ?? 'ready',
            freshness: 'FRESH',
          };
        }
      } catch {
        // Ignore cache lookup errors
      }

      // Memory fallback if Redis is temporarily unreachable
      if (cachedReport && now - lastComputedTime < CACHE_TTL_MS) {
        const freshness = await checkCachedReportFreshness(cachedReport.date, lastComputedTime);
        if (freshness === 'STALE') {
          console.log(
            `[PatternBreakoutService] Serving STALE in-memory report (date: ${cachedReport.date}) while background precompute refreshes`
          );
          return {
            ...cachedReport,
            status: 'stale',
            freshness: 'STALE',
          };
        }
        return {
          ...cachedReport,
          status: cachedReport.status ?? 'ready',
          freshness: 'FRESH',
        };
      }

      // ISSUE-001 fix: if compute is currently in flight (e.g. from an authorized refresh or precompute job), await it.
      if (inFlightCompute) {
        return await inFlightCompute;
      }

      // Cold cache protection: do NOT trigger expensive DB queries for unauthenticated / normal page requests.
      return PatternBreakoutService.getPendingPatternBreakoutReport();
    }

    if (inFlightCompute) {
      return await inFlightCompute;
    }

    const { acquired, token } = await tryAcquireDistributedLock('lock:market_tools:pattern_breakout', 180);
    if (!acquired) {
      return await handleLockContentionWithStaleFallback<PatternBreakoutReport>({
        cacheKey: 'market_tools:pattern_breakout:report',
        getCachedMemory: () => cachedReport,
        getPendingReport: PatternBreakoutService.getPendingPatternBreakoutReport,
      });
    }

    inFlightCompute = (async () => {
      try {
        const report = await withTimeout(
          PatternBreakoutService.computePatternBreakoutReport(),
          120_000,
          'PatternBreakoutService.computePatternBreakoutReport'
        );
        await PatternBreakoutService.saveCache(report);
        return report;
      } finally {
        inFlightCompute = null;
        await releaseDistributedLock('lock:market_tools:pattern_breakout', token);
      }
    })();

    return await inFlightCompute;
  }

  /**
   * Pending report returned when cache is cold before background precompute runs.
   */
  static getPendingPatternBreakoutReport(): PatternBreakoutReport {
    return {
      date: getISTDateString(),
      tradingDaysAvailable: 0,
      totalScanned: 0,
      qualifiedCount: 0,
      countsByStatus: { BREAKOUT: 0, NEAR_HIGH: 0 },
      countsByPattern: {
        FLAG_POLE: 0,
        VCP: 0,
        CUP_AND_HANDLE: 0,
        DOUBLE_BOTTOM: 0,
        FLAT_BASE: 0,
        NONE: 0,
      },
      countsByTier: { 'A+': 0, A: 0, B: 0, C: 0 },
      stocks: [],
      computedAt: new Date().toISOString(),
      status: 'pending',
      freshness: 'PENDING',
    };
  }

  /**
   * Reset in-memory cache and in-flight promise for test isolation.
   */
  static _resetCacheForTesting(): void {
    cachedReport = null;
    lastComputedTime = 0;
    inFlightCompute = null;
  }

  /**
   * Compute pattern breakout scan across DailyOhlcv history with full O'Neil & Minervini heuristics.
   */
  static async computePatternBreakoutReport(): Promise<PatternBreakoutReport> {
    // 1. Fetch available trading dates sorted descending
    const dateRows = await withTimeout(
      prisma.$queryRaw<Array<{ date: string }>>`
        SELECT DISTINCT date FROM "DailyOhlcv" WHERE series = 'EQ' ORDER BY date DESC LIMIT 300
      `,
      MARKET_TOOLS_QUERY_TIMEOUTS.DATE_DISCOVERY_MS,
      'PatternBreakout.dateDiscovery'
    );

    if (dateRows.length === 0) {
      throw new Error('No data available in DailyOhlcv table');
    }

    const latestDate = dateRows[0]!.date;
    const oldestDate = dateRows[dateRows.length - 1]!.date;
    const tradingDaysAvailable = dateRows.length;

    // 2. Fetch candidates with 52W High over the prior sessions (excluding current day) on
    //    split/bonus-adjusted history; one aggregate pass at the latest row.
    // Protected database-side via SET LOCAL statement_timeout (ISSUE-007)
    const rawCandidates = await executeGuardedQuery(
      (tx) =>
        tx.$queryRaw<
          Array<{
            symbol: string;
            close: number;
            prevClose: number;
            volume: bigint | number;
            historyDays: bigint | number;
            high52w: number | null;
            avgVol20: number | null;
          }>
        >(buildPatternBreakoutCandidatesQuery(oldestDate, latestDate)),
      {
        statementTimeoutMs: MARKET_TOOLS_QUERY_TIMEOUTS.PATTERN_BREAKOUT_MS,
        label: 'PatternBreakout.rawCandidates',
      }
    );

    // Filter to stocks meeting history depth guard (>= 250 days) and within 5% of 52W high or breaking out
    const qualifyingList: Array<{
      symbol: string;
      close: number;
      prevClose: number;
      volume: number;
      historyDays: number;
      high52w: number;
      avgVol20: number;
      distanceToHighPct: number;
      status: BreakoutStatus;
    }> = [];

    let totalScanned = 0;

    for (const row of rawCandidates) {
      if (isLikelyEtfOrFund(row.symbol)) continue;
      totalScanned++;
      const historyDays = Number(row.historyDays);
      const close = Number(row.close);
      const prevClose = Number(row.prevClose);
      const volume = Number(row.volume);
      const avgVol20 = Number(row.avgVol20 || 0);

      // History depth guard: Must have at least 250 trading days
      if (historyDays < 250 || row.high52w === null || row.high52w <= 0) {
        continue;
      }

      const high52w = Number(row.high52w);
      const distanceToHighPct = ((close - high52w) / high52w) * 100;

      let status: BreakoutStatus | null = null;
      if (close >= high52w) {
        status = 'BREAKOUT';
      } else if (distanceToHighPct >= -5.0) {
        status = 'NEAR_HIGH';
      }

      if (status) {
        qualifyingList.push({
          symbol: row.symbol,
          close,
          prevClose,
          volume,
          historyDays,
          high52w,
          avgVol20,
          distanceToHighPct: Number(distanceToHighPct.toFixed(2)),
          status,
        });
      }
    }

    if (qualifyingList.length === 0) {
      const emptyReport: PatternBreakoutReport = {
        date: latestDate,
        tradingDaysAvailable,
        totalScanned,
        qualifiedCount: 0,
        countsByStatus: { BREAKOUT: 0, NEAR_HIGH: 0 },
        countsByPattern: { FLAG_POLE: 0, VCP: 0, CUP_AND_HANDLE: 0, DOUBLE_BOTTOM: 0, FLAT_BASE: 0, NONE: 0 },
        countsByTier: { 'A+': 0, A: 0, B: 0, C: 0 },
        stocks: [],
        computedAt: new Date().toISOString(),
        status: 'ready', // genuinely computed -- zero qualifying stocks today, not a cold cache
      };
      await this.saveCache(emptyReport);
      return emptyReport;
    }

    // 3. Query trailing ~100 calendar days of candles for qualifying symbols
    // (buffer above the largest pattern window, which slices at most -75).
    // Bounded by date, NOT full history — full-history fetch here previously
    // grew unbounded as DailyOhlcv accumulated more trading days over time.
    const qualifyingSymbols = qualifyingList.map(s => s.symbol);
    // Candles are split/bonus-adjusted (adjusted-ohlcv.sql.ts) so a corporate action inside the
    // window is not read as a 50% crash by the pattern detectors, ret20d or SMA20/50.
    const candleFromDate = shiftIsoDate(latestDate, -150);
    // Protected database-side via SET LOCAL statement_timeout (ISSUE-007)
    const candleRows = await executeGuardedQuery(
      (tx) =>
        tx.$queryRaw<
          Array<{
            symbol: string;
            date: string;
            open: number;
            high: number;
            low: number;
            close: number;
            volume: bigint | number;
          }>
        >(buildPatternBreakoutCandlesQuery(qualifyingSymbols, candleFromDate, latestDate)),
      {
        statementTimeoutMs: MARKET_TOOLS_QUERY_TIMEOUTS.PATTERN_BREAKOUT_MS,
        label: 'PatternBreakout.candleRows',
      }
    );

    // Group candles by symbol, filtering out geometrically malformed candles
    const candleMap = new Map<string, OhlcvCandle[]>();
    for (const r of candleRows) {
      const open = Number(r.open);
      const high = Number(r.high);
      const low = Number(r.low);
      const close = Number(r.close);
      const volume = Number(r.volume);

      if (!isValidOhlcvGeometry({ open, high, low, close, volume })) {
        continue;
      }

      let list = candleMap.get(r.symbol);
      if (!list) {
        list = [];
        candleMap.set(r.symbol, list);
      }
      list.push({
        date: r.date,
        open,
        high,
        low,
        close,
        volume,
      });
    }

    // 4. Run pattern heuristics and composite scoring on each stock
    const stocks: PatternBreakoutStock[] = [];
    const countsByStatus = { BREAKOUT: 0, NEAR_HIGH: 0 };
    const countsByPattern = { FLAG_POLE: 0, VCP: 0, CUP_AND_HANDLE: 0, DOUBLE_BOTTOM: 0, FLAT_BASE: 0, NONE: 0 };
    const countsByTier = { 'A+': 0, A: 0, B: 0, C: 0 };

    for (const q of qualifyingList) {
      const candles = candleMap.get(q.symbol) || [];
      const sector = getSymbolSector(q.symbol);
      const changePct = q.prevClose > 0 ? Number((((q.close - q.prevClose) / q.prevClose) * 100).toFixed(2)) : 0;
      
      const rvol20dRaw = q.avgVol20 > 0 ? computeRvol(q.volume, q.avgVol20) : null;
      const rvol20d = rvol20dRaw !== null ? Number(rvol20dRaw.toFixed(2)) : null;

      // Detect all matching patterns
      const detectedPatterns = this.detectAllPatterns(candles, q.high52w);
      const primaryPattern = this.selectPrimaryPattern(detectedPatterns);
      const primaryPatternLabel = this.getPatternLabel(primaryPattern);
      const primaryPatternDetails = detectedPatterns.find(p => p.type === primaryPattern) || null;

      const latestCandle = candles.length > 0 ? candles[candles.length - 1] : null;
      const clvRaw = latestCandle ? computeClv(latestCandle.close, latestCandle.high, latestCandle.low) : null;
      const clv = clvRaw !== null ? Number(clvRaw.toFixed(2)) : null;
      const rangePct = latestCandle ? computeRangePct(latestCandle.high, latestCandle.low, latestCandle.close) : null;
      const vpaFootprint = classifyBreakoutVpa(rvol20d, clv, rangePct);

      // Compute Total Score
      const scoreBreakdown = this.computeScore({
        status: q.status,
        distanceToHighPct: q.distanceToHighPct,
        rvol20d,
        primaryPattern,
        patternDetails: primaryPatternDetails,
        candles,
        vpaFootprint,
      });

      // Update counters
      countsByStatus[q.status]++;
      countsByPattern[primaryPattern]++;
      countsByTier[scoreBreakdown.qualityTier]++;

      stocks.push({
        symbol: q.symbol,
        sector,
        close: q.close,
        prevClose: q.prevClose,
        changePct,
        volume: q.volume,
        rvol20d,
        clv,
        historyDays: q.historyDays,
        high52w: q.high52w,
        distanceToHighPct: q.distanceToHighPct,
        status: q.status,
        primaryPattern,
        primaryPatternLabel,
        detectedPatterns,
        scoreBreakdown,
        patternDetails: primaryPatternDetails,
        vpaFootprint,
      });
    }

    // Sort by validated evidence first, then descriptive score, then distance to 52W high
    stocks.sort(
      (a, b) =>
        b.scoreBreakdown.evidenceCount - a.scoreBreakdown.evidenceCount ||
        b.scoreBreakdown.totalScore - a.scoreBreakdown.totalScore ||
        b.distanceToHighPct - a.distanceToHighPct
    );

    const report: PatternBreakoutReport = {
      date: latestDate,
      tradingDaysAvailable,
      totalScanned,
      qualifiedCount: stocks.length,
      countsByStatus,
      countsByPattern,
      countsByTier,
      stocks,
      computedAt: new Date().toISOString(),
      status: 'ready',
      freshness: 'FRESH',
    };

    await this.saveCache(report);
    return report;
  }

  /**
   * Run all 4 pattern detection heuristics over candle history.
   */
  static detectAllPatterns(candles: OhlcvCandle[], high52w: number): PatternDetails[] {
    const results: PatternDetails[] = [];
    if (candles.length < 20) return results;

    const flagAndPole = this.detectFlagAndPole(candles, high52w);
    if (flagAndPole) results.push(flagAndPole);

    const vcp = this.detectVcp(candles, high52w);
    if (vcp) results.push(vcp);

    const cupAndHandle = this.detectCupAndHandle(candles, high52w);
    if (cupAndHandle) results.push(cupAndHandle);

    const doubleBottom = this.detectDoubleBottom(candles, high52w);
    if (doubleBottom) results.push(doubleBottom);

    const flatBase = this.detectFlatBase(candles, high52w);
    if (flatBase) results.push(flatBase);

    return results;
  }

  /**
   * Deterministic tie-breaker selection for primary pattern display.
   */
  static selectPrimaryPattern(detected: PatternDetails[]): PatternType {
    if (detected.length === 0) return 'NONE';
    const hierarchy: PatternType[] = ['VCP', 'CUP_AND_HANDLE', 'FLAG_POLE', 'DOUBLE_BOTTOM', 'FLAT_BASE'];
    for (const type of hierarchy) {
      if (detected.some(d => d.type === type)) {
        return type;
      }
    }
    return 'NONE';
  }

  static getPatternLabel(type: PatternType): string {
    switch (type) {
      case 'FLAG_POLE': return 'Bull Flag & Pole';
      case 'VCP': return 'VCP Pattern';
      case 'CUP_AND_HANDLE': return 'Cup & Handle';
      case 'DOUBLE_BOTTOM': return 'Double Bottom';
      case 'FLAT_BASE': return 'Flat Base';
      default: return 'Raw 52W';
    }
  }

  /**
   * Bull Flag & Pole (High Tight Flag) Detection Algorithm
   *
   * 1. Pole (Momentum Surge):
   *    - Sharp advance >= 15.0% over compact 8-25 candles
   *    - Pole base low -> pole peak high
   * 2. Flag (Consolidation Channel):
   *    - Tight pullback <= 12.0% from pole peak (duration 4-18 candles)
   *    - Pullback stays in upper 55% of pole advance
   * 3. Volume Contraction:
   *    - Average volume during flag <= 0.85x average volume during pole
   */
  static detectFlagAndPole(candles: OhlcvCandle[], high52w: number): PatternDetails | null {
    if (candles.length < 20) return null;
    const window = candles.slice(-40);
    const n = window.length;
    if (n < 15) return null;

    // Flag duration: trailing 4 to 18 candles
    let bestPattern: PatternDetails | null = null;

    for (let flagLen = 4; flagLen <= Math.min(18, n - 8); flagLen++) {
      const polePeakIdx = n - flagLen;
      const polePeakCandle = window[polePeakIdx];
      const polePeakVal = polePeakCandle.high;

      // Pole peak must be within 10% of 52W High
      if (polePeakVal < high52w * 0.90) continue;

      // Pole base: lowest low in the 8 to 22 candles leading up to pole peak
      let poleBaseVal = Infinity;
      let poleBaseIdx = -1;
      const poleStartIdx = Math.max(0, polePeakIdx - 22);

      for (let i = poleStartIdx; i <= polePeakIdx - 4; i++) {
        if (window[i].low < poleBaseVal) {
          poleBaseVal = window[i].low;
          poleBaseIdx = i;
        }
      }

      if (poleBaseIdx === -1 || poleBaseVal <= 0) continue;

      // Pole height percentage
      const poleGainPct = ((polePeakVal - poleBaseVal) / poleBaseVal) * 100;
      if (poleGainPct < 15.0) continue; // Must be a powerful momentum surge

      // Flag consolidation: candles from polePeakIdx + 1 to n - 1
      let flagLowVal = Infinity;
      let flagHighVal = -Infinity;
      let flagVolSum = 0;
      let flagVolCount = 0;

      for (let i = polePeakIdx + 1; i < n; i++) {
        if (window[i].low < flagLowVal) flagLowVal = window[i].low;
        if (window[i].high > flagHighVal) flagHighVal = window[i].high;
        flagVolSum += window[i].volume;
        flagVolCount++;
      }

      if (flagVolCount < 3) continue;

      // Flag pullback depth from pole peak
      const flagDepthPct = ((polePeakVal - flagLowVal) / polePeakVal) * 100;
      if (flagDepthPct > 12.0) continue; // Flag must be tight and orderly

      // Flag must retain at least 55% of pole surge
      const poleHeight = polePeakVal - poleBaseVal;
      const retracementRatio = (polePeakVal - flagLowVal) / poleHeight;
      if (retracementRatio > 0.45) continue;

      // Volume dry-up check: average flag volume vs pole volume
      let poleVolSum = 0;
      let poleVolCount = 0;
      for (let i = poleBaseIdx; i <= polePeakIdx; i++) {
        poleVolSum += window[i].volume;
        poleVolCount++;
      }
      const avgPoleVol = poleVolCount > 0 ? poleVolSum / poleVolCount : 1;
      const avgFlagVol = flagVolCount > 0 ? flagVolSum / flagVolCount : 1;
      const volDryUpRatio = avgPoleVol > 0 ? avgFlagVol / avgPoleVol : 1.0;

      const totalBaseDays = n - poleBaseIdx;
      const confidence = Number(
        Math.min(95, Math.max(65, 90 - flagDepthPct * 2 + (volDryUpRatio < 0.85 ? 5 : 0))).toFixed(0)
      );

      bestPattern = {
        type: 'FLAG_POLE',
        label: 'Bull Flag & Pole',
        baseDepthPct: Number(flagDepthPct.toFixed(1)),
        baseDays: totalBaseDays,
        confidence,
        description: `Explosive pole (+${poleGainPct.toFixed(1)}%) with tight ${flagDepthPct.toFixed(1)}% flag consolidation (${flagVolCount}d)`,
      };
      break; // Found tightest valid flag
    }

    return bestPattern;
  }

  /**
   * Cup & Handle Detection Algorithm (O'Neil Standard)
   */
  static detectCupAndHandle(candles: OhlcvCandle[], _high52w: number): PatternDetails | null {
    if (candles.length < 40) return null;
    const window = candles.slice(-70);
    const n = window.length;

    // Left lip peak P1 occurs between 25 and 65 candles ago
    let leftPeakIdx = -1;
    let leftPeakVal = -1;
    for (let i = 0; i < n - 20; i++) {
      if (window[i].high > leftPeakVal) {
        leftPeakVal = window[i].high;
        leftPeakIdx = i;
      }
    }
    if (leftPeakIdx === -1 || leftPeakIdx > n - 25) return null;

    // Cup bottom D1 occurs after P1 but before the handle (between leftPeakIdx and n-10)
    let cupBottomVal = Infinity;
    let cupBottomIdx = -1;
    for (let i = leftPeakIdx + 5; i < n - 10; i++) {
      if (window[i].low < cupBottomVal) {
        cupBottomVal = window[i].low;
        cupBottomIdx = i;
      }
    }
    if (cupBottomIdx === -1) return null;

    // Cup depth check: 12% to 35%
    const cupDepthPct = ((leftPeakVal - cupBottomVal) / leftPeakVal) * 100;
    if (cupDepthPct < 12 || cupDepthPct > 35) return null;

    // Right lip P2 recovery peak (between cupBottom and last 5 candles)
    let rightPeakVal = -1;
    let rightPeakIdx = -1;
    for (let i = cupBottomIdx + 5; i < n - 3; i++) {
      if (window[i].high > rightPeakVal) {
        rightPeakVal = window[i].high;
        rightPeakIdx = i;
      }
    }
    if (rightPeakIdx === -1) return null;

    // Lip symmetry check: Right lip within 6% of left lip
    const lipDiffPct = (Math.abs(rightPeakVal - leftPeakVal) / leftPeakVal) * 100;
    if (lipDiffPct > 6.0) return null;

    // Handle pullback check: from rightPeakIdx to end
    let handleLowVal = Infinity;
    let handleCount = 0;
    for (let i = rightPeakIdx + 1; i < n; i++) {
      if (window[i].low < handleLowVal) handleLowVal = window[i].low;
      handleCount++;
    }
    if (handleCount < 3 || handleCount > 15) return null;

    const handlePullbackPct = ((rightPeakVal - handleLowVal) / rightPeakVal) * 100;
    if (handlePullbackPct > 12.0) return null;

    // Handle must stay in upper half of cup
    const cupMidpoint = cupBottomVal + (leftPeakVal - cupBottomVal) * 0.5;
    if (handleLowVal < cupMidpoint) return null;

    const baseDays = n - leftPeakIdx;
    return {
      type: 'CUP_AND_HANDLE',
      label: 'Cup & Handle',
      baseDepthPct: Number(cupDepthPct.toFixed(1)),
      baseDays,
      confidence: Number((85 - lipDiffPct * 2 - handlePullbackPct).toFixed(0)),
      description: `U-shaped cup (${cupDepthPct.toFixed(1)}% depth, ${baseDays}d) with tight ${handlePullbackPct.toFixed(1)}% handle drift`,
    };
  }

  /**
   * Flat Base Detection Algorithm (Minervini / O'Neil)
   */
  static detectFlatBase(candles: OhlcvCandle[], high52w: number): PatternDetails | null {
    if (candles.length < 25) return null;
    // Inspect trailing 20 to 45 candles
    const baseWindow = candles.slice(-45);
    const n = baseWindow.length;
    if (n < 20) return null;

    let baseHigh = -Infinity;
    let baseLow = Infinity;
    for (const c of baseWindow) {
      if (c.high > baseHigh) baseHigh = c.high;
      if (c.low < baseLow) baseLow = c.low;
    }

    if (baseHigh <= 0 || baseLow <= 0) return null;

    // Range tightness: (High - Low) / High <= 15%
    const channelDepthPct = ((baseHigh - baseLow) / baseHigh) * 100;
    if (channelDepthPct > 15.0) return null;

    // Base elevation: Must be within 15% of 52W High
    if (baseHigh < high52w * 0.85) return null;

    return {
      type: 'FLAT_BASE',
      label: 'Flat Base',
      baseDepthPct: Number(channelDepthPct.toFixed(1)),
      baseDays: n,
      confidence: Number(Math.max(60, 95 - channelDepthPct * 2).toFixed(0)),
      description: `Tight ${channelDepthPct.toFixed(1)}% horizontal consolidation range over ${n} trading days`,
    };
  }

  /**
   * Double Bottom Detection Algorithm (W-Shape)
   */
  static detectDoubleBottom(candles: OhlcvCandle[], _high52w: number): PatternDetails | null {
    if (candles.length < 35) return null;
    const window = candles.slice(-55);
    const n = window.length;

    // First trough L1 occurs in first half of window
    let l1Val = Infinity;
    let l1Idx = -1;
    for (let i = 2; i < Math.floor(n * 0.5); i++) {
      if (window[i].low < l1Val) {
        l1Val = window[i].low;
        l1Idx = i;
      }
    }
    if (l1Idx === -1) return null;

    // Intermediate peak M_peak occurs between L1 and second half
    let peakVal = -Infinity;
    let peakIdx = -1;
    for (let i = l1Idx + 4; i < n - 8; i++) {
      if (window[i].high > peakVal) {
        peakVal = window[i].high;
        peakIdx = i;
      }
    }
    if (peakIdx === -1) return null;

    // Peak must rise at least 7% above L1
    const peakRisePct = ((peakVal - l1Val) / l1Val) * 100;
    if (peakRisePct < 7.0 || peakRisePct > 25.0) return null;

    // Second trough L2 occurs after intermediate peak
    let l2Val = Infinity;
    let l2Idx = -1;
    for (let i = peakIdx + 4; i < n - 2; i++) {
      if (window[i].low < l2Val) {
        l2Val = window[i].low;
        l2Idx = i;
      }
    }
    if (l2Idx === -1) return null;

    // Trough parity: L2 within +/- 4% of L1 (or undercut shakeout)
    const troughDiffPct = ((l2Val - l1Val) / l1Val) * 100;
    if (Math.abs(troughDiffPct) > 4.5) return null;

    // Current price should be breaking out above or near M_peak
    const currentClose = window[n - 1].close;
    const distanceToPeakPct = ((currentClose - peakVal) / peakVal) * 100;
    if (distanceToPeakPct < -5.0) return null;

    const baseDays = n - l1Idx;
    return {
      type: 'DOUBLE_BOTTOM',
      label: 'Double Bottom',
      baseDepthPct: Number(peakRisePct.toFixed(1)),
      baseDays,
      confidence: Number(Math.max(65, 90 - Math.abs(troughDiffPct) * 3).toFixed(0)),
      description: `W-trough base (${baseDays}d) with ${Math.abs(troughDiffPct).toFixed(1)}% bottom parity and pivot break`,
    };
  }

  /**
   * Volatility Contraction Pattern (VCP - Minervini)
   */
  static detectVcp(candles: OhlcvCandle[], _high52w: number): PatternDetails | null {
    if (candles.length < 50) return null;
    const window = candles.slice(-75);
    const n = window.length;

    // Wave 1: First 30 candles
    const w1 = window.slice(0, Math.floor(n * 0.55));
    let w1High = -Infinity, w1Low = Infinity;
    for (const c of w1) {
      if (c.high > w1High) w1High = c.high;
      if (c.low < w1Low) w1Low = c.low;
    }
    const t1Depth = ((w1High - w1Low) / w1High) * 100;
    if (t1Depth < 12.0 || t1Depth > 35.0) return null;

    // Wave 2: Next 25 candles (must contract to smaller depth than Wave 1)
    const w2 = window.slice(Math.floor(n * 0.55));
    let w2High = -Infinity, w2Low = Infinity;
    for (const c of w2) {
      if (c.high > w2High) w2High = c.high;
      if (c.low < w2Low) w2Low = c.low;
    }
    const t2Depth = ((w2High - w2Low) / w2High) * 100;
    if (t2Depth >= t1Depth || t2Depth > 18.0 || t2Depth < 4.0) return null;

    // Contraction ratio
    const contractionRatio = t2Depth / t1Depth;
    if (contractionRatio > 0.75) return null; // Must contract by at least 25%

    return {
      type: 'VCP',
      label: 'Volatility Contraction (VCP)',
      baseDepthPct: Number(t2Depth.toFixed(1)),
      baseDays: n,
      confidence: Number(Math.min(95, Math.max(70, 100 - t2Depth * 2)).toFixed(0)),
      description: `Sequential 2-stage contraction (${t1Depth.toFixed(1)}% → ${t2Depth.toFixed(1)}%) with tightening range`,
    };
  }

  /**
   * Compute 0 - 100 Composite Total Score
   */
  static computeScore(params: {
    status: BreakoutStatus;
    distanceToHighPct: number;
    rvol20d: number | null;
    primaryPattern: PatternType;
    patternDetails: PatternDetails | null;
    candles: OhlcvCandle[];
    vpaFootprint?: BreakoutVpaFootprint;
  }): ScoreBreakdown {
    // 1. Proximity Score (Max 30)
    let proximityScore = 0;
    if (params.status === 'BREAKOUT') {
      proximityScore = 30;
    } else if (params.status === 'NEAR_HIGH') {
      // Linear scale from 15 to 29 between -5.0% and 0.0%
      proximityScore = Math.min(29, Math.max(15, Math.round(15 + (5.0 + params.distanceToHighPct) * 2.8)));
    }

    // 2. Volume Score (Max 25)
    // Unknown RVOL (no 20-day volume history) earns no volume points — previously defaulted to
    // 1.0 and scored 8 as if volume were confirmed average.
    let volumeScore = 0;
    const rvol = params.rvol20d ?? 0;
    if (rvol >= 2.5) {
      volumeScore = 25;
    } else if (rvol >= 1.75) {
      volumeScore = 20;
    } else if (rvol >= 1.25) {
      volumeScore = 14;
    } else if (rvol >= 1.0) {
      volumeScore = 8;
    } else {
      volumeScore = 0;
    }

    // 3. Pattern Quality Score (Max 25)
    let patternScore = 0;
    if (params.primaryPattern === 'FLAG_POLE') {
      patternScore = 22;
      if (params.patternDetails && params.patternDetails.baseDepthPct <= 7.0) {
        patternScore += 3; // Tight flag consolidation bonus
      }
    } else if (params.primaryPattern === 'VCP' || params.primaryPattern === 'CUP_AND_HANDLE') {
      patternScore = 20;
      const maxTightnessDepth = params.primaryPattern === 'CUP_AND_HANDLE' ? 15.0 : 12.0;
      if (params.patternDetails && params.patternDetails.baseDepthPct <= maxTightnessDepth) {
        patternScore += 5; // Tightness bonus
      }
    } else if (params.primaryPattern === 'DOUBLE_BOTTOM' || params.primaryPattern === 'FLAT_BASE') {
      patternScore = 18;
      if (params.patternDetails && params.patternDetails.baseDepthPct <= 8.0) {
        patternScore += 5; // Tightness bonus
      }
    } else {
      patternScore = 5; // Raw 52W high baseline
    }

    // 4. Momentum & Moving Average Score (Max 20)
    let momentumScore = 0;
    if (params.candles.length >= 20) {
      const c = params.candles;
      const currentClose = c[c.length - 1].close;
      // B14 fix: off-by-one. c[c.length-1] is today (index 0 from end).
      // To get the close 20 trading days ago, we need c[c.length-21], not c[c.length-20].
      // Guard updated to >= 21 to ensure the 20-day-ago candle exists.
      const close20dAgo = c.length >= 21 ? c[c.length - 21].close : null;
      const ret20d = (close20dAgo !== null && close20dAgo > 0)
        ? ((currentClose - close20dAgo) / close20dAgo) * 100
        : 0;

      if (ret20d >= 10.0) momentumScore += 10;
      else if (ret20d >= 5.0) momentumScore += 7;
      else if (ret20d > 0.0) momentumScore += 4;

      // SMA 20 vs SMA 50 alignment
      if (c.length >= 50) {
        const sma20 = c.slice(-20).reduce((s, x) => s + x.close, 0) / 20;
        const sma50 = c.slice(-50).reduce((s, x) => s + x.close, 0) / 50;
        if (currentClose > sma20 && sma20 > sma50) {
          momentumScore += 10;
        } else if (currentClose > sma20) {
          momentumScore += 5;
        }
      } else {
        momentumScore += 5;
      }
    }

    // 5. VPA Footprint Modifier (-10 to +5)
    const vpaModifier = params.vpaFootprint?.scoreModifier ?? 0;

    const totalScore = Math.min(100, Math.max(0, proximityScore + volumeScore + patternScore + momentumScore + vpaModifier));

    // Evidence tier: count of validated signals (momentumScore === 20 ⇔ 20-day return ≥ 10% AND
    // close > SMA20 > SMA50 — full trend alignment).
    const evidenceSignals: PatternEvidenceSignal[] = [];
    if (params.primaryPattern === 'FLAG_POLE') evidenceSignals.push('FLAG_POLE');
    if (params.rvol20d !== null && params.rvol20d >= 2.5) evidenceSignals.push('RVOL_2_5X');
    if (momentumScore === 20) evidenceSignals.push('TREND_ALIGNED');
    const evidenceCount = evidenceSignals.length;
    const qualityTier = evidenceTier(evidenceCount);

    return {
      proximityScore,
      volumeScore,
      patternScore,
      momentumScore,
      vpaModifier,
      totalScore,
      qualityTier,
      evidenceSignals,
      evidenceCount,
      tierModel: 'EVIDENCE_V1',
    };
  }
}

/** YYYY-MM-DD shifted by `days` calendar days (UTC arithmetic, no timezone drift). */
export function shiftIsoDate(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}
