/**
 * Market Tools next-day BUY triggers (rules: src/lib/watch-trigger.ts).
 *
 *   19:30-21:30 IST  nightly watchlist sent -> saveFromWatchlist(): one PENDING WatchTrigger per stock
 *   09:20-15:00 IST  checkPendingTriggers() every 5 min: one Fyers quotes call per <=50 stocks; BUY alert on break
 *   after 15:00      one final price check for remaining PENDING, then EXPIRED; one day summary (retried)
 *
 * MARKET_TOOLS_TRIGGERS: 'live' (Telegram) | 'shadow' (record + log only) | 'off'.
 * No orders are ever placed. Durable state lives in Postgres (WatchTrigger).
 */
import { env } from '@/config/env';
import { prisma } from '@/lib/db';
import { getISTTime } from '@/lib/market-hours';
import { requireFyersRateSlot, reportFyersRateLimitHit } from '@/lib/fyers-rate-limiter';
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
  LAST_TRIGGER_MINUTE,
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

  /** Signal-day bars seam (tests swap this; production reads DailyOhlcv). */
  static loadSignalDayBars = async (scanDate: string, symbols: string[]): Promise<Map<string, { high: number; low: number }>> => {
    const bars = await prisma.dailyOhlcv.findMany({
      where: { date: scanDate, symbol: { in: symbols }, series: { in: ['EQ', 'BE'] } },
      select: { symbol: true, high: true, low: true, series: true },
    });
    const bySymbol = new Map<string, { high: number; low: number }>();
    for (const b of bars) {
      if (!bySymbol.has(b.symbol) || b.series === 'EQ') bySymbol.set(b.symbol, { high: b.high, low: b.low });
    }
    return bySymbol;
  };

  /**
   * Saves one PENDING trigger per watchlist stock (idempotent per scanDate+symbol). An existing row is never
   * overwritten (alerts may already have gone out) — except a NO_DATA row, which is filled in once the
   * signal-day bar exists.
   */
  static async saveFromWatchlist(scanDate: string, sessionDate: string, candidates: WatchCandidate[]): Promise<number> {
    if (mode() === 'off' || candidates.length === 0) return 0;
    const symbols = [...new Set(candidates.map((c) => c.symbol.trim().toUpperCase()))];
    const bySymbol = await this.loadSignalDayBars(scanDate, symbols);
    let saved = 0;
    for (const c of candidates) {
      const symbol = c.symbol.trim().toUpperCase();
      const bar = bySymbol.get(symbol);
      const levels = bar ? buildTriggerLevels(bar.high, bar.low) : null;
      const base = { scanDate, sessionDate, symbol, module: c.module, sector: c.sector };
      try {
        let existing = await this.store().findUnique({ where: { scanDate_symbol: { scanDate, symbol } } });
        if (!existing) {
          try {
            await this.store().create({
              data: levels
                ? { ...base, ...levels, status: 'PENDING' }
                : { ...base, triggerPrice: 0, stopPrice: 0, riskPct: 0, stopCapped: false, buyZoneHigh: 0, status: 'NO_DATA' },
            });
          } catch (createErr) {
            // A concurrent save (e.g. cron route + scheduler) created the row first: the unique key guarantees
            // one trigger per stock, so treat it as existing instead of skipping it.
            if ((createErr as { code?: string }).code !== 'P2002') throw createErr;
            existing = await this.store().findUnique({ where: { scanDate_symbol: { scanDate, symbol } } });
          }
        }
        if (existing && existing.status === 'NO_DATA' && levels) {
          await this.store().updateMany({ where: { id: existing.id, status: 'NO_DATA' }, data: { ...levels, status: 'PENDING' } });
        }
        saved++;
      } catch (err) {
        console.warn(`[WatchTrigger] save failed for ${symbol}:`, err instanceof Error ? err.message : err);
      }
    }
    console.log(`[WatchTrigger] saved ${saved} trigger(s) for session ${sessionDate} (scan ${scanDate}, mode=${mode()})`);
    return saved;
  }

  /** Fills NO_DATA rows for a session once their signal-day bar exists (status -> PENDING). */
  static async refillNoData(sessionDate: string): Promise<number> {
    const rows = await this.store().findMany({ where: { sessionDate, status: 'NO_DATA' } });
    if (rows.length === 0) return 0;
    let filled = 0;
    const byScan = new Map<string, typeof rows>();
    for (const r of rows) byScan.set(r.scanDate, [...(byScan.get(r.scanDate) ?? []), r]);
    for (const [scanDate, list] of byScan) {
      const bars = await this.loadSignalDayBars(scanDate, list.map((r) => r.symbol));
      for (const r of list) {
        const bar = bars.get(r.symbol);
        const levels = bar ? buildTriggerLevels(bar.high, bar.low) : null;
        if (!levels) continue;
        const res = await this.store().updateMany({ where: { id: r.id, status: 'NO_DATA' }, data: { ...levels, status: 'PENDING' } });
        filled += res.count;
      }
    }
    if (filled > 0) console.log(`[WatchTrigger] filled ${filled} NO_DATA trigger(s) for session ${sessionDate}`);
    return filled;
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
        if (res.status === 429) reportFyersRateLimitHit('watch-trigger-quotes');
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

  /**
   * Price at the 15:00 cutoff for each symbol: close of today's 5m bar that ends at 15:00 (14:55-15:00), or the
   * last bar ending at or before 15:00. One Fyers history call per symbol (only the few PENDING at 15:00).
   * Missing data -> no entry in the map.
   */
  static async fetchCutoffPrices(symbols: string[], dateStr: string): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const token = await FyersAuthService.getAccessToken();
    if (!token || symbols.length === 0) return out;
    const { appId } = FyersAuthService.getCredentials();
    const cutoffEpoch = Date.parse(`${dateStr}T15:00:00+05:30`) / 1000;
    for (const sym of symbols) {
      try {
        await requireFyersRateSlot({ priority: 'essential' });
        const url =
          `https://api-t1.fyers.in/data/history?symbol=${encodeURIComponent(toFyersEquitySymbol(sym, 'NSE'))}` +
          `&resolution=5&date_format=1&range_from=${dateStr}&range_to=${dateStr}&cont_flag=1`;
        const res = await fetchWithDeadline(url, { headers: { Authorization: `${appId}:${token}`, Accept: 'application/json' }, cache: 'no-store' }, 10_000);
        if (res.status === 429) reportFyersRateLimitHit('watch-trigger-cutoff');
        if (!res.ok) continue;
        const json = (await res.json()) as { s?: string; candles?: Array<[number, number, number, number, number, number?]> };
        if (json.s !== 'ok' || !Array.isArray(json.candles)) continue;
        // A 5m candle stamped t covers [t, t+300); it ends at or before the cutoff when t + 300 <= cutoff.
        const eligible = json.candles.filter((c) => Array.isArray(c) && c[0] + 300 <= cutoffEpoch && c[4] > 0);
        const last = eligible.sort((a, b) => a[0] - b[0])[eligible.length - 1];
        if (last && cutoffEpoch - last[0] <= 30 * 60) out.set(sym, last[4]);
      } catch (err) {
        console.warn(`[WatchTrigger] cutoff price for ${sym} failed:`, err instanceof Error ? err.message : err);
      }
    }
    return out;
  }

  /**
   * One scan:
   *  - expire PENDING rows left over from past sessions (no scan ran after 15:00 that day)
   *  - fill NO_DATA rows whose signal-day bar now exists
   *  - BUY alert for fresh breaks; re-send alerts that failed earlier while price is still in the buy zone
   *  - after 15:00: expire the rest and send the day summary once (retried until delivered)
   */
  static async checkPendingTriggers(now: Date = new Date()): Promise<{
    success: boolean;
    pending: number;
    triggered: number;
    expired: number;
    resent: number;
    summarySent: boolean;
  }> {
    const empty = { success: true, pending: 0, triggered: 0, expired: 0, resent: 0, summarySent: false };
    if (mode() === 'off') return empty;
    const ist = getISTTime(now);
    const today = ist.dateString;
    const afterClose = ist.totalMinutes > LAST_TRIGGER_MINUTE;

    await this.store().updateMany({ where: { sessionDate: { lt: today }, status: 'PENDING' }, data: { status: 'EXPIRED' } });
    if (!afterClose) await this.refillNoData(today);

    const pending = await this.store().findMany({ where: { sessionDate: today, status: 'PENDING' } });
    const undelivered =
      mode() === 'live' && !afterClose
        ? await this.store().findMany({ where: { sessionDate: today, status: 'TRIGGERED', alertSent: false } })
        : [];

    // Before 15:00: live quotes. After 15:00 the remaining PENDING rows get ONE final check that uses the
    // price AT the 15:00 cutoff (close of the 14:55-15:00 5m bar) — never a post-cutoff price — because the
    // scheduler may have skipped the 14:55 bucket. Rows with no cutoff price are marked EXPIRED_NO_QUOTE
    // (unknown), not EXPIRED (confirmed non-trigger).
    const symbols = [...new Set([...pending, ...undelivered].map((p) => p.symbol))];
    const ltps =
      symbols.length === 0
        ? new Map<string, { lp: number; open?: number }>()
        : afterClose
          ? new Map([...(await this.fetchCutoffPrices(symbols, today))].map(([k, v]) => [k, { lp: v }]))
          : await this.fetchLtps(symbols);
    let triggered = 0;
    let expired = 0;
    let resent = 0;

    for (const p of pending) {
      const q = ltps.get(p.symbol);
      const decision = evaluateTrigger({
        ltp: q?.lp ?? null,
        triggerPrice: p.triggerPrice,
        buyZoneHigh: p.buyZoneHigh,
        // Final check after 15:00 is evaluated as of the 15:00 cutoff.
        minute: afterClose ? LAST_TRIGGER_MINUTE : ist.totalMinutes,
      });
      if (decision.action === 'EXPIRE' || (afterClose && decision.action === 'WAIT')) {
        if (afterClose && decision.action === 'WAIT' && decision.note === 'ABOVE_ZONE') {
          await this.store().update({ where: { id: p.id }, data: { sawAboveZone: true } });
        }
        const noPrice = afterClose && !q;
        await this.store().update({ where: { id: p.id }, data: { status: noPrice ? 'EXPIRED_NO_QUOTE' : 'EXPIRED' } });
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
      if (mode() === 'live') await this.deliverBuyAlert({ ...p, triggerLtp: decision.price, atCutoff: afterClose }, now);
    }

    // Earlier alerts whose Telegram delivery failed: re-send only while the setup is still valid.
    for (const u of undelivered) {
      const q = ltps.get(u.symbol);
      const decision = evaluateTrigger({ ltp: q?.lp ?? null, triggerPrice: u.triggerPrice, buyZoneHigh: u.buyZoneHigh, minute: ist.totalMinutes });
      if (decision.action !== 'TRIGGER') continue;
      if (await this.deliverBuyAlert({ ...u, triggerLtp: decision.price }, now)) resent++;
    }

    const summarySent = afterClose ? await this.sendDaySummary(today) : false;
    return { success: true, pending: pending.length, triggered, expired, resent, summarySent };
  }

  /** Sends one BUY alert and records delivery. Returns true when Telegram accepted it. */
  private static async deliverBuyAlert(
    p: { id: string; symbol: string; sector: string; module: string; triggerPrice: number; buyZoneHigh: number; stopPrice: number; riskPct: number; stopCapped: boolean; triggerLtp: number; atCutoff?: boolean },
    now: Date
  ): Promise<boolean> {
    const { TelegramService } = await import('./telegram.service');
    const sent = await TelegramService.sendRawMessage(this.formatBuyMessage(p, now));
    if (!sent.ok) {
      console.warn(`[WatchTrigger] BUY alert for ${p.symbol} not delivered (${sent.reason ?? 'unknown'}); will retry while in the buy zone`);
      return false;
    }
    await this.store().update({ where: { id: p.id }, data: { alertSent: true } });
    return true;
  }

  static formatBuyMessage(
    p: { symbol: string; sector: string; module: string; triggerPrice: number; buyZoneHigh: number; stopPrice: number; riskPct: number; stopCapped: boolean; triggerLtp: number; atCutoff?: boolean },
    now: Date
  ): string {
    // Escaping kept local to avoid a static import cycle with telegram.service.
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const time = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    return (
      `🟢 <b>BUY TRIGGER — SWING (delivery)</b>\n` +
      `📅 ${esc(time)} IST\n\n` +
      `<b>${esc(p.symbol)}</b> (${esc(p.sector)}) — from last night's watchlist (${esc(MODULE_LABEL[p.module] ?? p.module)})\n` +
      (p.atCutoff
        ? `   Broke yesterday's high ${formatInr(p.triggerPrice)} → price at the 15:00 cutoff <b>${formatInr(p.triggerLtp)}</b> (final check)\n`
        : `   Broke yesterday's high ${formatInr(p.triggerPrice)} → LTP <b>${formatInr(p.triggerLtp)}</b>\n`) +
      `   Buy zone: ${formatInr(p.triggerPrice)} – ${formatInr(p.buyZoneHigh)} (do not chase above, +${BUY_ZONE_PCT}%)\n` +
      `   Stop loss: <b>${formatInr(p.stopPrice)}</b> on a daily close — risk ${p.riskPct.toFixed(1)}%` +
      `${p.stopCapped ? ' (capped; yesterday\'s low was wider)' : " (yesterday's low)"}\n` +
      `   Plan: hold up to ${SWING_HOLD_SESSIONS} sessions; exit if a day closes below the stop\n\n` +
      `<i>⚠️ Swing trade, not intraday. Past results are not a guarantee. Size positions so the stop is an acceptable loss.</i>`
    );
  }

  /**
   * Day summary, once per session after 15:00 and only when nothing is still PENDING. Delivery is recorded on
   * the rows (summarySent), so a failed send is retried on the next scan.
   */
  static async sendDaySummary(sessionDate: string): Promise<boolean> {
    const rows = await this.store().findMany({ where: { sessionDate }, orderBy: { symbol: 'asc' } });
    if (rows.length === 0 || rows.every((r) => r.summarySent)) return false;
    if (rows.some((r) => r.status === 'PENDING')) return false;
    const hit = rows.filter((r) => r.status === 'TRIGGERED');
    const noData = rows.filter((r) => r.status === 'NO_DATA');
    const watched = rows.length - noData.length;
    const missed = rows.filter((r) => r.status === 'EXPIRED');
    const chased = missed.filter((r) => r.sawAboveZone);
    const noQuote = rows.filter((r) => r.status === 'EXPIRED_NO_QUOTE');
    const line = (r: (typeof rows)[number]) =>
      r.status === 'TRIGGERED'
        ? `• ${r.symbol} ✅ ${formatInr(r.triggerLtp ?? r.triggerPrice)} (stop ${formatInr(r.stopPrice)})${r.alertSent ? '' : ' — alert not delivered'}`
        : r.status === 'NO_DATA'
          ? `• ${r.symbol} — no signal-day data`
          : r.status === 'EXPIRED_NO_QUOTE'
            ? `• ${r.symbol} — no price at the 15:00 cutoff (not confirmed)`
          : `• ${r.symbol} — ${r.sawAboveZone ? 'ran above the buy zone (not chased)' : `did not break ${formatInr(r.triggerPrice)}`}`;
    console.log(
      `[WatchTrigger] ${sessionDate}: ${hit.length} triggered, ${missed.length + noQuote.length} not ` +
        `(${chased.length} ran above zone, ${noQuote.length} no 15:00 quote), ${noData.length} no data`
    );
    if (mode() === 'live') {
      const msg =
        `📋 <b>WATCHLIST TRIGGERS — ${sessionDate}</b>\n\n` +
        `Triggered: <b>${hit.length}</b> of ${watched}` +
        (noData.length ? ` (${noData.length} not watched: no signal-day data)` : '') +
        `\n` +
        rows.map(line).join('\n') +
        `\n\n<i>Untriggered stocks are dropped; tonight's watchlist sets new triggers.</i>`;
      const { TelegramService } = await import('./telegram.service');
      const res = await TelegramService.sendRawMessage(msg.replace(/&(?!amp;|lt;|gt;)/g, '&amp;'));
      if (!res.ok) {
        console.warn(`[WatchTrigger] day summary not delivered (${res.reason ?? 'unknown'}); will retry`);
        return false;
      }
    }
    await this.store().updateMany({ where: { sessionDate }, data: { summarySent: true } });
    return mode() === 'live';
  }
}
