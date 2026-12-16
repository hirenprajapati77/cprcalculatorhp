import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  checkMarketToolsRateLimit,
  runWithMarketToolsGuard,
  _resetMarketToolsGuardForTesting,
} from '../../lib/market-tools-guard';

describe('market-tools-guard', () => {
  beforeEach(() => {
    _resetMarketToolsGuardForTesting();
  });

  it('fails open when Redis is unavailable', async () => {
    const req = new NextRequest('http://localhost:3000/api/market-tools/breadth');
    const res = await checkMarketToolsRateLimit(req, { isRedisUp: false });
    assert.equal(res.allowed, true);
  });

  it('caches computed JSON in LRU and skips service call on cache hit', async () => {
    let calls = 0;
    const compute = async () => {
      calls++;
      return { success: true, data: { count: calls } };
    };

    const req1 = new NextRequest('http://localhost:3000/api/market-tools/breadth?limit=50&unused=foo');
    const res1 = await runWithMarketToolsGuard(req1, 'breadth', compute, { cacheParams: { limit: 50 } });
    assert.equal(res1.status, 200);
    assert.equal(calls, 1);

    const req2 = new NextRequest('http://localhost:3000/api/market-tools/breadth?limit=50&unused=bar');
    const res2 = await runWithMarketToolsGuard(req2, 'breadth', compute, { cacheParams: { limit: 50 } });
    assert.equal(res2.status, 200);
    assert.equal(calls, 1); // cache hit despite unknown query param varying
  });

  it('returns 429 with Retry-After when rate limit is exceeded', async () => {
    const req = new NextRequest('http://localhost:3000/api/market-tools/breadth', {
      headers: { 'x-real-ip': '10.0.0.1' },
    });
    const res = await checkMarketToolsRateLimit(req, { limit: 0, isRedisUp: true });
    assert.equal(res.allowed, false);
    assert.equal(res.retryAfterSeconds, 60);
  });
});
