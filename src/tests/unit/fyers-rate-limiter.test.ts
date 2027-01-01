import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireFyersRateSlot,
  getFyersMaxRps,
  getFyersMaxRpm,
  getFyersMaxRpd,
  getFyersDailyUsage,
  requireFyersRateSlot,
  FyersBudgetExhaustedError,
  __resetFyersRateLimiterForTests,
  __setFyersDailyPersistenceForTests,
  reportFyersRateLimitHit,
  isFyersRateLimitPaused,
  __setFyersRateLimitPauseMsForTests,
  __fyersBudgetWarnedForTests,
} from '@/lib/fyers-rate-limiter';

test('getFyersMaxRps defaults to 3 and clamps FYERS_MAX_RPS to 1..5', () => {
  const prev = process.env.FYERS_MAX_RPS;
  try {
    delete process.env.FYERS_MAX_RPS;
    assert.equal(getFyersMaxRps(), 3);

    process.env.FYERS_MAX_RPS = '0';
    assert.equal(getFyersMaxRps(), 1);

    process.env.FYERS_MAX_RPS = '99';
    assert.equal(getFyersMaxRps(), 5);

    process.env.FYERS_MAX_RPS = '4';
    assert.equal(getFyersMaxRps(), 4);

    process.env.FYERS_MAX_RPS = 'invalid';
    assert.equal(getFyersMaxRps(), 3);
  } finally {
    if (prev === undefined) delete process.env.FYERS_MAX_RPS;
    else process.env.FYERS_MAX_RPS = prev;
  }
});

test('getFyersMaxRpm defaults to 40 and clamps FYERS_MAX_RPM to 10..50', () => {
  const prev = process.env.FYERS_MAX_RPM;
  try {
    delete process.env.FYERS_MAX_RPM;
    assert.equal(getFyersMaxRpm(), 40);

    process.env.FYERS_MAX_RPM = '5';
    assert.equal(getFyersMaxRpm(), 10);

    process.env.FYERS_MAX_RPM = '100';
    assert.equal(getFyersMaxRpm(), 50);

    process.env.FYERS_MAX_RPM = '45';
    assert.equal(getFyersMaxRpm(), 45);

    process.env.FYERS_MAX_RPM = 'bad';
    assert.equal(getFyersMaxRpm(), 40);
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

test('getFyersMaxRpd defaults to 4600 and clamps FYERS_MAX_RPD to 100..500000', () => {
  const prev = process.env.FYERS_MAX_RPD;
  try {
    delete process.env.FYERS_MAX_RPD;
    assert.equal(getFyersMaxRpd(), 4600);
    process.env.FYERS_MAX_RPD = '5';
    assert.equal(getFyersMaxRpd(), 100);
    process.env.FYERS_MAX_RPD = '9999999';
    assert.equal(getFyersMaxRpd(), 500000);
    process.env.FYERS_MAX_RPD = 'x';
    assert.equal(getFyersMaxRpd(), 4600);
  } finally {
    if (prev === undefined) delete process.env.FYERS_MAX_RPD;
    else process.env.FYERS_MAX_RPD = prev;
  }
});

test('daily budget: optional stops at 80%, essential at 92%, reserved at 100%', async () => {
  const prev = { rpd: process.env.FYERS_MAX_RPD, rps: process.env.FYERS_MAX_RPS, rpm: process.env.FYERS_MAX_RPM };
  process.env.FYERS_MAX_RPD = '100';
  process.env.FYERS_MAX_RPS = '5';
  process.env.FYERS_MAX_RPM = '50';
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  const realNow = Date.now;
  let fake = realNow();
  // Advance the clock 2s per call so the per-second / per-minute windows never delay the test.
  Date.now = () => fake;
  try {
    for (let i = 0; i < 80; i++) {
      fake += 2_000;
      assert.equal(await acquireFyersRateSlot({ priority: i % 2 ? 'optional' : 'essential' }), true, `call ${i}`);
    }
    fake += 2_000;
    assert.equal(await acquireFyersRateSlot({ priority: 'optional' }), false, 'optional refused at 80%');
    for (let i = 80; i < 92; i++) {
      fake += 2_000;
      assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true, `essential ${i}`);
    }
    fake += 2_000;
    assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), false, 'essential refused at 92%');
    for (let i = 92; i < 100; i++) {
      fake += 2_000;
      assert.equal(await acquireFyersRateSlot({ priority: 'reserved' }), true, `reserved ${i}`);
    }
    fake += 2_000;
    assert.equal(await acquireFyersRateSlot({ priority: 'reserved' }), false, 'reserved refused at 100%');
    await assert.rejects(() => requireFyersRateSlot(), FyersBudgetExhaustedError);
    const usage = getFyersDailyUsage();
    assert.equal(usage.used, 100);
    assert.equal(usage.refused, 4);
    assert.equal(usage.budget, 100);
  } finally {
    Date.now = realNow;
    __resetFyersRateLimiterForTests();
    for (const [k, v] of [['FYERS_MAX_RPD', prev.rpd], ['FYERS_MAX_RPS', prev.rps], ['FYERS_MAX_RPM', prev.rpm]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('daily budget resets on a new IST day', async () => {
  const prev = process.env.FYERS_MAX_RPD;
  process.env.FYERS_MAX_RPD = '100';
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  const realNow = Date.now;
  // 2027-01-04 10:00 IST
  let fake = Date.UTC(2027, 0, 4, 4, 30);
  Date.now = () => fake;
  try {
    for (let i = 0; i < 100; i++) {
      fake += 2_000;
      await acquireFyersRateSlot({ priority: 'reserved' });
    }
    fake += 2_000;
    assert.equal(await acquireFyersRateSlot(), false);
    fake = Date.UTC(2027, 0, 5, 3, 0); // next day 08:30 IST
    assert.equal(await acquireFyersRateSlot(), true);
    assert.equal(getFyersDailyUsage().used, 1);
  } finally {
    Date.now = realNow;
    __resetFyersRateLimiterForTests();
    if (prev === undefined) delete process.env.FYERS_MAX_RPD;
    else process.env.FYERS_MAX_RPD = prev;
  }
});

test('B4: daily count hydration retries until Redis is ready (PM2 restart with Redis still connecting)', async () => {
  const { _setRedisForTesting } = await import('@/lib/redis');
  __setFyersDailyPersistenceForTests(true);
  __resetFyersRateLimiterForTests();
  const realNow = Date.now;
  let fake = Date.UTC(2027, 0, 4, 4, 0); // 09:30 IST
  Date.now = () => fake;
  const fakeRedis = { status: 'connecting', get: async () => '1200', eval: async () => 1 };
  _setRedisForTesting(fakeRedis as never);
  try {
    // Redis not ready: calls proceed, count is local only, hydration NOT marked done.
    fake += 2_000;
    await acquireFyersRateSlot();
    assert.equal(getFyersDailyUsage().used, 1);
    // Redis becomes ready; next acquire after the retry interval adopts the Redis count.
    fakeRedis.status = 'ready';
    fake += 6_000;
    await acquireFyersRateSlot();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(getFyersDailyUsage().used, 1200, 'adopted the higher Redis count after Redis became ready');
  } finally {
    Date.now = realNow;
    _setRedisForTesting(null);
    __setFyersDailyPersistenceForTests(false);
    __resetFyersRateLimiterForTests();
  }
});

test('429 guard (2026-12-29): a hit pauses optional calls for 60s, dedupes within 5s, and halves pacing from the 2nd hit', async () => {
  const prev = { rps: process.env.FYERS_MAX_RPS, rpm: process.env.FYERS_MAX_RPM };
  process.env.FYERS_MAX_RPS = '4';
  process.env.FYERS_MAX_RPM = '45';
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  const realNow = Date.now;
  let fake = realNow();
  Date.now = () => fake;
  try {
    assert.deepEqual(reportFyersRateLimitHit('test'), { hitsToday: 1, conservative: false });
    assert.equal(isFyersRateLimitPaused(), true);
    assert.equal(await acquireFyersRateSlot({ priority: 'optional' }), false, 'optional skipped during the pause');
    assert.equal(getFyersDailyUsage().used, 0, 'a skipped call is not counted');

    fake += 2_000;
    assert.deepEqual(reportFyersRateLimitHit('same response, second layer'), { hitsToday: 1, conservative: false }, 'deduped within 5s');

    fake += 61_000;
    assert.equal(isFyersRateLimitPaused(), false);
    assert.equal(await acquireFyersRateSlot({ priority: 'optional' }), true, 'optional allowed after the pause');

    fake += 10_000;
    assert.deepEqual(reportFyersRateLimitHit('test'), { hitsToday: 2, conservative: true });
    const usage = getFyersDailyUsage();
    assert.equal(usage.rateLimitHits, 2);
    assert.equal(usage.conservative, true);

    // After the pause, conservative pacing: 4 rps halved to 2 -> two back-to-back calls are >= 500 ms apart.
    fake += 61_000;
    assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true);
    const t0 = realNow();
    assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true);
    assert.ok(realNow() - t0 >= 450, `second call waited ${realNow() - t0} ms`);
  } finally {
    Date.now = realNow;
    __resetFyersRateLimiterForTests();
    for (const [k, v] of [['FYERS_MAX_RPS', prev.rps], ['FYERS_MAX_RPM', prev.rpm]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('429 guard: a call already queued when a new 429 arrives waits for the pause instead of reaching Fyers', async () => {
  const prev = { rps: process.env.FYERS_MAX_RPS, rpm: process.env.FYERS_MAX_RPM };
  process.env.FYERS_MAX_RPS = '2'; // 500 ms between calls
  process.env.FYERS_MAX_RPM = '45';
  const { cache } = await import('@/lib/redis');
  const origIncr = cache.incr;
  let redisIncrCalls = 0;
  cache.incr = (async (key: string) => {
    if (key.startsWith('fyers:data-calls:')) redisIncrCalls++;
    return redisIncrCalls;
  }) as typeof cache.incr;
  __setFyersDailyPersistenceForTests(true);
  __resetFyersRateLimiterForTests();
  __setFyersRateLimitPauseMsForTests(1_000);
  try {
    const t0 = Date.now();
    assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true); // immediate
    const queued = acquireFyersRateSlot({ priority: 'essential' }); // scheduled ~+500 ms
    const queuedOptional = acquireFyersRateSlot({ priority: 'optional' }); // scheduled ~+1000 ms
    await new Promise((r) => setTimeout(r, 100));
    reportFyersRateLimitHit('test'); // pause until ~+1100 ms
    assert.equal(await queued, true);
    assert.ok(Date.now() - t0 >= 1_050, `queued essential call ran at +${Date.now() - t0} ms, inside the pause`);
    assert.equal(await queuedOptional, false, 'a queued optional call is dropped when the pause outlasts its slot');
    // Only the 2 actually granted calls (immediate + re-acquired essential) must hit Redis — never abandoned reservations.
    assert.equal(redisIncrCalls, 2, `expected 2 Redis daily increments, got ${redisIncrCalls}`);
    assert.equal(getFyersDailyUsage().used, 2);
  } finally {
    cache.incr = origIncr;
    __setFyersDailyPersistenceForTests(false);
    __resetFyersRateLimiterForTests();
    for (const [k, v] of [['FYERS_MAX_RPS', prev.rps], ['FYERS_MAX_RPM', prev.rpm]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('daily budget warning fires once when granted calls reach 70%', async () => {
  const prev = { rpd: process.env.FYERS_MAX_RPD, rps: process.env.FYERS_MAX_RPS, rpm: process.env.FYERS_MAX_RPM };
  process.env.FYERS_MAX_RPD = '100';
  process.env.FYERS_MAX_RPS = '5';
  process.env.FYERS_MAX_RPM = '50';
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  const realNow = Date.now;
  let fake = realNow();
  Date.now = () => fake;
  try {
    for (let i = 0; i < 69; i++) {
      fake += 2_000;
      await acquireFyersRateSlot({ priority: 'essential' });
    }
    assert.equal(__fyersBudgetWarnedForTests(), false, 'no warning below 70%');
    fake += 2_000;
    await acquireFyersRateSlot({ priority: 'essential' });
    assert.equal(__fyersBudgetWarnedForTests(), true, 'warning at 70 of 100');
  } finally {
    Date.now = realNow;
    __resetFyersRateLimiterForTests();
    for (const [k, v] of [['FYERS_MAX_RPD', prev.rpd], ['FYERS_MAX_RPS', prev.rps], ['FYERS_MAX_RPM', prev.rpm]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('a call queued across midnight IST is counted on the new day', async () => {
  const prev = { rpd: process.env.FYERS_MAX_RPD, rps: process.env.FYERS_MAX_RPS, rpm: process.env.FYERS_MAX_RPM };
  process.env.FYERS_MAX_RPD = '100';
  process.env.FYERS_MAX_RPS = '1';
  process.env.FYERS_MAX_RPM = '50';
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  const realNow = Date.now;
  // 23:59:59.500 IST on 2026-12-31 = 18:29:59.500Z
  let fake = Date.parse('2026-12-31T18:29:59.500Z');
  Date.now = () => fake;
  try {
    assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true); // granted immediately on 12-31
    const queued = acquireFyersRateSlot({ priority: 'essential' }); // must wait ~1s -> crosses midnight
    fake += 1_000;
    assert.equal(await queued, true);
    const usage = getFyersDailyUsage();
    assert.equal(usage.day, '2027-01-01');
    assert.equal(usage.used, 1, 'the queued call counts on the new day');
  } finally {
    Date.now = realNow;
    __resetFyersRateLimiterForTests();
    for (const [k, v] of [['FYERS_MAX_RPD', prev.rpd], ['FYERS_MAX_RPS', prev.rps], ['FYERS_MAX_RPM', prev.rpm]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('429 stacking: 3 distinct hits (>5s apart) while 20 essential calls are queued — none granted during pause, all drain within bound', async () => {
  const prev = { rps: process.env.FYERS_MAX_RPS, rpm: process.env.FYERS_MAX_RPM };
  process.env.FYERS_MAX_RPS = '5'; // halved to 2 rps (500ms) after hit #2
  process.env.FYERS_MAX_RPM = '50'; // halved to 25 rpm after hit #2
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  const pauseMs = 300;
  __setFyersRateLimitPauseMsForTests(pauseMs);
  const realNow = Date.now;
  let clockOffsetMs = 0;
  Date.now = () => realNow() + clockOffsetMs;
  try {
    const startMs = realNow();
    const pauseWindows: Array<{ start: number; end: number }> = [];
    const grantedAt: number[] = [];

    const queued = Array.from({ length: 20 }, () =>
      acquireFyersRateSlot({ priority: 'essential' }).then((ok) => {
        grantedAt.push(Date.now());
        return ok;
      })
    );

    // Fire 3 distinct hits (>5s apart in limiter clock) while the queue is waiting.
    for (let h = 1; h <= 3; h++) {
      await new Promise((r) => setTimeout(r, 80));
      if (h > 1) clockOffsetMs += 6_000;
      const hitAt = Date.now();
      const res = reportFyersRateLimitHit(`stack-test-${h}`);
      assert.equal(res.hitsToday, h, `hit #${h} must not be deduped`);
      assert.equal(res.conservative, h >= 2);
      pauseWindows.push({ start: hitAt, end: hitAt + pauseMs });
    }

    const results = await Promise.all(queued);
    const drainMs = realNow() - startMs;

    assert.equal(results.length, 20);
    assert.ok(results.every((r) => r === true), 'all 20 queued essential calls must be granted');
    for (const ts of grantedAt) {
      for (const w of pauseWindows) {
        assert.ok(!(ts >= w.start && ts < w.end), `call granted at ${ts} inside pause window [${w.start}, ${w.end})`);
      }
    }
    // Bound: 3 pauses * 300ms + 20 calls at halved 2 rps (~10s) + scheduling slack => comfortably < 20s.
    assert.ok(drainMs < 20_000, `drain exceeded 20s bound: ${drainMs}ms`);
    assert.equal(getFyersDailyUsage().used, 20);
    assert.equal(getFyersDailyUsage().rateLimitHits, 3);
    assert.equal(getFyersDailyUsage().conservative, true);
  } finally {
    Date.now = realNow;
    __resetFyersRateLimiterForTests();
    for (const [k, v] of [['FYERS_MAX_RPS', prev.rps], ['FYERS_MAX_RPM', prev.rpm]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('conservative mode halves effective rps and rpm, and resets at IST midnight roll', async () => {
  const prev = { rps: process.env.FYERS_MAX_RPS, rpm: process.env.FYERS_MAX_RPM, rpd: process.env.FYERS_MAX_RPD };
  process.env.FYERS_MAX_RPS = '4'; // halved -> 2 rps (500ms)
  process.env.FYERS_MAX_RPM = '40'; // halved -> 20 rpm (optional cap -> 20 - 10 = 10)
  process.env.FYERS_MAX_RPD = '500';
  __setFyersDailyPersistenceForTests(false);
  __resetFyersRateLimiterForTests();
  __setFyersRateLimitPauseMsForTests(0);
  const realNow = Date.now;
  let fake = Date.parse('2026-12-31T10:00:00.000Z'); // 15:30 IST
  Date.now = () => fake;
  try {
    assert.deepEqual(reportFyersRateLimitHit('h1'), { hitsToday: 1, conservative: false });
    fake += 6_000;
    assert.deepEqual(reportFyersRateLimitHit('h2'), { hitsToday: 2, conservative: true });

    // Confirm halved RPM: with conservative=true, rpm=20 -> optionalCap = 20 - 10 = 10.
    for (let i = 0; i < 10; i++) {
      fake += 1_000;
      assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true);
    }
    fake += 1_000;
    assert.equal(
      await acquireFyersRateSlot({ priority: 'optional' }),
      false,
      'optional must be refused once halved RPM optional cap (10) is reached'
    );

    // Confirm halved RPS: two back-to-back essential calls are spaced >= 500ms (2 rps, not 250ms / 4 rps).
    assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true);
    const t0 = realNow();
    assert.equal(await acquireFyersRateSlot({ priority: 'essential' }), true);
    const elapsed = realNow() - t0;
    assert.ok(elapsed >= 450, `expected >= 450ms spacing at halved 2 rps, got ${elapsed}ms`);

    // Roll across IST midnight (2026-12-31 18:30:01Z = 2027-01-01 00:00:01 IST).
    fake = Date.parse('2026-12-31T18:30:01.000Z');
    const afterMidnight = getFyersDailyUsage();
    assert.equal(afterMidnight.day, '2027-01-01');
    assert.equal(afterMidnight.rateLimitHits, 0, 'rateLimitHits resets at IST midnight');
    assert.equal(afterMidnight.conservative, false, 'conservative halving resets at IST midnight');
  } finally {
    Date.now = realNow;
    __resetFyersRateLimiterForTests();
    for (const [k, v] of [['FYERS_MAX_RPS', prev.rps], ['FYERS_MAX_RPM', prev.rpm], ['FYERS_MAX_RPD', prev.rpd]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
