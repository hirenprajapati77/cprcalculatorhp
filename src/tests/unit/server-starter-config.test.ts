import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// server-starter.js starts the server when loaded, so these are source-level guards. The behaviour was verified
// by booting a real standalone build with next.config.ts present (2027-01-01): "[config: compiled]", the
// /market-tools redirect and the security headers all came from the compiled config.
const src = fs.readFileSync(path.join(process.cwd(), 'server-starter.js'), 'utf8');

test('server-starter sets the compiled Next config before requiring next', () => {
  const setAt = src.indexOf('process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(config)');
  const useAt = src.indexOf('const nextConfigSource = useCompiledNextConfig(__dirname);');
  const requireAt = src.indexOf("const next = require('next');");
  assert.ok(setAt > 0, 'sets __NEXT_PRIVATE_STANDALONE_CONFIG');
  assert.ok(useAt > setAt && requireAt > useAt, 'config is set before require("next")');
  assert.equal((src.match(/= require\('next'\)/g) ?? []).length, 1, 'next is required exactly once');
});

test('server-starter reads the config from .next/required-server-files.json', () => {
  assert.match(src, /required-server-files\.json/);
});
