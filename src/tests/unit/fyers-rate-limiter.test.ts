import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireFyersRateSlot,
  getFyersMaxRps,
  getFyersMaxRpm,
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

test('getFyersMaxRpm defaults to 45 and clamps FYERS_MAX_RPM to 10..50', () => {
  const prev = process.env.FYERS_MAX_RPM;
  try {
    delete process.env.FYERS_MAX_RPM;
    assert.equal(getFyersMaxRpm(), 45);

    process.env.FYERS_MAX_RPM = '5';
    assert.equal(getFyersMaxRpm(), 10);

    process.env.FYERS_MAX_RPM = '100';
    assert.equal(getFyersMaxRpm(), 50);

    process.env.FYERS_MAX_RPM = '40';
    assert.equal(getFyersMaxRpm(), 40);

    process.env.FYERS_MAX_RPM = 'bad';
    assert.equal(getFyersMaxRpm(), 45);
  } finally {
    if (prev === undefined) delete process.env.FYERS_MAX_RPM;
    else process.env.FYERS_MAX_RPM = prev;
  }
});

test('acquireFyersRateSlot never schedules more than N calls in any 1s window', async () => {
  const prevRps = process.env.FYERS_MAX_RPS;
  const prevRpm = process.env.FYERS_MAX_RPM;
  process.env.FYERS_MAX_RPS = '4';
  process.env.FYERS_MAX_RPM = '45';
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
      const ok = await acquireFyersRateSlot();
      assert.equal(ok, true);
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
    if (prevRps === undefined) delete process.env.FYERS_MAX_RPS;
    else process.env.FYERS_MAX_RPS = prevRps;
    if (prevRpm === undefined) delete process.env.FYERS_MAX_RPM;
    else process.env.FYERS_MAX_RPM = prevRpm;
  }
});

test('acquireFyersRateSlot refuses optional calls when minute window reaches (RPM - 10), essential still allowed', async () => {
  const prevRps = process.env.FYERS_MAX_RPS;
  const prevRpm = process.env.FYERS_MAX_RPM;
  process.env.FYERS_MAX_RPS = '5';
  process.env.FYERS_MAX_RPM = '15'; // optional cap = 15 - 10 = 5
  __resetFyersRateLimiterForTests();

  const origNow = Date.now;
  const origSetTimeout = global.setTimeout;
  let fakeNow = 2_000_000;

  Date.now = () => fakeNow;
  global.setTimeout = ((fn: () => void, ms?: number) => {
    fakeNow += Math.max(0, ms ?? 0);
    fn();
    return 0 as unknown as NodeJS.Timeout;
  }) as typeof setTimeout;

  try {
    for (let i = 0; i < 5; i++) {
      assert.equal(await acquireFyersRateSlot({ priority: 'optional' }), true);
    }
    // 6th optional call in the same minute must return false immediately.
    assert.equal(await acquireFyersRateSlot({ priority: 'optional' }), false);
    // Essential calls must still succeed.
    assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true);
  } finally {
    Date.now = origNow;
    global.setTimeout = origSetTimeout;
    __resetFyersRateLimiterForTests();
    if (prevRps === undefined) delete process.env.FYERS_MAX_RPS;
    else process.env.FYERS_MAX_RPS = prevRps;
    if (prevRpm === undefined) delete process.env.FYERS_MAX_RPM;
    else process.env.FYERS_MAX_RPM = prevRpm;
  }
});
