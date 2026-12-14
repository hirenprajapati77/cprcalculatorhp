/**
 * Direction of a scanner row's trade setup.
 *
 * Order: setup geometry first (target/stop on either side of entry), then entry anchored at TC/BC
 * (with a rounding tolerance: entry is stored to 2 dp, TC/BC are not), then exact signal tokens.
 *
 * Regression (2026-12-07): the API compared entry === tc exactly (513.65 vs 513.6499…) and then
 * substring-matched 'BEARISH', which also matches RSI_BEARISH. 31 of 212 rows were labelled SHORT
 * while their own stop was below entry and target above it (e.g. KPITTECH +7%, BULLISH, BREAKOUT).
 */
import { getISTDateString } from '@/lib/market-hours';

let conflictWarnedForDate: { date: string; symbols: Set<string> } | null = null;

export function deriveScannerDirection(row: {
  symbol?: string | null;
  entry?: number | null;
  sl?: number | null;
  target?: number | null;
  tc?: number | null;
  bc?: number | null;
  signals?: string[] | null;
}): 'LONG' | 'SHORT' | undefined {
  const entry = row.entry ?? 0;
  if (!(entry > 0)) return undefined;
  const { sl, target } = row;

  const slSide = sl != null && sl > 0 && sl !== entry ? (sl < entry ? 'LONG' : 'SHORT') : undefined;
  const targetSide = target != null && target > 0 && target !== entry ? (target > entry ? 'LONG' : 'SHORT') : undefined;
  if (slSide && targetSide && slSide === targetSide) return slSide;
  if (slSide && !targetSide) return slSide;
  if (targetSide && !slSide) return targetSide;
  if (slSide && targetSide && slSide !== targetSide) {
    const today = getISTDateString();
    if (!conflictWarnedForDate || conflictWarnedForDate.date !== today) {
      conflictWarnedForDate = { date: today, symbols: new Set() };
    }
    const sym = row.symbol?.trim() || 'UNKNOWN';
    if (!conflictWarnedForDate.symbols.has(sym)) {
      conflictWarnedForDate.symbols.add(sym);
      console.warn(
        `[ScannerDirection] Geometry conflict for ${sym}: entry=${entry}, sl=${sl} (${slSide}), target=${target} (${targetSide})`
      );
    }
  }

  const tc = row.tc ?? 0;
  const bc = row.bc ?? 0;
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 1e-5);
  if (tc > 0 && bc > 0 && !near(tc, bc)) {
    if (near(entry, tc)) return 'LONG';
    if (near(entry, bc)) return 'SHORT';
  }

  // Exact tokens only: 'RSI_BEARISH' / 'EMA_BEAR_ALIGN' are indicators, not the setup direction.
  const sigs = new Set(row.signals ?? []);
  const bear = sigs.has('BEARISH') || sigs.has('BREAKDOWN');
  const bull = sigs.has('BULLISH') || sigs.has('BREAKOUT');
  if (bear && !bull) return 'SHORT';
  if (bull && !bear) return 'LONG';
  return undefined;
}

/**
 * Derive direction from a persisted ScannerResult row, stripping any exchange suffix
 * so per-symbol geometry conflict warnings name the clean symbol rather than UNKNOWN.
 */
export function deriveScannerDirectionForRow(row: {
  symbol: string;
  entry: number | null;
  sl: number | null;
  target: number | null;
  tc: number | null;
  bc: number | null;
  signalSummary?: string | null;
}): 'LONG' | 'SHORT' | undefined {
  return deriveScannerDirection({
    symbol: row.symbol.split(':')[0],
    entry: row.entry,
    sl: row.sl,
    target: row.target,
    tc: row.tc,
    bc: row.bc,
    signals: row.signalSummary ? row.signalSummary.split(',') : [],
  });
}
