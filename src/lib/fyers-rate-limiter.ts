/**
 * Process-wide Fyers REST rate limiter (per-second spacing + per-minute sliding window + per-day budget).
 *
 * Fyers Standard plan enforces 5 requests/second, 50 requests/minute AND 5,000 requests/day
 * (https://fyers.in/api-docs/v3/getting-started/plans-and-limits/). Exceeding a limit returns 429;
 * exceeding the per-minute limit more than 3 times in a day blocks the account for the rest of the day.
 * Defaults: `FYERS_MAX_RPS=3` (clamped 1..5), `FYERS_MAX_RPM=40` (clamped 10..50),
 * `FYERS_MAX_RPD=4600` (clamped 100..500000; raise only on a paid plan).
 *
 * Priority:
 * - `'essential'` (default): quotes, daily history, intraday-bars capture. Always waits for a slot.
 * - `'optional'`: 15m VWAP/candle enrichment. If the rolling 60s window already holds
 *   `>= (FYERS_MAX_RPM - 10)` calls, returns `false` immediately so the caller skips the call
 *   and preserves budget for essential requests.
 *
 * Daily budget (IST calendar day): optional calls stop at 80% of `FYERS_MAX_RPD`, essential at 92%, and
 * `'reserved'` calls (overnight BTST/STBT discovery, NIFTY regime) may use the last 8% so a busy day never
 * starves the 15:10 picks. `'reserved'` is paced exactly like `'essential'` per second / minute.
 * A refused call returns `false`; callers treat it like a Fyers failure (Yahoo fallback / skip). The count is
 * mirrored to Redis (best effort) so a PM2 restart mid-day does not reset it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { cache, isRedisAvailable } from '@/lib/redis';
import { getISTDateString } from '@/lib/market-hours';

const DEFAULT_FYERS_MAX_RPS = 3; // 2026-12-29: 4 -> 3 after Fyers 429s at 4 rps (Fyers counts every API)
const MIN_FYERS_MAX_RPS = 1;
const MAX_FYERS_MAX_RPS = 5;

const DEFAULT_FYERS_MAX_RPM = 40; // 2026-12-29: 45 -> 40
const MIN_FYERS_MAX_RPM = 10;
const MAX_FYERS_MAX_RPM = 50;
const OPTIONAL_RESERVE_HEADROOM = 10;
const MINUTE_WINDOW_MS = 60_000;

const DEFAULT_FYERS_MAX_RPD = 4_600;
const MIN_FYERS_MAX_RPD = 100;
const MAX_FYERS_MAX_RPD = 500_000;
/** Optional (15m enrichment) calls stop at this share of the daily budget. */
const OPTIONAL_DAILY_SHARE = 0.8;
/** Essential calls stop here; the last share is kept for 'reserved' calls (15:10 BTST/STBT discovery, NIFTY regime). */
const ESSENTIAL_DAILY_SHARE = 0.92;
/** One Telegram heads-up per IST day when granted calls reach this share of the daily budget. */
export const BUDGET_WARN_SHARE = 0.7;

/** Thrown by callers that cannot proceed without a Fyers slot (the daily budget is used up). */
export class FyersBudgetExhaustedError extends Error {
  constructor(message = 'Fyers daily request budget exhausted') {
    super(message);
    this.name = 'FyersBudgetExhaustedError';
  }
}

/**
 * Thrown by requireFyersRateSlot when the slot would start after the caller's deadline (its job is about to
 * time out). Subclass of FyersBudgetExhaustedError so existing fallbacks (Yahoo / null / skip) handle it.
 */
export class FyersWaitDeadlineError extends FyersBudgetExhaustedError {
  constructor(message = 'Fyers slot would start after the job deadline') {
    super(message);
    this.name = 'FyersWaitDeadlineError';
  }
}

export type FyersRatePriority = 'essential' | 'optional' | 'reserved';

/**
 * Job deadline shared by every Fyers call made inside runWithFyersDeadline (async context). The scheduler sets
 * it from each job's timeout, so a call queued behind repeated 429 pauses is refused instead of waiting, and
 * later reaching Fyers, after its job has already been abandoned by withTimeout (review 2027-01-01).
 */
const deadlineStore = new AsyncLocalStorage<number>();

/** Runs fn with a Fyers slot deadline (epoch ms). Nested calls keep the earlier deadline. */
export function runWithFyersDeadline<T>(deadlineAtMs: number, fn: () => Promise<T>): Promise<T> {
  const outer = deadlineStore.getStore();
  const effective = outer !== undefined ? Math.min(outer, deadlineAtMs) : deadlineAtMs;
  return deadlineStore.run(effective, fn);
}

/** The deadline that applies to a Fyers call made now, or undefined when none is set. */
export function currentFyersDeadline(): number | undefined {
  return deadlineStore.getStore();
}

export interface AcquireFyersRateSlotOptions {
  priority?: FyersRatePriority;
  /** Refuse (return false) instead of waiting longer than this from now. */
  maxWaitMs?: number;
  /** Refuse when the slot would start after this epoch ms. Defaults to the runWithFyersDeadline deadline. */
  deadlineAtMs?: number;
}

/** Why acquire returned what it did. */
export type FyersSlotOutcome = 'granted' | 'budget' | 'paused' | 'window' | 'deadline';

export function getFyersMaxRps(): number {
  const raw = process.env.FYERS_MAX_RPS;
  if (!raw || !raw.trim()) return DEFAULT_FYERS_MAX_RPS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_FYERS_MAX_RPS;
  return Math.max(MIN_FYERS_MAX_RPS, Math.min(MAX_FYERS_MAX_RPS, Math.floor(parsed)));
}

export function getFyersMaxRpm(): number {
  const raw = process.env.FYERS_MAX_RPM;
  if (!raw || !raw.trim()) return DEFAULT_FYERS_MAX_RPM;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_FYERS_MAX_RPM;
  return Math.max(MIN_FYERS_MAX_RPM, Math.min(MAX_FYERS_MAX_RPM, Math.floor(parsed)));
}

export function getFyersMaxRpd(): number {
  const raw = process.env.FYERS_MAX_RPD;
  if (!raw || !raw.trim()) return DEFAULT_FYERS_MAX_RPD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_FYERS_MAX_RPD;
  return Math.max(MIN_FYERS_MAX_RPD, Math.min(MAX_FYERS_MAX_RPD, Math.floor(parsed)));
}

let nextSlotMs = 0;
let recentCallTimestamps: number[] = [];

let dayKey = '';
let dayCount = 0;
let dayRefused = 0;

/**
 * 429 guard (2026-12-29). Fyers blocks API access for the rest of the day after more than three per-minute
 * breaches, and every Fyers API counts. So any rate-limit response pauses ALL paced Fyers calls for 60 s, and
 * from the second hit of the day the pacing is halved for the rest of the day (plus one Telegram warning).
 */
const RATE_LIMIT_PAUSE_MS = 60_000;
let rateLimitPauseMs = RATE_LIMIT_PAUSE_MS;
const RATE_LIMIT_DEDUPE_MS = 5_000; // one response seen by two layers (HTTP status + body) counts once
const CONSERVATIVE_AFTER_HITS = 2;
let pauseUntilMs = 0;
let lastHitMs = 0;
let day429 = 0;
let conservativeDay = '';
let warnedDay = '';
let budgetWarnedDay = '';
/** Calls refused today because their slot would start after the job deadline. */
let deadlineRefused = 0;
const budgetWarnRedisKey = (day: string) => `fyers:budget-warn:${day}`;
const daily429RedisKey = (day: string) => `fyers:429:${day}`;
let hydratedDay = '';
let persistDaily = process.env.NODE_ENV !== 'test';
const dailyRedisKey = (day: string) => `fyers:data-calls:${day}`;

function rollDay(now: number): void {
  const d = getISTDateString(new Date(now));
  if (d !== dayKey) {
    dayKey = d;
    dayCount = 0;
    dayRefused = 0;
    day429 = 0;
    deadlineRefused = 0;
  }
  maybeHydrateFromRedis(d, now);
}

let hydrateInFlight = false;
let lastHydrateAttemptMs = 0;
const HYDRATE_RETRY_MS = 5_000;

/**
 * Adopts a higher count recorded in Redis (e.g. before a PM2 restart). Marked done only after a real Redis
 * read; while Redis is not ready yet (lazy connect at boot) it is retried every few seconds instead of being
 * skipped for the rest of the day. Never blocks a call.
 */
function maybeHydrateFromRedis(d: string, now: number): void {
  if (!persistDaily || hydratedDay === d || hydrateInFlight) return;
  if (now - lastHydrateAttemptMs < HYDRATE_RETRY_MS) return;
  lastHydrateAttemptMs = now;
  if (!isRedisAvailable()) return;
  hydrateInFlight = true;
  void Promise.all([cache.get(dailyRedisKey(d)), cache.get(daily429RedisKey(d))])
    .then(([v, h]) => {
      const n = v === null || v === undefined ? NaN : Number(v);
      if (dayKey === d && Number.isFinite(n) && n > dayCount) dayCount = n;
      const hits = h === null || h === undefined ? NaN : Number(h);
      if (dayKey === d && Number.isFinite(hits) && hits > day429) {
        day429 = hits;
        if (day429 >= CONSERVATIVE_AFTER_HITS) conservativeDay = d;
      }
      hydratedDay = d;
    })
    .catch(() => undefined)
    .finally(() => {
      hydrateInFlight = false;
    });
}

/** Calls granted / refused today (IST) and the daily budget — for logs and health. */
export function getFyersDailyUsage(): {
  day: string;
  used: number;
  refused: number;
  budget: number;
  rateLimitHits: number;
  conservative: boolean;
  /** Calls refused because their slot would start after the job deadline. */
  deadlineRefused: number;
} {
  rollDay(Date.now());
  return {
    day: dayKey,
    used: dayCount,
    refused: dayRefused,
    budget: getFyersMaxRpd(),
    rateLimitHits: day429,
    deadlineRefused,
    conservative: conservativeDay === dayKey,
  };
}

function pruneWindow(now: number): void {
  const cutoff = now - MINUTE_WINDOW_MS;
  while (recentCallTimestamps.length > 0 && recentCallTimestamps[0] <= cutoff) {
    recentCallTimestamps.shift();
  }
}

/**
 * Reserves a rate-limit slot for a Fyers REST call.
 * Returns `true` if a slot was granted, or `false` if an `'optional'` call was skipped
 * because the rolling 60s budget is reserved for essential calls.
 */
export async function acquireFyersRateSlot(
  options: AcquireFyersRateSlotOptions = {}
): Promise<boolean> {
  return (await acquireFyersRateSlotDetailed(options)) === 'granted';
}

/** acquireFyersRateSlot with the reason for a refusal. Every refusal leaves counters and the window untouched. */
export async function acquireFyersRateSlotDetailed(
  options: AcquireFyersRateSlotOptions = {}
): Promise<FyersSlotOutcome> {
  const priority: FyersRatePriority = options.priority ?? 'essential';
  // Fix the deadline once, so a retry after a pause cannot extend it.
  const candidates = [
    options.deadlineAtMs,
    options.maxWaitMs !== undefined ? Date.now() + Math.max(0, options.maxWaitMs) : undefined,
    currentFyersDeadline(),
  ].filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const deadlineAtMs = candidates.length ? Math.min(...candidates) : undefined;
  // Daily budget: optional calls stop at 80%, essential at 92%, reserved at 100%.
  rollDay(Date.now());
  const conservative = conservativeDay === dayKey;
  const rps = conservative ? Math.max(1, Math.floor(getFyersMaxRps() / 2)) : getFyersMaxRps();
  const rpm = conservative ? Math.max(MIN_FYERS_MAX_RPM, Math.floor(getFyersMaxRpm() / 2)) : getFyersMaxRpm();
  const minIntervalMs = Math.ceil(1000 / rps);

  // During a 429 pause optional calls are skipped; essential/reserved wait for the pause to end.
  if (priority === 'optional' && Date.now() < pauseUntilMs) {
    return 'paused';
  }
  const rpd = getFyersMaxRpd();
  const dayCap =
    priority === 'optional'
      ? Math.floor(rpd * OPTIONAL_DAILY_SHARE)
      : priority === 'essential'
        ? Math.floor(rpd * ESSENTIAL_DAILY_SHARE)
        : rpd;
  if (dayCount >= dayCap) {
    dayRefused++;
    return 'budget';
  }

  // Fast refusal for optional calls when the minute window is near capacity.
  if (priority === 'optional') {
    const now = Date.now();
    pruneWindow(now);
    const optionalCap = Math.max(1, rpm - OPTIONAL_RESERVE_HEADROOM);
    if (recentCallTimestamps.length >= optionalCap) {
      return 'window';
    }
  }

  let waitMs = 0;
  let scheduledAt = 0;
  {
    const now = Date.now();
    pruneWindow(now);
    let scheduled = Math.max(now, nextSlotMs, pauseUntilMs);
    if (recentCallTimestamps.length >= rpm) {
      const oldestInWindow = recentCallTimestamps[0];
      const rpmReadyAt = oldestInWindow + MINUTE_WINDOW_MS;
      scheduled = Math.max(scheduled, rpmReadyAt);
    }
    if (deadlineAtMs !== undefined && scheduled > deadlineAtMs) {
      // Nothing reserved yet: refusing here leaves the queue and counters exactly as they were.
      deadlineRefused++;
      if (deadlineRefused === 1 || deadlineRefused % 25 === 0) {
        console.warn(
          `[FyersRateLimiter] ${priority} call refused: slot in ${Math.round((scheduled - now) / 1000)}s is past ` +
            `the job deadline (${deadlineRefused} today)`
        );
      }
      return 'deadline';
    }
    nextSlotMs = scheduled + minIntervalMs;
    recentCallTimestamps.push(scheduled);
    scheduledAt = scheduled;
    waitMs = scheduled - now;
  }

  const reservedDay = dayKey;
  dayCount++;

  if (waitMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }

  // A 429 reported while this call was waiting extends the pause. Abandon this reservation and, for
  // essential/reserved, take a fresh paced slot after the pause, so queued calls neither reach Fyers during
  // the cooldown nor all fire at once when it ends.
  if (Date.now() < pauseUntilMs) {
    dayCount = Math.max(0, dayCount - 1);
    const idx = recentCallTimestamps.indexOf(scheduledAt);
    if (idx >= 0) recentCallTimestamps.splice(idx, 1);
    if (priority === 'optional') return 'paused';
    return acquireFyersRateSlotDetailed({
      priority,
      ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
    });
  }
  // A call that waited across midnight IST belongs to the new day: count it there, not on yesterday's key.
  let grantedDay = reservedDay;
  rollDay(Date.now());
  if (dayKey !== reservedDay) {
    grantedDay = dayKey;
    dayCount++;
  }
  // Persist the daily call count only once the slot is actually granted (never for abandoned reservations).
  if (persistDaily) {
    void cache.incr(dailyRedisKey(grantedDay), 2 * 86_400, false).catch(() => undefined);
  }
  maybeWarnBudget(grantedDay);
  return 'granted';
}

/**
 * One Telegram warning per day when granted calls reach BUDGET_WARN_SHARE of FYERS_MAX_RPD, before optional
 * calls (15m bars, extra option chains) start being refused at 80%. A Redis counter keeps it to one message
 * across PM2 restarts. Never blocks or throws.
 */
function maybeWarnBudget(day: string): void {
  if (budgetWarnedDay === day || day !== dayKey) return;
  const rpd = getFyersMaxRpd();
  if (dayCount < Math.floor(rpd * BUDGET_WARN_SHARE)) return;
  budgetWarnedDay = day;
  const used = dayCount;
  console.warn(
    `[FyersRateLimiter] daily budget: ${used}/${rpd} calls used (>= ${Math.round(BUDGET_WARN_SHARE * 100)}%); ` +
      `optional calls stop at ${Math.floor(rpd * OPTIONAL_DAILY_SHARE)}`
  );
  if (!persistDaily) return;
  void cache
    .incr(budgetWarnRedisKey(day), 2 * 86_400, false)
    .then((n) => {
      if (n !== 1) return; // already warned today (before a restart)
      return import('@/services/alert/telegram.service').then(({ TelegramService }) =>
        TelegramService.sendMessage(
          `⚠️ <b>FYERS DAILY BUDGET</b> (${day})\n\n` +
            `${used} of ${rpd} Fyers calls used today. Optional calls (15m bars, extra option chains) stop at ` +
            `${Math.floor(rpd * OPTIONAL_DAILY_SHARE)}; essential calls continue until ` +
            `${Math.floor(rpd * ESSENTIAL_DAILY_SHARE)}. Avoid other Fyers API tools on this account today.`
        )
      );
    })
    .catch(() => undefined);
}

/** Test-only: whether today's budget warning has fired in this process. */
export function __fyersBudgetWarnedForTests(): boolean {
  return budgetWarnedDay !== '' && budgetWarnedDay === dayKey;
}

/**
 * Report a Fyers rate-limit response (HTTP 429, or a body saying "request limit"). Pauses all paced Fyers
 * calls for 60 s; from the second hit of the IST day halves the pacing for the rest of the day and sends one
 * Telegram warning. Hits within 5 s of each other count once. Never throws.
 */
export function reportFyersRateLimitHit(source: string): { hitsToday: number; conservative: boolean } {
  const now = Date.now();
  rollDay(now);
  pauseUntilMs = Math.max(pauseUntilMs, now + rateLimitPauseMs);
  if (now - lastHitMs < RATE_LIMIT_DEDUPE_MS) {
    return { hitsToday: day429, conservative: conservativeDay === dayKey };
  }
  lastHitMs = now;
  day429++;
  if (persistDaily) {
    void cache.incr(daily429RedisKey(dayKey), 2 * 86_400, false).catch(() => undefined);
  }
  if (day429 >= CONSERVATIVE_AFTER_HITS) conservativeDay = dayKey;
  console.warn(
    `[FyersRateLimiter] rate-limit hit #${day429} today (${source}) — all Fyers calls paused 60s` +
      (conservativeDay === dayKey ? '; pacing halved for the rest of the day' : '')
  );
  if (day429 >= CONSERVATIVE_AFTER_HITS && warnedDay !== dayKey && persistDaily) {
    warnedDay = dayKey;
    const day = dayKey;
    const hits = day429;
    void import('@/services/alert/telegram.service')
      .then(({ TelegramService }) =>
        TelegramService.sendMessage(
          `⚠️ <b>FYERS RATE LIMIT</b> (${day})\n\n` +
            `${hits} rate-limit responses today. Fyers blocks API access for the rest of the day after more ` +
            `than 3 per-minute breaches. Pacing is now halved until midnight. Avoid other Fyers API tools on ` +
            `this account today.`
        )
      )
      .catch(() => undefined);
  }
  return { hitsToday: day429, conservative: conservativeDay === dayKey };
}

/** True while a 429 pause is active. */
export function isFyersRateLimitPaused(): boolean {
  return Date.now() < pauseUntilMs;
}

/** Test-only reset of the process-wide slot pointer and rolling minute window. */
export function __resetFyersRateLimiterForTests(): void {
  nextSlotMs = 0;
  recentCallTimestamps = [];
  dayKey = '';
  dayCount = 0;
  dayRefused = 0;
  hydratedDay = '';
  hydrateInFlight = false;
  lastHydrateAttemptMs = 0;
  pauseUntilMs = 0;
  lastHitMs = 0;
  day429 = 0;
  conservativeDay = '';
  warnedDay = '';
  budgetWarnedDay = '';
  deadlineRefused = 0;
  rateLimitPauseMs = RATE_LIMIT_PAUSE_MS;
}

/** Test-only: override the 60s global 429 pause duration so retry tests do not sleep in real time. */
export function __setFyersRateLimitPauseMsForTests(ms: number): void {
  rateLimitPauseMs = ms;
}

/**
 * Like {@link acquireFyersRateSlot} but throws {@link FyersBudgetExhaustedError} instead of returning
 * `false`, for call sites whose existing error handling already falls back (Yahoo / null / skip).
 */
export async function requireFyersRateSlot(options: AcquireFyersRateSlotOptions = {}): Promise<void> {
  const outcome = await acquireFyersRateSlotDetailed(options);
  if (outcome === 'granted') return;
  if (outcome === 'deadline') throw new FyersWaitDeadlineError();
  throw new FyersBudgetExhaustedError();
}

/** Test-only: turn the Redis mirror of the daily count on/off (off by default under NODE_ENV=test). */
export function __setFyersDailyPersistenceForTests(on: boolean): void {
  persistDaily = on;
}
