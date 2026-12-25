import test from 'node:test';
import assert from 'node:assert/strict';
import { assessAlertEntry, describeAlertEntry, formatIstMinute } from '../../lib/alert-entry-context';

test('ICICIPRULI 23 Dec breakdown: CMP 1.1% below entry, RR at CMP 1:0.3 -> wait for retest, watch only', () => {
  const ctx = assessAlertEntry({
    direction: 'SHORT', ltp: 443.2, entry: 448.21, sl: 453.15, target: 439.97, target2: 434.03, nowMinute: 730, // 12:10
  });
  assert.equal(ctx.state, 'WAIT_RETEST');
  assert.equal(ctx.distancePct, 1.12);
  assert.equal(ctx.rrAtCmp, 0.32);
  assert.equal(ctx.rr2AtCmp, 0.92);
  assert.equal(ctx.watchOnly, true);
  assert.equal(ctx.validUntilMinute, 790);
  const lines = describeAlertEntry(ctx, 448.21, 443.2, 'SHORT');
  assert.match(lines[0]!, /CMP is 1\.1% below entry\. Limit order at ₹448\.21 only; cancel if not filled by 1:10 pm/);
  assert.match(lines[1]!, /RR if entered at CMP: 1:0\.3 \(T1\) \/ 1:0\.9 \(T2\)/);
  assert.match(lines[2]!, /WATCH ONLY/);
});

test('price at entry: no watch-only label when RR is fine', () => {
  const ctx = assessAlertEntry({ direction: 'LONG', ltp: 100.1, entry: 100, sl: 99, target: 102, nowMinute: 600 });
  assert.equal(ctx.state, 'AT_ENTRY');
  assert.equal(ctx.watchOnly, false);
  assert.match(describeAlertEntry(ctx, 100, 100.1, 'LONG')[0]!, /at the entry zone/);
});

test('long chased slightly past entry with good RR at CMP is not watch-only', () => {
  const ctx = assessAlertEntry({ direction: 'LONG', ltp: 100.5, entry: 100, sl: 99.5, target: 103, nowMinute: 600 });
  assert.equal(ctx.state, 'WAIT_RETEST');
  assert.equal(ctx.rrAtCmp, 2.5);
  assert.equal(ctx.watchOnly, false);
});

test('through stop / target reached / late validity cap', () => {
  assert.equal(assessAlertEntry({ direction: 'LONG', ltp: 98, entry: 100, sl: 99, target: 103, nowMinute: 600 }).state, 'BEYOND_STOP');
  assert.equal(assessAlertEntry({ direction: 'SHORT', ltp: 95, entry: 100, sl: 101, target: 96, nowMinute: 600 }).state, 'TARGET_REACHED');
  const late = assessAlertEntry({ direction: 'LONG', ltp: 101, entry: 100, sl: 99, target: 104, nowMinute: 880 });
  assert.equal(late.validUntilMinute, 900);
  const veryLate = assessAlertEntry({ direction: 'LONG', ltp: 101, entry: 100, sl: 99, target: 104, nowMinute: 905 });
  assert.equal(veryLate.validUntilMinute, null);
  assert.equal(formatIstMinute(790), '1:10 pm');
  assert.equal(formatIstMinute(555), '9:15 am');
});
