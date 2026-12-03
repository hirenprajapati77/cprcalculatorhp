import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PatternBreakoutService,
  evidenceTier,
  OhlcvCandle,
} from '@/services/market-tools/pattern-breakout.service';

describe('PatternBreakoutService - Pattern Detection & Scoring Unit Tests', () => {

  // Helper to generate synthetic candles
  function generateCandles(count: number, basePrice: number, dailyVol = 100000): OhlcvCandle[] {
    const candles: OhlcvCandle[] = [];
    const current = basePrice;
    for (let i = 0; i < count; i++) {
      const dateStr = `2026-01-${String(i + 1).padStart(2, '0')}`;
      const open = current;
      const high = current * 1.01;
      const low = current * 0.99;
      const close = current;
      candles.push({
        date: dateStr,
        open,
        high,
        low,
        close,
        volume: dailyVol,
      });
    }
    return candles;
  }

  describe('Cup & Handle Heuristic Detection', () => {
    it('should detect a valid U-shaped Cup with Handle pullback', () => {
      // 70 candles:
      // Left lip at 100 (candles 0-15)
      // Basin down to 75 (candles 25-35, depth 25%)
      // Right lip recovery back to 98 (candles 45-55, lipDiff ~2%)
      // Handle drifting down to 92 (candles 58-69, pullback ~6%, stays above midpoint 87.5)
      const candles: OhlcvCandle[] = [];
      const total = 70;
      for (let i = 0; i < total; i++) {
        let price = 100;
        let vol = 100000;
        if (i < 15) {
          price = 100;
          vol = 120000;
        } else if (i < 35) {
          // downward cup slope
          const progress = (i - 15) / 20;
          price = 100 - progress * 25; // bottom at 75
          vol = 80000;
        } else if (i < 55) {
          // upward cup recovery
          const progress = (i - 35) / 20;
          price = 75 + progress * 23; // recovery to 98
          vol = 110000;
        } else {
          // handle
          const progress = (i - 55) / 15;
          price = 98 - progress * 5; // drifts to 93
          vol = 45000; // volume dry-up in handle
        }

        candles.push({
          date: `2026-02-${String((i % 28) + 1).padStart(2, '0')}`,
          open: price,
          high: price * 1.005,
          low: price * 0.995,
          close: price,
          volume: vol,
        });
      }

      const result = PatternBreakoutService.detectCupAndHandle(candles, 100);
      assert.ok(result !== null, 'Should detect Cup & Handle pattern');
      assert.equal(result.type, 'CUP_AND_HANDLE');
      assert.ok(result.baseDepthPct >= 15 && result.baseDepthPct <= 30, 'Cup depth should be ~25%');
      assert.ok(result.confidence > 60, 'Confidence should be strong');
    });

    it('should reject a cup that drops too deep (> 35%)', () => {
      const candles = generateCandles(70, 100);
      // Force basin to drop 50%
      for (let i = 25; i < 35; i++) {
        candles[i].low = 45;
        candles[i].close = 48;
      }
      const result = PatternBreakoutService.detectCupAndHandle(candles, 100);
      assert.equal(result, null, 'Deep >35% drop should be rejected');
    });
  });

  describe('Flat Base Heuristic Detection', () => {
    it('should detect a tight horizontal consolidation channel <= 15%', () => {
      // 30 candles within 95 to 100 (range 5%, baseHigh near 52W high of 100)
      const candles: OhlcvCandle[] = [];
      for (let i = 0; i < 30; i++) {
        const price = 96 + (i % 4);
        candles.push({
          date: `2026-03-${String(i + 1).padStart(2, '0')}`,
          open: price,
          high: price + 1,
          low: price - 1,
          close: price,
          volume: 50000,
        });
      }

      const result = PatternBreakoutService.detectFlatBase(candles, 100);
      assert.ok(result !== null, 'Should detect Flat Base');
      assert.equal(result.type, 'FLAT_BASE');
      assert.ok(result.baseDepthPct <= 15, 'Base depth must be <= 15%');
      assert.ok(result.baseDays >= 20, 'Base days must be >= 20');
    });

    it('should reject a volatile consolidation > 15%', () => {
      const candles: OhlcvCandle[] = [];
      for (let i = 0; i < 30; i++) {
        const price = i % 2 === 0 ? 80 : 100; // 20% range
        candles.push({
          date: `2026-03-${String(i + 1).padStart(2, '0')}`,
          open: price,
          high: price + 2,
          low: price - 2,
          close: price,
          volume: 50000,
        });
      }

      const result = PatternBreakoutService.detectFlatBase(candles, 100);
      assert.equal(result, null, 'Volatile channel > 15% must be rejected');
    });
  });

  describe('Double Bottom Heuristic Detection', () => {
    it('should detect W-pattern with two comparable troughs and intermediate peak', () => {
      const candles: OhlcvCandle[] = [];
      const total = 55;
      for (let i = 0; i < total; i++) {
        let price = 90;
        if (i < 15) {
          price = 100 - (i / 15) * 20; // L1 trough at ~80 (idx 14)
        } else if (i < 28) {
          price = 80 + ((i - 15) / 13) * 15; // M_peak at ~95 (idx 27, 18.7% rise)
        } else if (i < 42) {
          price = 95 - ((i - 28) / 14) * 15; // L2 trough at ~80 (idx 41)
        } else {
          price = 80 + ((i - 42) / 13) * 16; // Current recovery to 96 (breaking pivot)
        }

        candles.push({
          date: `2026-04-${String((i % 28) + 1).padStart(2, '0')}`,
          open: price,
          high: price + 1,
          low: price - 1,
          close: price,
          volume: 60000,
        });
      }

      const result = PatternBreakoutService.detectDoubleBottom(candles, 100);
      assert.ok(result !== null, 'Should detect Double Bottom');
      assert.equal(result.type, 'DOUBLE_BOTTOM');
      assert.ok(result.baseDepthPct >= 7, 'Peak rise must be >= 7%');
    });
  });

  describe('VCP (Volatility Contraction Pattern) Detection', () => {
    it('should detect progressive 2-stage contraction', () => {
      const candles: OhlcvCandle[] = [];
      const total = 70;
      // Wave 1: 0 to 38, price swings from 100 down to 78 (22% depth)
      // Wave 2: 39 to 69, price swings from 96 down to 88 (8.3% depth, contracted from 22%)
      for (let i = 0; i < total; i++) {
        let high = 100, low = 95, close = 98;
        if (i < 38) {
          if (i === 15) low = 78;
          high = 100;
          close = 90;
        } else {
          if (i === 55) low = 88;
          high = 96;
          close = 95;
        }

        candles.push({
          date: `2026-05-${String((i % 28) + 1).padStart(2, '0')}`,
          open: close,
          high,
          low,
          close,
          volume: i < 38 ? 100000 : 50000,
        });
      }

      const result = PatternBreakoutService.detectVcp(candles, 100);
      assert.ok(result !== null, 'Should detect VCP');
      assert.equal(result.type, 'VCP');
      assert.ok(result.baseDepthPct <= 18, 'Wave 2 contraction depth must be tight');
    });
  });

  describe('Composite Scoring Engine', () => {
    it('should compute A+ Tier score (>= 85) for Breakout + VCP + Heavy RVOL', () => {
      const candles = generateCandles(60, 100);
      // upward momentum
      candles[59].close = 120;
      candles[39].close = 100;

      const score = PatternBreakoutService.computeScore({
        status: 'BREAKOUT',
        distanceToHighPct: 2.5,
        rvol20d: 3.2, // Heavy RVOL -> 25 pts
        primaryPattern: 'VCP', // 20 pts (+5 tightness bonus)
        patternDetails: {
          type: 'VCP',
          label: 'VCP',
          baseDepthPct: 8.5,
          baseDays: 45,
          confidence: 90,
          description: 'test',
        },
        candles,
      });

      assert.ok(score.totalScore >= 85, `Total score ${score.totalScore} should be >= 85`);
      // Tier is evidence-based (EVIDENCE_V1), not score-based: VCP is not a validated signal,
      // heavy RVOL is. A high totalScore alone no longer implies A+.
      assert.ok(score.evidenceSignals.includes('RVOL_2_5X'));
      assert.ok(!score.evidenceSignals.includes('FLAG_POLE'));
      assert.equal(score.qualityTier, evidenceTier(score.evidenceCount));
      assert.equal(score.tierModel, 'EVIDENCE_V1');
      assert.equal(score.proximityScore, 30);
      assert.equal(score.volumeScore, 25);
      assert.equal(score.patternScore, 25);
    });

    it('should compute developing score for Near High with modest volume and raw 52W baseline', () => {
      const candles = generateCandles(60, 100);
      const score = PatternBreakoutService.computeScore({
        status: 'NEAR_HIGH',
        distanceToHighPct: -3.0,
        rvol20d: 1.1,
        primaryPattern: 'NONE',
        patternDetails: null,
        candles,
      });

      assert.ok(score.totalScore >= 20 && score.totalScore <= 60, `Score ${score.totalScore} should be in reasonable range`);
      assert.ok(score.proximityScore < 30 && score.proximityScore >= 15);
      assert.equal(score.patternScore, 5); // Base points for raw 52W high
    });

    it('should maintain strict deterministic pattern hierarchy tie-breaker', () => {
      const detected = [
        { type: 'FLAT_BASE' as const, label: 'Flat Base', baseDepthPct: 10, baseDays: 25, confidence: 80, description: '' },
        { type: 'VCP' as const, label: 'VCP', baseDepthPct: 8, baseDays: 50, confidence: 90, description: '' },
        { type: 'FLAG_POLE' as const, label: 'Bull Flag & Pole', baseDepthPct: 5, baseDays: 20, confidence: 92, description: '' },
        { type: 'CUP_AND_HANDLE' as const, label: 'Cup & Handle', baseDepthPct: 20, baseDays: 60, confidence: 85, description: '' },
      ];

      const primary = PatternBreakoutService.selectPrimaryPattern(detected);
      assert.equal(primary, 'VCP', 'VCP takes top priority over other patterns');

      const cupVsFlag = [
        { type: 'FLAG_POLE' as const, label: 'Bull Flag & Pole', baseDepthPct: 5, baseDays: 20, confidence: 92, description: '' },
        { type: 'CUP_AND_HANDLE' as const, label: 'Cup & Handle', baseDepthPct: 20, baseDays: 60, confidence: 85, description: '' },
        { type: 'DOUBLE_BOTTOM' as const, label: 'Double Bottom', baseDepthPct: 15, baseDays: 45, confidence: 80, description: '' },
      ];
      assert.equal(PatternBreakoutService.selectPrimaryPattern(cupVsFlag), 'CUP_AND_HANDLE', 'CUP_AND_HANDLE takes priority over FLAG_POLE');

      const flagVsDouble = [
        { type: 'DOUBLE_BOTTOM' as const, label: 'Double Bottom', baseDepthPct: 15, baseDays: 45, confidence: 80, description: '' },
        { type: 'FLAG_POLE' as const, label: 'Bull Flag & Pole', baseDepthPct: 5, baseDays: 20, confidence: 92, description: '' },
        { type: 'FLAT_BASE' as const, label: 'Flat Base', baseDepthPct: 8, baseDays: 30, confidence: 85, description: '' },
      ];
      assert.equal(PatternBreakoutService.selectPrimaryPattern(flagVsDouble), 'FLAG_POLE', 'FLAG_POLE takes priority over DOUBLE_BOTTOM and FLAT_BASE');
    });
  });

  describe('Bull Flag & Pole (High Tight Flag) Detection', () => {
    it('should detect a valid Flag & Pole with explosive advance and tight flag', () => {
      // 35 candles:
      // Candles 0-14: Base around 100
      // Candles 15-25: Pole surge from 100 to 125 (+25% gain) on 200k vol
      // Candles 26-34: Flag pullback from 125 to 119 (4.8% depth) on 50k vol
      const candles: OhlcvCandle[] = [];
      for (let i = 0; i < 35; i++) {
        const dateStr = `2026-02-${String(i + 1).padStart(2, '0')}`;
        let open = 100, high = 101, low = 99, close = 100, volume = 80000;

        if (i < 15) {
          open = 100; high = 101; low = 99; close = 100; volume = 80000;
        } else if (i <= 25) {
          // Pole surge
          const prog = (i - 15) / 10;
          const price = 100 + prog * 25; // 100 -> 125
          open = price - 1; high = price + 0.5; low = price - 1.5; close = price;
          volume = 200000;
        } else {
          // Flag consolidation
          const prog = (i - 25) / 9;
          const price = 125 - prog * 5; // drifts from 125 down to 120
          open = price; high = price + 0.5; low = price - 0.5; close = price;
          volume = 50000; // Low volume dry-up
        }

        candles.push({ date: dateStr, open, high, low, close, volume });
      }

      const pattern = PatternBreakoutService.detectFlagAndPole(candles, 125.5);
      assert.ok(pattern !== null, 'Pattern should be detected');
      assert.equal(pattern.type, 'FLAG_POLE');
      assert.ok(pattern.baseDepthPct <= 10.0, 'Flag depth should be tight');
      assert.ok(pattern.confidence >= 75, 'Confidence should be high for clean flag');
    });

    it('should reject flag with excessive pullback depth (>15%)', () => {
      const candles: OhlcvCandle[] = [];
      for (let i = 0; i < 35; i++) {
        const dateStr = `2026-02-${String(i + 1).padStart(2, '0')}`;
        let open = 100, high = 101, low = 99, close = 100, volume = 80000;

        if (i <= 25) {
          const prog = Math.max(0, (i - 15) / 10);
          const price = 100 + prog * 25;
          open = price - 1; high = price + 0.5; low = price - 1.5; close = price;
          volume = 200000;
        } else {
          // Deep drop from 125 down to 102 (> 18% pullback)
          const prog = (i - 25) / 9;
          const price = 125 - prog * 23;
          open = price; high = price + 0.5; low = price - 0.5; close = price;
          volume = 50000;
        }

        candles.push({ date: dateStr, open, high, low, close, volume });
      }

      const pattern = PatternBreakoutService.detectFlagAndPole(candles, 125.5);
      assert.equal(pattern, null, 'Deep pullback should not qualify as a bull flag');
    });

    it('locks in minPoleGain = 15.0%: detects 16% pole gain and rejects 12% pole gain', () => {
      function makeCandles(targetPeak: number, flagDays: number) {
        const c: OhlcvCandle[] = [];
        const poleLen = 11;
        const total = 15 + poleLen + flagDays;
        for (let i = 0; i < total; i++) {
          const dateStr = `2026-02-${String(i + 1).padStart(2, '0')}`;
          if (i < 15) {
            c.push({ date: dateStr, open: 100, high: 101, low: 100, close: 100.5, volume: 80000 });
          } else if (i <= 14 + poleLen) {
            const prog = (i - 15) / (poleLen - 1);
            const price = 100 + prog * (targetPeak - 100);
            c.push({ date: dateStr, open: price - 0.5, high: price + 0.5, low: price - 0.5, close: price, volume: 200000 });
          } else {
            const price = targetPeak - 1.0;
            c.push({ date: dateStr, open: price, high: price + 0.2, low: price - 0.2, close: price, volume: 50000 });
          }
        }
        return c;
      }

      // 16% pole (+17% high-to-low) with 3-day flag consolidation MUST pass under 15.0% threshold
      const candles16 = makeCandles(116.0, 3);
      const res16 = PatternBreakoutService.detectFlagAndPole(candles16, 116.5);
      assert.ok(res16 !== null, '16.0% pole advance must be detected under 15.0% threshold (locks in minPoleGain = 15.0%)');
      assert.equal(res16.type, 'FLAG_POLE');

      // 12% pole MUST be rejected (< 15.0% minPoleGain)
      const candles12 = makeCandles(112.0, 3);
      const res12 = PatternBreakoutService.detectFlagAndPole(candles12, 112.5);
      assert.equal(res12, null, '12.0% pole advance must be rejected (< 15.0% minPoleGain)');
    });

    it('locks in minFlagLen = 4 (3 consolidation days): detects 3-day flag and rejects 2-day flag', () => {
      // high52w = 125.0. 90% threshold is 112.5. Only the peak candle exceeds 112.5.
      function makeFlagCandles(consolidationDays: number) {
        const c: OhlcvCandle[] = [];
        // 15 base candles at 100
        for (let i = 0; i < 15; i++) {
          c.push({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, open: 100, high: 101, low: 100, close: 100, volume: 50000 });
        }
        // 5 surge candles staying <= 110
        for (let i = 1; i <= 5; i++) {
          const p = 100 + (i / 5) * 10;
          c.push({ date: `2026-02-${String(i).padStart(2, '0')}`, open: p - 0.5, high: p, low: p - 0.5, close: p, volume: 150000 });
        }
        // 1 single explosive peak candle to 125
        c.push({ date: '2026-02-06', open: 110, high: 125, low: 110, close: 125, volume: 300000 });

        // consolidationDays: tight drift at 123-124
        for (let i = 1; i <= consolidationDays; i++) {
          c.push({ date: `2026-02-${String(6 + i).padStart(2, '0')}`, open: 123.5, high: 124, low: 123, close: 123.5, volume: 30000 });
        }
        return c;
      }

      // 3 consolidation days (flagLen = 4) MUST pass
      const candles3d = makeFlagCandles(3);
      const res3d = PatternBreakoutService.detectFlagAndPole(candles3d, 125.0);
      assert.ok(res3d !== null, '3-day flag consolidation (flagLen=4) must be detected (locks in minFlagLen = 4)');
      assert.equal(res3d.type, 'FLAG_POLE');

      // 2 consolidation days (flagLen = 3) MUST be rejected (< minFlagLen 4)
      const candles2d = makeFlagCandles(2);
      const res2d = PatternBreakoutService.detectFlagAndPole(candles2d, 125.0);
      assert.equal(res2d, null, '2-day flag consolidation must be rejected (< minFlagLen 4)');
    });
  });

  describe('Edge Cases & Empty Inputs', () => {
    it('should handle empty candles array without throwing', () => {
      const results = PatternBreakoutService.detectAllPatterns([], 100);
      assert.deepEqual(results, []);
    });

    it('should handle single candle array without throwing', () => {
      const singleCandle = [{ date: '2024-01-01', open: 100, high: 105, low: 95, close: 102, volume: 1000 }];
      const results = PatternBreakoutService.detectAllPatterns(singleCandle, 105);
      assert.deepEqual(results, []);
    });

    it('should return NONE when no patterns are provided to selectPrimaryPattern', () => {
      const primary = PatternBreakoutService.selectPrimaryPattern([]);
      assert.equal(primary, 'NONE');
    });
  });
});
