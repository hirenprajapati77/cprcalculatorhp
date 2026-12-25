import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFnoList, diffFnoLists, FNO_LIST_MIN } from '../../services/fno-universe-check.service';
import { MarketService } from '../../services/market.service';

const list = (n: number, prefix = 'S') => new Set(Array.from({ length: n }, (_, i) => `${prefix}${i}`));

test('validateFnoList rejects too-short, too-long and malformed lists', () => {
  assert.equal(validateFnoList(list(210)), null);
  assert.match(validateFnoList(list(FNO_LIST_MIN - 1)) ?? '', /expected/);
  assert.match(validateFnoList(list(401)) ?? '', /expected/);
  const bad = list(200);
  bad.add('BAD SYMBOL');
  assert.match(validateFnoList(bad) ?? '', /malformed/);
  const ok = list(200);
  ok.add('M&M');
  ok.add('BAJAJ-AUTO');
  assert.equal(validateFnoList(ok), null);
});

test('diffFnoLists reports additions and removals vs the previous list', () => {
  assert.deepEqual(diffFnoLists(null, list(3)), { added: [], removed: [] });
  const prev = new Set(['A', 'B', 'C']);
  const next = new Set(['B', 'C', 'D', 'E']);
  assert.deepEqual(diffFnoLists(prev, next), { added: ['D', 'E'], removed: ['A'] });
});

test('stocks with sector Other get their NSE sector (ICICIPRULI -> Financial Services)', () => {
  const prev = MarketService.getDynamicFnoSymbols();
  try {
    MarketService.setDynamicFnoSymbols(null);
    const raw = MarketService.getRawUniverse();
    const sector = (sym: string) => raw.find((s) => s.symbol.trim() === sym)?.sector.trim();
    assert.equal(sector('ICICIPRULI'), 'Financial Services');
    assert.equal(sector('GLENMARK'), 'Healthcare');
    assert.equal(sector('KPITTECH'), 'IT');
    const fnoOther = raw.filter((s) => s.isFnO && s.sector.trim() === 'Other');
    assert.equal(fnoOther.length, 0, `F&O stocks still 'Other': ${fnoOther.map((s) => s.symbol.trim()).join(',')}`);
    // explicit sectors untouched
    assert.equal(sector('TCS'), 'IT');
  } finally {
    MarketService.setDynamicFnoSymbols(prev);
  }
});
