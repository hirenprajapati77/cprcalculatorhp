import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEod2Csv,
  evaluateDay,
  buildObservations,
  buildRegime,
  computeMetrics,
  welchT,
  SPLITS,
  type Bar,
  type Observation,
} from '../../../scripts/validation/btst-daily-walkforward';

function makeBars(n: number, seed = 1): Bar[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const out: Bar[] = [];
  let px = 100;
  const start = Date.UTC(2015, 0, 1);
  for (let i = 0; i < n; i++) {
    const o = px * (1 + (rnd() - 0.5) * 0.01);
    const c = o * (1 + (rnd() - 0.5) * 0.02);
    const h = Math.max(o, c) * (1 + rnd() * 0.01);
    const l = Math.min(o, c) * (1 - rnd() * 0.01);
    out.push({ date: new Date(start + i * 86_400_000).toISOString().slice(0, 10), open: o, high: h, low: l, close: c, volume: 1000 + rnd() * 1000 });
    px = c;
  }
  return out;
}

describe('validation harness: data quality', () => {
  it('drops malformed rows (non-positive price, H<L, open outside range, bad date)', () => {
    const csv = [
      'Date,Open,High,Low,Close,Volume',
      '2020-01-01,10,11,9,10.5,100',
      '2020-01-02,0,11,9,10.5,100',
      '2020-01-03,10,9,11,10,100',
      '2020-01-04,12,11,9,10,100',
      'bad,10,11,9,10,100',
      '2020-01-05,10,11,9,10,-5',
    ].join('\n');
    const bars = parseEod2Csv(csv);
    assert.equal(bars.length, 1);
    assert.equal(bars[0].date, '2020-01-01');
  });
});

describe('validation harness: look-ahead protection', () => {
  it('evaluateDay(t) is unchanged when every bar after t is mutated', () => {
    const bars = makeBars(80);
    const t = 50;
    const before = evaluateDay(bars, t, 'LONG');
    const mutated = bars.map((b, i) => (i > t ? { ...b, high: b.high * 3, low: b.low / 3, close: b.close * 2, volume: b.volume * 50 } : b));
    assert.deepEqual(evaluateDay(mutated, t, 'LONG'), before);
    assert.deepEqual(evaluateDay(mutated, t, 'SHORT'), evaluateDay(bars, t, 'SHORT'));
  });

  it('labels use only bar t+1 and are direction-signed', () => {
    const bars = makeBars(80);
    const regime = buildRegime(bars);
    const obs = buildObservations('X', bars, regime, '2015-01-01');
    const o = obs.find((x) => x.direction === 'LONG' && x.date === bars[60].date)!;
    const s = obs.find((x) => x.direction === 'SHORT' && x.date === bars[60].date)!;
    assert.ok(Math.abs(o.retNextOpen - (bars[61].open / bars[60].close - 1)) < 1e-12);
    assert.ok(Math.abs(s.retNextOpen + o.retNextOpen) < 1e-12);
  });

  it('chronological splits are ordered and separated by an embargo day', () => {
    assert.ok(SPLITS.train.to < SPLITS.validation.from);
    assert.ok(SPLITS.validation.to < SPLITS.test.from);
  });
});

describe('validation harness: metrics', () => {
  const mk = (date: string, r: number): Observation => ({
    symbol: 'A', date, direction: 'LONG', score: 100, retNextOpen: r, retNextClose: r, regimeTrend: 'UP', regimeVol: 'LOW',
    flags: { vdu: true, cprNarrow: true, value: true, closeVsCpr: true, closeStrength: true },
  });

  it('computes win rate, PF, expectancy, max drawdown and consecutive losses net of cost', () => {
    const obs = [mk('2024-01-01', 0.02), mk('2024-01-02', -0.01), mk('2024-01-03', -0.01), mk('2024-01-04', 0.03)];
    const m = computeMetrics(obs, 0.001, 'retNextOpen');
    assert.equal(m.trades, 4);
    assert.equal(m.winRate, 0.5);
    assert.ok(Math.abs(m.expectancy - (0.0075 - 0.001)) < 1e-12);
    assert.ok(Math.abs(m.profitFactor - (0.019 + 0.029) / (0.011 + 0.011)) < 1e-12);
    assert.equal(m.maxConsecutiveLosses, 2);
    assert.ok(Math.abs(m.maxDrawdown - 0.022) < 1e-12);
  });

  it('Welch t is ~0 for identical samples and signed for shifted ones', () => {
    assert.equal(welchT([1, 2, 3], [1, 2, 3]), 0);
    assert.ok(welchT([2, 3, 4], [1, 2, 3]) > 0);
  });
});

describe('pattern harness: look-ahead protection', () => {
  it('evaluateStockDay(t) is unchanged when every bar after t is mutated', async () => {
    const { evaluateStockDay } = await import('../../../scripts/validation/pattern-breakout-forward-returns');
    // Rising series so day t is near/at its 52W high and gets evaluated.
    const bars: Bar[] = Array.from({ length: 320 }, (_, i) => {
      const c = 100 * Math.pow(1.002, i);
      return { date: `D${String(i).padStart(4, '0')}`, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000 + i };
    });
    const t = 300;
    const before = evaluateStockDay(bars, t);
    assert.ok(before, 'day t should qualify');
    const mutated = bars.map((b, i) => (i > t ? { ...b, high: b.high * 5, close: b.close * 3, volume: b.volume * 99 } : b));
    assert.deepEqual(evaluateStockDay(mutated, t), before);
  });
});
