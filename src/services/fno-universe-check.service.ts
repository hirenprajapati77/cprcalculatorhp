import { MarketService } from './market.service';
import { CacheService } from './cache.service';
import { prisma } from '@/lib/db';
import { fromFyersUnderlyingSymbol } from './fyers-quotes-batch';

const FNO_CACHE_KEY = 'fno_universe:authoritative_symbols';
/** Redis copy lives longer than the daily refresh so a missed day never empties it. */
const FNO_CACHE_TTL_SEC = 35 * 24 * 3600;
/** Sanity bounds for a parsed NSE list (NSE has ~200-230 F&O stocks); outside them the file is treated as broken. */
export const FNO_LIST_MIN = 150;
export const FNO_LIST_MAX = 400;
const SYMBOL_RE = /^[A-Z0-9&-]+$/;
/**
 * A refresh may not remove more than this share of the previously applied list in one go.
 * NSE adds/removes a handful of stocks at a time; a bigger drop means a truncated or wrong file.
 */
export const FNO_MAX_REMOVED_SHARE = 0.1;


export interface FnoUniverseDiff {
  checkedAt: string;
  nseListCount: number;
  localListCount: number;
  newlyEligible: string[];
  newlyIneligible: string[];
  symbolsOnlyInNse: string[];
  hasDrift: boolean;
  appliedToRuntime: boolean;
  /** Change vs the previously applied authoritative list (empty on first run). */
  addedSinceLast: string[];
  removedSinceLast: string[];
}

/** Validates a parsed NSE F&O list. Returns an error string when it must not be applied. */
export function validateFnoList(symbols: Set<string>, minSize: number = FNO_LIST_MIN): string | null {
  if (symbols.size < minSize || symbols.size > FNO_LIST_MAX) {
    return `NSE F&O list has ${symbols.size} symbols (expected ${minSize}-${FNO_LIST_MAX}); not applied`;
  }
  const bad = [...symbols].filter((x) => !SYMBOL_RE.test(x));
  if (bad.length > 0) return `NSE F&O list has malformed symbols (${bad.slice(0, 5).join(', ')}); not applied`;
  return null;
}

/**
 * Rejects a list that removes too many stocks at once. Returns an error string, or null when the
 * change is within FNO_MAX_REMOVED_SHARE (or there is no previous list to compare with).
 */
export function checkFnoRemovalShare(prev: Set<string> | null, removed: string[]): string | null {
  if (!prev || prev.size === 0) return null;
  const share = removed.length / prev.size;
  if (share <= FNO_MAX_REMOVED_SHARE) return null;
  return (
    `NSE F&O list would remove ${removed.length} of ${prev.size} stocks (${(share * 100).toFixed(0)}%, ` +
    `limit ${(FNO_MAX_REMOVED_SHARE * 100).toFixed(0)}%); not applied, previous list kept`
  );
}

/** Difference between the previously applied list and a new one (sorted). */
export function diffFnoLists(prev: Set<string> | null, next: Set<string>): { added: string[]; removed: string[] } {
  if (!prev || prev.size === 0) return { added: [], removed: [] };
  return {
    added: [...next].filter((x) => !prev.has(x)).sort(),
    removed: [...prev].filter((x) => !next.has(x)).sort(),
  };
}

/** Reads the durable copy of the authoritative list from Postgres (null when never saved). */
export async function loadFnoListFromDb(): Promise<string[] | null> {
  try {
    const row = await prisma.appSettings.findUnique({ where: { id: 'global' }, select: { fnoSymbols: true } });
    const list = (row?.fnoSymbols ?? '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
    return list.length > 0 ? list : null;
  } catch {
    return null;
  }
}

export class FnoUniverseCheckService {
  /** `minListSize` exists for unit tests with tiny CSV fixtures; production always uses FNO_LIST_MIN. */
  static async checkDrift(options: { minListSize?: number } = {}): Promise<{
    ok: boolean;
    data?: FnoUniverseDiff;
    error?: string;
    /** True when the list was refused because it removed more than FNO_MAX_REMOVED_SHARE. */
    rejectedLargeRemoval?: boolean;
    removedSinceLast?: string[];
  }> {
    try {
      const res = await fetch('https://nsearchives.nseindia.com/content/fo/fo_mktlots.csv', {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        signal: AbortSignal.timeout(10_000)
      });

      if (!res.ok) {
        return { ok: false, error: `NSE fetch failed with status ${res.status}` };
      }

      const text = await res.text();
      const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);
      
      let startIndex = 0;
      // Skip until "Derivatives on Individual Securities" if it exists
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes('Derivatives on Individual Securities')) {
          startIndex = i + 1; // Start after the sub-header
          break;
        }
      }
      
      const nseSymbols = new Set<string>();
      const indexDerivatives = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50'];

      for (let i = startIndex; i < lines.length; i++) {
        const line = lines[i];
        const cols = line.split(',');
        if (cols.length > 1) {
          const symbol = cols[1].trim().toUpperCase();
          if (symbol === 'SYMBOL' || symbol === '') continue;
          if (indexDerivatives.includes(symbol)) continue; // Filter out known indices just in case
          // Renamed stocks (ICICILIFE) map to the app's canonical symbol (ICICIPRULI).
          nseSymbols.add(fromFyersUnderlyingSymbol(symbol));
        }
      }

      if (nseSymbols.size === 0) {
        return { ok: false, error: 'Parsed NSE list is empty, CSV format may have changed.' };
      }
      const invalid = validateFnoList(nseSymbols, options.minListSize ?? FNO_LIST_MIN);
      if (invalid) return { ok: false, error: invalid };

      // Previously applied list: runtime set, else the durable DB copy.
      const prevRuntime = MarketService.getDynamicFnoSymbols();
      const prevDb = prevRuntime ? null : await loadFnoListFromDb();
      const previous = prevRuntime ?? (prevDb ? new Set(prevDb.map((x) => fromFyersUnderlyingSymbol(x))) : null);
      const sinceLast = diffFnoLists(previous, nseSymbols);
      const tooManyRemoved = checkFnoRemovalShare(previous, sinceLast.removed);
      if (tooManyRemoved) {
        return { ok: false, error: tooManyRemoved, rejectedLargeRemoval: true, removedSinceLast: sinceLast.removed };
      }

      const rawUniverse = MarketService.getStaticRawUniverse
        ? MarketService.getStaticRawUniverse()
        : MarketService.getRawUniverse();
      const nseListArray = Array.from(nseSymbols);
      
      const newlyEligible: string[] = [];
      const symbolsOnlyInNse: string[] = [];
      const newlyIneligible: string[] = [];

      // Check for newly eligible or completely new symbols
      for (const nseSym of nseListArray) {
        const localStock = rawUniverse.find(s => s.symbol.trim() === nseSym);
        if (!localStock) {
          symbolsOnlyInNse.push(nseSym.padEnd(12, ' '));
        } else if (!localStock.isFnO) {
          newlyEligible.push(nseSym.padEnd(12, ' '));
        }
      }

      // Check for newly ineligible symbols
      for (const localStock of rawUniverse) {
        const cleanSym = localStock.symbol.trim();
        if (localStock.isFnO && !nseSymbols.has(cleanSym)) {
          newlyIneligible.push(localStock.symbol);
        }
      }

      const hasDrift = newlyEligible.length > 0 || newlyIneligible.length > 0 || symbolsOnlyInNse.length > 0;

      // Update runtime F&O eligibility in MarketService derived from authoritative NSE list
      MarketService.setDynamicFnoSymbols(nseSymbols);

      // Persist: Redis (fast boot) + Postgres (durable; survives Redis expiry/flush).
      try {
        await CacheService.set(FNO_CACHE_KEY, nseListArray, FNO_CACHE_TTL_SEC);
      } catch {
        // non-fatal
      }
      try {
        const fnoSymbols = [...nseListArray].sort().join(',');
        await prisma.appSettings.upsert({
          where: { id: 'global' },
          update: { fnoSymbols, fnoSymbolsUpdatedAt: new Date() },
          create: { id: 'global', fnoSymbols, fnoSymbolsUpdatedAt: new Date() },
        });
      } catch (dbErr) {
        console.warn('[FnoUniverse] Failed to persist F&O list to Postgres:', dbErr instanceof Error ? dbErr.message : dbErr);
      }

      const diff: FnoUniverseDiff = {
        checkedAt: new Date().toISOString(),
        nseListCount: nseSymbols.size,
        localListCount: rawUniverse.filter(s => s.isFnO).length,
        newlyEligible,
        newlyIneligible,
        symbolsOnlyInNse,
        hasDrift,
        appliedToRuntime: true,
        addedSinceLast: sinceLast.added,
        removedSinceLast: sinceLast.removed,
      };

      return { ok: true, data: diff };
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : 'Unknown error occurred during fetch' };
    }
  }
}

/**
 * Daily scheduler entry (08:20-08:34 IST, trading days): refresh the F&O list from NSE and send an ops Telegram
 * note when stocks were added or removed since the last applied list. Fails soft: the last good list stays live.
 */
export async function runDailyFnoUniverseRefresh(): Promise<{
  success: boolean;
  count?: number;
  added?: number;
  removed?: number;
  message?: string;
}> {
  const result = await FnoUniverseCheckService.checkDrift();
  if (!result.ok || !result.data) {
    console.warn(`[FnoUniverse] Daily refresh failed: ${result.error}`);
    if (result.rejectedLargeRemoval) {
      try {
        const { TelegramService, escapeTelegramHtml } = await import('@/services/alert/telegram.service');
        const sample = (result.removedSinceLast ?? []).slice(0, 30).join(', ');
        await TelegramService.sendMessage(
          `⚠️ <b>F&amp;O LIST UPDATE REFUSED</b> (NSE)\n\n` +
            `${escapeTelegramHtml(result.error ?? '')}\n` +
            (sample ? `• Would remove: <code>${escapeTelegramHtml(sample)}</code>\n` : '') +
            `\n<i>Scanner keeps yesterday's list. Check NSE's fo_mktlots.csv; if the change is real, it needs a manual update.</i>`
        );
      } catch (tgErr) {
        console.warn('[FnoUniverse] Failed to send refusal Telegram:', tgErr instanceof Error ? tgErr.message : tgErr);
      }
    }
    return { success: false, message: result.error ?? 'unknown error' };
  }
  const { addedSinceLast: added, removedSinceLast: removed, nseListCount } = result.data;
  console.log(`[FnoUniverse] Daily refresh: ${nseListCount} F&O stocks; +${added.length} / -${removed.length} since last list`);
  if (added.length > 0 || removed.length > 0) {
    try {
      const { TelegramService, escapeTelegramHtml } = await import('@/services/alert/telegram.service');
      const msg =
        `📋 <b>F&amp;O STOCK LIST UPDATED</b> (NSE)\n\n` +
        `• Total: <code>${nseListCount}</code>\n` +
        (added.length ? `• Added (${added.length}): <code>${escapeTelegramHtml(added.join(', '))}</code>\n` : '') +
        (removed.length ? `• Removed (${removed.length}): <code>${escapeTelegramHtml(removed.join(', '))}</code>\n` : '') +
        `\n<i>Scanner, BTST and alerts now use the new list. New stocks without intraday history get bars from tonight's capture.</i>`;
      await TelegramService.sendMessage(msg);
    } catch (tgErr) {
      console.warn('[FnoUniverse] Failed to send list-change Telegram:', tgErr instanceof Error ? tgErr.message : tgErr);
    }
  }
  return { success: true, count: nseListCount, added: added.length, removed: removed.length };
}
