import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { simulateExit, type Bar5 } from '../../lib/intraday-replay';

// LONG, market fill at bar 0 close = 100, stop 98 (R = 2), target 104, EOD at bar m >= 915.
const bar = (m: number, o: number, h: number, l: number, c: number): Bar5 => ({ m, o, h, l, c, v: 1 });
const run = (bars: Bar5[], model: Parameters<typeof simulateExit>[8]) =>
  +(simulateExit(bars, 0, 0, 'LONG', 100, 98, 104, 915, model) * 100).toFixed(4);

describe('simulateExit', () => {
  const runner = [
    bar(600, 99, 100, 99, 100),
    bar(605, 100, 102.5, 100, 102), // +1R touched
    bar(610, 102, 106, 102, 105.5), // target 104 hit; trail best 106
    bar(615, 105.5, 106, 103, 103.5), // trail stop 104 hit
    bar(915, 103, 103, 103, 103),
  ];
  it('BASE takes the target', () => assert.equal(run(runner, 'BASE'), 4));
  it('NO_TARGET holds to 15:15', () => assert.equal(run(runner, 'NO_TARGET'), 3));
  it('TRAIL_1R exits 1R behind the best price', () => assert.equal(run(runner, 'TRAIL_1R'), 4));
  it('HALF_1R books half at 1R and half at target', () => assert.equal(run(runner, 'HALF_1R'), 3));

  const reverse = [
    bar(600, 99, 100, 99, 100),
    bar(605, 100, 102.2, 100, 102), // +1R
    bar(610, 102, 102, 99.5, 99.8), // back below entry: BE stop 100 hit
    bar(615, 99.8, 99.8, 97, 97.5), // original stop 98 hit
    bar(915, 97, 97, 97, 97),
  ];
  it('BASE loses 1R on a reversal', () => assert.equal(run(reverse, 'BASE'), -2));
  it('BE_1R scratches at entry', () => assert.equal(run(reverse, 'BE_1R'), 0));
  it('HALF_1R keeps +1R on half, scratches the rest', () => assert.equal(run(reverse, 'HALF_1R'), 1));

  it('1R level only arms from the next bar (stop checked first)', () => {
    const b = [bar(600, 99, 100, 99, 100), bar(605, 100, 102.5, 97.5, 101), bar(915, 101, 101, 101, 101)];
    assert.equal(run(b, 'BE_1R'), -2);
    assert.equal(run(b, 'HALF_1R'), -2);
  });

  it('TIME_1330 exits at the 13:25 bar close; later fills unchanged', () => {
    const b = [bar(600, 99, 100, 99, 100), bar(700, 100, 101, 99.5, 100.5), bar(805, 100.5, 101, 100, 101), bar(915, 103, 103, 103, 103)];
    assert.equal(run(b, 'TIME_1330'), 1);
    assert.equal(run(b, 'BASE'), 3);
    const late = [bar(840, 99, 100, 99, 100), bar(915, 103, 103, 103, 103)];
    assert.equal(run(late, 'TIME_1330'), run(late, 'BASE'));
  });

  it('SHORT mirrors LONG', () => {
    const b = [bar(600, 101, 101, 100, 100), bar(605, 100, 100, 97.5, 98), bar(610, 98, 100.5, 98, 100.2), bar(915, 101, 101, 101, 101)];
    assert.equal(+(simulateExit(b, 0, 0, 'SHORT', 100, 102, 96, 915, 'BE_1R') * 100).toFixed(4), 0);
    assert.equal(+(simulateExit(b, 0, 0, 'SHORT', 100, 102, 96, 915, 'BASE') * 100).toFixed(4), -1);
  });
});
