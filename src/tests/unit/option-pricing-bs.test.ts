(process.env as { NODE_ENV?: string }).NODE_ENV = 'test';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { bsPrice, bsDelta, impliedVol, normCdf, yearFraction } from '@/lib/black-scholes';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { OptionChainService } from '../../services/option-chain.service';
import { OptionSuggestionService, resolveMinDteOvernight } from '../../services/option-suggestion.service';

type LotLoader = { loadLotSizes: () => Promise<Map<string, number>> };
const close = (a: number, b: number, eps: number) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

describe('Black-Scholes core (textbook values)', () => {
  it('Hull: S=42 K=40 r=10% T=0.5 σ=20% → call 4.76, put 0.81, call delta 0.779', () => {
    close(bsPrice('CE', 42, 40, 0.5, 0.1, 0.2), 4.7594, 1e-3);
    close(bsPrice('PE', 42, 40, 0.5, 0.1, 0.2), 0.8086, 1e-3);
    close(bsDelta('CE', 42, 40, 0.5, 0.1, 0.2), 0.7791, 1e-3);
    close(bsDelta('PE', 42, 40, 0.5, 0.1, 0.2), 0.7791 - 1, 1e-3);
  });

  it('put-call parity holds', () => {
    const [S, K, T, r, v] = [800, 790, 30 / 365, 0.06, 0.28];
    close(bsPrice('CE', S, K, T, r, v) - bsPrice('PE', S, K, T, r, v), S - K * Math.exp(-r * T), 1e-6);
  });

  it('implied volatility round-trips and rejects prices below intrinsic', () => {
    const p = bsPrice('CE', 800, 790, 26 / 365, 0.06, 0.31);
    close(impliedVol('CE', p, 800, 790, 26 / 365, 0.06)!, 0.31, 1e-5);
    assert.equal(impliedVol('CE', 5, 800, 790, 26 / 365, 0.06), null); // intrinsic is 10
  });

  it('normCdf and yearFraction', () => {
    close(normCdf(0), 0.5, 1e-7);
    close(normCdf(1.96), 0.975, 1e-4);
    close(yearFraction('2030-01-03', new Date(Date.UTC(2030, 0, 29))), 26 / 365, 1e-12);
  });
});

describe('option suggestion: model pricing, decay gate, expiry roll', () => {
  const origToken = FyersAuthService.getAccessToken;
  const origChain = OptionChainService.getOptionChain;
  const origLots = (OptionSuggestionService as unknown as LotLoader).loadLotSizes;
  afterEach(() => {
    FyersAuthService.getAccessToken = origToken;
    OptionChainService.getOptionChain = origChain;
    (OptionSuggestionService as unknown as LotLoader).loadLotSizes = origLots;
    delete process.env.OPTION_MIN_DTE_OVERNIGHT;
  });

  function mockSingle(symbol: string, ltp: number) {
    FyersAuthService.getAccessToken = async () => 'mock_token';
    OptionChainService.getOptionChain = async () => ({
      optionsChain: [{ symbol, strikePrice: 790, optionType: 'CE' as const, ltp, open_interest: 50000, volume: 5000, bid: ltp - 0.1, ask: ltp + 0.1 }],
      expiryData: [],
      method: 'direct' as const,
    });
    (OptionSuggestionService as unknown as LotLoader).loadLotSizes = async () => new Map([['SBIN', 750]]);
  }

  it('prices SL/target with Black-Scholes at the contract IV and next-session time', async () => {
    // Jan 2030 monthly (last Tuesday = 29 Jan); signal Thu 3 Jan → next session Fri (1 day).
    mockSingle('NSE:SBIN30JAN790CE', 20);
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 800, 790, 815, false, '2030-01-03');
    assert.equal(res.error, undefined);
    assert.equal(res.pricingModel, 'BS');
    assert.ok(res.iv! > 0.05 && res.iv! < 2, `iv ${res.iv}`);
    assert.ok(res.delta! > 0.5 && res.delta! < 1, `delta ${res.delta}`);
    assert.ok(res.overnightDecay! > 0, 'overnight decay must be positive');
    // Independent check: target = BS value at spot 815 with one day less to expiry.
    const T1 = 25 / 365;
    close(res.target!, Number(bsPrice('CE', 815, 790, T1, 0.06, res.iv!).toFixed(2)), 0.02);
    close(res.sl!, Number(bsPrice('CE', 790, 790, T1, 0.06, res.iv!).toFixed(2)), 0.02);
    assert.ok(res.sl! < 20 && res.target! > 20);
  });

  it('REGRESSION: rejects a suggestion whose target cannot beat overnight decay', async () => {
    mockSingle('NSE:SBIN30JAN790CE', 20);
    // target 800.05 → ~0.03 gain from delta, below one day of decay
    const res = await OptionSuggestionService.buildSuggestion('SBIN', 800, 'CE', 800, 790, 800.05, false, '2030-01-03');
    assert.equal(res.error, 'THETA_EXCEEDS_TARGET');
  });

  it('REGRESSION: skips an expiry with <= 2 trading days left and fetches the next expiry chain', async () => {
    // Signal Mon 7 Jan 2030; weekly 8 Jan has 2 trading days (7, 8) → skip; next weekly 15 Jan.
    const calls: Array<string | undefined> = [];
    FyersAuthService.getAccessToken = async () => 'mock_token';
    (OptionSuggestionService as unknown as LotLoader).loadLotSizes = async () => new Map([['NIFTY', 65]]);
    const leg = (sym: string) => ({ symbol: sym, strikePrice: 22950, optionType: 'CE' as const, ltp: 150, open_interest: 90000, volume: 9000, bid: 149.5, ask: 150.5 });
    OptionChainService.getOptionChain = async (_s: string, _roll?: boolean, label?: string) => {
      calls.push(label);
      return {
        optionsChain: [label === '15 JAN 2030' ? leg('NSE:NIFTY3011522950CE') : leg('NSE:NIFTY3010822950CE')],
        expiryData: [{ expiryDate: '08-01-2030' }, { expiryDate: '15-01-2030' }, { expiryDate: '29-01-2030' }],
        method: 'direct' as const,
      };
    };
    const res = await OptionSuggestionService.buildSuggestion('NIFTY', 23000, 'CE', 23000, 22900, 23150, false, '2030-01-07');
    assert.equal(res.error, undefined);
    assert.equal(res.symbol, 'NSE:NIFTY3011522950CE');
    assert.deepEqual(calls, [undefined, '15 JAN 2030']);
    assert.ok(res.dte! >= 3);
  });

  it('OPTION_MIN_DTE_OVERNIGHT override and default', () => {
    assert.equal(resolveMinDteOvernight(undefined), 3);
    assert.equal(resolveMinDteOvernight('0'), 3);
    assert.equal(resolveMinDteOvernight('2'), 2);
  });
});
