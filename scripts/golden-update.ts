/**
 * Regenerates src/tests/golden/golden-signals.json from the current engine code.
 * Run ONLY when a signal change is intended and approved; commit the JSON diff in the same PR and explain
 * the changed decisions in the PR description.
 *
 *   npm run golden:update
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildGoldenSnapshot } from '../src/tests/golden/golden-engine';

const out = path.join(__dirname, '..', 'src', 'tests', 'golden', 'golden-signals.json');
const snap = buildGoldenSnapshot();
// One record per line: small file, readable per-decision diffs in PRs.
const lines = Object.keys(snap.records)
  .sort()
  .map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(snap.records[k])}`);
fs.writeFileSync(
  out,
  `{\n "fixtureLastDate": ${JSON.stringify(snap.fixtureLastDate)},\n "days": ${snap.days},\n "records": {\n${lines.join(',\n')}\n }\n}\n`
);
console.log(`golden-signals.json written: ${Object.keys(snap.records).length} records (fixture to ${snap.fixtureLastDate})`);
