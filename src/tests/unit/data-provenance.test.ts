import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildDataProvenance } from '@/lib/data-provenance';

describe('buildDataProvenance', () => {
  const now = new Date('2026-12-03T06:30:00.000Z');

  it('pure Fyers snapshot: not mixed, no fallback', () => {
    assert.deepEqual(buildDataProvenance('fyers', 'fyers', now), {
      quoteProvider: 'fyers',
      historyProvider: 'fyers',
      mixedProviders: false,
      fallbackActive: false,
      assembledAt: '2026-12-03T06:30:00.000Z',
    });
  });

  it('REGRESSION: Fyers quote + Yahoo history is flagged as mixed and fallback-active (no silent mixing)', () => {
    const p = buildDataProvenance('fyers', 'yahoo', now);
    assert.equal(p.mixedProviders, true);
    assert.equal(p.fallbackActive, true);
  });

  it('Yahoo quote with Fyers history is also mixed + fallback', () => {
    const p = buildDataProvenance('yahoo', 'fyers', now);
    assert.equal(p.mixedProviders, true);
    assert.equal(p.fallbackActive, true);
  });

  it('pure Yahoo fallback: not mixed, fallback active', () => {
    const p = buildDataProvenance('yahoo', 'yahoo', now);
    assert.equal(p.mixedProviders, false);
    assert.equal(p.fallbackActive, true);
  });
});
