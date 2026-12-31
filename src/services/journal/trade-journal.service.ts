import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import type { TradeJournal } from '@prisma/client';
import { getISTTime } from '@/lib/market-hours';
import { computeJournalPnl, computeJournalEstimatedFriction } from '@/lib/pnl';
import { sanitizePagination } from '@/lib/pagination';
import { OptionSuggestionService } from '@/services/option-suggestion.service';
import { computeWinRate } from '@/lib/win-rate';


export class TradeJournalService {

  /** Sentinel contract when option quote was unavailable — snapshots use underlying LTP. */
  static underlyingOptionContract(optionType: 'CE' | 'PE'): string {
    return `UNDERLYING ${optionType}`;
  }

  static isUnderlyingJournalLeg(optionContract: string): boolean {
    return optionContract.startsWith('UNDERLYING');
  }

  /**
   * Checks if a trade leg represents a short cash underlying position (STBT on cash equity).
   * Tightened to require confirmed underlying-leg marker AND STBT trade direction.
   *
   * R-1 guard: If signalType is STBT but optionContract does NOT start with 'UNDERLYING',
   * the PnL formula will fall through to LONG (exitCmp - entryCmp), which is WRONG for a
   * short cash position. This warning surfaces the data inconsistency so it can be
   * corrected at the source rather than silently producing an inverted PnL.
   */
  static isShortUnderlyingLeg(entry: {
    signalType?: string | null | undefined;
    optionContract?: string | null | undefined;
  }): boolean {
    if (!entry.optionContract || typeof entry.optionContract !== 'string') return false;
    const isUnderlying = TradeJournalService.isUnderlyingJournalLeg(entry.optionContract);
    if (entry.signalType === 'STBT' && !isUnderlying) {
      // R-1: STBT record with a non-UNDERLYING optionContract. PnL will be computed
      // as LONG (exitCmp - entryCmp), which is incorrect for a short cash leg.
      // Check that the optionContract value starts with 'UNDERLYING' for all STBT
      // fallback/underlying legs, or that this is an intentional options-only STBT.
      console.warn(
        `[TradeJournal] R-1 WARNING: STBT entry has non-UNDERLYING optionContract ` +
          `"${entry.optionContract}" — PnL computed as LONG (exitCmp - entryCmp). ` +
          `If this is a cash underlying short leg, set optionContract to "UNDERLYING PE".`
      );
    }
    return isUnderlying && entry.signalType === 'STBT';
  }

  /**
   * Called at signal time (3:20–3:30 PM) by BTST/CPR crons.
   * Fetches live option CMP via OptionChainService and persists entry.
   * Silently skips if duplicate (same symbol + date + signalType).
   */
  static async logSignal(params: {
    signalType: 'CPR' | 'BTST' | 'STBT';
    symbol: string;
    optionContract: string; // e.g. 'JUL 2026 4000 CE'
    optionStrike: number;
    optionType: 'CE' | 'PE';
    optionExpiry?: string; // e.g. 'JUL 2026' | '30 JUL 2026' — stored to avoid regex in snapshots
    entryCmp: number; // Directly passed from OptionSuggestionService
    score: number;
    confidence: number;
    signalSummary: string;
    /** Exact OvernightSignal selected by discover/journal — required for BTST/STBT metadata. */
    overnightSignalId?: string;
    // Shadow Mode: BTST v2 parallel scoring
    scoreV2?: number;
    v2Breakdown?: Record<string, unknown>;
  }): Promise<boolean> {
    try {
      // Link the exact selected OvernightSignal (never "newest by createdAt").
      // CPR and callers without an id intentionally skip overnight metadata.
      const overnightSignal = params.overnightSignalId
        ? await prisma.overnightSignal.findUnique({
            where: { id: params.overnightSignalId },
          })
        : null;

      const entryCmp = params.entryCmp;

      if (!entryCmp || entryCmp <= 0) {
        console.warn(
          `[TradeJournal] Could not fetch entry CMP for ` +
          `${params.symbol} ${params.optionContract}`
        );
        return false;
      }

      // Midnight IST for the signal date (deduplication key)
      const tradeDate = TradeJournalService.todayMidnightIST();

      // Upsert — update:{} means "do nothing" if already exists today
      const row = await prisma.tradeJournal.upsert({
        where: {
          symbol_tradeDate_signalType: {
            symbol: params.symbol,
            tradeDate,
            signalType: params.signalType,
          },
        },
        update: {
          // V1 entry/option data never overwritten — only v2 shadow fields update
          ...(params.scoreV2 !== undefined ? { scoreV2: params.scoreV2 } : {}),
          ...(params.v2Breakdown !== undefined
            ? { v2Breakdown: params.v2Breakdown as Prisma.InputJsonValue }
            : {}),
        },
        create: {
          tradeDate,
          signalType: params.signalType,
          symbol: params.symbol,
          optionContract: params.optionContract,
          optionStrike: params.optionStrike,
          optionType: params.optionType,
          optionExpiry: params.optionExpiry ?? null,
          entryCmp,
          entryTime: new Date(),
          score: params.score,
          confidence: params.confidence,
          signalSummary: params.signalSummary,
          // Shadow Mode: persist v2 scoring in parallel
          scoreV2: params.scoreV2 ?? null,
          v2Breakdown: params.v2Breakdown !== undefined
            ? params.v2Breakdown as Prisma.InputJsonValue
            : Prisma.JsonNull,
          
          // Phase 3 Snapshots
          overnightSignalId: overnightSignal?.id ?? null,
          modelEntryPrice: overnightSignal?.entry ?? null,
          modelExitPrice: overnightSignal?.target ?? null,
          qualityBucketAtSignal: overnightSignal?.qualityBucket ?? null,
          eventRiskReasonAtSignal: overnightSignal?.eventRiskReason ?? null,
          eventRiskScoreAtSignal: overnightSignal?.eventRisk ?? null,
          slippageModelVersionAtSignal: overnightSignal?.slippageModelVersion ?? null,
          regimeSnapshotAtSignal: overnightSignal?.regimeSnapshot ?? null,
          qualityModelVersionAtSignal: overnightSignal?.qualityModelVersion ?? null,
        },
      });

      console.log(
        `[TradeJournal] Logged ${params.signalType}: ` +
        `${params.symbol} ${params.optionContract} @ ₹${entryCmp}`
      );
      if (row && row.entryQuoteAt == null) {
        await TradeJournalService.captureOptionQuote(row, 'entry');
      }
      return true;
    } catch (err) {
      console.error('[TradeJournal] Failed to log signal:', err);
      return false;
    }
  }

  /**
   * Fetch live option LTP by building the Fyers symbol string using
   * OptionSuggestionService.buildSuggestion() (or extracting from it),
   * then looking it up in the cached option chain data.
   */
  static async fetchOptionCmp(
    symbol: string,
    strike: number,
    optionType: 'CE' | 'PE',
    entryDbId?: string,
    tradeExpiryStr?: string
  ): Promise<number | null> {
    try {
      const { OptionChainService } = await import('@/services/option-chain.service');
      const cleanSym = symbol.toUpperCase().trim().replace('-EQ', '');
      const chainRes = await OptionChainService.getOptionChain(cleanSym, false, tradeExpiryStr);
      if ('error' in chainRes) {
        throw new Error(`Failed to fetch option chain: ${chainRes.error}`);
      }
      
      let option = chainRes.optionsChain.find(
        o => o.strikePrice === strike && o.optionType === optionType
      );
      let wasAdjusted = false;

      if (!option) {
        // Fallback: Find closest strike of same type (handles corporate action adjustments like 2340 -> 2338)
        const sameTypeOptions = chainRes.optionsChain.filter(
          o => o.optionType === optionType && o.strikePrice > 0
        );
        if (sameTypeOptions.length > 0) {
          sameTypeOptions.sort((a, b) => Math.abs(a.strikePrice - strike) - Math.abs(b.strikePrice - strike));
          const closest = sameTypeOptions[0];
          const maxDiff = strike * 0.05; // reasonable threshold (within 5% of target strike)
          if (Math.abs(closest.strikePrice - strike) <= maxDiff) {
            console.log(
              `[TradeJournal] Exact strike ${strike} not found for ${symbol} ${optionType}. ` +
              `Using closest adjusted strike ${closest.strikePrice} (symbol: ${closest.symbol})`
            );
            option = closest;
            wasAdjusted = true;
          }
        }
      }

      if (!option) {
        throw new Error(`Option not found in chain for strike ${strike} and type ${optionType}`);
      }

      const expiryStr = OptionSuggestionService.extractFyersOptionExpiry(
        option.symbol,
        cleanSym,
        option.strikePrice,
        optionType
      );

      if (tradeExpiryStr && expiryStr && tradeExpiryStr !== expiryStr) {
        // Log warning but DO NOT return null. Format mismatches (e.g. 26JUL vs JUL 2026) 
        // or symbol prefixes (e.g. SUNPHARMA) were breaking morning snapshots.
        console.warn(`[TradeJournal] Expiry format mismatch (ignoring): Trade recorded as '${tradeExpiryStr}', but chain returned '${expiryStr}' for ${symbol} ${strike} ${optionType}`);
      }

      if (wasAdjusted && entryDbId) {
        try {
          const finalFormattedName = expiryStr 
            ? `${expiryStr} ${option.strikePrice} ${optionType}` 
            : `${option.strikePrice} ${optionType}`;

          await prisma.tradeJournal.update({
            where: { id: entryDbId },
            data: {
              optionStrike: option.strikePrice,
              optionContract: finalFormattedName,
            },
          });
          console.log(`[TradeJournal] Updated DB record ${entryDbId} with adjusted strike ${option.strikePrice} and contract name ${finalFormattedName}`);
        } catch (dbErr) {
          console.warn(`[TradeJournal] Failed to update DB record ${entryDbId} with adjusted strike:`, dbErr);
        }
      }

      return option.ltp > 0 ? option.ltp : null;
    } catch (err) {
      console.error(
        `[TradeJournal] fetchOptionCmp failed for ` +
        `${symbol} ${strike}${optionType}:`, err
      );
      return null;
    }
  }

  /**
   * Evaluation memo §4: record the option's bid/ask and when that quote was fetched from Fyers, at the
   * journal write ('entry') and at the 09:45 snapshot ('exit'). Best effort, never throws; writes only
   * empty columns. Underlying legs and chains without a fetch time (old cache entries) record nothing,
   * which the scorecard treats as MISSING.
   */
  /** Max distance between the option-chain fetch and the entry/exit event (memo §5: ±2 minutes). */
  static readonly OPTION_QUOTE_MAX_AGE_MS = 2 * 60_000;

  /** Why a bid/ask quote is unusable for the evaluation, or null when it is usable. Pure. */
  static optionQuoteProblem(
    bid: number | null | undefined,
    ask: number | null | undefined,
    fetchedAt: number,
    eventAt: number
  ): string | null {
    if (!(typeof bid === 'number' && bid > 0)) return 'no bid';
    if (!(typeof ask === 'number' && ask > 0)) return 'no ask';
    if (bid > ask) return `crossed (bid ${bid} > ask ${ask})`;
    if (Math.abs(eventAt - fetchedAt) > TradeJournalService.OPTION_QUOTE_MAX_AGE_MS) {
      return `stale (${Math.round(Math.abs(eventAt - fetchedAt) / 1000)}s from event)`;
    }
    return null;
  }

  static async captureOptionQuote(
    entry: {
      id: string;
      symbol: string;
      optionContract: string;
      optionStrike: number;
      optionType: string;
      optionExpiry: string | null;
    },
    phase: 'entry' | 'exit'
  ): Promise<boolean> {
    try {
      if (TradeJournalService.isUnderlyingJournalLeg(entry.optionContract)) return false;
      const { OptionChainService } = await import('@/services/option-chain.service');
      const cleanSym = entry.symbol.toUpperCase().trim().replace('-EQ', '');
      const chain = await OptionChainService.getOptionChain(cleanSym, false, entry.optionExpiry ?? undefined);
      if ('error' in chain || !chain.fetchedAt) return false;
      const opt = chain.optionsChain.find(
        (o) => o.strikePrice === entry.optionStrike && o.optionType === entry.optionType
      );
      if (!opt) return false;
      // Memo §5: a usable quote has both sides, is not crossed and is within ±2 minutes of the event.
      // Anything else is left null so the evaluation and FunnelHealth count it as missing (review 2026-12-31).
      const invalid = TradeJournalService.optionQuoteProblem(opt.bid, opt.ask, chain.fetchedAt, Date.now());
      if (invalid) {
        console.warn(`[TradeJournal] ${phase} quote not stored for ${entry.symbol} ${entry.optionContract}: ${invalid}`);
        return false;
      }
      const bid = opt.bid as number;
      const ask = opt.ask as number;
      const quoteAt = new Date(chain.fetchedAt);
      const res = await prisma.tradeJournal.updateMany({
        where: phase === 'entry' ? { id: entry.id, entryQuoteAt: null } : { id: entry.id, exitQuoteAt: null },
        data:
          phase === 'entry'
            ? { entryBid: bid, entryAsk: ask, entryQuoteAt: quoteAt }
            : { exitBid: bid, exitAsk: ask, exitQuoteAt: quoteAt },
      });
      return res.count > 0;
    } catch (err) {
      console.warn(`[TradeJournal] ${phase} quote capture failed for ${entry.symbol} ${entry.optionContract}:`, err);
      return false;
    }
  }

  /**
   * Called by snapshot cron at 9:16, 9:30, 9:45 AM IST (Day D+1).
   * Uses previousTradingDayMidnightIST() because signals are logged on Day D at 3:20 PM,
   * and snapshots fire the next morning — both must resolve to the same IST date key.
   * At 9:45 AM auto-closes entries that have no manual exit yet.
   */
  /**
   * Fetches the current live CMP for an underlying cash or index leg.
   * Handles index symbols (NIFTY, BANKNIFTY, SENSEX, etc.) via Yahoo Finance index tickers
   * (^NSEI, ^NSEBANK, ^BSESN) and Fyers, and equity stocks via MarketService.
   */
  static async fetchUnderlyingCmp(symbol: string): Promise<number | null> {
    const cleanSym = symbol.trim().toUpperCase();

    // 1. Index Symbol Detection & Resolution
    const isIndex = ['NIFTY', 'BANKNIFTY', 'SENSEX', 'FINNIFTY', 'MIDCPNIFTY'].some(
      (idx) => cleanSym === idx || cleanSym.startsWith(idx)
    );

    if (isIndex) {
      try {
        const { toYahooTicker } = await import('@/services/stock-candle.service');
        const ticker = toYahooTicker(cleanSym);
        const YahooFinance = (await import('yahoo-finance2')).default;
        const yf = new YahooFinance({ suppressNotices: ['yahooSurvey', 'ripHistorical'] });
        const quote = await yf.quote(ticker);
        const ltp = quote?.regularMarketPrice;
        if (typeof ltp === 'number' && ltp > 0) {
          return ltp;
        }
      } catch (err) {
        console.warn(`[TradeJournal] Yahoo index quote failed for ${cleanSym}:`, err instanceof Error ? err.message : err);
      }
    }

    // 2. Primary / Equity Fallback: MarketService
    try {
      const { MarketService } = await import('@/services/market.service');
      const stockData = await MarketService.getStockData(cleanSym);
      if (stockData?.ltp && stockData.ltp > 0) {
        return stockData.ltp;
      }
    } catch (err) {
      console.warn(`[TradeJournal] MarketService getStockData failed for ${cleanSym}:`, err instanceof Error ? err.message : err);
    }

    // 3. Fallback: Yahoo Finance quote for equities if MarketService returned null
    if (!isIndex) {
      try {
        const { toYahooTicker } = await import('@/services/stock-candle.service');
        const ticker = toYahooTicker(cleanSym);
        const YahooFinance = (await import('yahoo-finance2')).default;
        const yf = new YahooFinance({ suppressNotices: ['yahooSurvey', 'ripHistorical'] });
        const quote = await yf.quote(ticker);
        const ltp = quote?.regularMarketPrice;
        if (typeof ltp === 'number' && ltp > 0) {
          return ltp;
        }
      } catch (err) {
        console.warn(`[TradeJournal] Yahoo stock quote fallback failed for ${cleanSym}:`, err instanceof Error ? err.message : err);
      }
    }

    return null;
  }

  static async captureSnapshot(timeSlot: '916' | '930' | '945', forDate?: Date): Promise<void> {
    try {
      // Snapshots run on D+1 — query entries logged on D, the previous TRADING day (not
      // just "yesterday" — see previousTradingDayMidnightIST() for why that distinction matters)
      const signalDate = forDate || TradeJournalService.previousTradingDayMidnightIST();

      const fieldMap = {
        '916':  'cmp916',
        '930':  'cmp930',
        '945':  'cmp945',
      } as const;

      const field = fieldMap[timeSlot];

      // Only fetch entries missing this snapshot
      const entries = await prisma.tradeJournal.findMany({
        where: {
          tradeDate: signalDate,
          [field]: null,
        },
      });

      if (entries.length === 0) {
        console.log(`[TradeJournal] No entries need ${timeSlot} snapshot`);
      }

      for (const entry of entries) {
        let cmp: number | null = null;

        if (TradeJournalService.isUnderlyingJournalLeg(entry.optionContract)) {
          // Option quote never arrived — track underlying so the signal is not lost.
          cmp = await TradeJournalService.fetchUnderlyingCmp(entry.symbol);
        } else {
          // Use the stored optionExpiry column (written at signal time) when available.
          // @deprecated L4: Legacy regex fallback for pre-2026-08 rows. Scheduled for removal by 2026-10-01.
          let tradeExpiry: string | undefined = entry.optionExpiry ?? undefined;
          if (!tradeExpiry) {
            const weeklyMatch = entry.optionContract?.match(/\b(\d{1,2})\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/);
            const monthlyMatch = entry.optionContract?.match(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/);
            tradeExpiry = weeklyMatch
              ? `${weeklyMatch[1]} ${weeklyMatch[2]} ${weeklyMatch[3]}`
              : monthlyMatch
              ? `${monthlyMatch[1]} ${monthlyMatch[2]}`
              : undefined;
          }

          cmp = await TradeJournalService.fetchOptionCmp(
            entry.symbol,
            entry.optionStrike,
            entry.optionType as 'CE' | 'PE',
            entry.id,
            tradeExpiry
          );
        }

        if (!cmp) {
          console.warn(
            `[TradeJournal] ${timeSlot} snapshot: no CMP for ` +
            `${entry.symbol} ${entry.optionContract}`
          );
          continue;
        }

        // Fix 5: Guard against dead/illiquid option ticks at market open (9:16 and 9:30).
        // Options below ₹0.25 have not yet formed a real market (penny/dead contracts
        // or wide auction spread). Writing these distorts PnL and can cause false
        // GAP_FAILURE classifications. Skip the write for 9:16/9:30.
        // For 9:45 (the final snapshot slot), we must NOT skip; decaying options expiring
        // worthless (e.g. ₹0.05) must be recorded and auto-closed to prevent orphan trades.
        if (cmp < 0.25 && timeSlot !== '945') {
          console.warn(
            `[TradeJournal] ${timeSlot} snapshot: CMP ₹${cmp} below minimum tick (₹0.25) for ` +
            `${entry.symbol} ${entry.optionContract} — skipping write, will retry next slot.`
          );
          continue;
        }

        // Evaluation memo §4: exit quote (bid/ask) at the 09:45 snapshot. Best effort, once.
        if (timeSlot === '945' && entry.exitQuoteAt == null) {
          await TradeJournalService.captureOptionQuote(entry, 'exit');
        }

        // Write the snapshot column only if it is STILL null in the DB. Using updateMany
        // with the null guard (instead of a plain update on a stale in-memory row) makes
        // the write idempotent and race-safe: a duplicate/overlapping cron run cannot
        // overwrite a slot another run already filled.
        const snapshotWrite = await prisma.tradeJournal.updateMany({
          where: { id: entry.id, [field]: null },
          data: { [field]: cmp },
        });

        if (snapshotWrite.count === 0) {
          console.log(
            `[TradeJournal] ${timeSlot} snapshot already filled for ` +
            `${entry.symbol} ${entry.optionContract}; skipping.`
          );
          continue;
        }

        // 9:45 AM auto-close: set exit ONLY if no exit exists yet in the DB. The
        // `exitCmp: null` guard in updateMany is critical — between the findMany above
        // and this write a user may have PATCHed a real manual exit; without the guard
        // the auto-close would silently clobber their true exit price and P&L.
        let autoClosed = false;
        if (timeSlot === '945') {
          const isShortUnderlying = TradeJournalService.isShortUnderlyingLeg(entry);
          const { pnl, pnlPct } = computeJournalPnl(entry.entryCmp, cmp, { isShortUnderlying });
          const closeWrite = await prisma.tradeJournal.updateMany({
            where: { id: entry.id, exitCmp: null },
            data: {
              exitCmp: cmp,
              exitTime: new Date(),
              pnl,
              pnlPct,
            },
          });
          autoClosed = closeWrite.count > 0;
        }

        console.log(
          `[TradeJournal] ${timeSlot} snapshot: ` +
          `${entry.symbol} ${entry.optionContract} @ ₹${cmp}`
        );

        if (autoClosed) {
           await TradeJournalService.classifyExecutionOutcome(entry.id);
        }
      }

      // 9:45 orphan recovery: if a prior run wrote cmp945 then crashed before
      // exitCmp, the null-snapshot query above never sees them again. Close any
      // still-open trades that already have cmp945.
      if (timeSlot === '945') {
        const orphans = await prisma.tradeJournal.findMany({
          where: {
            tradeDate: signalDate,
            cmp945: { not: null },
            exitCmp: null,
          },
        });
        for (const orphan of orphans) {
          const cmp = orphan.cmp945;
          if (cmp == null) continue;
          const isShortUnderlying = TradeJournalService.isShortUnderlyingLeg(orphan);
          const { pnl, pnlPct } = computeJournalPnl(orphan.entryCmp, cmp, { isShortUnderlying });
          const closeWrite = await prisma.tradeJournal.updateMany({
            where: { id: orphan.id, exitCmp: null },
            data: {
              exitCmp: cmp,
              exitTime: new Date(),
              pnl,
              pnlPct,
            },
          });
          if (closeWrite.count > 0) {
            console.log(
              `[TradeJournal] 945 orphan auto-close: ` +
              `${orphan.symbol} ${orphan.optionContract} @ ₹${cmp}`
            );
            await TradeJournalService.classifyExecutionOutcome(orphan.id);
          }
        }
      }
    } catch (err) {
      console.error(`[TradeJournal] Snapshot ${timeSlot} failed:`, err);
    }
  }

  /**
   * Fetch paginated journal entries with summary stats.
   * Used by the API route (Step E).
   */
  static async getEntries(params: {
    fromDate?: string;
    toDate?: string;
    signalType?: string;
    qualityBucket?: string;
    executionOutcome?: string;
    page?: number;
    limit?: number;
  }) {
    const {
      fromDate,
      toDate,
      signalType,
      qualityBucket,
      executionOutcome,
    } = params;

    // Defensive: never trust raw page/limit — a negative skip throws in Prisma and an
    // unbounded take can OOM the stats query that loads every matching row.
    const { page, limit } = sanitizePagination(params.page, params.limit);

    const where: Record<string, unknown> = {};

    if (fromDate || toDate) {
      where.tradeDate = {
        ...(fromDate ? { gte: TradeJournalService.istDateStringToMidnightUTC(fromDate) } : {}),
        ...(toDate ? {
          lt: (() => {
            const next = TradeJournalService.istDateStringToMidnightUTC(toDate);
            next.setUTCDate(next.getUTCDate() + 1);
            return next;
          })(),
        } : {}),
      };
    }

    if (signalType && signalType !== 'ALL') {
      where.signalType = signalType;
    }

    if (qualityBucket && qualityBucket !== 'ALL') {
      where.qualityBucketAtSignal = qualityBucket;
    }

    if (executionOutcome && executionOutcome !== 'ALL') {
      where.executionOutcome = executionOutcome;
    }

    const [entries, total, allEntries] = await Promise.all([
      prisma.tradeJournal.findMany({
        where,
        orderBy: [{ tradeDate: 'desc' }, { signalType: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.tradeJournal.count({ where }),
      // Summary stats computed over all matching entries (slim payload to prevent OOM)
      // M-13 fix: add take: 2000 safety bound to prevent full-table heap exhaustion on large journals
      prisma.tradeJournal.findMany({
        where,
        orderBy: [{ tradeDate: 'desc' }, { id: 'desc' }],
        take: 2000,
        select: { signalType: true, pnl: true, pnlPct: true, entryCmp: true, exitCmp: true, symbol: true, optionContract: true, optionStrike: true },
      }) as unknown as Promise<TradeJournal[]>,
    ]);

    // Full-set aggregates for the KPI strip. The strip previously summed only the current page
    // (50 rows) and derived "open" as total − closed-on-this-page (e.g. 174 − 44 = 130 open when
    // only 6 were open).
    let grossPnlSum = 0;
    let estimatedChargesSum = 0;
    let estimatedNetPnlSum = 0;
    let estimatedNetPnlPctSum = 0;
    let estimatedNetCount = 0;
    // Per closed trade: net % after estimated charges (gross % when no exit price) — drives net win rates.
    const netByTrade: Array<{ signalType: string; netPct: number }> = [];
    for (const e of allEntries) {
      if (e.pnl === null || e.pnl === undefined) continue;
      grossPnlSum += e.pnl;
      if (e.exitCmp !== null && e.exitCmp !== undefined && e.entryCmp > 0) {
        const f = computeJournalEstimatedFriction({
          entryCmp: e.entryCmp,
          exitCmp: e.exitCmp,
          symbol: e.symbol,
          signalType: e.signalType,
          optionContract: e.optionContract,
          optionStrike: e.optionStrike,
          // Same rule as isShortUnderlyingLeg, without its per-entry warning (log noise on every load).
          isShortUnderlying: e.signalType === 'STBT' && TradeJournalService.isUnderlyingJournalLeg(e.optionContract ?? ''),
        });
        estimatedChargesSum += f.estimatedChargesPerUnit;
        estimatedNetPnlSum += f.estimatedNetPnl;
        estimatedNetPnlPctSum += f.estimatedNetPnlPct;
        estimatedNetCount++;
        netByTrade.push({ signalType: e.signalType, netPct: f.estimatedNetPnlPct });
      } else {
        estimatedNetPnlSum += e.pnl;
        netByTrade.push({ signalType: e.signalType, netPct: e.pnlPct ?? 0 });
      }
    }
    const netStats = (rows: typeof netByTrade) => ({
      netWinRate: rows.length ? parseFloat(((rows.filter((r) => r.netPct > 0).length / rows.length) * 100).toFixed(1)) : 0,
      avgNetPnlPct: rows.length ? parseFloat((rows.reduce((a, r) => a + r.netPct, 0) / rows.length).toFixed(2)) : 0,
    });
    const netAll = netStats(netByTrade);
    const netOf = (t: string) => netStats(netByTrade.filter((r) => r.signalType === t));

    const closed  = allEntries.filter((e: TradeJournal) => e.pnl !== null);
    const overallWinRate = computeWinRate(closed, (e) => e.pnl ?? 0);
    // Strictly positive PnL = winner; breakeven (pnl === 0) is not a win
    const winners = closed.filter((e: TradeJournal) => (e.pnl ?? 0) > 0);

    const byType = {
      CPR:  closed.filter((e: TradeJournal) => e.signalType === 'CPR'),
      BTST: closed.filter((e: TradeJournal) => e.signalType === 'BTST'),
      STBT: closed.filter((e: TradeJournal) => e.signalType === 'STBT'),
    };

    const winRateByType = (arr: typeof closed): number =>
      parseFloat(computeWinRate(arr, (e) => e.pnl ?? 0).winRate.toFixed(1));

    // Minimum 5 trades required before crowning a bestSignalType. Ranked by NET win rate (after
    // estimated charges): gross win rates flatter small option premiums.
    const MIN_SAMPLE = 5;
    const bestType = (['CPR', 'BTST', 'STBT'] as const).reduce(
      (best, t) => {
        if (byType[t].length < MIN_SAMPLE) return best;
        const wr = netOf(t).netWinRate;
        return wr > best.winRate ? { type: t as 'CPR' | 'BTST' | 'STBT' | null, winRate: wr } : best;
      },
      { type: null as 'CPR' | 'BTST' | 'STBT' | null, winRate: 0 }
    );

    const enrichedEntries = entries.map((entry) => {
      if (entry.exitCmp === null || entry.entryCmp <= 0) {
        return {
          ...entry,
          estimatedCharges: null,
          estimatedNetPnl: null,
          estimatedNetPnlPct: null,
          frictionModelTier: null,
        };
      }

      const isShortUnderlying = TradeJournalService.isShortUnderlyingLeg(entry);
      const friction = computeJournalEstimatedFriction({
        entryCmp: entry.entryCmp,
        exitCmp: entry.exitCmp,
        symbol: entry.symbol,
        signalType: entry.signalType,
        optionContract: entry.optionContract,
        optionStrike: entry.optionStrike,
        isShortUnderlying,
      });

      return {
        ...entry,
        estimatedCharges: friction.estimatedChargesPerUnit,
        estimatedNetPnl: friction.estimatedNetPnl,
        estimatedNetPnlPct: friction.estimatedNetPnlPct,
        frictionModelTier: friction.tierId,
      };
    });

    return {
      entries: enrichedEntries,
      total,
      page,
      totalPages: Math.ceil(total / limit),
      stats: {
        totalTrades:    closed.length,
        totalClosedTrades: closed.length,
        totalAllTrades: total,
        winners:        winners.length,
        winRate:        parseFloat(overallWinRate.winRate.toFixed(1)),
        avgPnlPct: closed.length > 0
          ? parseFloat(
              (closed.reduce((s: number, e: TradeJournal) => s + (e.pnlPct ?? 0), 0) / closed.length)
                .toFixed(2)
            )
          : 0,
        bestSignalType: bestType.type,
        openTrades:     Math.max(0, allEntries.length - closed.length),
        aggregatesComplete: allEntries.length === total,
        grossPnlSum:    parseFloat(grossPnlSum.toFixed(2)),
        estimatedChargesSum: parseFloat(estimatedChargesSum.toFixed(2)),
        estimatedNetPnlSum:  parseFloat(estimatedNetPnlSum.toFixed(2)),
        avgEstimatedNetPnlPct: estimatedNetCount > 0 ? parseFloat((estimatedNetPnlPctSum / estimatedNetCount).toFixed(2)) : 0,
        /** Win rate / average after estimated charges (the honest headline numbers). */
        netWinRate: netAll.netWinRate,
        avgNetPnlPct: netAll.avgNetPnlPct,
        byType: {
          CPR:  { count: byType.CPR.length,  winRate: winRateByType(byType.CPR),  ...netOf('CPR')  },
          BTST: { count: byType.BTST.length, winRate: winRateByType(byType.BTST), ...netOf('BTST') },
          STBT: { count: byType.STBT.length, winRate: winRateByType(byType.STBT), ...netOf('STBT') },
        },
      },
    };
  }

  /**
   * Returns the UTC timestamp corresponding to midnight IST for TODAY.
   * Used by logSignal() — signals fire at 3:20–3:30 PM IST (same IST day).
   *
   * Example: Jun 25 IST day → Jun 24 18:30 UTC
   * (IST = UTC+5:30, so IST midnight = UTC -5h30m from calendar midnight)
   */
  static todayMidnightIST(): Date {
    const now = new Date();
    const istStr = now.toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    }); // → "2026-06-25"
    const [y, m, d] = istStr.split('-').map(Number);
    // midnight UTC of that calendar date
    const midnightUTC = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
    // subtract 5h30m to get IST midnight in UTC
    midnightUTC.setUTCMinutes(midnightUTC.getUTCMinutes() - 330);
    return midnightUTC;
  }

  /**
   * Returns the UTC timestamp corresponding to midnight IST for the PREVIOUS TRADING DAY
   * (not just "yesterday"). Used by captureSnapshot() — snapshots fire at 9:16–10:00 AM IST
   * on Day D+1, and must query entries logged on Day D, the previous *trading* day, which is
   * NOT always 24 hours back (weekends, NSE holidays).
   *
   * BUG THIS REPLACES: the old flat "now - 24h" version resolved Monday's "yesterday" to
   * Sunday instead of Friday, so any signal logged the Friday before a weekend was silently
   * orphaned — its snapshot columns stayed null forever with no retry. Same failure mode after
   * any single NSE holiday. Walking backwards through getISTTime().isTradingDay fixes both.
   *
   * Example: snapshots on Mon Jun 29 morning → previous trading day is Fri Jun 26,
   * not Sun Jun 28 → query Jun 26 IST = Jun 25 18:30 UTC
   */
  private static previousTradingDayMidnightIST(now: Date = new Date()): Date {
    let candidate = new Date(now.getTime());
    for (let i = 1; i <= 10; i++) {
      candidate = new Date(candidate.getTime() - 24 * 60 * 60 * 1000);
      const { isTradingDay, dateString } = getISTTime(candidate);
      if (isTradingDay) {
        const [y, m, d] = dateString.split('-').map(Number);
        const midnightUTC = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
        midnightUTC.setUTCMinutes(midnightUTC.getUTCMinutes() - 330);
        return midnightUTC;
      }
    }
    // Should be unreachable in practice (would need 10 consecutive non-trading days) —
    // fail loudly instead of silently returning a wrong date.
    throw new Error(
      '[TradeJournal] previousTradingDayMidnightIST: no trading day found within 10 days. ' +
      'Check NSE_HOLIDAYS_BY_YEAR in market-hours.ts is populated for the current year.'
    );
  }

  static istDateStringToMidnightUTC(dateStr: string): Date {
    const [y, m, d] = dateStr.split('-').map(Number);
    const midnightUTC = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
    midnightUTC.setUTCMinutes(midnightUTC.getUTCMinutes() - 330);
    return midnightUTC;
  }

  static todayISTString(): string {
    return new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    });
  }

  static async classifyExecutionOutcome(tradeId: string): Promise<void> {
    try {
      const trade = await prisma.tradeJournal.findUnique({ where: { id: tradeId } });
      if (!trade || trade.exitCmp === null || trade.entryCmp === null) return;
  
      let outcome = 'MODEL_VALID'; // Default assumed good
      const pnlPct = trade.pnlPct ?? 0;
  
      // Adverse gap: prefer 9:16, else earliest available morning mark (incl. early
      // manual exit before cmp916 was written — previously skipped GAP_FAILURE).
      const gapRef =
        trade.cmp916 ?? trade.cmp930 ?? trade.cmp945 ?? trade.exitCmp;
      // Fix 4: Removed `trade.signalType !== 'CPR'` exclusion — CPR trades can also suffer
      // overnight gap failures (e.g. FORTIS Aug 2026: gapped +0.78% against PE, -32% loss).
      // M-01 fix: An adverse opening gap that recovered into profit should not be classified
      // as a trade GAP_FAILURE (the trade finished as a WINNER with pnlPct >= 0).
      // Only losing trades (pnlPct < 0) that suffered an adverse opening gap should be labeled GAP_FAILURE.
      if (pnlPct < 0 && gapRef != null && trade.entryCmp) {
        const isUnderlying =
          typeof trade.optionContract === 'string' &&
          TradeJournalService.isUnderlyingJournalLeg(trade.optionContract);
        const isShortUnderlying = TradeJournalService.isShortUnderlyingLeg(trade);
        const rawGapPct = ((gapRef - trade.entryCmp) / trade.entryCmp) * 100;
        const gapPct = isShortUnderlying ? -rawGapPct : rawGapPct;
        // Severe adverse gap blow-through is usually -15% or worse overnight (or -1.5% for cash underlying)
        const threshold = isUnderlying ? -1.5 : -15;
        if (gapPct < threshold) {
          outcome = 'GAP_FAILURE';
        }
      }
  
      if (pnlPct < 0 && outcome !== 'GAP_FAILURE') {
        if (trade.qualityBucketAtSignal === 'LOW_QUALITY') {
          outcome = 'LOW_QUALITY_SHOULD_SKIP';
        } else if (trade.eventRiskScoreAtSignal && trade.eventRiskScoreAtSignal >= 50) {
          outcome = 'EVENT_RISK_AVOIDABLE';
        } else if (trade.qualityBucketAtSignal === 'WATCHLIST') {
           outcome = 'MODEL_WEAK';
        } else {
           outcome = 'EXECUTION_SLIPPAGE'; // It was TRADEABLE but lost
        }
      }
  
      await prisma.tradeJournal.update({
        where: { id: tradeId },
        data: { executionOutcome: outcome },
      });
    } catch (e) {
      console.error(`[TradeJournal] Failed to classify execution outcome for ${tradeId}`, e);
    }
  }
}
