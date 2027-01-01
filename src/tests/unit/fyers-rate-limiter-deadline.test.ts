import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireFyersRateSlot,
  acquireFyersRateSlotDetailed,
  requireFyersRateSlot,
  runWithFyersDeadline,
  currentFyersDeadline,
  getFyersDailyUsage,
  reportFyersRateLimitHit,
  FyersBudgetExhaustedError,
  FyersWaitDeadlineError,
  __resetFyersRateLimiterForTests,
  __setFyersDailyPersistenceForTests,
  __setFyersRateLimitPauseMsForTests,
} from '@/lib/fyers-rate-limiter';
import { jobFyersDeadlineMarginMs } from '@/services/scheduler/market-cron.scheduler';

function withEnv(rps: string, rpm: string, fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    const prev = { rps: process.env.FYERS_MAX_RPS, rpm: process.env.FYERS_MAX_RPM, rpd: process.env.FYERS_MAX_RPD };
    process.env.FYERS_MAX_RPS = rps;
    process.env.FYERS_MAX_RPM = rpm;
    process.env.FYERS_MAX_RPD = '4600';
    __setFyersDailyPersistenceForTests(false);
    __resetFyersRateLimiterForTests();
    try {
      await fn();
    } finally {
      __resetFyersRateLimiterForTests();
      for (const [k, v] of [['FYERS_MAX_RPS', prev.rps], ['FYERS_MAX_RPM', prev.rpm], ['FYERS_MAX_RPD', prev.rpd]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
}

test(
  'maxWaitMs: a call whose slot is further away than the limit is refused and reserves nothing',
  withEnv('1', '50', async () => {
    assert.equal(await acquireFyersRateSlot(), true); // next slot is ~1 s away at 1 rps
    const before = getFyersDailyUsage();
    assert.equal(await acquireFyersRateSlotDetailed({ maxWaitMs: 200 }), 'deadline');
    const after = getFyersDailyUsage();
    assert.equal(after.used, before.used, 'refused call is not counted');
    assert.equal(after.deadlineRefused, 1);
    // The queue was not advanced by the refusal: a call allowed to wait gets the ~1 s slot, not ~2 s.
    const t0 = Date.now();
    assert.equal(await acquireFyersRateSlot({ maxWaitMs: 5_000 }), true);
    assert.ok(Date.now() - t0 < 1_600, `waited ${Date.now() - t0} ms`);
  })
);

test(
  'a 429 pause longer than the job deadline refuses essential calls instead of waiting it out',
  withEnv('5', '50', async () => {
    __setFyersRateLimitPauseMsForTests(3_000);
    reportFyersRateLimitHit('test');
    const t0 = Date.now();
    const outcome = await runWithFyersDeadline(Date.now() + 500, () => acquireFyersRateSlotDetailed({ priority: 'essential' }));
    assert.equal(outcome, 'deadline');
    assert.ok(Date.now() - t0 < 200, 'refused immediately, not after the pause');
    await assert.rejects(
      runWithFyersDeadline(Date.now() + 500, () => requireFyersRateSlot()),
      (err: unknown) => err instanceof FyersWaitDeadlineError && err instanceof FyersBudgetExhaustedError
    );
  })
);

test(
  'a pause reported while a call waits cannot push it past its deadline',
  withEnv('1', '50', async () => {
    __setFyersRateLimitPauseMsForTests(3_000);
    assert.equal(await acquireFyersRateSlot(), true);
    // Queued for ~1 s with a 1.5 s deadline; a 3 s pause starts while it waits.
    const pending = runWithFyersDeadline(Date.now() + 1_500, () => acquireFyersRateSlotDetailed());
    setTimeout(() => reportFyersRateLimitHit('test'), 100);
    const t0 = Date.now();
    assert.equal(await pending, 'deadline');
    assert.ok(Date.now() - t0 < 1_600, 'gave up at the re-check, did not wait for the pause');
  })
);

test('runWithFyersDeadline: nested deadlines keep the earlier one; none outside', async () => {
  assert.equal(currentFyersDeadline(), undefined);
  const outer = Date.now() + 10_000;
  await runWithFyersDeadline(outer, async () => {
    assert.equal(currentFyersDeadline(), outer);
    await runWithFyersDeadline(outer + 5_000, async () => {
      assert.equal(currentFyersDeadline(), outer);
    });
    await runWithFyersDeadline(outer - 5_000, async () => {
      assert.equal(currentFyersDeadline(), outer - 5_000);
    });
  });
  assert.equal(currentFyersDeadline(), undefined);
});

test(
  'without a deadline behaviour is unchanged: the call waits for its slot',
  withEnv('2', '50', async () => {
    assert.equal(await acquireFyersRateSlot(), true);
    assert.equal(await acquireFyersRateSlotDetailed(), 'granted');
  })
);

test('scheduler leaves 10% of the job timeout (5-15 s) for the last Fyers request', () => {
  assert.equal(jobFyersDeadlineMarginMs(30_000), 5_000);
  assert.equal(jobFyersDeadlineMarginMs(60_000), 6_000);
  assert.equal(jobFyersDeadlineMarginMs(180_000), 15_000);
  assert.equal(jobFyersDeadlineMarginMs(510_000), 15_000);
});
