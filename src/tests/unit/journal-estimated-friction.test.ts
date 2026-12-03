/**
 * Unit tests for non-destructive Trade Journal estimated friction and net P&L.
 *
 * Verifies Step 4 of the P2 Trading-Friction Model:
 * 1. Gross P&L remains 100% untouched and matches stored journal records.
 * 2. Estimated charges are calculated dynamically without mutating stored database fields.
 * 3. Direction-aware behavior:
 *    - Long option / cash legs: exit - entry
 *    - Short cash underlying legs: entry - exit
 * 4. Flat trades incur strictly negative net P&L due to statutory & broker drag.
 * 5. Returns are clearly flagged with isModelEstimate: true.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeJournalPnl,
  computeOptionPnl,
  computeJournalEstimatedFriction,
  resolveOptionLotSize,
  normalizeIndexSymbol,
} from '@/lib/pnl';

function closeTo(actual: number, expected: number, epsilon = 0.02): boolean {
  return Math.abs(actual - expected) < epsilon;
}

describe('Trade Journal Estimated Friction & Net P&L (Step 4 Non-Destructive Layer)', () => {

  describe('1. Gross P&L Baseline Invariants Preserved', () => {
    it('computeJournalPnl returns unchanged gross P&L for long option trades', () => {
      const res = computeJournalPnl(100, 130);
      assert.equal(res.pnl, 30);
      assert.equal(res.pnlPct, 30);
    });

    it('computeJournalPnl returns unchanged direction-aware gross P&L for short underlying', () => {
      const res = computeJournalPnl(1000, 960, { isShortUnderlying: true });
      assert.equal(res.pnl, 40);
      assert.equal(res.pnlPct, 4);
    });

    it('computeOptionPnl delegates to computeJournalPnl identically', () => {
      const res = computeOptionPnl(50, 75);
      assert.equal(res.pnl, 25);
      assert.equal(res.pnlPct, 50);
    });
  });

  describe('2. Option Contract Estimated Friction (RETAIL_STATUTORY)', () => {
    it('computes modeled net P&L on winning NIFTY option trade without modifying gross P&L', () => {
      const entryCmp = 100;
      const exitCmp = 130;
      const res = computeJournalEstimatedFriction({
        entryCmp,
        exitCmp,
        symbol: 'NIFTY',
        optionContract: '26JUL25000CE',
      });

      // 1. Gross invariants intact
      assert.equal(res.grossPnl, 30);
      assert.equal(res.grossPnlPct, 30);

      // 2. Model estimate flags
      assert.equal(res.isModelEstimate, true);
      assert.equal(res.tierId, 'RETAIL_STATUTORY');
      assert.equal(res.lotSize, 65); // NIFTY lot size

      // 3. Estimated charges
      assert.ok(res.estimatedChargesTotal > 0);
      assert.ok(res.estimatedChargesPerUnit > 0);
      assert.ok(closeTo(res.estimatedChargesPerUnit, res.estimatedChargesTotal / res.lotSize));

      // 4. Net P&L = Gross - Charges
      assert.ok(closeTo(res.estimatedNetPnl, res.grossPnl - res.estimatedChargesPerUnit));
      assert.ok(res.estimatedNetPnl < res.grossPnl);
      assert.ok(res.estimatedNetPnl > 28); // ~₹28.80
      assert.ok(res.estimatedNetPnlPct > 28 && res.estimatedNetPnlPct < 30);
    });

    it('computes modeled net P&L on losing option trade (loss expands due to friction)', () => {
      const entryCmp = 100;
      const exitCmp = 80;
      const res = computeJournalEstimatedFriction({
        entryCmp,
        exitCmp,
        symbol: 'BANKNIFTY',
        optionContract: '26JUL52000PE',
      });

      assert.equal(res.grossPnl, -20);
      assert.equal(res.grossPnlPct, -20);
      assert.equal(res.lotSize, 30); // BANKNIFTY lot size

      // Net loss is strictly worse than gross loss
      assert.ok(res.estimatedNetPnl < res.grossPnl);
      assert.ok(res.estimatedNetPnlPct < -20);
    });

    it('computes direction-aware gross and net P&L for short option (option writing)', () => {
      const entryCmp = 200;
      const exitCmp = 150;
      const res = computeJournalEstimatedFriction({
        entryCmp,
        exitCmp,
        symbol: 'NIFTY',
        optionContract: '26JUL25000PE',
        isShortOption: true,
      });

      // Direction aware gross P&L for short option: entry - exit = 200 - 150 = 50
      assert.equal(res.grossPnl, 50);
      assert.equal(res.grossPnlPct, 25);
      assert.equal(res.isModelEstimate, true);
      assert.equal(res.lotSize, 65);
      // Net P&L is positive and lower than gross
      assert.ok(res.estimatedNetPnl > 0);
      assert.ok(res.estimatedNetPnl < res.grossPnl);
    });

    it('proves flat option trade incurs strictly negative net P&L due to statutory & broker drag', () => {
      const entryCmp = 100;
      const exitCmp = 100; // Zero gross gain
      const res = computeJournalEstimatedFriction({
        entryCmp,
        exitCmp,
        symbol: 'NIFTY',
        optionContract: '26JUL25000CE',
      });

      assert.equal(res.grossPnl, 0);
      assert.equal(res.grossPnlPct, 0);
      assert.ok(res.estimatedChargesPerUnit > 0);
      assert.ok(res.estimatedNetPnl < 0);
      assert.ok(res.estimatedNetPnlPct < 0);
    });
  });

  describe('3. Cash Underlying Leg Estimated Friction (UNDERLYING CE / PE)', () => {
    it('models long cash underlying leg correctly', () => {
      const res = computeJournalEstimatedFriction({
        entryCmp: 1000,
        exitCmp: 1030,
        symbol: 'RELIANCE',
        optionContract: 'UNDERLYING CE',
        isShortUnderlying: false,
      });

      assert.equal(res.grossPnl, 30);
      assert.equal(res.grossPnlPct, 3);
      assert.equal(res.tierId, 'FUTURES_PROXY');
      assert.ok(res.estimatedChargesPerUnit > 0);
      assert.ok(res.estimatedNetPnl < 30 && res.estimatedNetPnl > 29);
      assert.ok(closeTo(res.estimatedNetPnl, res.grossPnl - res.estimatedChargesPerUnit));
    });

    it('models short cash underlying leg (STBT) with direction-aware profit', () => {
      // Stock fell from 1000 to 960 -> Short profit of +40
      const res = computeJournalEstimatedFriction({
        entryCmp: 1000,
        exitCmp: 960,
        symbol: 'SBIN',
        optionContract: 'UNDERLYING PE',
        isShortUnderlying: true,
      });

      assert.equal(res.grossPnl, 40);
      assert.equal(res.grossPnlPct, 4);
      assert.equal(res.tierId, 'FUTURES_PROXY');
      assert.ok(res.estimatedChargesPerUnit > 0);
      assert.ok(res.estimatedNetPnl > 39 && res.estimatedNetPnl < 40);
      assert.ok(closeTo(res.estimatedNetPnl, 40 - res.estimatedChargesPerUnit));
    });

    it('models short cash underlying leg (STBT) with direction-aware loss', () => {
      // Stock rose from 1000 to 1040 against short -> Loss of -40
      const res = computeJournalEstimatedFriction({
        entryCmp: 1000,
        exitCmp: 1040,
        symbol: 'SBIN',
        optionContract: 'UNDERLYING PE',
        isShortUnderlying: true,
      });

      assert.equal(res.grossPnl, -40);
      assert.equal(res.grossPnlPct, -4);
      assert.ok(res.estimatedNetPnl < -40);
    });
  });

  describe('4. Real-World Production Outliers Remediation (P2 Audit)', () => {
    it('BLUESTARCO: resolves 325 lot size and prevents catastrophic -64.5% net collapse', () => {
      // Production row: BLUESTARCO SEP 2026 1500 PE
      const res = computeJournalEstimatedFriction({
        entryCmp: 69.4,
        exitCmp: 72.0,
        symbol: 'BLUESTARCO',
        optionContract: 'SEP 2026 1500 PE',
        optionStrike: 1500,
      });

      // 1. Gross invariants intact
      assert.equal(res.grossPnl, 2.6);
      assert.equal(res.grossPnlPct, 3.75);

      // 2. Coherent lot size
      assert.equal(res.lotSize, 325);

      // 3. Per-unit friction is ~34 paise (not ₹47.36)
      assert.ok(closeTo(res.estimatedChargesPerUnit, 0.34, 0.05));
      assert.ok(res.estimatedChargesTotal > 90 && res.estimatedChargesTotal < 115);

      // 4. Net P&L: 0.15% STT + NSE options fee 0.03553% (from 1 Mar 2026). Hand calc, lot 325:
      //    STT 23,400×0.0015=35.10; stamp 22,555×0.00003=0.68; exch 45,955×0.0003553=16.33;
      //    SEBI 0.05; brokerage 40; GST 0.18×56.38=10.15 → ₹102.30 / 325 = ₹0.315 per unit
      //    → net 2.6 − 0.315 = ₹2.29 (+3.29%), not −64.5%.
      assert.ok(closeTo(res.estimatedNetPnl, 2.29, 0.02));
      assert.ok(closeTo(res.estimatedNetPnlPct, 3.29, 0.05));
      assert.ok(closeTo(res.estimatedNetPnl, res.grossPnl - res.estimatedChargesPerUnit));
      assert.ok(res.estimatedNetPnl > 0);
      assert.ok(res.estimatedNetPnlPct > 0);
    });

    it('VBL: resolves 1275 lot size and prevents catastrophic -452% net collapse', () => {
      // Production row: VBL SEP 2026 410 PE
      const res = computeJournalEstimatedFriction({
        entryCmp: 11.05,
        exitCmp: 8.25,
        symbol: 'VBL',
        optionContract: 'SEP 2026 410 PE',
        optionStrike: 410,
      });

      // 1. Gross invariants intact
      assert.equal(res.grossPnl, -2.8);
      assert.equal(res.grossPnlPct, -25.34);

      // 2. Coherent lot size
      assert.equal(res.lotSize, 1275);

      // 3. Per-unit friction is ~6 paise (not ₹47.22)
      assert.ok(closeTo(res.estimatedChargesPerUnit, 0.06, 0.02));
      assert.ok(res.estimatedChargesTotal > 70 && res.estimatedChargesTotal < 80);

      // 4. Net P&L reflects modest friction drag (-25.86% net, not -452%)
      assert.ok(closeTo(res.estimatedNetPnl, -2.86, 0.05));
      assert.ok(closeTo(res.estimatedNetPnlPct, -25.86, 0.2));
      // Net loss is slightly worse than gross loss, but by less than 1%
      assert.ok(res.estimatedNetPnlPct < res.grossPnlPct);
      assert.ok(res.estimatedNetPnlPct > -27);
    });
  });

  describe('5. Robustness & Fallback Handling', () => {
    it('estimates realistic lot size via strike heuristic when symbol is unknown', () => {
      const res = computeJournalEstimatedFriction({
        entryCmp: 50,
        exitCmp: 60,
        symbol: 'UNKNOWN_EQUITY',
        optionContract: '26JUL2000CE',
        optionStrike: 2000,
      });

      assert.equal(res.grossPnl, 10);
      assert.equal(res.grossPnlPct, 20);
      // Heuristic: 1,500,000 / 2000 = 750 lot size (SEBI ₹15L minimum contract value)
      assert.equal(res.lotSize, 750);
      // Per unit friction should be ~₹0.20, not ₹47.20
      assert.ok(res.estimatedChargesPerUnit < 0.5);
      // Net return remains healthily positive (~+19.6%), not negative (-74.5%)
      assert.ok(res.estimatedNetPnlPct > 19);
      assert.ok(Number.isFinite(res.estimatedNetPnl));
      assert.ok(Number.isFinite(res.estimatedNetPnlPct));
    });

    it('normalizes index aliases (NIFTY50, ^NSEI, BANKNIFTY, ^NSEBANK) to mapped lot size', () => {
      const resNifty50 = computeJournalEstimatedFriction({
        entryCmp: 100,
        exitCmp: 130,
        symbol: 'NIFTY50',
        optionContract: '26JUL25000CE',
      });
      assert.equal(resNifty50.lotSize, 65); // NIFTY lot size

      const resNiftySpace = resolveOptionLotSize({ symbol: 'NIFTY 50' });
      assert.equal(resNiftySpace, 65);

      const resNsei = resolveOptionLotSize({ symbol: '^NSEI' });
      assert.equal(resNsei, 65);

      const resBankNifty = resolveOptionLotSize({ symbol: '^NSEBANK' });
      assert.equal(resBankNifty, 30);

      const resFinnifty = resolveOptionLotSize({ symbol: 'NIFTYFIN' });
      assert.equal(resFinnifty, 60);

      // BSE SENSEX lot is 20 for Nov/Dec 2026 expiries (BSE revision; changes again from Jan 2027).
      const resSensex = resolveOptionLotSize({ symbol: '^BSESN' });
      assert.equal(resSensex, 20);

      assert.equal(normalizeIndexSymbol('NSE:NIFTY 50'), 'NIFTY');
    });

    it('falls back to DEFAULT_OPTION_LOT_SIZE (500) when neither symbol nor strike is known', () => {
      const res = computeJournalEstimatedFriction({
        entryCmp: 20,
        exitCmp: 25,
        symbol: 'UNKNOWN_SYMBOL',
        optionContract: 'CUSTOM_OPTION_LEG',
      });

      assert.equal(res.grossPnl, 5);
      assert.equal(res.grossPnlPct, 25);
      assert.equal(res.lotSize, 500); // Sane median F&O lot proxy
      assert.ok(res.estimatedChargesPerUnit < 0.2);
      assert.ok(res.estimatedNetPnlPct > 24);
    });

    it('handles custom lotSize override when supplied', () => {
      const res = computeJournalEstimatedFriction({
        entryCmp: 100,
        exitCmp: 120,
        symbol: 'NIFTY',
        optionContract: '26JUL25000CE',
        lotSize: 100, // Custom override
      });

      assert.equal(res.lotSize, 100);
      assert.equal(res.grossPnl, 20);
    });

    it('handles zero or degenerate price gracefully without NaN', () => {
      const res = computeJournalEstimatedFriction({
        entryCmp: 0,
        exitCmp: 0,
        symbol: 'NIFTY',
        optionContract: '26JUL25000CE',
      });

      assert.equal(res.grossPnl, 0);
      assert.equal(res.grossPnlPct, 0);
      assert.ok(Number.isFinite(res.estimatedNetPnl));
      assert.ok(Number.isFinite(res.estimatedNetPnlPct));
    });
  });
});
