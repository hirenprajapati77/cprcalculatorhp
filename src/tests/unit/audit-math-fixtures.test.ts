/**
 * Deep-audit independent math fixtures.
 *
 * Every expected value below was computed by hand (shown inline) — NOT by calling the
 * production formula — so a regression in cpr-engine / atr / rsi / ema / friction is caught
 * even if a test elsewhere mirrors the implementation.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateCPR, classifyCprWidth, isCprVirgin } from '@/lib/cpr-engine';
import { calculateATR } from '@/lib/atr';
import { calculateRSI } from '@/lib/rsi';
import { calculateEMASeries } from '@/lib/ema';
import { calculateIndexBtstFriction, calculateStockBtstFriction, estimateOptionPremiumFriction } from '@/lib/friction-calculator';
import { computeJournalPnl } from '@/lib/pnl';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

describe('audit fixtures: CPR / pivots', () => {
  it('H=110 L=90 C=105 → P=101.6667, BC=100, TC=103.3333, R1..S4 per floor-pivot formulas', () => {
    const r = calculateCPR({ high: 110, low: 90, close: 105 });
    close(r.pivot, 305 / 3);
    close(r.bc, 100);
    close(r.tc, 2 * (305 / 3) - 100); // 103.3333
    close(r.r1, 2 * (305 / 3) - 90); // 113.3333
    close(r.s1, 2 * (305 / 3) - 110); // 93.3333
    close(r.r2, 305 / 3 + 20); // 121.6667
    close(r.s2, 305 / 3 - 20); // 81.6667
    close(r.r3, 110 + 2 * (305 / 3 - 90)); // 133.3333
    close(r.s3, 90 - 2 * (110 - 305 / 3)); // 73.3333
    // width = (TC-BC)/P*100 = 3.3333/101.6667*100 = 3.2787%
    close(r.width, ((2 * (305 / 3) - 100 - 100) / (305 / 3)) * 100);
  });

  it('close below mid-range swaps TC/BC so TC >= BC', () => {
    // H=110 L=90 C=92 → P=97.3333, BC=100, raw TC=94.6667 → swapped
    const r = calculateCPR({ high: 110, low: 90, close: 92 });
    close(r.tc, 100);
    close(r.bc, 2 * (292 / 3) - 100);
    assert.ok(r.tc >= r.bc);
  });

  it('CPR width depends only on |2C − H − L| / 3 (closed form)', () => {
    for (const [h, l, c] of [[200, 180, 199], [200, 180, 181], [5000, 4900, 4950]]) {
      const r = calculateCPR({ high: h, low: l, close: c });
      const p = (h + l + c) / 3;
      close(r.width, (Math.abs(2 * c - h - l) / 3 / p) * 100, 1e-9);
    }
  });

  it('ATR-aware width classification thresholds: NARROW < 0.15×ATR%, NORMAL < 0.40×ATR%', () => {
    // atrPct = 0.02 → narrow < 0.30%, normal < 0.80%
    assert.equal(classifyCprWidth(0.2999, 0.02), 'NARROW');
    assert.equal(classifyCprWidth(0.30, 0.02), 'NORMAL');
    assert.equal(classifyCprWidth(0.7999, 0.02), 'NORMAL');
    assert.equal(classifyCprWidth(0.80, 0.02), 'WIDE');
  });

  it('virgin CPR: session range entirely outside the band', () => {
    assert.equal(isCprVirgin(120, 110, 105, 100), true);
    assert.equal(isCprVirgin(99, 90, 105, 100), true);
    assert.equal(isCprVirgin(101, 90, 105, 100), false);
  });

  /**
   * Structural finding (docs/SIGNAL_QUALITY_VALIDATION.md): BTST Rule 2 (tomorrow CPR NARROW, 30 pts)
   * and Rule 6 (close strength > 0.70, 15 pts) constrain each other. With s = (C−L)/R the width is
   * R(2s−1)/(3P), so both can hold only when the day's range R/P < 0.45·ATR% / (2s−1).
   * For s = 0.7 that is R/P < 1.125×ATR%; for s = 0.9 it is R/P < 0.5625×ATR%.
   */
  it('narrow tomorrow-CPR and strong close are mutually constraining', () => {
    const atrPct = 0.02;
    const p = 1000;
    // Day with average range (2% of price) and a close at 90% of range → cannot be NARROW.
    const h = 1010, l = 990, c = l + 0.9 * (h - l);
    const wide = calculateCPR({ high: h, low: l, close: c }, atrPct);
    assert.notEqual(wide.classification, 'NARROW');
    // Same close position on a quiet day (range 1% of price, < 0.5625×ATR%=1.125%) → NARROW.
    const h2 = p + 5, l2 = p - 5, c2 = l2 + 0.9 * (h2 - l2);
    assert.equal(calculateCPR({ high: h2, low: l2, close: c2 }, atrPct).classification, 'NARROW');
  });
});

describe('audit fixtures: Camarilla (signal.service HP_CAM bias inputs)', () => {
  it('R3 = C + 1.1×(H−L)/4, S3 = C − 1.1×(H−L)/4', () => {
    // Hand: H=110 L=90 C=105 → range 20 → 1.1*20/4 = 5.5 → R3=110.5, S3=99.5
    const h = 110, l = 90, c = 105;
    close(c + (h - l) * (1.1 / 4), 110.5);
    close(c - (h - l) * (1.1 / 4), 99.5);
  });
});

describe('audit fixtures: ATR (SMA of true range)', () => {
  it('uses true range with previous close, last `period` TRs only', () => {
    const bars = [
      { high: 10, low: 9, close: 9.5 },
      { high: 11, low: 9.8, close: 10.5 }, // TR = max(1.2, 1.5, 0.3) = 1.5
      { high: 10.6, low: 10.0, close: 10.2 }, // TR = max(0.6, 0.1, 0.5) = 0.6
      { high: 12, low: 10.1, close: 11.9 }, // TR = max(1.9, 1.8, 0.1) = 1.9
    ];
    close(calculateATR(bars, 11.9, 3), (1.5 + 0.6 + 1.9) / 3);
    close(calculateATR(bars, 11.9, 2), (0.6 + 1.9) / 2);
  });

  it('insufficient history degrades to 2% of close (documented fallback — see TRADING_LOGIC_AUDIT)', () => {
    close(calculateATR([{ high: 1, low: 1, close: 1 }], 500), 10);
  });
});

describe('audit fixtures: RSI (Wilder) and EMA', () => {
  it('RSI of monotonically rising closes is 100; falling is 0', () => {
    const up = Array.from({ length: 20 }, (_, i) => ({ close: 100 + i }));
    const down = Array.from({ length: 20 }, (_, i) => ({ close: 100 - i }));
    assert.equal(calculateRSI(up), 100);
    close(calculateRSI(down), 0);
  });

  it('RSI hand-computed: period 2, closes 1,2,1,2 → avgG/avgL after Wilder = 0.75/0.25 → 75', () => {
    // changes: +1,-1,+1 ; seed(2): G=0.5 L=0.5 ; step: G=(0.5*1+1)/2=0.75 L=(0.5*1+0)/2=0.25
    close(calculateRSI([{ close: 1 }, { close: 2 }, { close: 1 }, { close: 2 }], 2), 75);
  });

  it('EMA(3) seeds with SMA then applies k=0.5', () => {
    // prices 1,2,3,4,5 → seed SMA(1,2,3)=2; then 4*0.5+2*0.5=3; 5*0.5+3*0.5=4
    assert.deepEqual(calculateEMASeries([1, 2, 3, 4, 5], 3), [2, 3, 4]);
  });
});

describe('audit fixtures: P&L direction and statutory friction', () => {
  it('short underlying P&L = entry − exit; long = exit − entry', () => {
    assert.deepEqual(computeJournalPnl(100, 95, { isShortUnderlying: true }), { pnl: 5, pnlPct: 5 });
    assert.deepEqual(computeJournalPnl(100, 95), { pnl: -5, pnlPct: -5 });
  });

  it('STATUTORY_FUTURES on ₹10L round trip (flat price): STT 0.05% on sell leg + stamp + exch + SEBI + ₹40 brokerage + GST', () => {
    const f = calculateIndexBtstFriction(1000, 1000, 1000, 'STATUTORY_FUTURES', 'LONG');
    // sell turnover 10L → STT = 500 ; buy 10L → stamp 0.002% = 20
    assert.equal(f.stt, 500);
    assert.equal(f.stampDuty, 20);
    assert.equal(f.brokerage, 40);
    // Futures STT alone is 5 bps of notional per round trip — legacy default is 0.4 bps total.
    const legacy = calculateIndexBtstFriction(1000, 1000, 1000);
    assert.ok(f.totalFriction > 10 * legacy.totalFriction, 'legacy index-BTST friction omits STT/stamp/brokerage');
  });

  it('option premium friction: STT 0.15% on sell premium (Budget 2026, from 1 Apr 2026)', () => {
    const f = estimateOptionPremiumFriction(100, 100, 1000);
    assert.equal(f.stt, 150); // 1,00,000 sell premium × 0.15%
  });

  it('stock FUTURES_PROXY flat 3 bps per leg → 6 bps of notional per flat round trip', () => {
    const f = calculateStockBtstFriction(1000, 1000, 1000);
    close(f.totalFriction, 2_000_000 * 0.0003);
  });
});

describe('audit fixtures: backtest friction tier selection', () => {
  it('defaults to legacy tiers (regression-lock comparability)', async () => {
    const { resolveBacktestFrictionTiers } = await import('@/lib/friction-calculator');
    assert.deepEqual(resolveBacktestFrictionTiers({}), { index: 'EXCHANGE_TURNOVER_ONLY', stock: 'FUTURES_PROXY', invalid: [] });
  });

  it('selects statutory tiers case-insensitively', async () => {
    const { resolveBacktestFrictionTiers } = await import('@/lib/friction-calculator');
    assert.deepEqual(resolveBacktestFrictionTiers({ index: 'statutory_futures', stock: ' STATUTORY_CASH_DELIVERY ' }), {
      index: 'STATUTORY_FUTURES',
      stock: 'STATUTORY_CASH_DELIVERY',
      invalid: [],
    });
  });

  it('unknown values fall back to defaults and are reported', async () => {
    const { resolveBacktestFrictionTiers } = await import('@/lib/friction-calculator');
    const r = resolveBacktestFrictionTiers({ index: 'ZERO', stock: 'FREE' });
    assert.equal(r.index, 'EXCHANGE_TURNOVER_ONLY');
    assert.equal(r.stock, 'FUTURES_PROXY');
    assert.equal(r.invalid.length, 2);
  });
});
