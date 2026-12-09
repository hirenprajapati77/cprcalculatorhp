import test from 'node:test';
import assert from 'node:assert/strict';
import { inferCprJournalDirection } from '../../lib/cpr-direction';

test('inferCprJournalDirection handles 2dp entry vs raw float bc/tc', () => {
  assert.equal(
    inferCprJournalDirection({ entry: 513.65, bc: 513.6499, tc: 520, sl: null, target: null }),
    'SHORT'
  );
  assert.equal(
    inferCprJournalDirection({ entry: 520.0, bc: 513.65, tc: 520.0001, sl: null, target: null }),
    'LONG'
  );
});

test('inferCprJournalDirection uses SL/target geometry for RANGE pivot and defaults entry<=0 to LONG', () => {
  assert.equal(
    inferCprJournalDirection({ entry: 500, bc: 500, tc: 500, sl: 505, target: 490 }),
    'SHORT'
  );
  assert.equal(
    inferCprJournalDirection({ entry: 500, bc: 500, tc: 500, sl: 495, target: 510 }),
    'LONG'
  );
  assert.equal(
    inferCprJournalDirection({ entry: 0, bc: 500, tc: 520, sl: 505, target: 490 }),
    'LONG'
  );
});
