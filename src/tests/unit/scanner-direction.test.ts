import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveScannerDirection } from '@/lib/scanner-direction';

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
