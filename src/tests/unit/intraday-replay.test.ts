import test from 'node:test';
import assert from 'node:assert/strict';
import { replaySymbol, summarizeReplay, fnoCutoffMinute, type Bar5, type DailyBar, type SymbolDay } from '@/lib/intraday-replay';

// Daily history: 25 flat sessions around 100, ATR ~2%. Previous day H/L/C = 101/99/100 → CPR ~[99.97, 100.03].
function dailyHistory(lastDate: string, days = 26): DailyBar[] {
  const out: DailyBar[] = [];
  const end = new Date(`${lastDate}T00:00:00Z`);
  for (let i = days; i >= 1; i--) {
    const d = new Date(end);
    d.setUTCDate(d.getUTCDate() - i);
    out.push({ date: d.toISOString().slice(0, 10), open: 100, high: 101, low: 99, close: 100, volume: 750_000 });
  }
  out.push({ date: lastDate, open: 100, high: 104, low: 99.8, close: 103.5, volume: 2_000_000 });
  return out;
}

/** 75 five-minute bars 09:15..15:25; per-bar volume `vol(i)`, price path `px(i)`. */
function dayBars(px: (i: number) => number, vol: (i: number) => number): Bar5[] {
  const bars: Bar5[] = [];
  for (let i = 0; i < 75; i++) {
    const c = px(i);
    const o = i === 0 ? 100 : px(i - 1);
    bars.push({ m: 555 + i * 5, o, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, c, v: vol(i) });
  }
  return bars;
}

const TODAY = '2026-11-20';
const daily = dailyHistory(TODAY);
// 10 quiet prior sessions: 10,000 shares per bar (750k per day = the daily average).
const priorDays: SymbolDay[] = daily.slice(-11, -1).map((d) => ({ date: d.date, bars: dayBars(() => 100, () => 10_000) }));
// Today: price flat at 100 until bar 12 (10:15), then rallies steadily to ~103.5; volume 3x normal per bar.
const todayBars = dayBars((i) => (i < 12 ? 100 : Math.min(103.5, 100 + (i - 11) * 0.15)), () => 30_000);
const days: SymbolDay[] = [...priorDays, { date: TODAY, bars: todayBars }];

test('time-of-day gate fires at the start of the move; full-day gate only when cumulative volume reaches 1.5x a full day', () => {
  const tod = replaySymbol('TEST', days, daily, { gate: 'TIME_OF_DAY', entry: 'REALISTIC' });
  const raw = replaySymbol('TEST', days, daily, { gate: 'FULL_DAY_RAW', entry: 'REALISTIC' });
  assert.ok(tod.length >= 1 && raw.length >= 1);
  assert.equal(tod[0]!.direction, 'LONG');
  // Full-day gate needs 1.125M shares = bar 37 (12:20) at 30k/bar.
  assert.ok(raw[0]!.fireMinute >= 555 + 37 * 5, `raw fired at ${raw[0]!.fireMinute}`);
  assert.ok(tod[0]!.fireMinute < raw[0]!.fireMinute - 60, `tod ${tod[0]!.fireMinute} vs raw ${raw[0]!.fireMinute}`);
  assert.ok(tod[0]!.firePrice < raw[0]!.firePrice, 'earlier signal = better price');
});

test('CPR_LEVEL entry is a limit at TC: no fill when price never returns; REALISTIC fills at the alert price', () => {
  const lvl = replaySymbol('TEST', days, daily, { gate: 'TIME_OF_DAY', entry: 'CPR_LEVEL' });
  const real = replaySymbol('TEST', days, daily, { gate: 'TIME_OF_DAY', entry: 'REALISTIC' });
  const l0 = lvl.find((e) => !e.suppressed);
  assert.ok(l0);
  assert.equal(l0!.filled, false);
  assert.equal(l0!.exitReason, 'NO_FILL');
  const r0 = real.find((e) => !e.suppressed)!;
  assert.equal(r0.filled, true);
  assert.equal(r0.entry, r0.firePrice);
  assert.ok(r0.netPct !== null && r0.netPct > 0, 'rally after the alert is captured');
});

test('stop is taken first when stop and target trade in the same bar; cost is charged', () => {
  // Rally then a wide-range bar that spans both stop and target.
  const bars = dayBars((i) => (i < 12 ? 100 : 100.6), () => 30_000);
  bars[20] = { ...bars[20]!, h: 110, l: 90 };
  const ev = replaySymbol('TEST', [...priorDays, { date: TODAY, bars }], daily, { gate: 'TIME_OF_DAY', entry: 'REALISTIC' }).find(
    (e) => !e.suppressed
  )!;
  assert.equal(ev.exitReason, 'STOP');
  assert.ok(ev.netPct! < 0);
  assert.ok(ev.rMultiple! < -1, 'stop plus cost is worse than -1R');
});

test('no time-of-day baseline (fewer than 5 prior sessions) → no signal; no look-ahead into later days', () => {
  const few = replaySymbol('TEST', [...priorDays.slice(-3), { date: TODAY, bars: todayBars }], daily, { gate: 'TIME_OF_DAY', entry: 'REALISTIC' });
  assert.equal(few.length, 0);
  const withFuture = replaySymbol(
    'TEST',
    [...days, { date: '2026-11-21', bars: dayBars(() => 100, () => 1) }],
    [...daily, { date: '2026-11-21', open: 100, high: 100, low: 100, close: 100, volume: 1 }],
    { gate: 'TIME_OF_DAY', entry: 'REALISTIC' }
  ).filter((e) => e.date === TODAY);
  const base = replaySymbol('TEST', days, daily, { gate: 'TIME_OF_DAY', entry: 'REALISTIC' });
  assert.deepEqual(withFuture.map((e) => [e.fireMinute, e.firePrice]), base.map((e) => [e.fireMinute, e.firePrice]));
});

test('F&O cut-off follows the NSE framework date and summary statistics are consistent', () => {
  assert.equal(fnoCutoffMinute('2026-12-04'), 915);
  assert.equal(fnoCutoffMinute('2026-12-07'), 930);
  const s = summarizeReplay(replaySymbol('TEST', days, daily, { gate: 'TIME_OF_DAY', entry: 'REALISTIC' }));
  assert.ok(s.signals >= 1);
  assert.equal(s.filled + s.noFill + Object.values(s.suppressed).reduce((a, b) => a + b, 0) >= s.signals - 0, true);
  assert.ok(s.medianFireTime && /^\d\d:\d\d$/.test(s.medianFireTime));
});

test('exit bar follows fnoCutoffMinute: 15:15 bar close before 2026-12-07, last bar close on or after', () => {
  // Flat rally to 100.6 until the 15:15 bar (i=72, m=915); the last two bars rise to 100.9.
  const price = (i: number) => (i < 12 ? 100 : i < 73 ? 100.6 : 100.9);
  const makeDays = (date: string): { days: SymbolDay[]; daily: DailyBar[] } => {
    const d = dailyHistory(date);
    const prior = d.slice(-11, -1).map((x) => ({ date: x.date, bars: dayBars(() => 100, () => 10_000) }));
    return { days: [...prior, { date, bars: dayBars(price, () => 30_000) }], daily: d };
  };
  const beforeSetup = makeDays('2026-11-20');
  const afterSetup = makeDays('2026-12-07');
  const cfg = { gate: 'TIME_OF_DAY', entry: 'REALISTIC' } as const;
  const before = replaySymbol('TEST', beforeSetup.days, beforeSetup.daily, cfg).find((e) => !e.suppressed)!;
  const after = replaySymbol('TEST', afterSetup.days, afterSetup.daily, cfg).find((e) => !e.suppressed)!;
  assert.equal(before.exitReason, 'EOD');
  assert.equal(after.exitReason, 'EOD');
  // Before 2026-12-07: exit at the 15:15 bar close (100.6) → only the cost is lost.
  assert.ok(Math.abs(before.netPct! - -0.12) < 1e-9, `before netPct ${before.netPct}`);
  // From 2026-12-07: exit at the last bar close (100.9) → the extra 0.3 is captured.
  assert.ok(Math.abs(after.netPct! - (0.3 / 100.6 - 0.0012) * 100) < 1e-9, `after netPct ${after.netPct}`);
});

test('one alert per breakout episode (hadBreakout); a new episode needs the signal to drop for 2 scans and the 1h cooldown', () => {
  const sent = replaySymbol('TEST', days, daily, { gate: 'TIME_OF_DAY', entry: 'REALISTIC' }).filter((e) => !e.suppressed);
  assert.equal(sent.length, 1, 'the breakout persists all day → exactly one sent alert');
});

test('exit models: BASE reproduces netPct on every filled event', () => {
  for (const cfg of [
    { gate: 'TIME_OF_DAY', entry: 'REALISTIC' },
    { gate: 'TIME_OF_DAY', entry: 'MARKET_AT_LEVEL_STOPS' },
  ] as const) {
    const filled = replaySymbol('TEST', days, daily, cfg).filter((e) => e.filled);
    assert.ok(filled.length > 0);
    for (const e of filled) {
      assert.ok(e.exitNetPct, 'exit variants present');
      assert.ok(Math.abs(e.exitNetPct!.BASE - e.netPct!) < 1e-9, `${e.exitNetPct!.BASE} vs ${e.netPct}`);
    }
  }
});
