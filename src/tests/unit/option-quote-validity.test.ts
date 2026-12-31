import test from 'node:test';
import assert from 'node:assert/strict';
import { TradeJournalService } from '../../services/journal/trade-journal.service';

test('option quotes: only two-sided, uncrossed, within ±2 minutes are usable (memo §5)', () => {
  const t = Date.parse('2026-12-31T09:55:00Z');
  const q = TradeJournalService.optionQuoteProblem;
  assert.equal(q(10, 10.5, t, t), null);
  assert.equal(q(10, 10, t, t), null, 'locked market is fine');
  assert.match(q(null, 10.5, t, t) ?? '', /no bid/);
  assert.match(q(10, 0, t, t) ?? '', /no ask/);
  assert.match(q(10.6, 10.5, t, t) ?? '', /crossed/);
  assert.equal(q(10, 10.5, t - 120_000, t), null, 'exactly 2 minutes is fine');
  assert.match(q(10, 10.5, t - 121_000, t) ?? '', /stale/);
});
