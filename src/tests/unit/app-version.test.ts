import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAppVersion } from '@/lib/app-version';

test('resolveAppVersion: explicit wins; else package version + build id; else unknown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appver-'));
  const saved = process.env.npm_package_version;
  delete process.env.npm_package_version;
  try {
    assert.equal(resolveAppVersion('2.0.0', dir), '2.0.0');
    assert.equal(resolveAppVersion(undefined, dir), 'unknown');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    assert.equal(resolveAppVersion(undefined, dir), '0.1.0');
    fs.mkdirSync(path.join(dir, '.next'));
    fs.writeFileSync(path.join(dir, '.next', 'BUILD_ID'), '4a768cbb0fce\n');
    assert.equal(resolveAppVersion(undefined, dir), '0.1.0 (build 4a768cbb0fce)');
    fs.writeFileSync(path.join(dir, 'package.json'), '{not json');
    assert.equal(resolveAppVersion(undefined, dir), 'build 4a768cbb0fce');
  } finally {
    if (saved === undefined) delete process.env.npm_package_version;
    else process.env.npm_package_version = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
