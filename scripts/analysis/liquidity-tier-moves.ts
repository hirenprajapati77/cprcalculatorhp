/**
 * Reproduces the liquidity-tier counts in docs/decisions/liquidity-tier-and-alert-parity-2026-12-27.md:
 * how many F&O stocks fall in each liquidity tier under the OLD rule (Tier 1 needed >= 500,000 shares/day AND
 * >= Rs15 cr/day) and the NEW value-based rule (#446), as of one date.
 *
 * Input: a folder of daily EOD CSVs, one per stock (Date,Open,High,Low,Close,Volume,...), e.g. the eod2 data
 * set. Average volume uses the app's own computeAvgDailyVolume (20 completed sessions before the date, at least
 * 10); price is the close on the date, as SignalQualityService uses ltp/close. Read-only; no network, no DB.
 *
 * Only files whose name is a stock in the app's F&O universe (MarketService static list, ICICIPRULI also
 * matched as ICICILIFE) are counted, so index files in the folder (e.g. "nifty 50.csv") are skipped.
 * Pass --all to count every file.
 *
 * Usage:
 *   npx tsx scripts/analysis/liquidity-tier-moves.ts <csv-folder> [YYYY-MM-DD] [--all]
 *   npx tsx scripts/analysis/liquidity-tier-moves.ts ../data/eod2-20261204 2026-12-04
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { computeAvgDailyVolume, MarketService } from '../../src/services/market.service';
import { toFyersUnderlyingSymbol } from '../../src/services/fyers-quotes-batch';

type Tier = 'T1' | 'T2' | 'T3' | 'ILLIQUID';

/** Rule before #446 (frozen from 1ac5139^ signal-quality.service.ts). */
export function oldTier(avgVolume: number, turnover: number): Tier {
  if (avgVolume >= 500_000 && turnover >= 150_000_000) return 'T1';
  if (avgVolume >= 250_000 && turnover >= 50_000_000) return 'T2';
  if (avgVolume >= 100_000) return 'T3';
  return 'ILLIQUID';
}

/** Rule since #446 (same thresholds as SignalQualityService today). */
export function newTier(avgVolume: number, turnover: number): Tier {
  if (avgVolume < 100_000) return 'ILLIQUID';
  if (turnover >= 150_000_000) return 'T1';
  if (turnover >= 50_000_000) return 'T2';
  return 'T3';
}

function main(): void {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const [folder, asOfArg] = args.filter((a) => a !== '--all');
  const fno = new Set<string>();
  for (const s of MarketService.getStaticRawUniverse()) {
    if (!s.isFnO) continue;
    const sym = s.symbol.trim().toUpperCase();
    fno.add(sym);
    fno.add(toFyersUnderlyingSymbol(sym));
  }
  const notFno: string[] = [];
  if (!folder) {
    console.error('usage: liquidity-tier-moves.ts <csv-folder> [YYYY-MM-DD]');
    process.exit(2);
  }
  const files = readdirSync(folder).filter((f) => f.toLowerCase().endsWith('.csv')).sort();
  const rows: { symbol: string; avgVolume: number; close: number; turnoverCr: number; oldT: Tier; newT: Tier }[] = [];
  let noData = 0;
  let asOf = asOfArg ?? '';

  for (const f of files) {
    if (!all && !fno.has(basename(f, '.csv').toUpperCase())) {
      notFno.push(basename(f, '.csv'));
      continue;
    }
    const lines = readFileSync(join(folder, f), 'utf8').trim().split(/\r?\n/);
    const header = lines[0]!.split(',');
    const iDate = header.indexOf('Date');
    const iClose = header.indexOf('Close');
    const iVol = header.indexOf('Volume');
    const bars = lines.slice(1).map((l) => {
      const c = l.split(',');
      return { date: c[iDate]!, close: Number(c[iClose]), volume: Number(c[iVol]) };
    });
    const day = asOfArg ?? bars[bars.length - 1]?.date ?? '';
    if (!asOfArg && day > asOf) asOf = day;
    const today = bars.find((b) => b.date === day);
    const avgVolume = computeAvgDailyVolume(bars, day);
    if (!today || !Number.isFinite(today.close) || avgVolume <= 0) {
      noData++;
      continue;
    }
    const turnover = avgVolume * today.close;
    rows.push({
      symbol: basename(f, '.csv').toUpperCase(),
      avgVolume,
      close: today.close,
      turnoverCr: turnover / 1e7,
      oldT: oldTier(avgVolume, turnover),
      newT: newTier(avgVolume, turnover),
    });
  }

  const count = (pick: (r: (typeof rows)[number]) => Tier) => {
    const out: Record<Tier, number> = { T1: 0, T2: 0, T3: 0, ILLIQUID: 0 };
    for (const r of rows) out[pick(r)]++;
    return out;
  };
  const oldC = count((r) => r.oldT);
  const newC = count((r) => r.newT);
  const failedOldT1 = rows.filter((r) => r.oldT !== 'T1');
  const moved = rows.filter((r) => r.oldT !== r.newT);

  console.log(`As of ${asOfArg ?? `latest bar per file (max ${asOf})`}: ${rows.length} stocks with data, ${noData} without data`);
  if (notFno.length) console.log(`Not in the F&O universe, skipped: ${notFno.join(', ')}`);
  console.log(`Old rule: ${JSON.stringify(oldC)}  (not Tier 1: ${failedOldT1.length})`);
  console.log(`New rule: ${JSON.stringify(newC)}`);
  console.log(`Tier 1: ${oldC.T1} -> ${newC.T1} of ${rows.length}`);
  console.log(`Under 100,000 shares/day: ${rows.filter((r) => r.avgVolume < 100_000).map((r) => r.symbol).join(', ') || 'none'}`);
  console.log(`\nChanged tier (${moved.length}):`);
  for (const r of moved.sort((a, b) => b.turnoverCr - a.turnoverCr)) {
    console.log(
      `  ${r.symbol.padEnd(12)} ${r.oldT} -> ${r.newT}  avgVol ${Math.round(r.avgVolume).toLocaleString('en-IN').padStart(11)}  ` +
        `Rs${r.turnoverCr.toFixed(1)} cr/day`
    );
  }
}

main();
