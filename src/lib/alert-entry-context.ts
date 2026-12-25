/**
 * Where the live price stands versus an alert's planned entry, for honest alert text.
 *
 * CPR breakout alerts plan a pullback entry at TC (long) / BC (short). The alert usually fires after price has
 * already moved away from that level (on the 8-24 Dec server replay, 88 of 115 alerts never came back to entry).
 * The quoted R:R is only true AT the entry; chasing at the current price gives a different, usually much worse,
 * R:R. This module computes that so the alert can say "wait for retest" and flag "watch only" when chasing is poor.
 *
 * Display only: it never changes entry, stop, target or whether an alert is sent.
 */

/** Price within this % of the entry counts as "at entry". */
export const AT_ENTRY_TOLERANCE_PCT = 0.15;
/** Below this R:R at the current price (to target 1), chasing is labelled watch-only. */
export const MIN_CHASE_RR = 1.0;
/** A pending pullback entry is shown as valid for this long after the alert. */
export const RETEST_VALID_MINUTES = 60;
/** ...but never later than this IST minute (15:00): later fills leave too little session. */
export const RETEST_LAST_MINUTE = 900;

export type EntryState = 'AT_ENTRY' | 'WAIT_RETEST' | 'BEYOND_STOP' | 'TARGET_REACHED';

export interface AlertEntryContext {
  state: EntryState;
  /** How far price has moved past the entry in the trade direction, % of entry (negative = not reached yet). */
  distancePct: number;
  /** R:R if entered at the current price, to target 1 / target 2 (null when not meaningful). */
  rrAtCmp: number | null;
  rr2AtCmp: number | null;
  /** True when entering now is not sensible: R:R at CMP < MIN_CHASE_RR, price through the stop, or target hit. */
  watchOnly: boolean;
  /** IST minute until which the pending entry is shown as valid (null when at entry / not applicable). */
  validUntilMinute: number | null;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

export function assessAlertEntry(input: {
  direction: 'LONG' | 'SHORT';
  ltp: number;
  entry: number;
  sl: number;
  target: number;
  target2?: number | null;
  /** Alert time, minutes from IST midnight. */
  nowMinute: number;
}): AlertEntryContext {
  const { direction, ltp, entry, sl, target, target2, nowMinute } = input;
  const sign = direction === 'LONG' ? 1 : -1;
  const distancePct = entry > 0 ? round2(((sign * (ltp - entry)) / entry) * 100) : 0;
  const risk = sign * (ltp - sl);
  const reward1 = sign * (target - ltp);
  const reward2 = target2 !== undefined && target2 !== null ? sign * (target2 - ltp) : null;

  if (!(risk > 0)) {
    return { state: 'BEYOND_STOP', distancePct, rrAtCmp: null, rr2AtCmp: null, watchOnly: true, validUntilMinute: null };
  }
  if (!(reward1 > 0)) {
    return { state: 'TARGET_REACHED', distancePct, rrAtCmp: null, rr2AtCmp: null, watchOnly: true, validUntilMinute: null };
  }
  const rrAtCmp = round2(reward1 / risk);
  const rr2AtCmp = reward2 !== null && reward2 > 0 ? round2(reward2 / risk) : null;

  if (Math.abs(distancePct) <= AT_ENTRY_TOLERANCE_PCT) {
    return { state: 'AT_ENTRY', distancePct, rrAtCmp, rr2AtCmp, watchOnly: rrAtCmp < MIN_CHASE_RR, validUntilMinute: null };
  }
  const validUntilMinute = Math.min(nowMinute + RETEST_VALID_MINUTES, RETEST_LAST_MINUTE);
  return {
    state: 'WAIT_RETEST',
    distancePct,
    rrAtCmp,
    rr2AtCmp,
    watchOnly: rrAtCmp < MIN_CHASE_RR,
    validUntilMinute: validUntilMinute > nowMinute ? validUntilMinute : null,
  };
}

export function formatIstMinute(minute: number): string {
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  const h12 = ((h + 11) % 12) + 1;
  return `${h12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

/** Plain-text lines for the alert (caller escapes HTML). */
export function describeAlertEntry(ctx: AlertEntryContext, entry: number, ltp: number, direction: 'LONG' | 'SHORT'): string[] {
  const lines: string[] = [];
  const rrText = (r: number | null) => (r === null ? '—' : `1:${r.toFixed(1)}`);
  switch (ctx.state) {
    case 'AT_ENTRY':
      lines.push(`✅ Price is at the entry zone (₹${entry.toFixed(2)}).`);
      break;
    case 'WAIT_RETEST': {
      const where = direction === 'LONG' ? (ltp > entry ? 'above' : 'below') : ltp < entry ? 'below' : 'above';
      const until = ctx.validUntilMinute !== null ? `; cancel if not filled by ${formatIstMinute(ctx.validUntilMinute)}` : '';
      lines.push(`⏳ CMP is ${Math.abs(ctx.distancePct).toFixed(1)}% ${where} entry. Limit order at ₹${entry.toFixed(2)} only${until}.`);
      lines.push(`   RR if entered at CMP: ${rrText(ctx.rrAtCmp)} (T1)${ctx.rr2AtCmp !== null ? ` / ${rrText(ctx.rr2AtCmp)} (T2)` : ''}`);
      break;
    }
    case 'BEYOND_STOP':
      lines.push('⛔ Price is already through the stop loss. Do not enter.');
      break;
    case 'TARGET_REACHED':
      lines.push('⛔ Price has already reached target 1. Do not chase.');
      break;
  }
  if (ctx.watchOnly && (ctx.state === 'WAIT_RETEST' || ctx.state === 'AT_ENTRY')) {
    lines.push(`👀 WATCH ONLY at CMP — risk is larger than reward (RR below 1:${MIN_CHASE_RR.toFixed(1)}). Do not chase.`);
  }
  return lines;
}
