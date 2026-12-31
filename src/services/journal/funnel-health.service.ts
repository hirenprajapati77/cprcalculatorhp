/**
 * Daily pipeline health check for the evaluation memo §9
 * (docs/decisions/signal-evaluation-preregistration-2026-12-26.md). Runs once after 16:30 IST.
 *
 * A silent pipeline failure must not look like a weak signal. Holds that have a recorded reason
 * (regime suppression, STBT watchlist-only, rank limit…) are decisions, not failures, so they never alert.
 *
 * Alerts (one Telegram message per day, listing every condition that fired):
 *  1. CPR journal: a candidate was ELIGIBLE but no CPR journal row was written; or the scan produced
 *     candidates (score >= 75) but no CPR funnel row exists at all (the journal did not run or record).
 *  2. BTST/STBT: on a day with >= 3 READY+ candidates, >= 80% were held by QUALITY rules
 *     (STBT_WATCHLIST_ONLY alone is by design and not counted).
 *  3. More than 10% of today's candidates have MISSING data: a generated stock candidate without an
 *     ELIGIBILITY row, or an option journal leg without an entry quote.
 */
import { prisma } from '@/lib/db';
import { LONG_READY, SHORT_READY, distinctLatestScanBySymbol, rowsFromLatestScan, OVERNIGHT_PICK_RULES } from '@/services/overnight/overnight-ui-adapter';
import { STOCK_OVERNIGHT_INSTRUMENT_WHERE } from '@/lib/overnight-instrument-filter';

export interface FunnelHealthInput {
  cprScanCandidates: number; // scannerResult rows (score >= 75, distinct symbols) written up to the CPR journal's last run (all rows if it never ran)
  cprFunnelRows: number; // CPR_* ELIGIBILITY rows
  cprEligible: number; // CPR_* ELIGIBILITY rows with reason ELIGIBLE
  cprJournalRows: number; // TradeJournal CPR rows for the date
  readyCandidates: number; // BTST/STBT ELIGIBILITY rows whose classification is READY+
  readyQualityHeld: number; // of those, held by QUALITY (excluding STBT_WATCHLIST_ONLY alone)
  candidates: number; // all generated candidates considered today (stock + index + CPR)
  missing: number; // generated stock candidates without an ELIGIBILITY row + option legs without entry quote
}

/** Pure: which §9 conditions fired. */
export function evaluateFunnelHealth(i: FunnelHealthInput): string[] {
  const issues: string[] = [];
  if (i.cprEligible > 0 && i.cprJournalRows === 0) {
    issues.push(`CPR journal: ${i.cprEligible} eligible candidate(s) but no journal entry was written.`);
  }
  if (i.cprScanCandidates > 0 && i.cprFunnelRows === 0) {
    issues.push(`CPR journal: the scan produced ${i.cprScanCandidates} candidate(s) (score >= 75) but none was recorded — did the CPR journal run?`);
  }
  if (i.readyCandidates >= 3 && i.readyQualityHeld / i.readyCandidates >= 0.8) {
    issues.push(`BTST/STBT: ${i.readyQualityHeld} of ${i.readyCandidates} READY picks were held by quality rules.`);
  }
  if (i.candidates > 0 && i.missing / i.candidates > 0.1) {
    issues.push(`Data: ${i.missing} of ${i.candidates} candidates have missing funnel data or option quotes.`);
  }
  return issues;
}

const READY_ANY = new Set<string>([...LONG_READY, ...SHORT_READY]);

export class FunnelHealthService {
  /** Test seam: the Prisma client used by collect(). */
  static db: () => Pick<typeof prisma, 'signalFunnelEvent' | 'scannerResult' | 'tradeJournal' | 'overnightSignal'> = () => prisma;

  /** Gather today's counts. Read-only. */
  static async collect(signalDate: string): Promise<FunnelHealthInput> {
    const db = this.db();
    const [funnel, scanRows, journal, overnight] = await Promise.all([
      db.signalFunnelEvent.findMany({ where: { signalDate } }),
      db.scannerResult.findMany({
        where: { date: signalDate, score: { gte: 75 }, NOT: { symbol: { endsWith: ':BSE' } } },
        select: { symbol: true, createdAt: true },
      }),
      db.tradeJournal.findMany({
        where: { tradeDate: { gte: new Date(`${signalDate}T00:00:00+05:30`), lt: new Date(`${signalDate}T23:59:59+05:30`) } },
        select: { signalType: true, optionContract: true, entryQuoteAt: true, entryBid: true, entryAsk: true },
      }),
      db.overnightSignal.findMany({ where: { signalDate, ...STOCK_OVERNIGHT_INSTRUMENT_WHERE } }),
    ]);

    const elig = funnel.filter((f) => f.stage === 'ELIGIBILITY');
    const cprRows = elig.filter((f) => f.unit === 'CPR_CE' || f.unit === 'CPR_PE');
    const stockRows = elig.filter((f) => f.unit === 'BTST' || f.unit === 'STBT');

    const readyRows = stockRows.filter((f) => {
      const cls = (f.detail as { classification?: string } | null)?.classification;
      return typeof cls === 'string' && READY_ANY.has(cls);
    });
    const readyQualityHeld = readyRows.filter(
      (f) => f.reason.startsWith('QUALITY:') && f.reason !== 'QUALITY:STBT_WATCHLIST_ONLY'
    ).length;

    // Generated stock candidates (latest row per symbol/direction, score >= floor) without an ELIGIBILITY row.
    const recorded = new Set(stockRows.map((f) => `${f.symbol}:${f.direction}`));
    let generatedStock = 0;
    let missingStock = 0;
    const currentOvernight = rowsFromLatestScan(overnight);
    for (const dir of ['LONG', 'SHORT'] as const) {
      for (const row of distinctLatestScanBySymbol(currentOvernight.filter((s) => s.direction === dir))) {
        if ((row.overnightScore ?? 0) < OVERNIGHT_PICK_RULES.minScore) continue;
        generatedStock++;
        if (!recorded.has(`${row.symbol}:${dir}`)) missingStock++;
      }
    }

    const { TradeJournalService } = await import('@/services/journal/trade-journal.service');
    const optionLegs = journal.filter((j) => !TradeJournalService.isUnderlyingJournalLeg(j.optionContract));
    // A quote counts only if it is complete and not crossed (rows from before 2026-12-31 could hold one-sided
    // or crossed quotes with a timestamp).
    const missingQuotes = optionLegs.filter(
      (j) => j.entryQuoteAt == null || !(j.entryBid != null && j.entryAsk != null && j.entryBid > 0 && j.entryBid <= j.entryAsk)
    ).length;

    // Compare like with like: later scans (after the CPR journal's last run) add candidates the
    // journal never saw, which made the logged count look short (12-30: 6 scanned vs 4 recorded).
    const lastCprRun = cprRows.reduce<number>((m, f) => Math.max(m, new Date(f.updatedAt).getTime()), 0);
    const scanSeenByJournal = lastCprRun > 0 ? scanRows.filter((r) => new Date(r.createdAt).getTime() <= lastCprRun) : scanRows;

    const otherCandidates = elig.filter((f) => f.unit !== 'BTST' && f.unit !== 'STBT').length;
    return {
      cprScanCandidates: new Set(scanSeenByJournal.map((r) => r.symbol.split(':')[0].trim())).size,
      cprFunnelRows: cprRows.length,
      cprEligible: cprRows.filter((f) => f.reason === 'ELIGIBLE').length,
      cprJournalRows: journal.filter((j) => j.signalType === 'CPR').length,
      readyCandidates: readyRows.length,
      readyQualityHeld,
      candidates: Math.max(generatedStock, stockRows.length) + otherCandidates,
      missing: missingStock + missingQuotes,
    };
  }

  /** Run the check and send one Telegram message if anything fired. Returns the issues. */
  static async run(signalDate: string): Promise<{ issues: string[]; input: FunnelHealthInput }> {
    const input = await this.collect(signalDate);
    const issues = evaluateFunnelHealth(input);
    console.log(`[FunnelHealth] ${signalDate}: ${JSON.stringify(input)} → ${issues.length} issue(s)`);
    if (issues.length > 0) {
      try {
        const { TelegramService, escapeTelegramHtml } = await import('@/services/alert/telegram.service');
        await TelegramService.sendMessage(
          `⚠️ <b>PIPELINE HEALTH</b> (${escapeTelegramHtml(signalDate)})\n\n` +
            issues.map((x) => `• ${escapeTelegramHtml(x)}`).join('\n') +
            `\n\n<i>Check: pm2 logs cpr-platform --lines 3000 --nostream | grep -E "FunnelHealth|CPRJournal|BtstJournal"</i>`
        );
      } catch (err) {
        console.error('[FunnelHealth] failed to send alert:', err);
      }
    }
    return { issues, input };
  }
}
