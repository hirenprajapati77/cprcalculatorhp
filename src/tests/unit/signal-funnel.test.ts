import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SignalFunnelService,
  overnightHoldReason,
  qualityHoldReason,
  HOLD_REASONS,
} from '../../services/journal/signal-funnel.service';
import { indexHoldReason } from '../../services/overnight/index-overnight-persist';
import { evaluateFunnelHealth, type FunnelHealthInput } from '../../services/journal/funnel-health.service';
import { LONG_READY } from '../../services/overnight/overnight-ui-adapter';

const row = (o: Partial<Parameters<typeof overnightHoldReason>[0]> = {}) => ({
  symbol: 'ABC',
  direction: 'LONG',
  classification: 'BTST_READY',
  qualityBucket: 'TRADEABLE',
  qualityReasons: null as unknown,
  overnightScore: 90,
  ...o,
});
const ctx = { suppressed: false, picked: false, readyClasses: LONG_READY };

describe('signal funnel hold reasons', () => {
  it('follows the selection order: picked, regime, quality, READY+, rank', () => {
    assert.equal(overnightHoldReason(row(), { ...ctx, picked: true }), HOLD_REASONS.ELIGIBLE);
    assert.equal(overnightHoldReason(row({ qualityBucket: 'WATCHLIST' }), { ...ctx, suppressed: true }), HOLD_REASONS.REGIME_SUPPRESSED);
    assert.equal(
      overnightHoldReason(row({ qualityBucket: 'WATCHLIST', qualityReasons: 'LIQUIDITY_TIER,EVENT_RISK' }), ctx),
      'QUALITY:LIQUIDITY_TIER|EVENT_RISK'
    );
    assert.equal(overnightHoldReason(row({ classification: 'WATCH' }), ctx), HOLD_REASONS.NOT_READY);
    assert.equal(overnightHoldReason(row(), ctx), HOLD_REASONS.RANK_LIMIT);
  });

  it('quality reason accepts the stored CSV, an array, or falls back to the bucket', () => {
    assert.equal(qualityHoldReason('WATCHLIST', 'STBT_WATCHLIST_ONLY'), 'QUALITY:STBT_WATCHLIST_ONLY');
    assert.equal(qualityHoldReason('WATCHLIST', ['A', 'B']), 'QUALITY:A|B');
    assert.equal(qualityHoldReason('LOW_QUALITY', null), 'QUALITY:LOW_QUALITY');
  });

  it('index reasons mirror the index pick filter', () => {
    const base = { classification: 'INDEX_READY', overnightScore: 80, entry: 100, stopLoss: 98, target: 104 };
    const c = { picked: false, suppressed: false, minScore: 75 };
    assert.equal(indexHoldReason(base, { ...c, picked: true }), HOLD_REASONS.ELIGIBLE);
    assert.equal(indexHoldReason(base, { ...c, suppressed: true }), HOLD_REASONS.REGIME_SUPPRESSED);
    assert.equal(indexHoldReason({ ...base, classification: 'INDEX_WATCH' }, c), HOLD_REASONS.NOT_READY);
    assert.equal(indexHoldReason({ ...base, overnightScore: 60 }, c), HOLD_REASONS.NOT_READY);
    assert.equal(indexHoldReason({ ...base, target: null }, c), 'MISSING_LEVELS');
    assert.equal(indexHoldReason(base, c), HOLD_REASONS.RANK_LIMIT);
  });
});

describe('SignalFunnelService.record', () => {
  it('upserts on the unique key and never throws when the store fails', async () => {
    const original = SignalFunnelService.store;
    const calls: unknown[] = [];
    let fail = false;
    SignalFunnelService.store = (() => ({
      upsert: async (args: unknown) => {
        if (fail) throw new Error('db down');
        calls.push(args);
        return {};
      },
    })) as unknown as typeof SignalFunnelService.store;
    try {
      const e = {
        unit: 'BTST' as const, symbol: 'ABC', signalDate: '2026-12-28', direction: 'LONG' as const,
        stage: 'ELIGIBILITY' as const, state: 'DONE' as const, reason: 'ELIGIBLE',
      };
      assert.equal(await SignalFunnelService.record([e]), 1);
      const args = calls[0] as { where: { unit_symbol_signalDate_direction_stage: Record<string, string> }; update: Record<string, string> };
      assert.deepEqual(args.where.unit_symbol_signalDate_direction_stage, {
        unit: 'BTST', symbol: 'ABC', signalDate: '2026-12-28', direction: 'LONG', stage: 'ELIGIBILITY',
      });
      assert.equal(args.update.reason, 'ELIGIBLE');
      fail = true;
      assert.equal(await SignalFunnelService.record([e]), 0, 'failure is swallowed');
    } finally {
      SignalFunnelService.store = original;
    }
  });
});

describe('evaluateFunnelHealth (memo §9)', () => {
  const ok: FunnelHealthInput = {
    cprScanCandidates: 2, cprFunnelRows: 2, cprEligible: 0, cprJournalRows: 0,
    readyCandidates: 3, readyQualityHeld: 0, candidates: 10, missing: 0,
  };
  it('recorded holds (e.g. regime suppression) are not failures', () => {
    assert.deepEqual(evaluateFunnelHealth(ok), []);
  });
  it('fires on each silent-failure condition', () => {
    assert.equal(evaluateFunnelHealth({ ...ok, cprEligible: 1 }).length, 1, 'eligible CPR but nothing journaled');
    assert.equal(evaluateFunnelHealth({ ...ok, cprFunnelRows: 0 }).length, 1, 'scan candidates but no funnel rows');
    assert.equal(evaluateFunnelHealth({ ...ok, readyQualityHeld: 3 }).length, 1, '>= 80% READY held by quality');
    assert.equal(evaluateFunnelHealth({ ...ok, readyCandidates: 2, readyQualityHeld: 2 }).length, 0, 'needs >= 3 READY');
    assert.equal(evaluateFunnelHealth({ ...ok, missing: 2 }).length, 1, '> 10% missing');
    assert.equal(evaluateFunnelHealth({ ...ok, missing: 1 }).length, 0, 'exactly 10% does not fire');
  });
});

describe('FunnelHealthService.collect CPR scan count', () => {
  it('counts only scan rows written up to the CPR journal run', async () => {
    const { FunnelHealthService } = await import('../../services/journal/funnel-health.service');
    const savedDb = FunnelHealthService.db;
    const run = new Date('2026-12-30T04:00:00Z');
    let funnelRows: unknown[] = [
      { unit: 'CPR_CE', stage: 'ELIGIBILITY', reason: 'REGIME_SUPPRESSED', symbol: 'A', direction: 'LONG', updatedAt: run, detail: null },
      { unit: 'CPR_PE', stage: 'ELIGIBILITY', reason: 'RANK_LIMIT', symbol: 'B', direction: 'SHORT', updatedAt: run, detail: null },
    ];
    const scanRows = [
      { symbol: 'A', createdAt: new Date(run.getTime() - 60_000) },
      { symbol: 'B', createdAt: new Date(run.getTime() - 60_000) },
      { symbol: 'C', createdAt: new Date(run.getTime() + 3_600_000) }, // later scan, after the journal ran
    ];
    FunnelHealthService.db = (() => ({
      signalFunnelEvent: { findMany: async () => funnelRows },
      scannerResult: { findMany: async () => scanRows },
      tradeJournal: { findMany: async () => [] },
      overnightSignal: { findMany: async () => [] },
    })) as unknown as typeof FunnelHealthService.db;
    try {
      const input = await FunnelHealthService.collect('2026-12-30');
      assert.equal(input.cprScanCandidates, 2);
      assert.equal(input.cprFunnelRows, 2);
      // Without any CPR rows every scan row counts (the "did the journal run?" alert).
      funnelRows = [];
      const none = await FunnelHealthService.collect('2026-12-30');
      assert.equal(none.cprScanCandidates, 3);
    } finally {
      FunnelHealthService.db = savedDb;
    }
  });
});
