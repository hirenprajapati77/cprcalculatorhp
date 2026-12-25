/**
 * Market Tools next-day BUY triggers (rules: src/lib/watch-trigger.ts).
 *
 *   19:30-21:30 IST  nightly watchlist sent -> saveFromWatchlist(): one PENDING WatchTrigger per stock
 *   09:20-15:00 IST  checkPendingTriggers() every 5 min: one Fyers quotes call per <=50 stocks; BUY alert on break
 *   after 15:00      remaining PENDING -> EXPIRED, one summary message
 *
 * MARKET_TOOLS_TRIGGERS: 'live' (Telegram) | 'shadow' (record + log only) | 'off'.
 * No orders are ever placed. Durable state lives in Postgres (WatchTrigger).
 */
import { env } from '@/config/env';
import { prisma } from '@/lib/db';
import { getISTTime } from '@/lib/market-hours';
import { requireFyersRateSlot } from '@/lib/fyers-rate-limiter';
import { fetchWithDeadline } from '@/lib/fetch-with-deadline';
import { FyersAuthService } from '@/services/fyers-auth.service';
import {
  buildFyersQuotesUrl,
  chunkSymbols,
  isStaleSessionQuote,
  parseFyersQuotesResponse,
  toFyersEquitySymbol,
  FYERS_QUOTES_MAX_PER_REQUEST,
  type FyersQuotesApiResponse,
} from '@/services/fyers-quotes-batch';
import {
  BUY_ZONE_PCT,
  SWING_HOLD_SESSIONS,
  buildTriggerLevels,
  evaluateTrigger,
  formatInr,
} from '@/lib/watch-trigger';
import type { WatchCandidate } from './market-tools-watch.service';

const MODULE_LABEL: Record<string, string> = {
  MULTI_YEAR: 'Multi-Year Breakout',
  PATTERN: '52W Pattern',
  MOMENTUM: 'Momentum Leader',
};

function mode(): 'live' | 'shadow' | 'off' {
  return env.MARKET_TOOLS_TRIGGERS;
}

export class WatchTriggerService {
  /** Data access seam (tests swap this; production uses Prisma). */
  static store = () => prisma.watchTrigger;

  /** Saves one PENDING trigger per watchlist stock (idempotent per scanDate+symbol). */
  static async saveFromWatchlist(scanDate: string, sessionDate: string, candidates: WatchCandidate[]): Promise<number> {
    if (mode() === 'off' || candidates.length === 0) return 0;
    const symbols = [...new Set(candidates.map((c) => c.symbol.trim().toUpperCase()))];
    const bars = await prisma.dailyOhlcv.findMany({
      where: { date: scanDate, symbol: { in: symbols }, series: { in: ['EQ', 'BE'] } },
      select: { symbol: true, high: true, low: true, series: true },
    });
    const bySymbol = new Map<string, { high: number; low: number }>();
    for (const b of bars) {
      if (!bySymbol.has(b.symbol) || b.series === 'EQ') bySymbol.set(b.symbol, { high: b.high, low: b.low });
    }
    let saved = 0;
    for (const c of candidates) {
      const symbol = c.symbol.trim().toUpperCase();
      const bar = bySymbol.get(symbol);
      const levels = bar ? buildTriggerLevels(bar.high, bar.low) : null;
      const base = { scanDate, sessionDate, symbol, module: c.module, sector: c.sector };
      const data = levels
        ? { ...base, ...levels, status: 'PENDING' }
        : { ...base, triggerPrice: 0, stopPrice: 0, riskPct: 0, stopCapped: false, buyZoneHigh: 0, status: 'NO_DATA' };
      try {
        await this.store().upsert({
          where: { scanDate_symbol: { scanDate, symbol } },
          create: data,
          update: {}, // never overwrite a trigger once created (alerts may already have gone out)
        });
        saved++;
      } catch (err) {
        console.warn(`[WatchTrigger] save failed for ${symbol}:`, err instanceof Error ? err.message : err);
      }
    }
    console.log(`[WatchTrigger] saved ${saved} trigger(s) for session ${sessionDate} (scan ${scanDate}, mode=${mode()})`);
    return saved;
  }

  /** Live LTP for NSE equities from Fyers (null map entry = no fresh quote). */
  static async fetchLtps(symbols: string[]): Promise<Map<string, { lp: number; open?: number }>> {
    const out = new Map<string, { lp: number; open?: number }>();
    const token = await FyersAuthService.getAccessToken();
    if (!token || symbols.length === 0) return out;
    const { appId } = FyersAuthService.getCredentials();
    const ist = getISTTime();
    for (const chunk of chunkSymbols(symbols, FYERS_QUOTES_MAX_PER_REQUEST)) {
      try {
        await requireFyersRateSlot({ priority: 'essential' });
        const res = await fetchWithDeadline(buildFyersQuotesUrl(chunk.map((s) => toFyersEquitySymbol(s, 'NSE'))), {
          headers: { Authorization: `${appId}:${token}`, Accept: 'application/json' },
          cache: 'no-store',
        }, 10_000);
        if (!res.ok) continue;
        const parsed = parseFyersQuotesResponse((await res.json()) as FyersQuotesApiResponse, 'NSE');
        for (const [sym, q] of parsed) {
          if (isStaleSessionQuote(q, ist)) continue;
          out.set(sym, { lp: q.lp, ...(q.open_price ? { open: q.open_price } : {}) });
        }
      } catch (err) {
        console.warn('[WatchTrigger] quote fetch failed:', err instanceof Error ? err.message : err);
      }
    }
    return out;
  }

  /** One scan: BUY alerts for fresh breaks; after 15:00 expire the rest and send the day summary. */
  static async checkPendingTriggers(now: Date = new Date()): Promise<{
    success: boolean;
    pending: number;
    triggered: number;
    expired: number;
  }> {
    if (mode() === 'off') return { success: true, pending: 0, triggered: 0, expired: 0 };
    const ist = getISTTime(now);
    const pending = await this.store().findMany({ where: { sessionDate: ist.dateString, status: 'PENDING' } });
    if (pending.length === 0) return { success: true, pending: 0, triggered: 0, expired: 0 };

    const ltps = await this.fetchLtps(pending.map((p) => p.symbol));
    let triggered = 0;
    let expired = 0;
    for (const p of pending) {
      const q = ltps.get(p.symbol);
      const decision = evaluateTrigger({
        ltp: q?.lp ?? null,
        triggerPrice: p.triggerPrice,
        buyZoneHigh: p.buyZoneHigh,
        minute: ist.totalMinutes,
      });
      if (decision.action === 'EXPIRE') {
        await this.store().update({ where: { id: p.id }, data: { status: 'EXPIRED' } });
        expired++;
        continue;
      }
      if (decision.action === 'WAIT') {
        if (decision.note === 'ABOVE_ZONE' && !p.sawAboveZone) {
          await this.store().update({ where: { id: p.id }, data: { sawAboveZone: true } });
        }
        continue;
      }
      // TRIGGER: claim the row first so a parallel scan can never double-alert.
      const claimed = await this.store().updateMany({
        where: { id: p.id, status: 'PENDING' },
        data: { status: 'TRIGGERED', triggeredAt: now, triggerLtp: decision.price },
      });
      if (claimed.count === 0) continue;
      triggered++;
      console.info('[WatchTriggerFired] ' + JSON.stringify({ symbol: p.symbol, session: p.sessionDate, ltp: decision.price, trigger: p.triggerPrice, stop: p.stopPrice, module: p.module, mode: mode() }));
      if (mode() === 'live') {
        const msg = this.formatBuyMessage({ ...p, triggerLtp: decision.price }, now);
        const { TelegramService } = await import('./telegram.service');
        const sent = await TelegramService.sendRawMessage(msg);
        if (sent.ok) await this.store().update({ where: { id: p.id }, data: { alertSent: true } });
      }
    }
    if (expired > 0) await this.sendDaySummary(ist.dateString);
    return { success: true, pending: pending.length, triggered, expired };
  }

  static formatBuyMessage(
    p: { symbol: string; sector: string; module: string; triggerPrice: number; buyZoneHigh: number; stopPrice: number; riskPct: number; stopCapped: boolean; triggerLtp: number },
    now: Date
  ): string {
    // Escaping kept local to avoid a static import cycle with telegram.service.
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const time = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    return (
      `🟢 <b>BUY TRIGGER — SWING (delivery)</b>\n` +
      `📅 ${esc(time)} IST\n\n` +
      `<b>${esc(p.symbol)}</b> (${esc(p.sector)}) — from last night's watchlist (${esc(MODULE_LABEL[p.module] ?? p.module)})\n` +
      `   Broke yesterday's high ${formatInr(p.triggerPrice)} → LTP <b>${formatInr(p.triggerLtp)}</b>\n` +
      `   Buy zone: ${formatInr(p.triggerPrice)} – ${formatInr(p.buyZoneHigh)} (do not chase above, +${BUY_ZONE_PCT}%)\n` +
      `   Stop loss: <b>${formatInr(p.stopPrice)}</b> on a daily close — risk ${p.riskPct.toFixed(1)}%` +
      `${p.stopCapped ? ' (capped; yesterday\'s low was wider)' : " (yesterday's low)"}\n` +
      `   Plan: hold up to ${SWING_HOLD_SESSIONS} sessions; exit if a day closes below the stop\n\n` +
      `<i>⚠️ Swing trade, not intraday. 2016–26 back-test (F&amp;O stocks): this entry held ${SWING_HOLD_SESSIONS} days ` +
      `averaged +1.6% to +4.3% after costs for momentum leaders (54–57% winners); same-day exits lost money. ` +
      `Past results are not a guarantee. Size positions so the stop is an acceptable loss.</i>`
    );
  }

  static async sendDaySummary(sessionDate: string): Promise<void> {
    const rows = await this.store().findMany({ where: { sessionDate }, orderBy: { symbol: 'asc' } });
    if (rows.length === 0) return;
    const hit = rows.filter((r) => r.status === 'TRIGGERED');
    const missed = rows.filter((r) => r.status === 'EXPIRED');
    const chased = missed.filter((r) => r.sawAboveZone);
    const line = (r: (typeof rows)[number]) =>
      r.status === 'TRIGGERED'
        ? `• ${r.symbol} ✅ ${formatInr(r.triggerLtp ?? r.triggerPrice)} (stop ${formatInr(r.stopPrice)})`
        : `• ${r.symbol} — ${r.sawAboveZone ? 'ran above the buy zone (not chased)' : `did not break ${formatInr(r.triggerPrice)}`}`;
    console.log(`[WatchTrigger] ${sessionDate}: ${hit.length} triggered, ${missed.length} not (${chased.length} ran above zone)`);
    if (mode() !== 'live') return;
    const msg =
      `📋 <b>WATCHLIST TRIGGERS — ${sessionDate}</b>\n\n` +
      `Triggered: <b>${hit.length}</b> of ${rows.length}\n` +
      rows.map(line).join('\n') +
      `\n\n<i>Untriggered stocks are dropped; tonight's watchlist sets new triggers.</i>`;
    const { TelegramService } = await import('./telegram.service');
    await TelegramService.sendRawMessage(msg.replace(/&(?!amp;|lt;|gt;)/g, '&amp;'));
  }
}
