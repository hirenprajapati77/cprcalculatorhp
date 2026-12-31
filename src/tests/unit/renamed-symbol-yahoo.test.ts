import test from 'node:test';
import assert from 'node:assert/strict';
import { toYahooTicker } from '../../services/stock-candle.service';
import { toYahooNseSymbol } from '../../services/overnight/stock-intraday.util';
import { MarketService } from '../../services/market.service';

test('Yahoo tickers use the current NSE symbol for renamed stocks', () => {
  assert.equal(toYahooTicker('ICICIPRULI'), 'ICICILIFE.NS');
  assert.equal(toYahooTicker('ICICIPRULI', 'BSE'), 'ICICIPRULI.BO');
  assert.equal(toYahooTicker('RELIANCE'), 'RELIANCE.NS');
  assert.equal(toYahooNseSymbol('ICICIPRULI'), 'ICICILIFE.NS');
  assert.equal(toYahooNseSymbol('^NSEI'), '^NSEI');
  assert.equal(toYahooNseSymbol('TCS'), 'TCS.NS');
});

test('dynamic F&O list: NSE ICICILIFE keeps ICICIPRULI F&O and adds no duplicate', () => {
  try {
    const fno = MarketService.getRawUniverse().filter((s) => s.isFnO).map((s) => s.symbol.trim());
    MarketService.setDynamicFnoSymbols([...fno.filter((s) => s !== 'ICICIPRULI'), 'ICICILIFE']);
    const scanned = MarketService.getUniverse('NSE_FNO').map((s) => s.symbol.trim());
    assert.ok(scanned.includes('ICICIPRULI'));
    assert.ok(!scanned.includes('ICICILIFE'));
  } finally {
    MarketService.clearDynamicFnoSymbols();
  }
});
