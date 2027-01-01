import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeVersionWarning } from '@/lib/node-version-check';

test('warns on Node older than 22, silent on 22+', () => {
  assert.match(nodeVersionWarning('v20.19.5') ?? '', /Node v20\.19\.5.*>= 22/);
  assert.match(nodeVersionWarning('v18.0.0') ?? '', /Node 18 no longer/);
  assert.equal(nodeVersionWarning('v22.11.0'), null);
  assert.equal(nodeVersionWarning('v24.1.0'), null);
  assert.equal(nodeVersionWarning('garbage'), null);
});
