(process.env as { NODE_ENV?: string }).NODE_ENV = 'test';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { OptionChainService } from '../../services/option-chain.service';
import {
  OptionSuggestionService,
  computeSpreadPct,
  resolveMaxSpreadPct,
  resolveContractLotSize,
  DEFAULT_OPTION_MAX_SPREAD_PCT,
} from '../../services/option-suggestion.service';

type LotLoader = { loadLotSizes: () => Promise<Map<string, number>> };

describe('option liquidity helpers', () => {
  it('spread % of ask; null when not two-sided or crossed', () => {
    assert.equal(computeSpreadPct(19, 20), 5);
    assert.equal(computeSpreadPct(0, 20), null);
    assert.equal(computeSpreadPct(19, 0), null);
    assert.equal(computeSpreadPct(20, 20), null);
    assert.equal(computeSpreadPct(21, 20), null);
  });

  it('spread cap defaults to 10% and accepts a positive override', () => {
    assert.equal(resolveMaxSpreadPct(undefined), DEFAULT_OPTION_MAX_SPREAD_PCT);
    assert.equal(resolveMaxSpreadPct(''), 10);
    assert.equal(resolveMaxSpreadPct('abc'), 10);
    assert.equal(resolveMaxSpreadPct('-3'), 10);
    assert.equal(resolveMaxSpreadPct('5'), 5);
  });

  it('REGRESSION: lot size resolves from the exact contract before the underlying (lot-size transition months)', () => {
    // Oct 2026 NSE revision: INFY Dec-2026 contracts keep 400, Jan-2027 contracts use 500.
    const map = new Map<string, number>([
      ['NSE:INFY26DEC1500CE', 400],
      ['NSE:INFY27JAN1500CE', 500],
      ['INFY', 500], // underlying key = whichever contract row was parsed last
    ]);
    assert.deepEqual(resolveContractLotSize(map, 'NSE:INFY26DEC1500CE', ['INFY']), { lotSize: 400, source: 'CONTRACT' });
    assert.deepEqual(resolveContractLotSize(map, 'NSE:INFY26DEC1600CE', ['INFY']), { lotSize: 500, source: 'UNDERLYING' });
    assert.equal(resolveContractLotSize(new Map(), 'X', ['Y']), null);
  });
});

describe('computeDTE: exchange-specific monthly expiry weekday', () => {
  // December 2026: last Tuesday = 29 Dec (NSE), last Thursday = 31 Dec (BSE). 25 Dec is a holiday.
  it('REGRESSION: BSE monthly (SENSEX) uses the last Thursday, NSE monthly the last Tuesday', () => {
    const nse = OptionSuggestionService.computeDTE('NSE:NIFTY26DEC26000CE', 'NIFTY', '2026-12-21');
    const bse = OptionSuggestionService.computeDTE('BSE:SENSEX26DEC85000CE', 'SENSEX', '2026-12-21');
    assert.ok(nse !== null && bse !== null);
    assert.equal(bse! - nse!, 2, `BSE expiry is two trading days after NSE (nse=${nse}, bse=${bse})`);
  });
});

describe('buildSuggestion spread gate and contract lot size', () => {
  const origToken = FyersAuthService.getAccessToken;
  const origChain = OptionChainService.getOptionChain;
  const origLots = (OptionSuggestionService as unknown as LotLoader).loadLotSizes;
  const origEnv = process.env.OPTION_MAX_SPREAD_PCT;

  afterEach(() => {
    FyersAuthService.getAccessToken = origToken;
    OptionChainService.getOptionChain = origChain;
    (OptionSuggestionService as unknown as LotLoader).loadLotSizes = origLots;
    if (origEnv === undefined) delete process.env.OPTION_MAX_SPREAD_PCT;
    else process.env.OPTION_MAX_SPREAD_PCT = origEnv;
  });

  function chain(depth1Bid: number, depth1Ask: number, depth2Bid: number, depth2Ask: number) {
    return [
      // depth 1 (closest ITM), highest OI/volume → would win on score
      { symbol: 'NSE:SBIN26JUN790CE', strikePrice: 790, optionType: 'CE' as const, ltp: 18, open_interest: 100000, volume: 10000, bid: depth1Bid, ask: depth1Ask },
      { symbol: 'NSE:SBIN26JUN780CE', strikePrice: 780, optionType: 'CE' as const, ltp: 25, open_interest: 60000, volume: 6000, bid: depth2Bid, ask: depth2Ask },
      { symbol: 'NSE:SBIN26JUN810PE', strikePrice: 810, optionType: 'PE' as const, ltp: 18, open_interest: 70000, volume: 7000, bid: 18, ask: 18.6 },
    ];
  }

  function mock(c: ReturnType<typeof chain>, lots: Map<string, number>) {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({ optionsChain: c, expiryData: [], method: 'direct' as const });
    (OptionSuggestionService as unknown as LotLoader).loadLotSizes = async () => lots;
  }

  it('skips a top-scored strike whose spread exceeds the cap and reports spreadPct', async () => {
    // depth 1: bid 15 / ask 18 → 16.7% spread (too wide); depth 2: 24.8 / 25 → 0.8%
    mock(chain(15, 18, 24.8, 25), new Map([['SBIN', 750]]));
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.equal(res.error, undefined);
    assert.equal(res.strike, 780);
    assert.equal(res.spreadPct, 0.8);
    assert.equal(res.liquidityWarning, undefined);
  });

  it('returns ILLIQUID_STRIKE when every candidate is wider than the cap', async () => {
    mock(chain(15, 18, 20, 25), new Map([['SBIN', 750]]));
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.equal(res.error, 'ILLIQUID_STRIKE');
  });

  it('respects OPTION_MAX_SPREAD_PCT override', async () => {
    process.env.OPTION_MAX_SPREAD_PCT = '20';
    mock(chain(15, 18, 20, 25), new Map([['SBIN', 750]]));
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.equal(res.strike, 790);
  });

  it('keeps strikes without a two-sided quote but flags them', async () => {
    mock(chain(0, 18, 0, 25), new Map([['SBIN', 750]]));
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.equal(res.error, undefined);
    assert.equal(res.spreadPct, null);
    assert.equal(res.liquidityWarning, 'NO_TWO_SIDED_QUOTE');
  });

  it('uses the exact contract lot size and cost when the symbol master has it', async () => {
    mock(chain(17.9, 18.1, 24.8, 25), new Map([['SBIN', 750], ['NSE:SBIN26JUN790CE', 1500]]));
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 803, 'CE', 800, 790, 820);
    assert.equal(res.strike, 790);
    assert.equal(res.lotSize, 1500);
    assert.equal(res.lotSizeSource, 'CONTRACT');
    assert.equal(res.cost, 18 * 1500);
  });
});
