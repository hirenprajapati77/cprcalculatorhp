import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveScannerDirection, deriveScannerDirectionForRow } from '@/lib/scanner-direction';

test('REGRESSION KPITTECH 2026-12-07: RSI_BEARISH no longer flips a long setup to SHORT', () => {
  assert.equal(
    deriveScannerDirection({
      entry: 513.65,
      sl: 511,
      target: 550.59,
      tc: 513.6499938964844,
      bc: 512.1499938964844,
      signals: ['HIGHER_VALUE', 'NARROW', 'BULLISH', 'VOLUME_SPIKE', 'RSI_BEARISH', 'STALE_SETUP', 'BREAKOUT'],
    }),
    'LONG'
  );
});

test('short geometry → SHORT even with RSI_STRONG / BULLISH-looking tokens', () => {
  assert.equal(deriveScannerDirection({ entry: 100, sl: 101, target: 95, signals: ['RSI_STRONG'] }), 'SHORT');
});

test('entry at TC/BC matches within rounding tolerance when geometry is missing', () => {
  assert.equal(deriveScannerDirection({ entry: 513.65, tc: 513.6499938964844, bc: 512.15 }), 'LONG');
  assert.equal(deriveScannerDirection({ entry: 512.15, tc: 513.65, bc: 512.1499938964844 }), 'SHORT');
});

test('signal fallback uses exact tokens only', () => {
  assert.equal(deriveScannerDirection({ entry: 100, signals: ['RSI_BEARISH', 'EMA_BEAR_ALIGN'] }), undefined);
  assert.equal(deriveScannerDirection({ entry: 100, signals: ['BEARISH', 'RSI_STRONG'] }), 'SHORT');
  assert.equal(deriveScannerDirection({ entry: 100, signals: ['BULLISH', 'RSI_BEARISH'] }), 'LONG');
  assert.equal(deriveScannerDirection({ entry: 100, signals: ['BULLISH', 'BREAKDOWN'] }), undefined, 'conflicting → unknown');
});

test('no entry → undefined', () => {
  assert.equal(deriveScannerDirection({ entry: 0, sl: 1, target: 2 }), undefined);
});

test('geometry conflict (sl and target on same side) warns once per symbol/day and falls through', () => {
  const origWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (msg?: unknown) => {
    warnings.push(String(msg));
  };
  try {
    const dir1 = deriveScannerDirection({
      symbol: 'CONFLICT_TEST',
      entry: 100,
      sl: 95,
      target: 90,
      tc: 100,
      bc: 90,
    });
    const dir2 = deriveScannerDirection({
      symbol: 'CONFLICT_TEST',
      entry: 100,
      sl: 95,
      target: 90,
      tc: 100,
      bc: 90,
    });
    assert.equal(dir1, 'LONG');
    assert.equal(dir2, 'LONG');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /Geometry conflict for CONFLICT_TEST/);
  } finally {
    console.warn = origWarn;
  }
});

test('geometry conflict rate-limiter resets on IST midnight (18:30 UTC), not UTC midnight', () => {
  const origWarn = console.warn;
  const origDate = globalThis.Date;
  const warnings: string[] = [];
  console.warn = (msg?: unknown) => {
    warnings.push(String(msg));
  };
  let mockNowMs = new origDate('2026-12-10T18:29:00.000Z').getTime(); // 2026-12-10 23:59 IST
  class MockDate extends origDate {
    constructor(value?: string | number | Date) {
      super(value === undefined ? mockNowMs : (value as string | number));
    }
    static now() {
      return mockNowMs;
    }
  }
  globalThis.Date = MockDate as DateConstructor;

  try {
    deriveScannerDirection({ symbol: 'IST_BOUNDARY', entry: 100, sl: 95, target: 90, tc: 100, bc: 90 });
    deriveScannerDirection({ symbol: 'IST_BOUNDARY', entry: 100, sl: 95, target: 90, tc: 100, bc: 90 });
    assert.equal(warnings.length, 1);

    // Advance 2 minutes -> 18:31 UTC = 2026-12-11 00:01 IST (same UTC date, new IST date)
    mockNowMs = new origDate('2026-12-10T18:31:00.000Z').getTime();
    deriveScannerDirection({ symbol: 'IST_BOUNDARY', entry: 100, sl: 95, target: 90, tc: 100, bc: 90 });
    assert.equal(warnings.length, 2);
  } finally {
    console.warn = origWarn;
    globalThis.Date = origDate;
  }
});

test('deriveScannerDirectionForRow logs clean symbol per row and does not collapse to UNKNOWN', () => {
  const origWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (msg?: unknown) => {
    warnings.push(String(msg));
  };
  try {
    const d1 = deriveScannerDirectionForRow({
      symbol: 'RELIANCE:NSE',
      entry: 100,
      sl: 95,
      target: 90,
      tc: 100,
      bc: 90,
      signalSummary: 'BULLISH,BREAKOUT',
    });
    const d2 = deriveScannerDirectionForRow({
      symbol: 'TCS:NSE',
      entry: 200,
      sl: 210,
      target: 220,
      tc: 210,
      bc: 200,
      signalSummary: 'BEARISH,BREAKDOWN',
    });
    const d1Repeat = deriveScannerDirectionForRow({
      symbol: 'RELIANCE:NSE',
      entry: 100,
      sl: 95,
      target: 90,
      tc: 100,
      bc: 90,
      signalSummary: 'BULLISH,BREAKOUT',
    });
    assert.equal(d1, 'LONG');
    assert.equal(d2, 'SHORT');
    assert.equal(d1Repeat, 'LONG');
    assert.equal(warnings.length, 2, 'two distinct symbols must emit two distinct warnings');
    assert.match(warnings[0]!, /Geometry conflict for RELIANCE:/);
    assert.match(warnings[1]!, /Geometry conflict for TCS:/);
    assert.ok(!warnings.some((w) => w.includes('UNKNOWN')));
  } finally {
    console.warn = origWarn;
  }
});
