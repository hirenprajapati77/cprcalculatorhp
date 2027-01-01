import { CAPTURE_TODAY_DEADLINE_MS, IntradayBarsService } from '@/services/intraday-bars.service';
import {
  getISTDateString,
  getISTTime,
  isBtstDiscoveryOpen,
  isBtstJournalWindowOpen,
  isMarketOpen,
} from '@/lib/market-hours';
import { env } from '@/config/env';
import { CPR_JOURNAL_WINDOW } from '@/config/trading-constants';
import { runBtstAlertJob, checkGapFailureExits } from '@/services/scheduler/btst-alert.job';
import { runBtstJournalJob } from '@/services/scheduler/btst-journal.job';
import { runCprJournalJob } from '@/services/scheduler/cpr-journal.job';
import { runCprScanJob } from '@/services/scheduler/cpr-scan.job';
import {
  resolveJournalSnapshotSlot,
  runJournalSnapshotJob,
} from '@/services/scheduler/journal-snapshot.job';
import {
  tryClaimCronRun,
  completeCronRun,
  releaseCronRun,
} from '@/services/scheduler/cron-run-claim';
import { EarningsPopulatorService } from '@/services/earnings-populator.service';
import { runMarketToolsPrecomputeJob } from '@/services/market-tools/market-tools-precompute.job';
import { MarketToolsWatchService } from '@/services/alert/market-tools-watch.service';
import { withTimeout, TimeoutError } from '@/lib/with-timeout';
import { runWithFyersDeadline } from '@/lib/fyers-rate-limiter';
import { MarketService } from '@/services/market.service';
import { runDailyFnoUniverseRefresh } from '@/services/fno-universe-check.service';
import { WatchTriggerService } from '@/services/alert/watch-trigger.service';

let started = false;
/** Prevent overlapping 60s ticks when a prior tick is still running overnight/scan work. */
let tickInFlight = false;
/** Track the last IST date on which an earnings populator failure alert was sent to prevent duplicate Telegram alerts during retries. */
let lastEarningsFailureAlertDate: string | null = null;

/**
 * Decide whether a claimed cron job should retain its claim (done) or release for retry.
 *
 * Terminal empty outcomes must retainClaim — previously success:false / sent:false+"no setups"
 * released the lock every 60s and re-ran OvernightService.discover (full F&O), which OOM'd
 * the 1GB Oracle box and caused nginx 502s during the close window.
 */
export function shouldCompleteClaimedJob(result: unknown): boolean {
  if (!result || typeof result !== 'object') return true;
  const r = result as Record<string, unknown>;

  // Journal finished its overnight ensure + selection even if nothing was logged.
  if (r.overnightEnsured === true) return true;

  // Alert window: no tradable setups is terminal for this claim key (next 5m bucket is a new key).
  if (r.sent === false && r.reason === 'no setups') return true;
  if (r.sent === false && r.reason === 'already sent today') return true;

  // CPR journal: empty board is terminal for the day — retrying won't create score>=75 rows.
  if (
    r.success === false &&
    typeof r.message === 'string' &&
    /no cpr signals/i.test(r.message)
  ) {
    return true;
  }

  // Market Tools Watch: uncertain delivery (timeout/network drop after dispatch) must retain claim
  // to prevent uncontrolled automatic retries without an explicit duplicate-delivery policy.
  if (r.deliveryStatus === 'delivery_unknown') return true;

  if (r.success === false) return false;
  if (r.sent === false) return false;

  return true;
}

const DAILY_HISTORY_WARMUP_START_MIN = 8 * 60 + 40;
const DAILY_HISTORY_WARMUP_END_MIN = 8 * 60 + 58;

/** 08:40–08:57 IST on trading days: pre-open daily-history warm-up window. */
export function isDailyHistoryWarmupWindowOpen(date: Date = new Date()): boolean {
  const { totalMinutes, isTradingDay } = getISTTime(date);
  return isTradingDay && totalMinutes >= DAILY_HISTORY_WARMUP_START_MIN && totalMinutes < DAILY_HISTORY_WARMUP_END_MIN;
}

function isCprJournalWindowOpen(date: Date = new Date()): boolean {
  const { hour, minute, isTradingDay } = getISTTime(date);
  if (!isTradingDay) return false;
  const timeValue = hour * 100 + minute;
  return (
    timeValue >= CPR_JOURNAL_WINDOW.START_HHMM &&
    timeValue <= CPR_JOURNAL_WINDOW.END_HHMM
  );
}

export function isEarningsPopulateWindowOpen(date: Date = new Date()): boolean {
  const { hour, minute, isTradingDay } = getISTTime(date);
  if (!isTradingDay) return false;
  const timeValue = hour * 100 + minute;
  // 14:15 - 14:25 IST window (matches the OS-level 14:15 IST / 08:45 UTC cron)
  return timeValue >= 1415 && timeValue <= 1425;
}

export async function runEarningsPopulateJob(dateKey: string): Promise<void> {
  await runClaimedJob(
    `earnings-populate:${dateKey}`,
    async () => {
      const shouldSendAlert = lastEarningsFailureAlertDate !== dateKey;
      const res = await EarningsPopulatorService.populate(false, 10_000, shouldSendAlert);
      if (!res.success && shouldSendAlert && res.alertSent !== false) {
        lastEarningsFailureAlertDate = dateKey;
      }
      return res;
    },
    'earnings-populate'
  );
}

export function isMarketToolsPrecomputeWindowOpen(date: Date = new Date()): boolean {
  const { hour, minute, isTradingDay } = getISTTime(date);
  if (!isTradingDay) return false;
  const timeValue = hour * 100 + minute;
  // 19:15 - 19:45 IST window
  return timeValue >= 1915 && timeValue <= 1945;
}

export function isMarketToolsWatchWindowOpen(date: Date = new Date()): boolean {
  const { hour, minute, isTradingDay } = getISTTime(date);
  if (!isTradingDay) return false;
  const timeValue = hour * 100 + minute;
  // 19:30 - 21:30 IST window: Safely bounded retry window ensures delayed precompute
  // or jobs spanning across the 19:30 boundary can retry and successfully dispatch.
  return timeValue >= 1930 && timeValue <= 2130;
}

export async function runMarketToolsWatchJob(dateKey?: string | null): Promise<void> {
  const targetDate = dateKey || getISTDateString(new Date());
  await runClaimedJob(
    `market-tools-watch:${targetDate}`,
    () => MarketToolsWatchService.runWatch(targetDate),
    'market-tools-watch',
    true,
    60_000
  );
}

export interface FyersSessionCheckResult {
  status: 'VALID' | 'EXPIRED' | 'MISSING' | 'DECRYPT_FAILED' | 'DB_ERROR';
  alertSent: boolean;
  sent?: boolean;
  success?: boolean;
  message?: string;
}

export async function checkFyersSession(now: Date = new Date()): Promise<FyersSessionCheckResult> {
  const rawBaseUrl = process.env.NEXT_PUBLIC_BASE_URL?.replace(/\/+$/, '');
  if (!rawBaseUrl) {
    console.error('[MarketCronScheduler] NEXT_PUBLIC_BASE_URL is not set; clickable link will be omitted from Telegram alert.');
  }
  const settingsLink = rawBaseUrl
    ? `<a href="${rawBaseUrl}/settings">Settings</a>`
    : '<b>Settings</b>';

  const sendAlertSafely = async (msg: string): Promise<boolean> => {
    try {
      const { TelegramService } = await import('@/services/alert/telegram.service');
      const res = await TelegramService.sendMessage(msg);
      if (!res.ok) {
        console.error('[MarketCronScheduler] Telegram rejected Fyers session alert:', res.reason);
        return false;
      }
      return true;
    } catch (alertErr) {
      console.error('[MarketCronScheduler] Failed to dispatch Fyers session alert to Telegram:', alertErr);
      return false;
    }
  };

  let tokenRecord: { accessToken: string; expiresAt: Date } | null = null;
  try {
    const { prisma } = await import('@/lib/db');
    tokenRecord = await prisma.brokerToken.findUnique({
      where: { broker: 'fyers' },
    });
  } catch (dbErr: unknown) {
    console.error('[MarketCronScheduler] Fyers session check could not run due to database error:', dbErr);
    const msg =
      `⚠️ <b>FYERS SESSION CHECK ERROR</b>\n\n` +
      `Fyers session check could not run due to an internal system error.\n` +
      `Broker session status is unverified for today's trading.`;
    const sent = await sendAlertSafely(msg);
    return { status: 'DB_ERROR', alertSent: sent, sent, success: false, message: msg };
  }

  if (!tokenRecord) {
    const msg =
      `⚠️ <b>FYERS SESSION EXPIRED</b>\n\n` +
      `The daily Fyers broker token has expired.\n` +
      `Please visit ${settingsLink} and click <b>Connect Fyers</b>.\n` +
      `Log in before 08:40 if you can: the pre-open warm-up and the 09:15 scans then run on Fyers data instead of Yahoo, ` +
      `and option chains work for the afternoon scans.`;
    const sent = await sendAlertSafely(msg);
    if (sent) console.log('[MarketCronScheduler] Dispatched Fyers session missing alert to Telegram.');
    return { status: 'MISSING', alertSent: sent, sent, success: sent, message: msg };
  }

  if (tokenRecord.expiresAt <= now) {
    const msg =
      `⚠️ <b>FYERS SESSION EXPIRED</b>\n\n` +
      `The daily Fyers broker token has expired.\n` +
      `Please visit ${settingsLink} and click <b>Connect Fyers</b>.\n` +
      `Log in before 08:40 if you can: the pre-open warm-up and the 09:15 scans then run on Fyers data instead of Yahoo, ` +
      `and option chains work for the afternoon scans.`;
    const sent = await sendAlertSafely(msg);
    if (sent) console.log('[MarketCronScheduler] Dispatched Fyers session expiry alert to Telegram.');
    return { status: 'EXPIRED', alertSent: sent, sent, success: sent, message: msg };
  }

  // Record exists and date is valid; decrypt the already-loaded tokenRecord directly
  let decryptedToken: string | null = null;
  try {
    const { decrypt } = await import('@/lib/crypto');
    decryptedToken = decrypt(tokenRecord.accessToken);
  } catch (decryptErr) {
    console.error('[MarketCronScheduler] Failed to decrypt access token for Fyers session check:', decryptErr);
  }

  if (!decryptedToken) {
    const msg =
      `⚠️ <b>FYERS SESSION INVALID</b>\n\n` +
      `The daily Fyers broker token could not be decrypted.\n` +
      `Please visit ${settingsLink} and click <b>Connect Fyers</b> to re-authenticate for today's 15:20 scan.`;
    const sent = await sendAlertSafely(msg);
    if (sent) console.log('[MarketCronScheduler] Dispatched Fyers token decrypt failure alert to Telegram.');
    return { status: 'DECRYPT_FAILED', alertSent: sent, sent, success: sent, message: msg };
  }

  return { status: 'VALID', alertSent: false, success: true };
}


/** Time left at the end of a job for the last Fyers request itself: 10% of the timeout, 5–15 s. */
export function jobFyersDeadlineMarginMs(timeoutMs: number): number {
  return Math.min(15_000, Math.max(5_000, Math.floor(timeoutMs * 0.1)));
}

async function runClaimedJob<T>(
  claimKey: string,
  job: () => Promise<T>,
  label: string,
  retainClaim = true,
  timeoutMs = 60_000
): Promise<void> {
  if (!await tryClaimCronRun(claimKey)) return;
  try {
    // Hard timeout so a hung job (e.g. an un-timeouted external fetch) can
    // never leave tickInFlight stuck permanently -- confirmed root cause,
    // 27-28 Aug 2026: EarningsPopulatorService.populate()'s fetch() to
    // nseindia.com had no timeout at all, hung indefinitely, and blocked the
    // 60s poll loop from ever reaching the 19:15 IST precompute window for
    // two full days. withTimeout() races the job against a timeout; it does
    // NOT cancel the underlying job, so the individual offending call site
    // should also get its own AbortController-based timeout where possible
    // (see earnings-populator.service.ts) to actually release the stuck
    // socket rather than just stop waiting on it here.
    // Fyers calls made by this job are refused once their slot would start after the job's timeout (minus a
    // margin for the request itself), instead of waiting through 429 pauses and reaching Fyers after the job
    // has been abandoned (review 2027-01-01).
    const fyersDeadline = Date.now() + timeoutMs - jobFyersDeadlineMarginMs(timeoutMs);
    const result = await withTimeout(runWithFyersDeadline(fyersDeadline, job), timeoutMs, label);
    if (shouldCompleteClaimedJob(result)) {
      await completeCronRun(claimKey, retainClaim);
    } else {
      await releaseCronRun(claimKey);
    }
    console.log(`[MarketCronScheduler] ${label} completed`, summarizeResult(result));
  } catch (err) {
    if (err instanceof TimeoutError) {
      // Retain claim for timeout errors so the scheduler does not accumulate duplicate hanging jobs on subsequent ticks
      await completeCronRun(claimKey, retainClaim);
      console.error(`[MarketCronScheduler] ${label} timed out after ${timeoutMs}ms (claim retained to prevent overlapping retry):`, err);
      await notifyCriticalJobFailure(label, `timed out after ${Math.round(timeoutMs / 1000)}s`);
    } else {
      await releaseCronRun(claimKey);
      console.error(`[MarketCronScheduler] ${label} failed:`, err);
      await notifyCriticalJobFailure(label, err instanceof Error ? err.message : String(err));
    }
  }
}

/** Jobs whose failure means a missed signal or report; the owner gets one Telegram note per job per day. */
export const CRITICAL_JOB_LABELS = new Set(['btst-alert', 'btst-journal', 'market-tools-watch', 'watch-trigger', 'cpr-scan']);
const criticalFailureNotified = new Set<string>();

export async function notifyCriticalJobFailure(label: string, detail: string, now: Date = new Date()): Promise<boolean> {
  if (!CRITICAL_JOB_LABELS.has(label)) return false;
  const key = `${getISTTime(now).dateString}:${label}`;
  if (criticalFailureNotified.has(key)) return false;
  criticalFailureNotified.add(key);
  if (criticalFailureNotified.size > 500) criticalFailureNotified.clear();
  try {
    const { TelegramService, escapeTelegramHtml } = await import('@/services/alert/telegram.service');
    const res = await TelegramService.sendMessage(
      `🚨 <b>SYSTEM JOB FAILED</b>: <code>${escapeTelegramHtml(label)}</code>\n\n` +
        `${escapeTelegramHtml(detail.slice(0, 300))}\n\n` +
        `<i>It will retry on the next tick where possible. Check: pm2 logs cpr-platform --lines 300 --nostream | grep ${escapeTelegramHtml(label)}</i>`
    );
    return res.ok;
  } catch (alertErr) {
    console.error('[MarketCronScheduler] failed to send job-failure alert:', alertErr);
    return false;
  }
}

function summarizeResult(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const r = result as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof r.sent === 'boolean') parts.push(`sent=${r.sent}`);
  if (typeof r.success === 'boolean') parts.push(`success=${r.success}`);
  if (typeof r.deliveryStatus === 'string') parts.push(`deliveryStatus=${r.deliveryStatus}`);
  if (typeof r.reportId === 'string') parts.push(`reportId=${r.reportId}`);
  if (typeof r.pending === 'number') parts.push(`watch pending=${r.pending} triggered=${String(r.triggered)} expired=${String(r.expired)} resent=${String(r.resent)} summary=${String(r.summarySent)}`);
  if (typeof r.count === 'number') parts.push(`count=${r.count}`);
  if (typeof r.universe === 'string') parts.push(`universe=${r.universe}`);
  if (typeof r.count === 'number' && typeof r.added === 'number') parts.push(`fno +${String(r.added)} -${String(r.removed)}`);
  if (typeof r.warmed === 'number') parts.push(`warmed=${r.warmed}/${String(r.total)} cached=${String(r.alreadyCached)} failed=${String(r.failed)}`);
  if (Array.isArray(r.logged)) parts.push(`logged=${r.logged.length}`);
  if (Array.isArray(r.skipped)) parts.push(`skipped=${r.skipped.length}`);
  if (typeof r.reason === 'string') parts.push(`reason=${r.reason}`);
  if (typeof r.message === 'string') parts.push(`message=${r.message}`);
  if (typeof r.slot === 'string') parts.push(`slot=${r.slot}`);
  return parts.length ? `(${parts.join(', ')})` : '';
}

/**
 * In-process fallback for production market crons when host crontab is missing.
 * Polls every 60s and runs each job at most once per IST day (per snapshot slot).
 */
export function startMarketCronScheduler(): void {
  if (started) return;
  started = true;

  const tick = async () => {
    if (tickInFlight) {
      console.warn('[MarketCronScheduler] Previous tick still running — skipping overlapping poll');
      return;
    }
    tickInFlight = true;
    try {
      // D1-1 fix: freeze now at tick start so sequential awaits during heavy jobs
      // do not advance the clock past subsequent windows (e.g. CPR Journal 15:20–15:24).
      const now = new Date();
      const istTime = getISTTime(now);
      if (!istTime.isTradingDay) return;

      const dateKey = getISTDateString(now);
      const isBtstDiscOpen = isBtstDiscoveryOpen(now);
      const isBtstJrnlOpen = isBtstJournalWindowOpen(now);
      const isCprJrnlOpen = isCprJournalWindowOpen(now);
      const inCloseWorkflow = isBtstDiscOpen || isBtstJrnlOpen || isCprJrnlOpen;

      // Intentional: cpr-scan is NIFTY_FNO-only, so the aggregate cash-session gate
      // from MARKET_SESSION.CLOSE is the correct clock. Under CLOSING_AUCTION this
      // closes at 15:15 for F&O names and must not extend to 15:30.
      // Skip during BTST/CPR close workflow so overnight discover + scan never stack on 1GB.
      if (isMarketOpen(now) && !inCloseWorkflow) {
        // Time-bucketed claim key: retainClaim=true blocks re-entry within the same
        // N-minute bucket; the next bucket key allows the next fire. Do NOT use
        // retainClaim=false here — that would re-run on every 60s poll tick.
        const intervalMinutes = Math.max(1, env.CPR_SCAN_INTERVAL_MINUTES || 5);
        const timeBucket = Math.floor(istTime.totalMinutes / intervalMinutes);
        const cprScanKey = `cpr-scan:NIFTY_FNO:${dateKey}:${timeBucket}`;
        // Cold-cache first scan (~200 symbols at 45 rpm) takes ~245s before network latency;
        // 280s stays inside the 300s interval without spurious timeouts.
        await runClaimedJob(cprScanKey, () => runCprScanJob('NIFTY_FNO', 'NSE'), 'cpr-scan', true, 280_000);
      }

      // btst-alert selects overnight/index tradable picks (F&O-only legs for stock
      // options; index legs are derivative products). It should follow profile BTST
      // windows (15:10–15:25 CONTINUOUS, 15:10–15:15 CLOSING_AUCTION).
      if (isBtstDiscOpen) {
        // Time-bucketed key (5-min buckets) — mirrors cpr-scan pattern so the
        // scheduler re-checks every 5 minutes across the 15:10–15:25 window.
        // Double-send is prevented by BtstAlertState DB unique constraint inside
        // runBtstAlertJob itself (returns sent:false, reason:'already sent today').
        const btstBucket = Math.floor(istTime.totalMinutes / 5);
        await runClaimedJob(
          `btst-alert:${dateKey}:${btstBucket}`,
          runBtstAlertJob,
          'btst-alert',
          true,
          180_000
        );
      }

      // cpr-journal window is profile-derived via CPR_JOURNAL_WINDOW and intentionally
      // separate from the scanner route's mixed-universe live recompute behavior.
      if (isCprJrnlOpen) {
        // H-02 fix: 120s timeout for CPR journal generation with option chain lookups
        // 180 s (was 120 s): leaves room for a 60 s Fyers 429 pause.
        await runClaimedJob(`cpr-journal:${dateKey}`, runCprJournalJob, 'cpr-journal', true, 180_000);
      }

      // btst-journal is tied to overnight/derivatives workflow and should track
      // profile BTST journal windows (including CAS extension profile clocks).
      if (isBtstJrnlOpen) {
        await runClaimedJob(
          `btst-journal:${dateKey}`,
          runBtstJournalJob,
          'btst-journal',
          true,
          180_000
        );
      }

      // 09:20–15:30 IST — Market Tools next-day BUY triggers (one claim per 5-minute bucket). After 15:00 the
      // remaining triggers expire and the day summary is sent; 15:00–15:30 buckets retry a failed summary.
      // Respects MARKET_TOOLS_TRIGGERS.
      if (istTime.totalMinutes >= 9 * 60 + 20 && istTime.totalMinutes <= 15 * 60 + 30) {
        const bucket = Math.floor(istTime.totalMinutes / 5);
        await runClaimedJob(
          `watch-trigger:${dateKey}:${bucket}`,
          () => WatchTriggerService.checkPendingTriggers(),
          'watch-trigger',
          true,
          // 150 s: a Fyers 429 pauses all Fyers calls for 60 s (429 guard), which must not time this job out.
          150_000
        );
      }

      // 08:15 IST — early Fyers login check so there is time to reconnect before the 08:40 warm-up
      // (24 Dec 2026: a late login left the open on Yahoo data until ~11:15). The 09:00 check stays.
      if (istTime.hour === 8 && istTime.minute >= 15 && istTime.minute <= 19) {
        await runClaimedJob(`fyers-session-check-early:${dateKey}`, () => checkFyersSession(now), 'fyers-session-check-early');
      }

      // 08:20–08:34 IST — refresh the NSE F&O stock list (SEBI/NSE add and remove stocks during the month).
      // Runs before the warm-up so new stocks are warmed too. Fails soft: the last good list stays live.
      if (istTime.totalMinutes >= 8 * 60 + 20 && istTime.totalMinutes < 8 * 60 + 35) {
        await runClaimedJob(`fno-universe-refresh:${dateKey}`, runDailyFnoUniverseRefresh, 'fno-universe-refresh', true, 60_000);
      }

      // 08:40–08:58 IST — warm today's daily-candle cache from Fyers before the 09:15 scan, so the
      // open does not run on Yahoo daily bundles (wrong volume → wrong RVOL). Stops at 08:58 so the
      // 09:00 Fyers session check is never blocked; unfinished runs release the claim and resume.
      if (isDailyHistoryWarmupWindowOpen(now)) {
        const minutesLeft = DAILY_HISTORY_WARMUP_END_MIN - istTime.totalMinutes;
        const deadlineMs = Math.max(30_000, Math.min(4 * 60_000, minutesLeft * 60_000));
        await runClaimedJob(
          `daily-history-warmup:${dateKey}`,
          () => MarketService.warmDailyHistoryCache(
            MarketService.getUniverse('NIFTY_FNO').map((s: { symbol: string }) => s.symbol),
            'NSE',
            { deadlineMs }
          ),
          'daily-history-warmup',
          true,
          deadlineMs + 30_000
        );
        // Same window: refresh the Fyers symbol master (lot sizes) so the first option lookup of the session
        // does not download it inline. success=false releases the claim, so a failed refresh retries next tick.
        await runClaimedJob(
          `lot-size-prewarm:${dateKey}`,
          async () => {
            const { OptionSuggestionService } = await import('@/services/option-suggestion.service');
            const symbols = await OptionSuggestionService.prewarmLotSizes();
            return { success: symbols > 0, symbols };
          },
          'lot-size-prewarm',
          true,
          30_000
        );
      }

      // 09:00 AM IST — check Fyers authentication session and notify via Telegram if expired
      if (istTime.hour === 9 && istTime.minute >= 0 && istTime.minute <= 5) {
        await runClaimedJob(
          `fyers-session-check:${dateKey}`,
          () => checkFyersSession(now),
          'fyers-session-check'
        );
      }

      // 09:16 AM IST — gap-failure exit alert for previous-session overnight signals.
      // Must execute BEFORE morning journal-snapshot so adverse gaps are closed immediately
      // and not overwritten by subsequent regular snapshots.
      if (istTime.hour === 9 && istTime.minute >= 16 && istTime.minute <= 20) {
        await runClaimedJob(
          `gap-failure-exit:${dateKey}`,
          () => checkGapFailureExits(),
          'gap-failure-exit'
        );
      }

      const snapshotSlot = resolveJournalSnapshotSlot(now);
      if (snapshotSlot) {
        await runClaimedJob(
          `journal-snapshot:${snapshotSlot}:${dateKey}`,
          () => runJournalSnapshotJob(snapshotSlot),
          `journal-snapshot-${snapshotSlot}`
        );
      }

      // 16:00–16:30 IST — store today's 5-minute bars (Fyers history) for the intraday replay validation
      // (scripts/validation/intraday-replay-server.ts). Read-only against Fyers, ~1 request per symbol.
      if (istTime.hour === 16 && istTime.minute <= 30) {
        await runClaimedJob(
          `intraday-bars:${dateKey}`,
          () => IntradayBarsService.captureToday(),
          'intraday-bars',
          true,
          CAPTURE_TODAY_DEADLINE_MS + 30_000
        );
      }

      // 16:31–16:59 IST — evaluation memo §9 pipeline health check (once per day; Telegram only if a
      // condition fires). Read-only.
      if (istTime.hour === 16 && istTime.minute >= 31) {
        await runClaimedJob(
          `funnel-health:${dateKey}`,
          async () => {
            const { FunnelHealthService } = await import('@/services/journal/funnel-health.service');
            return FunnelHealthService.run(dateKey);
          },
          'funnel-health'
        );
      }

      if (isEarningsPopulateWindowOpen(now)) {
        await runEarningsPopulateJob(dateKey);
      }

      // 19:15–19:45 IST — post-bhavcopy market tools pre-computation window.
      // Runs once daily after Bhavcopy ingestion updates DailyOhlcv records.
      if (isMarketToolsPrecomputeWindowOpen(now)) {
        await runClaimedJob(
          `market-tools-precompute:${dateKey}`,
          () => runMarketToolsPrecomputeJob(),
          'market-tools-precompute',
          true,
          240_000 // observed real duration ~118s; generous margin above that, not the 60s default
        );
      }

      // 19:30–21:30 IST — post-precompute Market Tools WATCH alert window.
      // Runs once daily after precompute completes, dispatching WATCH notifications to Telegram.
      // Evaluates current clock after precompute completes so that if precompute awaited
      // and crossed the 19:30 boundary, WATCH immediately executes against the actual current time.
      const watchNow = new Date();
      if (isMarketToolsWatchWindowOpen(watchNow)) {
        await runMarketToolsWatchJob(dateKey);
      }
    } finally {
      tickInFlight = false;
    }
  };

  _cronInterval = setInterval(() => {
    void tick();
  }, 60_000);

  void tick();

  console.log(
    `[MarketCronScheduler] Started (60s poll): cpr-scan (every ${env.CPR_SCAN_INTERVAL_MINUTES || 5}m), ` +
    'btst-alert 15:10–15:25, cpr-journal 15:20–15:24, btst-journal 15:25–15:30, ' +
    'snapshots 09:16/09:30/09:45 IST, earnings-populate 14:15–14:25 IST, ' +
    'market-tools-precompute 19:15–19:45 IST, market-tools-watch 19:30–21:30 IST'
  );
}

let _cronInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Stop the in-process cron scheduler and reset state.
 * Primarily for use in test suite teardown to prevent interval leaks.
 */
export function stopMarketCronScheduler(): void {
  if (_cronInterval !== null) {
    clearInterval(_cronInterval);
    _cronInterval = null;
  }
  started = false;
  lastEarningsFailureAlertDate = null;
}

/**
 * Reset last earnings failure alert date state.
 * For use in unit tests.
 */
export function resetEarningsFailureAlertDate(): void {
  lastEarningsFailureAlertDate = null;
}

export function getLastEarningsFailureAlertDate(): string | null {
  return lastEarningsFailureAlertDate;
}
