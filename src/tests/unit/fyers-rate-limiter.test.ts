import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireFyersRateSlot,
  getFyersMaxRps,
  __resetFyersRateLimiterForTests,
} from '@/lib/fyers-rate-limiter';

test('getFyersMaxRps defaults to 4 and clamps FYERS_MAX_RPS to 1..5', () => {
  const prev = process.env.FYERS_MAX_RPS;
  try {
    delete process.env.FYERS_MAX_RPS;
    assert.equal(getFyersMaxRps(), 4);

    process.env.FYERS_MAX_RPS = '0';
    assert.equal(getFyersMaxRps(), 1);

    process.env.FYERS_MAX_RPS = '99';
    assert.equal(getFyersMaxRps(), 5);

    process.env.FYERS_MAX_RPS = '3';
    assert.equal(getFyersMaxRps(), 3);

    process.env.FYERS_MAX_RPS = 'invalid';
    assert.equal(getFyersMaxRps(), 4);
  } finally {
    if (prev === undefined) delete process.env.FYERS_MAX_RPS;
    else process.env.FYERS_MAX_RPS = prev;
  }
});

test('acquireFyersRateSlot never schedules more than N calls in any 1s window', async () => {
  const prev = process.env.FYERS_MAX_RPS;
  process.env.FYERS_MAX_RPS = '4';
  __resetFyersRateLimiterForTests();

  const origNow = Date.now;
  const origSetTimeout = global.setTimeout;
  let fakeNow = 1_000_000;
  const scheduledTimes: number[] = [];

  Date.now = () => fakeNow;
  global.setTimeout = ((fn: () => void, ms?: number) => {
    fakeNow += Math.max(0, ms ?? 0);
    fn();
    return 0 as unknown as NodeJS.Timeout;
  }) as typeof setTimeout;

  try {
    for (let i = 0; i < 8; i++) {
      await acquireFyersRateSlot();
      scheduledTimes.push(fakeNow);
    }
    for (let i = 0; i < scheduledTimes.length; i++) {
      const windowEnd = scheduledTimes[i] + 1000;
      const inWindow = scheduledTimes.filter((t) => t >= scheduledTimes[i] && t < windowEnd);
      assert.ok(
        inWindow.length <= 4,
        `Expected <= 4 calls in 1s window starting at ${scheduledTimes[i]}, got ${inWindow.length}`
      );
    }
  } finally {
    Date.now = origNow;
    global.setTimeout = origSetTimeout;
    __resetFyersRateLimiterForTests();
    if (prev === undefined) delete process.env.FYERS_MAX_RPS;
    else process.env.FYERS_MAX_RPS = prev;
  }
});
