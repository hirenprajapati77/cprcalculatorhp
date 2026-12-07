/**
 * One-off: seed IntradayBars from Fyers 5m history (Fyers serves ~100 days of 5m data) so the intraday replay
 * can run on server data immediately. Idempotent. Read-only against Fyers (~4 req/s, 1 request per symbol per chunk).
 *
 *   npx tsx scripts/backfill-intraday-bars.ts [--days 60]
 */
import { prisma } from '../src/lib/db';
import { IntradayBarsService } from '../src/services/intraday-bars.service';
import { getISTDateString } from '../src/lib/market-hours';

async function main() {
  const i = process.argv.indexOf('--days');
  const days = Math.min(95, Math.max(5, parseInt(i >= 0 ? process.argv[i + 1] ?? '60' : '60', 10) || 60));
  const to = getISTDateString();
  const d = new Date(`${to}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  const from = d.toISOString().slice(0, 10);
  console.log(`Backfilling 5m bars ${from}..${to}`);
  const r = await IntradayBarsService.capture(from, to, { source: 'FYERS_BACKFILL' });
  console.log(JSON.stringify(r));
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
