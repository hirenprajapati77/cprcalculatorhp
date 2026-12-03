import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchWithDeadline } from '@/lib/fetch-with-deadline';

/** Local server: `/stall` sends headers + partial body and then never finishes. */
async function withServer<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    if (req.url === '/stall') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"s":"ok","d":[');
      return; // never end
    }
    if (req.url === '/nocontent') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(503, { 'content-type': 'application/json', 'x-test': '1' });
    res.end('{"s":"error","code":503}');
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe('fetchWithDeadline', () => {
  it('REGRESSION: aborts when headers arrive but the body stalls', async () => {
    await withServer(async (base) => {
      const t0 = Date.now();
      await assert.rejects(fetchWithDeadline(`${base}/stall`, {}, 300));
      assert.ok(Date.now() - t0 < 3000, 'deadline must bound the body read');
    });
  });

  it('old pattern (timer cleared after headers) would have hung on the same server', async () => {
    await withServer(async (base) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 300);
      const res = await fetch(`${base}/stall`, { signal: controller.signal });
      clearTimeout(timer); // ← the defect: body read now has no deadline
      const outcome = await Promise.race([
        res.json().then(() => 'resolved', () => 'rejected'),
        new Promise((r) => setTimeout(() => r('still-hanging'), 800)),
      ]);
      assert.equal(outcome, 'still-hanging');
      await res.body?.cancel().catch(() => {});
    });
  });

  it('preserves status, headers and JSON body for non-2xx responses', async () => {
    await withServer(async (base) => {
      const res = await fetchWithDeadline(`${base}/err`, {}, 2000);
      assert.equal(res.status, 503);
      assert.equal(res.ok, false);
      assert.equal(res.headers.get('x-test'), '1');
      assert.deepEqual(await res.json(), { s: 'error', code: 503 });
    });
  });

  it('handles null-body statuses (204)', async () => {
    await withServer(async (base) => {
      const res = await fetchWithDeadline(`${base}/nocontent`, {}, 2000);
      assert.equal(res.status, 204);
    });
  });

  it('honours a caller-supplied abort signal', async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(fetchWithDeadline('http://127.0.0.1:9/', { signal: ac.signal }, 5000));
  });

  it('enforces the deadline even when a mocked body ignores the signal', async () => {
    const neverBody = (async () =>
      ({ status: 200, statusText: 'OK', headers: new Headers(), arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) }) as unknown as Response);
    await assert.rejects(fetchWithDeadline('http://x/', {}, 100, neverBody));
  });

  it('passes through non-standard response-likes (test doubles) unchanged', async () => {
    const fake = { ok: true, status: 200, json: async () => ({ a: 1 }) };
    const res = await fetchWithDeadline('http://x/', {}, 1000, (async () => fake) as unknown as typeof fetch);
    assert.equal(res as unknown, fake);
  });
});
