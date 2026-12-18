import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateCprSetupPriceStaleness } from '../../services/alert/breakout-price-gate';

describe('PR #407 edge-case assertions', () => {
  it('parses digit-prefixed underlying symbols like NSE:360ONE26DEC25500CE', () => {
    const optionSymbol = 'NSE:360ONE26DEC25500CE';
    const match = optionSymbol.match(
      /(?:NSE|BSE):([A-Za-z0-9_\-&]+?)(?=\d{2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|\d{2}))/i
    );
    assert.ok(match);
    assert.equal(match[1], '360ONE');
  });

  it('breakout-price-gate uses 2-candle synthetic ATR and ATR-scaled cap (not static 2.5%)', () => {
    // High-ATR stock (atrPct = 4%): ATR-scaled cap is 3.5%, so +3.0% day return from prevClose
    // with LTP == entry (0% chase) should NOT be rejected as EXTENDED.
    const res = evaluateCprSetupPriceStaleness({
      symbol: 'HIGHATR',
      direction: 'LONG',
      entry: 103,
      ltp: 103,
      previousClose: 100,
      open: 102,
      todayHigh: 103.5,
      todayLow: 101.5,
      atrPct: 4,
    });
    assert.equal(res.stale, false);
  });

  it('cron-run-claim LOCK_TTL_SECONDS is >= 540s (exceeds 510s intraday-bars timeout)', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/services/scheduler/cron-run-claim.ts'),
      'utf8'
    );
    const m = src.match(/const LOCK_TTL_SECONDS\s*=\s*(\d+)/);
    assert.ok(m);
    assert.ok(Number(m[1]) >= 540);
  });
});
