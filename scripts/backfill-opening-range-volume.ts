/**
 * One-off: seed OpeningRangeVolume from Fyers 15m history so the ORB RVOL baseline is usable
 * immediately (otherwise it needs 5 live sessions). Idempotent (unique symbol+date, skipDuplicates).
 *
 *   npx tsx scripts/backfill-opening-range-volume.ts [--days 20] [--universe NIFTY_FNO] [--dry-run]
 *
 * Read-only against Fyers (history API), paced under the 5 req/s plan limit. Needs a valid Fyers token
 * (same as the scanner). Writes only OpeningRangeVolume rows with source FYERS_BACKFILL; skips today.
 */
import { prisma } from '../src/lib/db';
import { FyersAuthService } from '../src/services/fyers-auth.service';
import { toFyersEquitySymbol } from '../src/services/fyers-quotes-batch';
import { extractOpeningRangeVolumesByDate } from '../src/services/overnight/fyers-intraday.util';
import { getUniverseSymbolMeta, type ScannerUniverse } from '../src/lib/scanner-session';
import { getISTDateString } from '../src/lib/market-hours';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

async function main() {
  const days = Math.min(90, Math.max(5, parseInt(arg('days', '20'), 10) || 20));
  const universe = arg('universe', 'NIFTY_FNO') as ScannerUniverse;
  const dryRun = process.argv.includes('--dry-run');
  const today = getISTDateString();
  const from = new Date(`${today}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - days);
  const rangeFrom = from.toISOString().slice(0, 10);

  const token = await FyersAuthService.getAccessToken();
  if (!token) throw new Error('No Fyers access token (reconnect Fyers in Settings first).');
  const { appId } = FyersAuthService.getCredentials();
  const headers = { Authorization: `${appId}:${token}`, Accept: 'application/json' };

  const symbols = [...new Set(getUniverseSymbolMeta(universe).map((m) => m.symbol.trim()))];
  console.log(`Backfilling ${symbols.length} symbols, ${rangeFrom}..${today} (excl. today)${dryRun ? ' [dry-run]' : ''}`);
  let inserted = 0;
  let failed = 0;
  for (const symbol of symbols) {
    const url =
      'https://api-t1.fyers.in/data/history?' +
      new URLSearchParams({
        symbol: toFyersEquitySymbol(symbol, 'NSE'),
        resolution: '15',
        date_format: '1',
        range_from: rangeFrom,
        range_to: today,
        cont_flag: '1',
      }).toString();
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (res.status === 401) throw new Error('Fyers 401 (token expired); stopping.');
      const body = (await res.json()) as { s?: string; candles?: Array<[number, number, number, number, number, number]> };
      if (body.s !== 'ok') {
        failed++;
        continue;
      }
      const byDate = extractOpeningRangeVolumesByDate(body.candles);
      const rows = [...byDate.entries()]
        .filter(([d]) => d < today)
        .map(([date, volume]) => ({ symbol, date, volume: BigInt(Math.round(volume)), source: 'FYERS_BACKFILL' }));
      if (!dryRun && rows.length) {
        inserted += (await prisma.openingRangeVolume.createMany({ data: rows, skipDuplicates: true })).count;
      } else {
        inserted += rows.length;
      }
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[backfill] ${symbol}: ${msg}`);
      if (msg.includes('401')) break;
    }
    await new Promise((r) => setTimeout(r, 250)); // ~4 req/s
  }
  console.log(`Done. ${dryRun ? 'Would insert' : 'Inserted'} ${inserted} rows; ${failed} symbols failed.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
