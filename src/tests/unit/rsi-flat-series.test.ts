import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateRSI, classifyRSI } from '../../lib/rsi';

describe('calculateRSI flat series', () => {
  it('returns 50 (RSI_NEUTRAL) when all closes are identical', () => {
    const flat = Array.from({ length: 20 }, () => ({ close: 100 }));
    const rsi = calculateRSI(flat, 14);
    assert.equal(rsi, 50);
    assert.equal(classifyRSI(rsi), 'RSI_NEUTRAL');
  });
});
