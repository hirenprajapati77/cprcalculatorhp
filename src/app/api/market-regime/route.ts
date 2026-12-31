import { NextResponse } from 'next/server';
import { getISTDateString } from '@/lib/market-hours';
import { HistoricalProvider } from '@/services/backtest/historical.provider';
import { RegimeService } from '@/services/overnight/regime.service';

export const dynamic = 'force-dynamic';

/**
 * Dashboard Market Regime card: NIFTY 50 vs its 20-day EMA, same rule as RegimeService.
 *
 * Deliberately does NOT call RegimeService.getMarketRegime(today): that memoizes per date, and a
 * morning dashboard view would freeze the regime the 15:10 BTST alert later reads. It also uses a
 * different history range from NiftyHistoryService so no shared cache entry is seeded.
 */
const CACHE_MS = 10 * 60_000;
const LOOKBACK_DAYS = 120;
let cached: { day: string; expiresAt: number; body: Record<string, unknown> } | null = null;

export async function GET() {
  const today = getISTDateString();
  if (cached && cached.day === today && cached.expiresAt > Date.now()) {
    return NextResponse.json(cached.body);
  }
  try {
    const [y, m, d] = today.split('-').map(Number);
    const end = new Date(Date.UTC(y, m - 1, d + 1));
    const start = new Date(Date.UTC(y, m - 1, d - LOOKBACK_DAYS));
    const fullHistory = await HistoricalProvider.getHistory('^NSEI', start, end);
    // Completed sessions only, exactly like RegimeService (#448): today's bar is partial during
    // the session, and the gates act on the regime from bars before today.
    const history = (fullHistory ?? []).filter((bar) => bar.date < today);
    if (history.length < 21) {
      return NextResponse.json({ reliable: false, message: 'NIFTY history unavailable' });
    }
    const r = RegimeService.computeRegimeFromHistory(history);
    const last = history[history.length - 1];
    const body = {
      reliable: true,
      trend: r.trend,
      volatility: r.volatility,
      score: r.score,
      atrPct: Number(r.atrPct.toFixed(2)),
      niftyClose: Number(r.close.toFixed(2)),
      ema20: Number(r.ema20.toFixed(2)),
      niftyReturn5d: Number((r.niftyReturn5d ?? 0).toFixed(2)),
      asOf: last?.date ?? today,
    };
    cached = { day: today, expiresAt: Date.now() + CACHE_MS, body };
    return NextResponse.json(body);
  } catch (err) {
    console.warn('[api/market-regime] failed:', err instanceof Error ? err.message : err);
    return NextResponse.json({ reliable: false, message: 'Regime unavailable' });
  }
}

