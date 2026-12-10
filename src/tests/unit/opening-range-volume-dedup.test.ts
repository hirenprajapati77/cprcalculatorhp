import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OpeningRangeVolumeService,
  shouldRecordOpeningRangeVolume,
  type OpeningRangeVolumeRow,
} from '../../services/opening-range-volume.service';
import type { MarketStockData } from '../../services/market.service';

function makeStock(symbol: string, volume: number | undefined, sessionAggregated?: boolean): MarketStockData {
  return {
    symbol,
    openingCandle15m: volume === undefined ? undefined : { volume },
    sessionAggregated,
  } as unknown as MarketStockData;
}

test('recordIfNeeded: same row count with different symbols records missing symbols, and identical repeat is skipped', async () => {
  OpeningRangeVolumeService.__resetForTests();
  const origRecord = OpeningRangeVolumeService.record;
  const calls: OpeningRangeVolumeRow[][] = [];
  OpeningRangeVolumeService.record = async (rows) => {
    calls.push(rows);
    return rows.length;
  };

  try {
    await OpeningRangeVolumeService.recordIfNeeded(
      [makeStock('RELIANCE', 1000), makeStock('TCS', 2000)],
      '2026-12-07'
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].map((r) => r.symbol), ['RELIANCE', 'TCS']);

    // Same row count (2), different symbols -> must NOT be skipped
    await OpeningRangeVolumeService.recordIfNeeded(
      [makeStock('INFY', 3000), makeStock('HDFCBANK', 4000)],
      '2026-12-07'
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].map((r) => r.symbol), ['INFY', 'HDFCBANK']);

    // Identical repeat -> skipped without DB write
    await OpeningRangeVolumeService.recordIfNeeded(
      [makeStock('RELIANCE', 1000), makeStock('INFY', 3000)],
      '2026-12-07'
    );
    assert.equal(calls.length, 2);

    // Date transition -> resets in-memory set and records again for new date
    await OpeningRangeVolumeService.recordIfNeeded([makeStock('RELIANCE', 1200)], '2026-12-08');
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2].map((r) => ({ s: r.symbol, d: r.date })), [{ s: 'RELIANCE', d: '2026-12-08' }]);
  } finally {
    OpeningRangeVolumeService.record = origRecord;
    OpeningRangeVolumeService.__resetForTests();
  }
});

test('recordIfNeeded: partial scan followed by complete scan inserts only missing symbols', async () => {
  OpeningRangeVolumeService.__resetForTests();
  const origRecord = OpeningRangeVolumeService.record;
  const calls: OpeningRangeVolumeRow[][] = [];
  OpeningRangeVolumeService.record = async (rows) => {
    calls.push(rows);
    return rows.length;
  };

  try {
    await OpeningRangeVolumeService.recordIfNeeded([makeStock('RELIANCE', 1000)], '2026-12-07');
    await OpeningRangeVolumeService.recordIfNeeded(
      [makeStock('RELIANCE', 1000), makeStock('TCS', 2000)],
      '2026-12-07'
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].map((r) => r.symbol), ['TCS']);
  } finally {
    OpeningRangeVolumeService.record = origRecord;
    OpeningRangeVolumeService.__resetForTests();
  }
});

test('recordIfNeeded: failed DB write does not mark symbols recorded and allows retry', async () => {
  OpeningRangeVolumeService.__resetForTests();
  const origRecord = OpeningRangeVolumeService.record;
  let shouldFail = true;
  const calls: OpeningRangeVolumeRow[][] = [];
  OpeningRangeVolumeService.record = async (rows) => {
    calls.push(rows);
    if (shouldFail) throw new Error('DB_UNAVAILABLE');
    return rows.length;
  };

  try {
    await assert.rejects(
      () => OpeningRangeVolumeService.recordIfNeeded([makeStock('RELIANCE', 1000)], '2026-12-07'),
      /DB_UNAVAILABLE/
    );
    shouldFail = false;
    await OpeningRangeVolumeService.recordIfNeeded([makeStock('RELIANCE', 1000)], '2026-12-07');
    assert.equal(calls.length, 2);
  } finally {
    OpeningRangeVolumeService.record = origRecord;
    OpeningRangeVolumeService.__resetForTests();
  }
});

test('buildRows: rejects invalid volumes and whitespace-only symbols, preserves source attribution', () => {
  const rows = OpeningRangeVolumeService.buildRows(
    [
      makeStock('  RELIANCE  ', 1500),
      makeStock('TCS', 2500, true),
      makeStock('   ', 1000),
      makeStock('ZERO', 0),
      makeStock('NEG', -50),
      makeStock('NAN', Number.NaN),
      makeStock('UNDEF', undefined),
    ],
    '2026-12-07'
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { symbol: 'RELIANCE', date: '2026-12-07', volume: BigInt(1500), source: 'FYERS' });
  assert.deepEqual(rows[1], { symbol: 'TCS', date: '2026-12-07', volume: BigInt(2500), source: 'YAHOO' });
});

test('shouldRecordOpeningRangeVolume: skips 09:30-09:34 (incomplete candle), skips holidays, and allows 09:35-15:30 on trading days', async () => {
  const { getISTTime } = await import('../../lib/market-hours');
  assert.equal(shouldRecordOpeningRangeVolume(570, true), false);
  assert.equal(shouldRecordOpeningRangeVolume(574, true), false);
  assert.equal(shouldRecordOpeningRangeVolume(575, true), true);
  assert.equal(shouldRecordOpeningRangeVolume(930, true), true);
  assert.equal(shouldRecordOpeningRangeVolume(931, true), false);
  // 2026-11-24 is an NSE holiday (Guru Nanak Jayanti) at 10:00 IST
  const holidayIst = getISTTime(new Date('2026-11-24T04:30:00.000Z'));
  assert.equal(holidayIst.isTradingDay, false);
  assert.equal(shouldRecordOpeningRangeVolume(holidayIst.totalMinutes, holidayIst.isTradingDay), false);
});
