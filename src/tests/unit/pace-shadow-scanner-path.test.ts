import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPaceShadowPayload,
  simulateShadowSignals,
  type PaceShadowContext,
} from '@/lib/pace-shadow';
import { parsePaceShadowLines, scoreShadowEvents, summarizeCohorts } from '@/lib/pace-shadow-outcomes';

/**
 * Regressions for the review of 2026-12-04:
 *  - the shadow ran SignalService's first pass only (no hold / reclaim) and compared it with
 *    first-pass live signals, so it missed breakouts pace would add via the scanner's hold path and
 *    counted ones the scanner adds anyway;
 *  - the analyzer merged CPR BREAKOUT with ORB_LONG and scored ORB against CPR TC/BC.
 */

// Reclaim setup: dipped below TC (low 100.5 <= tc 101), now above it, no 15m close above TC.
// First pass cannot confirm; the scanner's reclaim path confirms after RECLAIM_HOLD_MINUTES (5).
const ctx = (over: Partial<PaceShadowContext> = {}): PaceShadowContext => ({
  symbol: 'RECLAIM',
  dateString: '2026-12-04',
  minuteOfDay: 600,
  shadow: {
    paceVolumeRatio: 3,
    expectedFraction: 0.1,
    divergent: true,
    expectedFractionV2: 0.25,
    paceVolumeRatioV2: 1.2,
    divergentV2: false,
  },
  rawVolumeRatio: 0.3,
  ltp: 102,
  tc: 101,
  bc: 100,
  session: { open: 101.5, high: 102.5, low: 100.5, candle15m: null },
  orb: null,
  provenance: null,
  ...over,
});

test('first pass alone misses a reclaim breakout; the scanner hold pass finds it', () => {
  assert.deepEqual(simulateShadowSignals(ctx(), 3, null), []);
  assert.deepEqual(simulateShadowSignals(ctx(), 3, { holdMinutes: 2, allowSessionReclaim: true }), [], 'hold < 5 min');
  assert.deepEqual(simulateShadowSignals(ctx(), 3, { holdMinutes: 6, allowSessionReclaim: true }), ['BREAKOUT']);
});

test('REGRESSION: a breakout pace would add through the hold path is logged', () => {
  const p = buildPaceShadowPayload(ctx(), [], { holdMinutes: 6, allowSessionReclaim: true });
  assert.ok(p);
  assert.deepEqual(p!.gained, ['BREAKOUT']);
  assert.deepEqual(p!.gainedV2, [], 'v2 not divergent');
  assert.equal(p!.schema, 2);
  assert.equal(p!.holdMinutes, 6);
});

test('REGRESSION: a breakout already in the FINAL live signals is not counted as gained', () => {
  const p = buildPaceShadowPayload(ctx(), ['BREAKOUT'], { holdMinutes: 6, allowSessionReclaim: true });
  assert.equal(p, null);
});

test('ORB is simulated only with an opening range, and the payload carries its levels', () => {
  const withOrb = ctx({ ltp: 103, session: { open: 101.5, high: 103, low: 101.2, candle15m: null }, orb: { orHigh: 102.6, orLow: 101.2 } });
  const p = buildPaceShadowPayload(withOrb, [], null);
  assert.ok(p);
  assert.ok((p!.gained as string[]).includes('ORB_LONG'));
  assert.equal(p!.orHigh, 102.6);
  assert.equal(p!.orLow, 101.2);
  const noOrb = buildPaceShadowPayload({ ...withOrb, orb: null }, [], null);
  assert.ok(!(noOrb?.gained as string[] | undefined)?.includes('ORB_LONG'));
});

test('throttle applies per symbol + signal + version', () => {
  const seen = new Set<string>();
  const throttle = (key: string) => (seen.has(key) ? false : (seen.add(key), true));
  const hold = { holdMinutes: 6, allowSessionReclaim: true };
  assert.ok(buildPaceShadowPayload(ctx(), [], hold, throttle));
  assert.equal(buildPaceShadowPayload(ctx(), [], hold, throttle), null, 'second emission throttled');
});

const line = (o: Record<string, unknown>) =>
  `[PaceShadow] ${JSON.stringify({
    symbol: 'MIX',
    date: '2026-12-04',
    minuteOfDay: 600,
    gained: [],
    gainedV2: [],
    raw: 0.3,
    pace: 3,
    paceV2: 1.6,
    ltp: 103,
    tc: 101,
    bc: 100,
    ...o,
  })}`;

test('REGRESSION: CPR BREAKOUT and ORB_LONG on the same symbol-day stay separate events', () => {
  const { events } = parsePaceShadowLines(
    [
      line({ schema: 2, gained: ['BREAKOUT'], gainedV2: [], minuteOfDay: 600, orHigh: 102.6, orLow: 101.2 }),
      line({ schema: 2, gained: ['ORB_LONG'], gainedV2: [], minuteOfDay: 590, orHigh: 102.6, orLow: 101.2 }),
    ].join('\n')
  );
  assert.equal(events.length, 2, 'previously collapsed into one LONG event (earliest wins)');
  const cpr = events.find((e) => e.signal === 'BREAKOUT')!;
  const orb = events.find((e) => e.signal === 'ORB_LONG')!;
  assert.equal(cpr.setup, 'CPR');
  assert.equal(cpr.level, 101);
  assert.equal(orb.setup, 'ORB');
  assert.equal(orb.level, 102.6);
});

test('REGRESSION: ORB false break is judged against OR high, not CPR TC', () => {
  const { events } = parsePaceShadowLines(
    line({ schema: 2, gained: ['ORB_LONG'], gainedV2: [], orHigh: 102.6, orLow: 101.2 })
  );
  // Close 102 is above TC 101 (CPR rule: not a false break) but back below OR high 102.6.
  const [scored] = scoreShadowEvents(events, () => 102);
  assert.equal(scored!.falseBreak, true);
});

test('schema-1 ORB lines (no opening range) count in n but not in the false-break rate', () => {
  const { events } = parsePaceShadowLines(
    [
      line({ symbol: 'OLD', gained: ['ORB_LONG'], gainedV2: [] }),
      line({ symbol: 'NEW', schema: 2, gained: ['ORB_LONG'], gainedV2: [], orHigh: 102.6, orLow: 101.2 }),
    ].join('\n')
  );
  const old = events.find((e) => e.symbol === 'OLD')!;
  assert.equal(old.schema, 1);
  assert.equal(old.level, null);
  const scored = scoreShadowEvents(events, () => 104);
  assert.equal(scored.find((e) => e.symbol === 'OLD')!.falseBreak, null);
  const row = summarizeCohorts(scored).find((r) => r.setup === 'ORB' && r.cohort === 'v1_only')!;
  assert.equal(row.n, 2);
  assert.equal(row.falseBreakN, 1);
  assert.equal(row.falseBreakRate, 0);
});

test('summary reports CPR and ORB in separate rows and never pools them', () => {
  const { events } = parsePaceShadowLines(
    [
      line({ symbol: 'A', schema: 2, gained: ['BREAKOUT'], gainedV2: [], orHigh: 102.6, orLow: 101.2 }),
      line({ symbol: 'B', schema: 2, gained: ['ORB_LONG'], gainedV2: [], orHigh: 102.6, orLow: 101.2 }),
    ].join('\n')
  );
  const rows = summarizeCohorts(scoreShadowEvents(events, () => 104));
  assert.equal(rows.length, 8);
  assert.equal(rows.find((r) => r.setup === 'CPR' && r.cohort === 'v1_only')!.n, 1);
  assert.equal(rows.find((r) => r.setup === 'ORB' && r.cohort === 'v1_only')!.n, 1);
});
