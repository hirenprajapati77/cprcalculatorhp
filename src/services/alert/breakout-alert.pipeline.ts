import { env } from '@/config/env';
import { BreakoutWatcherService, type BreakoutScanResult, breakoutAlertClaimKey } from '@/services/alert/breakout-watcher.service';
import { TelegramService } from '@/services/alert/telegram.service';
import { MarketSessionResolver } from '@/config/market-profile';
import { getISTDateString, shouldFreezeBreakouts, getCompletedHistory, getISTTime, type OpeningRange } from '@/lib/market-hours';
import { getAtrPct } from '@/lib/atr';
import { MarketService } from '@/services/market.service';
import type { OptionSuggestion } from '@/services/option-suggestion.service';
import type { SetupType } from '@/services/scanner.service';
import { filterBreakoutsForPriceActionability } from '@/services/alert/breakout-price-gate';
import { filterBreakoutsForVixRegime } from '@/services/alert/breakout-vix-gate';
import { filterBreakoutsForPcrAlignment } from '@/services/alert/breakout-pcr-gate';
import { IndexDiscoverService } from '@/services/overnight/index-discover.service';
import {
  persistBreakoutAlertSuppressions,
  clearBreakoutAlertSuppressions,
} from '@/services/alert/breakout-suppression.persist';

/**
 * Cap concurrent option-chain lookups for confirmed breakout alerts.
 * Typical new-alert set is 0–3 (debounce + cooldown). Batch of 2 matches the
 * Fyers-cooldown scan batch and avoids the unbounded Promise.all that previously
 * lived inside sendBreakoutAlert.
 */
export const BREAKOUT_OPTION_ENRICH_BATCH_SIZE = 2;

/**
 * OptionChainService chain fetches have no AbortSignal timeout (only the lot-size
 * CSV download uses 5s). Race each suggestOption so a hung Fyers call cannot delay
 * Telegram indefinitely.
 */
export const BREAKOUT_OPTION_SUGGESTION_TIMEOUT_MS = 2_500;

/** Minimal scan row shape needed to evaluate breakout Telegram alerts. */
export type ScanResultForBreakoutAlert = {
  symbol: string;
  signals?: string[] | null;
  ltp: number;
  entry?: number | null;
  tc?: number | null;
  sl?: number | null;
  bc?: number | null;
  target?: number | null;
  r1?: number | null;
  rr?: string | null;
  target2?: number | null;
  rr2?: string | null;
  score?: number | null;
  sector?: string | null;
  eventRiskScore?: number | null;
  degenerateData?: boolean | null;
  high?: number | null;
  low?: number | null;
  open?: number | null;
  previousClose?: number | null;
  classification?: string | null;
  history?: Array<{ date: string; high: number; low: number; close: number }> | null;
  openingRange?: OpeningRange | null;
  setupType?: SetupType | null;
  orHigh?: number | null;
  orLow?: number | null;
  orEntry?: number | null;
};

export function mapScanResultsForBreakoutAlert(
  results: ScanResultForBreakoutAlert[]
): BreakoutScanResult[] {
  return results.map((r) => {
    const signals = r.signals || [];
    const isBreakdown = signals.includes('BREAKDOWN') && !signals.includes('BREAKOUT');
    // Direction-aware level fallbacks when entry/sl/target missing from scan row.
    const entry = r.entry ?? (isBreakdown ? (r.bc ?? r.ltp) : (r.tc ?? r.ltp));
    const sl = r.sl ?? (isBreakdown ? (r.tc ?? r.ltp * 1.01) : (r.bc ?? r.ltp * 0.99));
    const target = r.target ?? (isBreakdown ? (r.ltp * 0.98) : (r.r1 ?? r.ltp * 1.02));
    const atrPct =
      r.history && r.history.length > 0
        ? getAtrPct(getCompletedHistory(r.history), r.ltp) * 100
        : undefined;

    const isOrb = r.setupType === 'ORB_BREAKOUT' || signals.includes('ORB_LONG') || signals.includes('ORB_SHORT');
    const orHigh = r.orHigh ?? (r.openingRange && r.openingRange.orHigh > 0 ? r.openingRange.orHigh : undefined);
    const orLow = r.orLow ?? (r.openingRange && r.openingRange.orLow > 0 ? r.openingRange.orLow : undefined);
    const orEntry = r.orEntry ?? (isOrb ? (isBreakdown ? orLow : orHigh) : undefined);
    const setupType = r.setupType ?? (isOrb ? 'ORB_BREAKOUT' : 'CPR_PULLBACK');

    return {
      symbol: r.symbol,
      signals,
      ltp: r.ltp,
      entry,
      sl,
      target,
      rr: r.rr ?? '1:1.5',
      target2: r.target2 ?? null,
      rr2: r.rr2 ?? null,
      score: r.score ?? 0,
      sector: r.sector ?? 'Other',
      classification: r.classification ?? 'NORMAL',
      eventRiskScore: r.eventRiskScore ?? 0,
      ...(r.high != null ? { high: r.high } : {}),
      ...(r.low != null ? { low: r.low } : {}),
      ...(r.open != null ? { open: r.open } : {}),
      ...(r.previousClose != null ? { previousClose: r.previousClose } : {}),
      ...(atrPct != null && Number.isFinite(atrPct) && atrPct > 0 ? { atrPct } : {}),
      ...(orHigh != null && Number.isFinite(orHigh) && orHigh > 0 ? { orHigh } : {}),
      ...(orLow != null && Number.isFinite(orLow) && orLow > 0 ? { orLow } : {}),
      ...(orEntry != null && Number.isFinite(orEntry) && orEntry > 0 ? { orEntry } : {}),
      ...(setupType != null ? { setupType } : {}),
    };
  });
}

function buildFnOLookup(): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const s of MarketService.getRawUniverse()) {
    map.set(s.symbol.trim().toUpperCase(), s.isFnO === true);
  }
  return map;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

/**
 * Attach optionSuggestion onto confirmed new-breakout rows only.
 * Batched (not unbounded Promise.all); per-stock failures are swallowed so Telegram still sends.
 */
export async function enrichBreakoutsWithOptionSuggestions(
  breakouts: BreakoutScanResult[],
  opts?: {
    batchSize?: number;
    timeoutMs?: number;
    suggestOption?: (
      symbol: string,
      ltp: number,
      bias: 'BULLISH' | 'BEARISH',
      entry: number,
      sl: number,
      target: number,
      signalDate?: string
    ) => Promise<OptionSuggestion>;
  }
): Promise<BreakoutScanResult[]> {
  if (breakouts.length === 0) return breakouts;

  const batchSize = opts?.batchSize ?? BREAKOUT_OPTION_ENRICH_BATCH_SIZE;
  const timeoutMs = opts?.timeoutMs ?? BREAKOUT_OPTION_SUGGESTION_TIMEOUT_MS;
  const signalDate = getISTDateString();

  let suggest =
    opts?.suggestOption;
  if (!suggest) {
    const { OptionSuggestionService } = await import('@/services/option-suggestion.service');
    suggest = OptionSuggestionService.suggestOption.bind(OptionSuggestionService);
  }

  const out: BreakoutScanResult[] = [];
  for (let i = 0; i < breakouts.length; i += batchSize) {
    const batch = breakouts.slice(i, i + batchSize);
    const enrichedBatch = await Promise.all(
      batch.map(async (b) => {
        const isBreakdown =
          b.alertKind === 'BREAKDOWN' || b.signals?.includes('BREAKDOWN');
        const bias: 'BULLISH' | 'BEARISH' = isBreakdown ? 'BEARISH' : 'BULLISH';
        try {
          const suggestion = await withTimeout(
            suggest!(b.symbol, b.ltp, bias, b.entry, b.sl, b.target, signalDate),
            timeoutMs,
            `optionSuggestion(${b.symbol})`
          );
          if (suggestion && !suggestion.error && suggestion.formattedName) {
            return { ...b, optionSuggestion: suggestion };
          }
        } catch (err) {
          console.warn(
            `[BreakoutWatcher] Option suggestion skipped for ${b.symbol}:`,
            err instanceof Error ? err.message : err
          );
        }
        return { ...b };
      })
    );
    out.push(...enrichedBatch);
  }
  return out;
}

/**
 * First IST date (inclusive) of NSE's revised closing framework: continuous trading in F&O stocks runs to 15:30 and the
 * 10-minute closing auction session is 15:30–15:40 (announced Nov 2026; sources in docs/decisions/fno-breakout-freeze-1515-2026-11-30.md).
 */
export const CAS_1530_REGIME_START = '2026-12-07';

/** Minute-of-day (IST) at which continuous trading ends for F&O stocks on `dateString` (YYYY-MM-DD). */
export function fnoContinuousEndMinute(dateString: string): number {
  // Aug 3 – Dec 4, 2026: continuous trading ends 15:15, closing auction 15:15–15:35.
  // From Dec 7, 2026: continuous trading ends 15:30, closing auction 15:30–15:40.
  return dateString >= CAS_1530_REGIME_START ? 15 * 60 + 30 : 15 * 60 + 15;
}

/**
 * True when F&O continuous trading has ended (or the day is not a trading day), so a continuous-trading breakout
 * alert would be unexecutable. The end minute follows the NSE regime in force on that date.
 */
export function isFnoContinuousCutoff(date: Date = new Date()): boolean {
  const { totalMinutes, isTradingDay, dateString } = getISTTime(date);
  if (!isTradingDay) return true;
  return totalMinutes >= fnoContinuousEndMinute(dateString);
}

/**
 * Cron-only breakout → Telegram pipeline. Fire-and-forget; never blocks the scan response.
 * Must not be called from UI-triggered `/api/scanner/refresh`.
 *
 * Under CLOSING_AUCTION, continuous breakout alerts are frozen after cashContinuousEnd
 * for symbols where MarketSessionResolver.supportsClosingAuction is true.
 */
export function notifyBreakoutsFromScan(
  results: ScanResultForBreakoutAlert[],
  label = 'cron',
  evalDate: Date = new Date()
): void {
  const fnOBySymbol = buildFnOLookup();
  const fnoCutoffActive = isFnoContinuousCutoff(evalDate);
  const fnoEndMin = fnoContinuousEndMinute(getISTTime(evalDate).dateString);
  const fnoEndLabel = `${String(Math.floor(fnoEndMin / 60)).padStart(2, '0')}:${String(fnoEndMin % 60).padStart(2, '0')}`;
  let fnoCutoffCount = 0;

  const eligible = results.filter((r) => {
    if (r.degenerateData) return false;
    if (r.signals?.includes('DEGENERATE_DATA')) return false;
    const isFnO = fnOBySymbol.get(r.symbol.trim().toUpperCase()) === true;

    // F&O continuous trading ends at 15:15 IST (to Dec 4, 2026) or 15:30 IST (from Dec 7, 2026): suppress breakout
    // alerts for F&O symbols once it has ended (closing auction window).
    if (isFnO && fnoCutoffActive) {
      fnoCutoffCount++;
      return false;
    }

    const ctx = MarketSessionResolver.resolve(r.symbol, { isFnO });
    return !shouldFreezeBreakouts(evalDate, ctx);
  });

  if (fnoCutoffCount > 0) {
    console.log(
      `[BreakoutWatcher] ${label}: skipped ${fnoCutoffCount} F&O row(s) — continuous trading ended at ${fnoEndLabel} IST (closing auction window)`
    );
  }

  if (eligible.length === 0) {
    if (results.length > 0) {
      console.log(
        `[BreakoutWatcher] ${label}: skipped ${results.length} row(s) — CAS continuous freeze`
      );
    }
    return;
  }

  let claimedKeys: string[] = [];
  const mapped = mapScanResultsForBreakoutAlert(eligible);
  BreakoutWatcherService.releaseStaleDeliveredClaims(mapped)
    .catch((err) => {
      console.warn(`[BreakoutWatcher] ${label}: stale-claim cleanup failed:`, err);
    })
    .then(() => BreakoutWatcherService.detectNewBreakouts(mapped, { deferClaim: true }))
    .then(async (newBreakouts) => {
      if (newBreakouts.length === 0) return;

      // Re-evaluate gate suppressions for symbols entering the new-breakout path.
      await clearBreakoutAlertSuppressions(newBreakouts.map((b) => b.symbol));

      // India VIX regime: pause all alerts when elevated; tighten score/chase in mid band.
      // Pre-claim VIX gate: suppressed alerts engage suppression cooldown via recordSuppressionCooldown below.
      const vixState = await IndexDiscoverService.getIndiaVixState(new Date());
      const {
        actionable: vixActionable,
        suppressed: vixSuppressed,
        policy: vixPolicy,
      } = filterBreakoutsForVixRegime(newBreakouts, vixState);

      if (vixSuppressed.length > 0) {
        const vixLabel =
          vixPolicy.vixClose != null ? vixPolicy.vixClose.toFixed(2) : vixPolicy.regimeLabel;
        console.log(
          `[BreakoutVixGate] ${label}: India VIX ${vixLabel} (${vixPolicy.regimeLabel}) — ` +
            `suppressed ${vixSuppressed.length} alert(s): ` +
            vixSuppressed.map((s) => `${s.symbol}:${s.gateReason}`).join(', ')
        );
        await persistBreakoutAlertSuppressions(
          vixSuppressed.map((s) => ({
            symbol: s.symbol,
            reason: s.gateReason,
            detail: s.gateDetail ?? s.gateReason,
          }))
        );
        // D3-2 fix: Touch lastAlerted for pre-claim VIX suppressions to engage cooldown
        await BreakoutWatcherService.recordSuppressionCooldown(vixSuppressed);
      }
      if (vixActionable.length === 0) return;

      const priceGateOpts =
        vixPolicy.entryExtensionPct != null
          ? { entryExtensionPct: vixPolicy.entryExtensionPct }
          : undefined;
      const { actionable, suppressed } = filterBreakoutsForPriceActionability(
        vixActionable,
        priceGateOpts
      );
      if (suppressed.length > 0) {
        console.log(
          `[BreakoutWatcher] ${label}: suppressed ${suppressed.length} stale-price alert(s): ` +
            suppressed.map((s) => `${s.symbol}:${s.gateReason}`).join(', ')
        );
        await persistBreakoutAlertSuppressions(
          suppressed.map((s) => ({
            symbol: s.symbol,
            reason: s.gateReason,
            detail: s.gateDetail ?? s.gateReason,
          }))
        );
        // D3-2 fix: Touch lastAlerted for pre-claim price gate suppressions to engage cooldown
        await BreakoutWatcherService.recordSuppressionCooldown(suppressed);
      }
      if (actionable.length === 0) return;

      const claimed = await BreakoutWatcherService.commitClaims(actionable);
      claimedKeys = claimed.map((b) =>
        breakoutAlertClaimKey(b.symbol, b.alertKind ?? 'BREAKOUT')
      );
      if (claimed.length === 0) return;

      const enriched = await enrichBreakoutsWithOptionSuggestions(claimed);
      const {
        actionable: pcrActionable,
        suppressed: pcrSuppressed,
      } = filterBreakoutsForPcrAlignment(enriched);
      if (pcrSuppressed.length > 0) {
        console.log(
          `[BreakoutPcrGate] ${label}: suppressed ${pcrSuppressed.length} alert(s): ` +
            pcrSuppressed.map((s) => `${s.symbol}:${s.gateDetail}`).join(', ')
        );
        await persistBreakoutAlertSuppressions(
          pcrSuppressed.map((s) => ({
            symbol: s.symbol,
            reason: s.gateReason,
            detail: s.gateDetail,
          }))
        );
        const pcrKeys = pcrSuppressed.map((b) =>
          breakoutAlertClaimKey(b.symbol, b.alertKind ?? 'BREAKOUT')
        );
        // M-4 fix: wrap suppressClaims in its own try/catch.
        // If suppressClaims throws, we must NOT let the outer .catch() handler
        // see the original claimedKeys (still including PCR keys) and call
        // releaseClaims on them — that would reopen the cooldown for PCR-suppressed
        // symbols and could trigger duplicate alerts on the next cron tick.
        // Filter claimedKeys BEFORE the await so the mutation is always applied.
        claimedKeys = claimedKeys.filter((k) => !pcrKeys.includes(k));
        try {
          // H1: preserve lastAlerted so PCR-gate suppression does not reopen the
          // claim/suppress/release loop (same contract as VIX/price gates).
          await BreakoutWatcherService.suppressClaims(pcrKeys);
        } catch (suppressErr) {
          console.warn(
            `[BreakoutWatcher] ${label}: suppressClaims failed for PCR-gated keys — claims remain active:`,
            suppressErr
          );
        }
      }
      if (pcrActionable.length === 0) return;

      // BREAKOUT_ALERTS decides the audience (all gates, claims and cooldowns above already ran).
      const alertMode = env.BREAKOUT_ALERTS;
      if (alertMode === 'off') {
        for (const b of pcrActionable) {
          console.info(
            '[BreakoutAlertWithheld] ' +
              JSON.stringify({ symbol: b.symbol, kind: b.alertKind ?? 'BREAKOUT', ltp: b.ltp, entry: b.entry, sl: b.sl, target: b.target, score: b.score, label })
          );
        }
        // Keep the claims as delivered so the episode/cooldown rules behave exactly as if sent.
        claimedKeys = [];
        return;
      }
      const result =
        alertMode === 'watch'
          ? await TelegramService.sendBreakoutAlert(pcrActionable, undefined, undefined, {
              audience: 'personal',
              watchOnlyLabel: 'WATCH ONLY — no tested edge',
            })
          : await TelegramService.sendBreakoutAlert(pcrActionable);
      if (!result.ok && result.reason === 'missing_personal_chat') {
        // Nowhere private to send: behave like 'off' (no retry loop, no group fallback).
        claimedKeys = [];
        return;
      }
      if (result.ok) {
        await clearBreakoutAlertSuppressions(pcrActionable.map((b) => b.symbol));
      } else {
        console.error(
          `[BreakoutWatcher] ${label} Telegram send failed (${result.reason ?? 'unknown'}) — releasing claims`
        );
        await BreakoutWatcherService.releaseClaims(claimedKeys);
        claimedKeys = [];
      }
    })
    .catch(async (err) => {
      console.error(`[BreakoutWatcher] ${label} alert pipeline failed:`, err);
      if (claimedKeys.length > 0) {
        // L-2 fix: wrap releaseClaims in its own try/catch.
        // If this throws, the exception would be silently swallowed by the
        // outer fire-and-forget promise chain, leaving claims locked for the
        // full LOCK_TTL (10 min) with no log entry to diagnose.
        try {
          await BreakoutWatcherService.releaseClaims(claimedKeys);
        } catch (releaseErr) {
          console.error(
            `[BreakoutWatcher] ${label}: releaseClaims also failed — claims will expire via TTL:`,
            releaseErr
          );
        }
      }
    });
}
