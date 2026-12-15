import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GET } from '@/app/api/market-status/route';

describe('GET /api/market-status', () => {
  it('includes btstDiscoveryWindow matching the active market profile (CONTINUOUS => 15:10–15:25)', async () => {
    const prev = process.env.MARKET_PROFILE;
    process.env.MARKET_PROFILE = 'CONTINUOUS';
    try {
      const res = await GET();
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.marketProfile, 'CONTINUOUS');
      assert.ok('cashSessionState' in body);
      assert.ok('isMarketOpen' in body);
      assert.ok('sessionState' in body);
      assert.deepEqual(body.btstDiscoveryWindow, {
        start: '15:10',
        end: '15:25',
      });
    } finally {
      if (prev === undefined) delete process.env.MARKET_PROFILE;
      else process.env.MARKET_PROFILE = prev;
    }
  });
});
