import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCandidates,
  orbCandidateTrades,
  cprCandidateTrades,
  vwapAt,
  splitDate,
  type CandidateTrade,
} from '../../lib/intraday-candidates';
import { REPLAY_CONFIGS, replaySymbol, type Bar5, type DailyBar, type SymbolDay } from '../../lib/intraday-replay';

function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

/** Random-walk 5m sessions + matching daily bars (no edge by construction). */
function randomWalk(nDays: number, seed: number) {
  const r = rng(seed);
  const days: SymbolDay[] = [];
  const daily: DailyBar[] = [];
  let px = 1000;
  const start = Date.UTC(2026, 6, 1);
  let d = 0;
  for (let i = 0; days.length < nDays; i++) {
    const dt = new Date(start + i * 86_400_000);
    if (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) continue;
    const date = dt.toISOString().slice(0, 10);
    const bars: Bar5[] = [];
    for (let m = 555; m <= 925; m += 5) {
      const o = px;
      const c = o * (1 + (r() - 0.5) * 0.006);
      const h = Math.max(o, c) * (1 + r() * 0.001);
      const l = Math.min(o, c) * (1 - r() * 0.001);
      const v = Math.round(10_000 * (0.3 + r() * 1.7) * (m < 570 ? 3 : 1));
      bars.push({ m, o, h, l, c, v });
      px = c;
    }
    daily.push({
      date,
      open: bars[0]!.o,
      high: Math.max(...bars.map((b) => b.h)),
      low: Math.min(...bars.map((b) => b.l)),
      close: bars[bars.length - 1]!.c,
      volume: bars.reduce((a, b) => a + b.v, 0),
    });
    // first 25 days are daily-history warm-up only
    if (d++ >= 25) days.push({ date, bars });
  }
  return { days, daily };
}

test('vwapAt and splitDate basics', () => {
  const bars: Bar5[] = [
    { m: 555, o: 10, h: 12, l: 8, c: 10, v: 100 },
    { m: 560, o: 10, h: 22, l: 18, c: 20, v: 300 },
  ];
  assert.equal(vwapAt(bars, 0), 10);
  assert.equal(vwapAt(bars, 1), 17.5);
  assert.equal(splitDate(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-12-09']), '2026-10-03');
});

test('no look-ahead: on random walks every candidate averages about minus cost', () => {
  const all: CandidateTrade[] = [];
  for (let s = 1; s <= 40; s++) {
    const { days, daily } = randomWalk(70, s * 7919);
    all.push(...orbCandidateTrades(`S${s}`, days, daily, () => (s % 2 ? 0.3 : -0.3)));
    const after = replaySymbol(`S${s}`, days, daily, REPLAY_CONFIGS.AFTER);
    const byDate = new Map(days.map((x) => [x.date, x.bars]));
    all.push(...cprCandidateTrades(after, (_x, d) => byDate.get(d) ?? null, () => (s % 2 ? 0.3 : -0.3)));
  }
  const orb = all.filter((t) => t.candidate === 'ORB_A');
  assert.ok(orb.length > 100, `enough ORB trades (${orb.length})`);
  const mean = orb.reduce((a, t) => a + t.netPct, 0) / orb.length;
  // Random walk: expected gross 0, so net ~ -0.12%; allow sampling noise but catch a look-ahead edge.
  assert.ok(mean < 0.1 && mean > -0.4, `ORB_A mean ${mean.toFixed(3)} should be near -0.12`);
  const res = evaluateCandidates(all, [...new Set(all.map((t) => t.date))]);
  for (const r of res) assert.equal(r.pass, false, `${r.candidate} must not pass on random data`);
});
