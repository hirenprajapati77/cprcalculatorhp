import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveExecutionMode, isAlertsKillSwitchOn } from '@/lib/execution-mode';
import { TelegramService } from '@/services/alert/telegram.service';

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'tests' || e.name === 'node_modules') continue;
      walk(p, out);
    } else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('execution safety: SHADOW-only platform', () => {
  it('REGRESSION GUARD: no broker order-routing endpoints exist in application code', () => {
    // Any hit here means someone added live-execution code. That requires a reviewed design,
    // owner approval, and the order-state reconciliation / risk limits listed in
    // docs/DEEP_AUDIT_REPORT.md (Phase 12) — update this test only as part of that change.
    const forbidden = [
      /\/api\/v3\/orders/i,
      /\/api\/v3\/multi-order/i,
      /\/api\/v3\/positions/i,
      /\bplace_?order\b/i,
      /\bmodify_?order\b/i,
      /\bexit_?positions?\b/i,
    ];
    const roots = ['src', 'scripts'].map((r) => path.join(process.cwd(), r));
    const hits: string[] = [];
    for (const root of roots) {
      for (const f of walk(root)) {
        const text = fs.readFileSync(f, 'utf8');
        for (const re of forbidden) if (re.test(text)) hits.push(`${path.relative(process.cwd(), f)} ~ ${re}`);
      }
    }
    assert.deepEqual(hits, []);
  });

  it('effective execution mode is always SHADOW; non-SHADOW values are flagged and ignored', () => {
    assert.deepEqual(resolveExecutionMode(undefined), { mode: 'SHADOW', requested: null, overridden: false });
    assert.deepEqual(resolveExecutionMode(' shadow '), { mode: 'SHADOW', requested: 'SHADOW', overridden: false });
    assert.deepEqual(resolveExecutionMode('LIVE'), { mode: 'SHADOW', requested: 'LIVE', overridden: true });
    assert.deepEqual(resolveExecutionMode('paper'), { mode: 'SHADOW', requested: 'PAPER', overridden: true });
  });

  it('kill switch parsing', () => {
    for (const v of ['1', 'true', 'TRUE', ' yes ', 'on']) assert.equal(isAlertsKillSwitchOn(v), true);
    for (const v of [undefined, '', '0', 'false', 'off', 'nope']) assert.equal(isAlertsKillSwitchOn(v), false);
  });
});

describe('execution safety: ALERTS_KILL_SWITCH stops Telegram before any network I/O', () => {
  const original = process.env.ALERTS_KILL_SWITCH;
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    if (original === undefined) delete process.env.ALERTS_KILL_SWITCH;
    else process.env.ALERTS_KILL_SWITCH = original;
    globalThis.fetch = originalFetch;
  });

  it('returns kill_switch and never calls fetch', async () => {
    process.env.ALERTS_KILL_SWITCH = 'true';
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('{}');
    }) as typeof fetch;
    const r = await TelegramService.sendMessage('test', '123', 'token');
    assert.deepEqual(r, { ok: false, reason: 'kill_switch' });
    assert.equal(called, false);
  });

  it('sends normally when the switch is off', async () => {
    delete process.env.ALERTS_KILL_SWITCH;
    let called = 0;
    globalThis.fetch = (async () => {
      called++;
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    const r = await TelegramService.sendMessage('test', '123', 'token');
    assert.equal(r.ok, true);
    assert.equal(called, 1);
  });
});
