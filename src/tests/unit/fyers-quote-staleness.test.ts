import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  fyersTradeDateFromTt,
  isStaleSessionQuote,
  parseFyersQuotesResponse,
} from '@/services/fyers-quotes-batch';

// Real Fyers samples (community posts): tt = 1709769600 → 2024-03-07, tt = 1689206400 → 2023-07-13.
describe('Fyers quote session-date (tt) decoding', () => {
  it('decodes numeric and string epoch-second stamps to IST dates', () => {
    assert.equal(fyersTradeDateFromTt(1709769600), '2024-03-07');
    assert.equal(fyersTradeDateFromTt('1689206400'), '2023-07-13');
    assert.equal(fyersTradeDateFromTt(1709769600000), '2024-03-07');
  });

  it('returns undefined for missing / malformed stamps', () => {
    for (const v of [undefined, null, '', 'abc', 0, -5, NaN]) {
      assert.equal(fyersTradeDateFromTt(v), undefined);
    }
  });

  it('parseFyersQuotesResponse carries tradeDate through', () => {
    const m = parseFyersQuotesResponse({
      s: 'ok',
      d: [{ n: 'NSE:SBIN-EQ', s: 'ok', v: { lp: 800, tt: '1709769600' } }],
    });
    assert.equal(m.get('SBIN')?.tradeDate, '2024-03-07');
  });
});

describe('isStaleSessionQuote (fail-closed live-data guard)', () => {
  const inSession = { dateString: '2024-03-08', isTradingDay: true, totalMinutes: 11 * 60 };

  it('REGRESSION: previous-session quote during market hours is stale', () => {
    assert.equal(isStaleSessionQuote({ tradeDate: '2024-03-07' }, inSession), true);
  });

  it('same-session quote is not stale', () => {
    assert.equal(isStaleSessionQuote({ tradeDate: '2024-03-08' }, inSession), false);
  });

  it('pre-open, post-close and holidays do not flag yesterday’s stamp', () => {
    assert.equal(isStaleSessionQuote({ tradeDate: '2024-03-07' }, { ...inSession, totalMinutes: 9 * 60 }), false);
    assert.equal(isStaleSessionQuote({ tradeDate: '2024-03-07' }, { ...inSession, totalMinutes: 16 * 60 }), false);
    assert.equal(isStaleSessionQuote({ tradeDate: '2024-03-07' }, { ...inSession, isTradingDay: false }), false);
  });

  it('no stamp → no evidence → not flagged', () => {
    assert.equal(isStaleSessionQuote({}, inSession), false);
  });
});
