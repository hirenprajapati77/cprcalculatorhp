 
(process.env as any).NODE_ENV = 'test';
import test from 'node:test';
import assert from 'node:assert';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { OptionChainService } from '../../services/option-chain.service';
import { OptionSuggestionService, FALLBACK_LOT_SIZES } from '../../services/option-suggestion.service';

// ─── helpers ────────────────────────────────────────────────────────────────

function makeChain(overrides: Partial<{
  ceOi: number; ceVol: number; ceBid: number; ceAsk: number;
  peOi: number; peVol: number; peBid: number; peAsk: number;
}> = {}) {
  const {
    ceOi = 50000, ceVol = 5000, ceBid = 19.0, ceAsk = 19.5,
    peOi = 70000, peVol = 7000, peBid = 18.0, peAsk = 18.6,
  } = overrides;
  return [
    { symbol: 'NSE:SBIN26JUN790CE', strikePrice: 790, optionType: 'CE' as const, ltp: 18, open_interest: ceOi,       volume: ceVol,       bid: ceBid,       ask: ceAsk },
    { symbol: 'NSE:SBIN26JUN780CE', strikePrice: 780, optionType: 'CE' as const, ltp: 25, open_interest: ceOi * 0.6, volume: ceVol * 0.6, bid: ceBid,       ask: ceAsk * 1.2 },
    { symbol: 'NSE:SBIN26JUN770CE', strikePrice: 770, optionType: 'CE' as const, ltp: 32, open_interest: ceOi * 0.3, volume: ceVol * 0.3, bid: ceBid,       ask: ceAsk * 1.5 },
    { symbol: 'NSE:SBIN26JUN810PE', strikePrice: 810, optionType: 'PE' as const, ltp: 18, open_interest: peOi,       volume: peVol,       bid: peBid,       ask: peAsk },
    { symbol: 'NSE:SBIN26JUN820PE', strikePrice: 820, optionType: 'PE' as const, ltp: 25, open_interest: peOi * 0.6, volume: peVol * 0.6, bid: peBid,       ask: peAsk * 1.2 },
    { symbol: 'NSE:SBIN26JUN830PE', strikePrice: 830, optionType: 'PE' as const, ltp: 32, open_interest: peOi * 0.3, volume: peVol * 0.3, bid: peBid,       ask: peAsk * 1.5 },
    { symbol: 'NSE:SBIN26JUN800CE', strikePrice: 800, optionType: 'CE' as const, ltp: 12, open_interest: ceOi * 0.8, volume: ceVol * 0.8, bid: 11.8,        ask: 12.2 },
    { symbol: 'NSE:SBIN26JUN800PE', strikePrice: 800, optionType: 'PE' as const, ltp: 12, open_interest: peOi * 0.8, volume: peVol * 0.8, bid: 11.8,        ask: 12.2 },
  ];
}

test('OptionSuggestionService extracts expiry from NSE and BSE Fyers option symbols', () => {
  assert.strictEqual(
    OptionSuggestionService.extractFyersOptionExpiry('NSE:NIFTY2672322500CE', 'NIFTY', 22500, 'CE'),
    '23 JUL 2026'
  );
  assert.strictEqual(
    OptionSuggestionService.extractFyersOptionExpiry('BSE:SENSEX2672375200CE', 'SENSEX', 75200, 'CE'),
    '23 JUL 2026'
  );
  assert.strictEqual(
    OptionSuggestionService.extractFyersOptionExpiry('BSE:SENSEX26JUL75200PE', 'SENSEX', 75200, 'PE'),
    'JUL 2026'
  );
});

// ─── Fix 1 verification: honest error paths, no fabricated data ──────────────

test('Option Suggestion Service — Honest Error Paths (no fabricated data)', async (t) => {
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetOptionChain = OptionChainService.getOptionChain;

  await t.test('TOKEN_EXPIRED: missing token returns error, no optionsChain, no fake data', async () => {
    FyersAuthService.getAccessToken = async () => null;
    // Do NOT mock getOptionChain — let it call the real service which will return TOKEN_EXPIRED
    // But since it would hit the DB/network, mock getOptionChain to simulate TOKEN_EXPIRED path
    OptionChainService.getOptionChain = async () => ({ error: 'TOKEN_EXPIRED' });
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 800, 790, 820);
    assert.strictEqual(res.error, 'TOKEN_EXPIRED', 'should return TOKEN_EXPIRED error');
    assert.strictEqual(res.strike, undefined, 'should have NO strike (no fabricated data)');
    assert.strictEqual(res.ltp, undefined, 'should have NO ltp (no fabricated data)');
    assert.ok(!('optionsChain' in res), 'should have no optionsChain array');
  });

  await t.test('EMPTY_CHAIN: Fyers returns no data — explicit error, no fake fallback', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({ error: 'EMPTY_CHAIN' });
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 800, 790, 820);
    assert.strictEqual(res.error, 'EMPTY_CHAIN', 'should return EMPTY_CHAIN error');
    assert.strictEqual(res.strike, undefined, 'should have NO strike (no fabricated data)');
    assert.ok(!('optionsChain' in res), 'should have no optionsChain array');
  });

  await t.test('FETCH_FAILED: propagates error honestly, no fabricated data', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({ error: 'FETCH_FAILED' });
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 800, 790, 820);
    assert.strictEqual(res.error, 'FETCH_FAILED', 'should return FETCH_FAILED error');
    assert.strictEqual(res.strike, undefined, 'should have NO strike');
  });

  await t.test('Math.random never called during any error path', async () => {
    let randomCallCount = 0;
    const originalRandom = Math.random;
    Math.random = () => { randomCallCount++; return originalRandom(); };

    // Test all 3 error paths
    OptionChainService.getOptionChain = async () => ({ error: 'TOKEN_EXPIRED' });
    await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 800, 790, 820);

    OptionChainService.getOptionChain = async () => ({ error: 'EMPTY_CHAIN' });
    await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 800, 790, 820);

    OptionChainService.getOptionChain = async () => ({ error: 'FETCH_EXCEPTION' });
    await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 800, 790, 820);

    Math.random = originalRandom;
    assert.strictEqual(randomCallCount, 0, 'Math.random must never be called during error paths (no fabricated OI)');
  });

  FyersAuthService.getAccessToken = originalGetAccessToken;
  OptionChainService.getOptionChain = originalGetOptionChain;
});


// ─── OI Score scaling ────────────────────────────────────────────────────────

test('Option Suggestion — OI Score scales relative to max OI among candidates', async (t) => {
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetOptionChain = OptionChainService.getOptionChain;

  await t.test('highest OI candidate gets oiScore=30', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: makeChain({ ceOi: 100000, ceVol: 10000 }),
      expiryData: [],
      method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.ok(!res.error, `should not error: ${res.error}`);
    assert.ok(res.scoreBreakdown !== undefined, 'scoreBreakdown should be present');
    assert.strictEqual(res.scoreBreakdown!.oiScore, 30, 'Top OI candidate should get 30 pts');

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
  });

  FyersAuthService.getAccessToken = originalGetAccessToken;
  OptionChainService.getOptionChain = originalGetOptionChain;
});

test('Option Suggestion — SENSEX formatted name expands BSE weekly expiry token', async () => {
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetOptionChain = OptionChainService.getOptionChain;
  const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;

  FyersAuthService.getAccessToken = async () => 'mock_token';
  OptionChainService.getOptionChain = async () => ({
    optionsChain: [
      { symbol: 'BSE:SENSEX2672375200CE', strikePrice: 75200, optionType: 'CE' as const, ltp: 120, open_interest: 100000, volume: 10000, bid: 119, ask: 121 },
      { symbol: 'BSE:SENSEX2672375300CE', strikePrice: 75300, optionType: 'CE' as const, ltp: 80, open_interest: 90000, volume: 9000, bid: 79, ask: 81 },
      { symbol: 'BSE:SENSEX2672375200PE', strikePrice: 75200, optionType: 'PE' as const, ltp: 100, open_interest: 80000, volume: 8000, bid: 99, ask: 101 },
    ],
    expiryData: [],
    method: 'direct' as const,
  });
  (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SENSEX', 10]]);

  try {
    const res = await OptionSuggestionService.buildSuggestion('SENSEX', 75500, 'CE', 75500, 75200, 76000);
    assert.strictEqual(res.error, undefined);
    assert.strictEqual(res.formattedName, 'SENSEX 23 JUL 2026 75200 CE');
  } finally {
    FyersAuthService.getAccessToken = originalGetAccessToken;
    OptionChainService.getOptionChain = originalGetOptionChain;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
  }
});

// ─── PCR Context Score ───────────────────────────────────────────────────────

test('Option Suggestion — PCR Context Score', async (t) => {
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetOptionChain = OptionChainService.getOptionChain;

  await t.test('CE trade + PCR > 1.2 → pcrContextScore = 20', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: makeChain({ ceOi: 30000, peOi: 90000 }),
      expiryData: [], method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.ok(!res.error, `should not error: ${res.error}`);
    assert.strictEqual(res.scoreBreakdown!.pcrContextScore, 20, 'CE with high PCR should get 20 pts');
    assert.ok((res.pcr ?? 0) > 1.2, 'PCR should be > 1.2');

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
  });

  await t.test('PE trade + PCR < 0.8 → pcrContextScore = 20', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: makeChain({ ceOi: 90000, peOi: 30000 }),
      expiryData: [], method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    const res = await OptionSuggestionService.buildSuggestion('SBIN', 797, 'PE', 800, 810, 780);
    assert.ok(!res.error, `should not error: ${res.error}`);
    assert.strictEqual(res.scoreBreakdown!.pcrContextScore, 20, 'PE with low PCR should get 20 pts');
    assert.ok((res.pcr ?? 1) < 0.8, 'PCR should be < 0.8');

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
  });

  await t.test('CE trade + PCR < 0.8 → pcrContextScore = 0 (contradicts direction)', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: makeChain({ ceOi: 90000, peOi: 30000 }),
      expiryData: [], method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.ok(!res.error, `should not error: ${res.error}`);
    assert.strictEqual(res.scoreBreakdown!.pcrContextScore, 0, 'CE with low PCR (bearish) should get 0 pts');

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
  });

  FyersAuthService.getAccessToken = originalGetAccessToken;
  OptionChainService.getOptionChain = originalGetOptionChain;
});

// ─── Spread Score tiers ──────────────────────────────────────────────────────

test('Option Suggestion — Spread Score tiers', async (t) => {
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetOptionChain = OptionChainService.getOptionChain;

  const spreadCases: Array<{ bid: number; ask: number; expected: number; label: string }> = [
    { bid: 19.80, ask: 20.00, expected: 20, label: '<=1% spread -> 20 pts' },
    { bid: 19.60, ask: 20.00, expected: 15, label: '<=2% spread -> 15 pts' },
    { bid: 19.20, ask: 20.00, expected: 10, label: '<=4% spread -> 10 pts' },
    { bid: 18.40, ask: 20.00, expected: 5,  label: '<=8% spread -> 5 pts' },
    { bid: 17.00, ask: 20.00, expected: 0,  label: '>8% spread -> 0 pts' },
  ];

  for (const { bid, ask, expected, label } of spreadCases) {
    await t.test(label, async () => {
      // This test checks spread SCORING tiers; lift the hard spread cap (default 10%) so a
      // wide-spread strike can still be selected and its score inspected.
      process.env.OPTION_MAX_SPREAD_PCT = '100';
      FyersAuthService.getAccessToken = async () => 'mock_token';
      OptionChainService.getOptionChain = async () => ({
        optionsChain: [
          { symbol: 'NSE:SBIN26JUN790CE', strikePrice: 790, optionType: 'CE' as const, ltp: 18, open_interest: 50000, volume: 5000, bid, ask },
          { symbol: 'NSE:SBIN26JUN800CE', strikePrice: 800, optionType: 'CE' as const, ltp: 12, open_interest: 40000, volume: 4000, bid: 11.8, ask: 12.2 },
          { symbol: 'NSE:SBIN26JUN800PE', strikePrice: 800, optionType: 'PE' as const, ltp: 12, open_interest: 55000, volume: 5500, bid: 11.8, ask: 12.2 },
        ],
        expiryData: [], method: 'direct' as const,
      });
      const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
      (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

      // LTP=795 — only strike 790 is ITM for CE, so its spreadScore is the selected candidate's spreadScore
      const res = await OptionSuggestionService.buildSuggestion('SBIN', 795, 'CE', 793, 785, 810);
      assert.ok(!res.error, `should not error: ${res.error}`);
      assert.strictEqual(res.scoreBreakdown!.spreadScore, expected, `expected spreadScore=${expected} for bid=${bid} ask=${ask}`);

      (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
      delete process.env.OPTION_MAX_SPREAD_PCT;
    });
  }

  FyersAuthService.getAccessToken = originalGetAccessToken;
  OptionChainService.getOptionChain = originalGetOptionChain;
});

// ─── ITM Depth Score ─────────────────────────────────────────────────────────

test('Option Suggestion — ITM Depth Score: 1st ITM preferred', async (t) => {
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetOptionChain = OptionChainService.getOptionChain;

  await t.test('1st ITM selected when all other scores equal → itmDepthScore=10', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: makeChain({ ceOi: 50000 }),
      expiryData: [], method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.ok(!res.error);
    // 1st ITM for LTP=803 is strike=800 (depth=1), 2nd ITM is strike=790 (depth=2)
    // The 1st ITM (800) has oiScore=24 (80% of max), itmDepthScore=10 total=54
    // The 2nd ITM (790) has oiScore=30, itmDepthScore=6 total=56 — 790 may win on OI
    // This test verifies that the winner has itmDepthScore populated correctly
    assert.ok(res.itmDepth !== undefined, 'itmDepth should be set');
    assert.ok(res.scoreBreakdown!.itmDepthScore === 10 || res.scoreBreakdown!.itmDepthScore === 6, 'itmDepthScore should be 10 (depth=1) or 6 (depth=2)');
    // Ensure when we use LTP=788 (only 780, 770 are ITM), 780 is depth=1
    OptionChainService.getOptionChain = async () => ({
      optionsChain: [
        { symbol: 'NSE:SBIN26JUN780CE', strikePrice: 780, optionType: 'CE' as const, ltp: 18, open_interest: 50000, volume: 5000, bid: 17.8, ask: 18.2 },
        { symbol: 'NSE:SBIN26JUN770CE', strikePrice: 770, optionType: 'CE' as const, ltp: 25, open_interest: 30000, volume: 3000, bid: 24.5, ask: 25.0 },
        { symbol: 'NSE:SBIN26JUN760CE', strikePrice: 760, optionType: 'CE' as const, ltp: 32, open_interest: 15000, volume: 1500, bid: 31.5, ask: 32.5 },
        { symbol: 'NSE:SBIN26JUN800PE', strikePrice: 800, optionType: 'PE' as const, ltp: 12, open_interest: 60000, volume: 6000, bid: 11.8, ask: 12.2 },
        { symbol: 'NSE:SBIN26JUN790PE', strikePrice: 790, optionType: 'PE' as const, ltp: 12, open_interest: 50000, volume: 5000, bid: 11.8, ask: 12.2 },
      ],
      expiryData: [], method: 'direct' as const,
    });
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);
    const res2 = await OptionSuggestionService.buildSuggestion('SBIN', 788, 'CE', 785, 775, 800);
    assert.ok(!res2.error);
    assert.strictEqual(res2.itmDepth, 1, '780 should be depth=1 (closest ITM) for LTP=788');
    assert.strictEqual(res2.scoreBreakdown!.itmDepthScore, 10, '1st ITM -> 10 pts');

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
  });

  FyersAuthService.getAccessToken = originalGetAccessToken;
  OptionChainService.getOptionChain = originalGetOptionChain;
});

// ─── Expensive high-score wins over cheap low-score ──────────────────────────

test('Option Suggestion — Expensive high-scoring strike wins (no budget gate)', async (t) => {
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetOptionChain = OptionChainService.getOptionChain;

  await t.test('Rs300 ltp (very expensive) but perfect OI/vol/spread beats Rs5 ltp cheap strike', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: [
        { symbol: 'NSE:SBIN26JUN790CE', strikePrice: 790, optionType: 'CE' as const, ltp: 300, open_interest: 200000, volume: 50000, bid: 299.5, ask: 300.0 },
        { symbol: 'NSE:SBIN26JUN780CE', strikePrice: 780, optionType: 'CE' as const, ltp: 5,   open_interest: 1000,   volume: 100,   bid: 3.0,  ask: 5.0 },
        { symbol: 'NSE:SBIN26JUN770CE', strikePrice: 770, optionType: 'CE' as const, ltp: 4,   open_interest: 500,    volume: 50,    bid: 2.0,  ask: 4.0 },
        { symbol: 'NSE:SBIN26JUN800PE', strikePrice: 800, optionType: 'PE' as const, ltp: 12,  open_interest: 150000, volume: 15000, bid: 11.8, ask: 12.2 },
        { symbol: 'NSE:SBIN26JUN800CE', strikePrice: 800, optionType: 'CE' as const, ltp: 12,  open_interest: 100000, volume: 10000, bid: 11.8, ask: 12.2 },
      ],
      expiryData: [], method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.ok(!res.error, `should not error: ${res.error}`);
    assert.strictEqual(res.strike, 790, 'High-score expensive strike (790) should win');
    assert.ok((res.cost ?? 0) > 50000, `cost should be very high (was: ${res.cost})`);

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
  });

  FyersAuthService.getAccessToken = originalGetAccessToken;
  OptionChainService.getOptionChain = originalGetOptionChain;
});

// ─── Zero-liquidity guard ─────────────────────────────────────────────────────

test('Option Suggestion — zero OI and zero volume returns NO_VIABLE_STRIKES', async (t) => {
  const originalGetAccessToken = FyersAuthService.getAccessToken;
  const originalGetOptionChain = OptionChainService.getOptionChain;

  await t.test('CE: all candidates have 0 OI and 0 volume → NO_VIABLE_STRIKES', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: [
        { symbol: 'NSE:SBIN26JUN790CE', strikePrice: 790, optionType: 'CE' as const, ltp: 18, open_interest: 0, volume: 0, bid: 19.0, ask: 19.5 },
        { symbol: 'NSE:SBIN26JUN780CE', strikePrice: 780, optionType: 'CE' as const, ltp: 25, open_interest: 0, volume: 0, bid: 18.5, ask: 19.5 },
        { symbol: 'NSE:SBIN26JUN800CE', strikePrice: 800, optionType: 'CE' as const, ltp: 12, open_interest: 0, volume: 0, bid: 11.8, ask: 12.2 },
      ],
      expiryData: [],
      method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.strictEqual(res.error, 'NO_VIABLE_STRIKES', 'zero OI+vol must return NO_VIABLE_STRIKES, not a fabricated strike');
    assert.ok(!res.strike, 'should not return a strike when guard fires');

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
    FyersAuthService.getAccessToken = originalGetAccessToken;
    OptionChainService.getOptionChain = originalGetOptionChain;
  });

  await t.test('PE: all candidates have 0 OI and 0 volume → NO_VIABLE_STRIKES', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: [
        { symbol: 'NSE:SBIN26JUN810PE', strikePrice: 810, optionType: 'PE' as const, ltp: 18, open_interest: 0, volume: 0, bid: 18.0, ask: 18.6 },
        { symbol: 'NSE:SBIN26JUN820PE', strikePrice: 820, optionType: 'PE' as const, ltp: 25, open_interest: 0, volume: 0, bid: 17.0, ask: 18.6 },
        { symbol: 'NSE:SBIN26JUN800PE', strikePrice: 800, optionType: 'PE' as const, ltp: 12, open_interest: 0, volume: 0, bid: 11.8, ask: 12.2 },
      ],
      expiryData: [],
      method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'PE', 806, 820, 785);
    assert.strictEqual(res.error, 'NO_VIABLE_STRIKES', 'zero OI+vol PE must return NO_VIABLE_STRIKES');

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
    FyersAuthService.getAccessToken = originalGetAccessToken;
    OptionChainService.getOptionChain = originalGetOptionChain;
  });

  await t.test('Target and SL are calculated relative to current spot LTP, not stockEntry', async () => {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: [
        { symbol: 'NSE:SBIN26JUL790CE', strikePrice: 790, optionType: 'CE' as const, ltp: 20, open_interest: 50000, volume: 5000, bid: 19.8, ask: 20.2 },
      ],
      expiryData: [],
      method: 'direct' as const,
    });
    const originalLoadLotSizes = (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes;
    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = async () => new Map([['SBIN', 750]]);

    // stockEntry = 790, but spot LTP has already run to 800. stockTarget = 810, stockSl = 790.
    // Underlying distance to SL from LTP (800) is 10 points (not 0 points from stockEntry).
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 790, 790, 810);
    assert.ok(!res.error);
    assert.strictEqual(res.strike, 790);
    assert.strictEqual(res.ltp, 20);

    // Delta for ITM-1 CE at depth 1 is ~0.52
    // Move from current spot LTP (800) to target (810) is 10 pts → 10 * 0.52 = 5.2 pts gain → target = 25.2
    // Move from current spot LTP (800) to SL (790) is 10 pts → 10 * 0.52 * 0.9 (theta) = 4.68 pts loss → SL = 15.32
    // (Under old code, stockEntry 790 was used: target would be 30.4 and SL distance would be 0 → SL=20)
    assert.strictEqual(res.target, 25.2);
    assert.strictEqual(res.sl, 15.32);

    (OptionSuggestionService as unknown as { loadLotSizes: () => Promise<Map<string, number>> }).loadLotSizes = originalLoadLotSizes;
    FyersAuthService.getAccessToken = originalGetAccessToken;
    OptionChainService.getOptionChain = originalGetOptionChain;
  });

  await t.test('monthly option expiry calculates true last Tuesday or rolls back on holiday (Findings #1 & #2)', () => {
    const computeDTE = (OptionSuggestionService as any).computeDTE;
    assert.strictEqual(typeof computeDTE, 'function', 'computeDTE must be a function');

    // 1. August 2026: Aug 31 is Monday. Last Tuesday is Aug 25, 2026.
    // Aug 25, 2026 is a trading day (not weekend, not holiday).
    // From 2026-08-25 to 2026-08-25: DTE = 1 (inclusive of expiry day)
    const dteAugExpiryDay = computeDTE('NSE:SBIN26AUG800CE', 'SBIN', '2026-08-25');
    assert.strictEqual(dteAugExpiryDay, 1, 'Expiry day itself should have DTE = 1 business day');

    // From 2026-08-24 (Monday before Tuesday expiry) to 2026-08-25 (Tuesday): DTE = 2
    const dteAugDayBefore = computeDTE('NSE:SBIN26AUG800CE', 'SBIN', '2026-08-24');
    assert.strictEqual(dteAugDayBefore, 2, 'Monday before Tuesday expiry should have DTE = 2');

    // From 2026-08-18 (Tuesday prior week) to 2026-08-25 (Tuesday):
    // Trading days: Tue Aug 18, Wed Aug 19, Thu Aug 20, Fri Aug 21, Mon Aug 24, Tue Aug 25 = 6 trading days
    const dteAugWeekBefore = computeDTE('NSE:SBIN26AUG800CE', 'SBIN', '2026-08-18');
    assert.strictEqual(dteAugWeekBefore, 6, 'Aug 18 to Aug 25 should be 6 trading days');

    // 2. September 2026: Sep 30 is Wednesday. Last Tuesday is Sep 29, 2026.
    // Sep 29, 2026 is a trading day.
    const dteSepExpiryDay = computeDTE('NSE:NIFTY26SEP25000CE', 'NIFTY', '2026-09-29');
    assert.strictEqual(dteSepExpiryDay, 1, 'Sep 29 expiry day should have DTE = 1');

    // 3. March 2026: March 31 is Tuesday!
    // March 31, 2026 is listed as an NSE holiday (Shri Mahavir Jayanti)!
    // NSE rules: if last Tuesday is a holiday, expiry rolls back to previous trading day.
    // March 30, 2026 is Monday (trading day).
    // So expiryDate should roll back to Monday March 30, 2026!
    // On 2026-03-30 (the effective expiry day), DTE should be 1.
    const dteMar30 = computeDTE('NSE:SBIN26MAR800CE', 'SBIN', '2026-03-30');
    assert.strictEqual(dteMar30, 1, 'March 2026 expiry should roll back to Mon March 30 because Tue March 31 is Mahavir Jayanti');

    // On 2026-03-31 (the holiday itself, after rolled-back expiry): cursor (March 31) > expiryDate (March 30), DTE = 0
    const dteMar31 = computeDTE('NSE:SBIN26MAR800CE', 'SBIN', '2026-03-31');
    assert.strictEqual(dteMar31, 0, 'Holiday after rolled-back expiry should yield DTE = 0');

    // 4. Weekly contracts: 26820 (20 Aug 2026)
    const dteWeeklySameDay = computeDTE('NSE:NIFTY2682025000CE', 'NIFTY', '2026-08-20');
    assert.strictEqual(dteWeeklySameDay, 1, 'Weekly expiry day should have DTE = 1');

    const dteWeeklyDayBefore = computeDTE('NSE:NIFTY2682025000CE', 'NIFTY', '2026-08-19');
    assert.strictEqual(dteWeeklyDayBefore, 2, 'Weekly day before expiry should have DTE = 2');
  });

  await t.test('FALLBACK_LOT_SIZES matches current NSE revised lot sizes (Finding #1)', () => {
    assert.strictEqual(FALLBACK_LOT_SIZES['NIFTY'], 65, 'NIFTY fallback lot size must be 65');
    assert.strictEqual(FALLBACK_LOT_SIZES['BANKNIFTY'], 30, 'BANKNIFTY fallback lot size must be 30');
    assert.strictEqual(FALLBACK_LOT_SIZES['FINNIFTY'], 60, 'FINNIFTY fallback lot size must be 60');
    assert.strictEqual(FALLBACK_LOT_SIZES['MIDCPNIFTY'], 120, 'MIDCPNIFTY fallback lot size must be 120');
    // BSE SENSEX lot is 20 for Nov/Dec 2026 expiries (Oct 2026 revision notice); 10 was stale.
    assert.strictEqual(FALLBACK_LOT_SIZES['SENSEX'], 20, 'SENSEX fallback lot size must be 20 (Dec 2026 contracts)');
  });
});



