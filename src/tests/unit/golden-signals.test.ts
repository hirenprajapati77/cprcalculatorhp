/**
 * Golden-days regression: every engine decision on a fixed real-data fixture must match the committed
 * snapshot. A failure means a code change altered signals. If that is intended and approved, run
 * `npm run golden:update`, commit golden-signals.json, and list the changed decisions in the PR.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildGoldenSnapshot, type GoldenSnapshot } from '../golden/golden-engine';

test('golden days: engine decisions unchanged (run `npm run golden:update` only for approved signal changes)', () => {
  const file = path.join(__dirname, '..', 'golden', 'golden-signals.json');
  const expected = JSON.parse(fs.readFileSync(file, 'utf8')) as GoldenSnapshot;
  const actual = JSON.parse(JSON.stringify(buildGoldenSnapshot())) as GoldenSnapshot;
  const keys = new Set([...Object.keys(expected.records), ...Object.keys(actual.records)]);
  const diffs: string[] = [];
  for (const k of [...keys].sort()) {
    const e = JSON.stringify(expected.records[k] ?? null);
    const a = JSON.stringify(actual.records[k] ?? null);
    if (e !== a) diffs.push(`${k}\n    expected ${e.slice(0, 300)}\n    actual   ${a.slice(0, 300)}`);
  }
  assert.equal(
    diffs.length,
    0,
    `${diffs.length} golden decision(s) changed. First ones:\n  ${diffs.slice(0, 12).join('\n  ')}\n` +
      'If intended and approved: npm run golden:update and explain in the PR.'
  );
});

test('golden snapshot covers every engine', () => {
  const snap = buildGoldenSnapshot();
  const vals = Object.entries(snap.records);
  assert.ok(vals.some(([k, v]) => k.startsWith('NIFTY:') && (v as { index?: unknown }).index), 'index scores');
  assert.ok(vals.some(([, v]) => (v as { overnight?: unknown }).overnight), 'BTST/STBT scores');
  assert.ok(vals.some(([k, v]) => k.endsWith(':replay:AFTER') && (v as unknown[]).length > 0), 'intraday replay fires');
  assert.ok(vals.some(([, v]) => (v as { setup?: unknown }).setup), 'trade setups');
});
