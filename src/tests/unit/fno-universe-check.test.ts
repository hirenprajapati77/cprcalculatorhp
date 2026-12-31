import test from 'node:test';
import assert from 'node:assert';
import { FnoUniverseCheckService } from '../../services/fno-universe-check.service';
import { MarketService } from '../../services/market.service';
import { prisma } from '../../lib/db';

const originalFetch = global.fetch;
const originalGetRawUniverse = MarketService.getRawUniverse;
const originalGetStaticRawUniverse = MarketService.getStaticRawUniverse;
const originalAppSettingsFindUnique = prisma.appSettings.findUnique;
const originalAppSettingsUpsert = prisma.appSettings.upsert;

const mockRawUniverse = [
  { symbol: 'HDFCBANK    ', name: 'HDFC Bank', sector: 'Finance', marketCap: 100, isNifty50: true, isNifty200: true, isFnO: true },
  { symbol: 'RELIANCE    ', name: 'Reliance Industries', sector: 'Energy', marketCap: 200, isNifty50: true, isNifty200: true, isFnO: true },
  { symbol: 'NONFNO      ', name: 'Not FNO', sector: 'IT', marketCap: 50, isNifty50: false, isNifty200: false, isFnO: false }
] as any[];

function setupMocks(csvContent?: string, fetchOk = true, fetchStatus = 200) {
  MarketService.getRawUniverse = () => [...mockRawUniverse];
  MarketService.getStaticRawUniverse = () => [...mockRawUniverse];
  (prisma.appSettings as unknown as { findUnique: () => Promise<null> }).findUnique = async () => null;
  (prisma.appSettings as unknown as { upsert: () => Promise<Record<string, never>> }).upsert = async () => ({});
  global.fetch = async () => ({
    ok: fetchOk,
    status: fetchStatus,
    text: async () => csvContent || ''
  }) as any;
}

function restoreMocks() {
  global.fetch = originalFetch;
  MarketService.getRawUniverse = originalGetRawUniverse;
  MarketService.getStaticRawUniverse = originalGetStaticRawUniverse;
  (prisma.appSettings as unknown as { findUnique: typeof originalAppSettingsFindUnique }).findUnique = originalAppSettingsFindUnique;
  (prisma.appSettings as unknown as { upsert: typeof originalAppSettingsUpsert }).upsert = originalAppSettingsUpsert;
  MarketService.clearDynamicFnoSymbols();
}

test('FnoUniverseCheckService', async (t) => {
  t.afterEach(restoreMocks);

  await t.test('should return no drift when NSE list perfectly matches local isFnO list', async () => {
    setupMocks(`UNDERLYING,SYMBOL
HDFC BANK,HDFCBANK
RELIANCE INDUSTRIES,RELIANCE`);
    
    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.data?.hasDrift, false);
    assert.strictEqual(result.data?.newlyEligible.length, 0);
    assert.strictEqual(result.data?.newlyIneligible.length, 0);
    assert.strictEqual(result.data?.symbolsOnlyInNse.length, 0);
  });

  await t.test('should flag newly-ineligible stock', async () => {
    // RELIANCE is missing from CSV but isFnO=true locally
    setupMocks(`UNDERLYING,SYMBOL
HDFC BANK,HDFCBANK`);
    
    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.data?.hasDrift, true);
    assert.ok(result.data?.newlyIneligible.includes('RELIANCE    '));
  });

  await t.test('should flag brand-new NSE listing', async () => {
    // NEWCO is not in STOCK_UNIVERSE at all
    setupMocks(`UNDERLYING,SYMBOL
HDFC BANK,HDFCBANK
RELIANCE INDUSTRIES,RELIANCE
NEW COMPANY,NEWCO`);
    
    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.data?.hasDrift, true);
    assert.ok(result.data?.symbolsOnlyInNse.some(s => s.trim() === 'NEWCO'));
  });

  await t.test('should handle fetch failure gracefully', async () => {
    setupMocks('', false, 503);

    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, false);
    assert.ok(result.error?.includes('503'));
  });

  await t.test('should handle case and padding insensitivity', async () => {
    // CSV has lowercase and spaces, local is padded uppercase
    setupMocks(`UNDERLYING,SYMBOL
HDFC BANK, hdfcbank 
RELIANCE INDUSTRIES, ReLiAnCe
NOT FNO, NONFNO`);

    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.data?.hasDrift, true);
    // NONFNO is locally isFnO=false, so it becomes newlyEligible
    assert.ok(result.data?.newlyEligible.some(s => s.trim() === 'NONFNO'));
    // HDFCBANK and RELIANCE should match fine and not cause drift
    assert.strictEqual(result.data?.symbolsOnlyInNse.length, 0);
    assert.strictEqual(result.data?.newlyIneligible.length, 0);
  });

  await t.test('should handle network timeout / abort error gracefully', async () => {
    global.fetch = async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    };

    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, false);
    assert.ok(result.error?.includes('timeout') || result.error?.includes('aborted'));
  });

  await t.test('should synchronize MarketService runtime F&O universe upon successful checkDrift() (Finding 7)', async () => {
    // CSV has HDFCBANK and NONFNO as F&O, RELIANCE is omitted
    setupMocks(`UNDERLYING,SYMBOL
HDFC BANK,HDFCBANK
NON FNO STOCK,NONFNO`);

    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.data?.appliedToRuntime, true);

    const dynamicSymbols = MarketService.getDynamicFnoSymbols();
    assert.ok(dynamicSymbols);
    assert.strictEqual(dynamicSymbols.has('HDFCBANK'), true);
    assert.strictEqual(dynamicSymbols.has('NONFNO'), true);
    assert.strictEqual(dynamicSymbols.has('RELIANCE'), false);
  });

  await t.test('MarketService.getUniverse derives F&O eligibility dynamically with static fallback (Finding 7)', () => {
    // Ensure clean slate
    MarketService.clearDynamicFnoSymbols();

    // 1. Static fallback baseline: in STOCK_UNIVERSE, RELIANCE is isFnO=true, ATGL is isFnO=false
    const staticFno = MarketService.getUniverse('NSE_FNO');
    assert.strictEqual(staticFno.some(s => s.symbol.trim() === 'RELIANCE'), true, 'RELIANCE should be F&O in static baseline');
    assert.strictEqual(staticFno.some(s => s.symbol.trim() === 'ATGL'), false, 'ATGL should NOT be F&O in static baseline');

    // 2. Set dynamic F&O symbols: make ATGL eligible and RELIANCE ineligible
    MarketService.setDynamicFnoSymbols(['ATGL', 'HDFCBANK']);

    const dynamicFno = MarketService.getUniverse('NSE_FNO');
    assert.strictEqual(dynamicFno.some(s => s.symbol.trim() === 'ATGL'), true, 'ATGL should now be in dynamic F&O universe');
    assert.strictEqual(dynamicFno.some(s => s.symbol.trim() === 'RELIANCE'), false, 'RELIANCE should now be excluded from dynamic F&O universe');
    assert.strictEqual(dynamicFno.some(s => s.symbol.trim() === 'HDFCBANK'), true, 'HDFCBANK should remain in dynamic F&O universe');

    // 3. Clear dynamic symbols -> falls back cleanly to static baseline
    MarketService.clearDynamicFnoSymbols();
    const fallbackFno = MarketService.getUniverse('NSE_FNO');
    assert.strictEqual(fallbackFno.some(s => s.symbol.trim() === 'RELIANCE'), true, 'RELIANCE should be restored in static fallback');
    assert.strictEqual(fallbackFno.some(s => s.symbol.trim() === 'ATGL'), false, 'ATGL should be excluded in static fallback');
  });

  await t.test('MarketService.loadDynamicFnoUniverse loads from cache and handles cache misses gracefully (Finding 7)', async () => {
    const { CacheService } = await import('../../services/cache.service');
    const { prisma } = await import('../../lib/db');
    const origGet = CacheService.get;
    const origFindUnique = prisma.appSettings.findUnique;

    try {
      // Case A: Cache returns valid symbols
      CacheService.get = (async () => ['SBIN', 'INFY']) as any;
      const loaded = await MarketService.loadDynamicFnoUniverse();
      assert.strictEqual(loaded, true);
      assert.strictEqual(MarketService.getDynamicFnoSymbols()?.has('SBIN'), true);
      assert.strictEqual(MarketService.getDynamicFnoSymbols()?.has('INFY'), true);

      // Isolate cache-miss/error cases from any row persisted in Postgres by earlier tests in CI.
      (prisma.appSettings as any).findUnique = async () => null;

      // Case B: Cache returns null (cache miss) -> should return false and not throw
      MarketService.clearDynamicFnoSymbols();
      CacheService.get = (async () => null) as any;
      const missLoaded = await MarketService.loadDynamicFnoUniverse();
      assert.strictEqual(missLoaded, false);
      assert.strictEqual(MarketService.getDynamicFnoSymbols(), null);

      // Case C: Cache throws -> should catch, return false, and not throw
      CacheService.get = (async () => { throw new Error('Redis down'); }) as any;
      const errLoaded = await MarketService.loadDynamicFnoUniverse();
      assert.strictEqual(errLoaded, false);
      assert.strictEqual(MarketService.getDynamicFnoSymbols(), null);
    } finally {
      CacheService.get = origGet;
      (prisma.appSettings as any).findUnique = origFindUnique;
      MarketService.clearDynamicFnoSymbols();
    }
  });

  await t.test('canary: MarketService static universe includes YESBANK, ETERNAL, NYKAA, POLICYBZR with isFnO: true', () => {
    MarketService.clearDynamicFnoSymbols();
    const rawUniverse = MarketService.getRawUniverse();

    const canarySymbols = ['YESBANK', 'ETERNAL', 'NYKAA', 'POLICYBZR', 'DELHIVERY', 'PAYTM'];
    for (const sym of canarySymbols) {
      const stock = rawUniverse.find(s => s.symbol.trim() === sym);
      assert.ok(stock, `Stock ${sym} must be present in MarketService.getRawUniverse()`);
      assert.strictEqual(stock?.isFnO, true, `Stock ${sym} must have isFnO: true in MarketService.getRawUniverse()`);
    }

    const fnoUniverse = MarketService.getUniverse('NSE_FNO');
    for (const sym of canarySymbols) {
      assert.ok(
        fnoUniverse.some(s => s.symbol.trim() === sym),
        `Stock ${sym} must be present in MarketService.getUniverse('NSE_FNO')`
      );
    }
  });

  await t.test('should identify YESBANK in NSE feed and detect drift if local universe is out of date', async () => {
    // 1. If YESBANK is marked non-FNO locally, checkDrift flags it as newlyEligible
    mockRawUniverse.push({
      symbol: 'YESBANK     ',
      name: 'Yes Bank',
      sector: 'Financial Services',
      marketCap: 60000,
      isNifty50: false,
      isNifty200: true,
      isFnO: false,
    });

    setupMocks(`UNDERLYING,SYMBOL
HDFC BANK,HDFCBANK
RELIANCE INDUSTRIES,RELIANCE
YES BANK,YESBANK`);

    try {
      const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.data?.hasDrift, true);
      assert.ok(result.data?.newlyEligible.some(s => s.trim() === 'YESBANK'), 'YESBANK should be flagged as newlyEligible');
    } finally {
      mockRawUniverse.pop();
    }

    // 2. When YESBANK has isFnO: true locally, it matches without drift
    mockRawUniverse.push({
      symbol: 'YESBANK     ',
      name: 'Yes Bank',
      sector: 'Financial Services',
      marketCap: 60000,
      isNifty50: false,
      isNifty200: true,
      isFnO: true,
    });

    setupMocks(`UNDERLYING,SYMBOL
HDFC BANK,HDFCBANK
RELIANCE INDUSTRIES,RELIANCE
YES BANK,YESBANK`);

    try {
      const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.data?.hasDrift, false);
      assert.strictEqual(result.data?.newlyEligible.length, 0);
      assert.strictEqual(result.data?.symbolsOnlyInNse.length, 0);
      assert.strictEqual(result.data?.newlyIneligible.length, 0);
      assert.ok(MarketService.getDynamicFnoSymbols()?.has('YESBANK'), 'Dynamic symbols should include YESBANK');
    } finally {
      mockRawUniverse.pop();
    }
  });

  await t.test('maps a renamed NSE symbol (ICICILIFE) to the canonical one (ICICIPRULI)', async () => {
    setupMocks(`UNDERLYING,SYMBOL
HDFC BANK,HDFCBANK
RELIANCE INDUSTRIES,RELIANCE
ICICI PRU LIFE,ICICILIFE`);
    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, true);
    const live = MarketService.getDynamicFnoSymbols();
    assert.ok(live?.has('ICICIPRULI'));
    assert.ok(!live?.has('ICICILIFE'));
  });

  await t.test('refuses a list that removes more than 10% of the previous one', async () => {
    const prev = Array.from({ length: 20 }, (_, i) => `STK${i}`);
    MarketService.setDynamicFnoSymbols(prev);
    // 17 of 20 kept -> 3 removed (15%)
    setupMocks('UNDERLYING,SYMBOL\n' + prev.slice(0, 17).map((x) => `${x},${x}`).join('\n'));
    MarketService.setDynamicFnoSymbols(prev); // setupMocks does not touch it; keep explicit
    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.rejectedLargeRemoval, true);
    assert.deepStrictEqual(result.removedSinceLast, ['STK17', 'STK18', 'STK19']);
    assert.strictEqual(MarketService.getDynamicFnoSymbols()?.size, 20, 'previous list stays live');
  });

  await t.test('accepts a list that removes 10% or less', async () => {
    const prev = Array.from({ length: 20 }, (_, i) => `STK${i}`);
    MarketService.setDynamicFnoSymbols(prev);
    setupMocks('UNDERLYING,SYMBOL\n' + prev.slice(0, 18).map((x) => `${x},${x}`).join('\n'));
    const result = await FnoUniverseCheckService.checkDrift({ minListSize: 1 });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.data?.removedSinceLast, ['STK18', 'STK19']);
  });
});

