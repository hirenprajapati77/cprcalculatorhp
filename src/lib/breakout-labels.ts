/**
 * Client-safe display labels for Multi-Year Breakout windows (no server imports).
 *
 * 'ATH' stays the API/enum value for compatibility, but it means the highest high since the first
 * session stored in DailyOhlcv (bhavcopy history, at most 2,500 sessions) — not a true all-time
 * high — so it is displayed as "Data High".
 */
export type BreakoutWindowValue = '1Y' | '2Y' | '3Y' | '5Y' | '10Y' | 'ATH';

export function breakoutWindowLabel(w: BreakoutWindowValue | 'ALL' | null | undefined): string {
  if (w === 'ATH') return 'Data High';
  return w ?? '—';
}

export const DATA_HIGH_DESCRIPTION =
  'Highest high since the first stored session (bhavcopy history, max 2,500 sessions) — not a true all-time high.';
