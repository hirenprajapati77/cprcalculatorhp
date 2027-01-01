import { env } from '@/config/env';
import { assessAlertEntry, describeAlertEntry } from '@/lib/alert-entry-context';
import { BtstScoreResultEnriched } from '../backtest/btst.service';
import { OptionSuggestion } from '../option-suggestion.service';
import { prisma } from '../../lib/db';
import { BTST_CLOCK, getISTTime } from '@/lib/market-hours';
import { ADVANCED_SCORE } from '@/config/trading-constants';

import { decrypt } from '../../lib/crypto';
import { isAlertsKillSwitchOn } from '@/lib/execution-mode';
import { fetchWithDeadline } from '@/lib/fetch-with-deadline';

const MIN_BTST_ALERT_SCORE = ADVANCED_SCORE.READY;

/** Escape dynamic text for Telegram parse_mode=HTML (<, >, & must be entity-encoded). */
export function escapeTelegramHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Length Telegram counts against its 4,096 limit: the text after HTML tags and entities are parsed. */
export function telegramVisibleLength(html: string): number {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;|&gt;|&amp;|&quot;/g, 'x').length;
}

/**
 * Splits an HTML message into parts Telegram accepts (visible length <= maxVisible, under the 4,096 limit),
 * cutting only at blank lines so a tag opened in one block is closed in the same block. A single block longer
 * than maxVisible is sent as its own part (Telegram may still reject it; the caller sees that result).
 */
export function splitTelegramHtmlMessage(html: string, maxVisible = 3800): string[] {
  if (telegramVisibleLength(html) <= maxVisible) return [html];
  const blocks = html.split(/\n\n/);
  const parts: string[] = [];
  let current = '';
  for (const block of blocks) {
    const candidate = current ? `${current}\n\n${block}` : block;
    if (current && telegramVisibleLength(candidate) > maxVisible) {
      parts.push(current);
      current = block;
    } else {
      current = candidate;
    }
  }
  if (current) parts.push(current);
  return parts;
}

export class TelegramService {
  static async sendMessage(text: string, chatId?: string, overrideToken?: string): Promise<{ ok: boolean; reason?: string }> {
    if (isAlertsKillSwitchOn()) {
      console.warn('[Telegram] ALERTS_KILL_SWITCH is ON — alert suppressed.');
      return { ok: false, reason: 'kill_switch' };
    }
    let token = overrideToken || env.TELEGRAM_BOT_TOKEN;
    let resolvedChatId = chatId || env.TELEGRAM_CHAT_ID;

    if (!token || !resolvedChatId) {
      try {
        const settings = await prisma.appSettings.findUnique({ where: { id: 'global' } });
        if (settings) {
          if (!token && settings.telegramToken) {
            try {
              token = decrypt(settings.telegramToken);
            } catch (err: unknown) {
              if (err instanceof Error && err.message === 'Invalid ciphertext format.') {
                if (env.NODE_ENV !== 'production') {
                  // Dev/staging only: allow plain-text token stored before encryption was enabled.
                  token = settings.telegramToken;
                } else {
                  // Production: never log or use a token that failed decryption — it may be corrupt.
                  console.error('[Telegram] Token decryption failed in production; skipping alert. Re-save token via /settings to re-encrypt.');
                }
              } else {
                throw err;
              }
            }
          }
          if (!resolvedChatId && settings.telegramChatId) {
            resolvedChatId = settings.telegramChatId;
          }
        }
      } catch (dbErr) {
        console.error('[Telegram] Failed to load credentials from AppSettings:', dbErr);
      }
    }

    if (!token || !resolvedChatId) {
      console.warn('[Telegram] Bot token or chat ID not configured. Skipping alert.');
      return { ok: false, reason: 'missing_config' };
    }

    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const maxAttempts = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // 10s deadline covering the response body too (timer was previously cleared before text()).
        const response = await fetchWithDeadline(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: resolvedChatId,
            text,
            parse_mode: 'HTML'
          }),
        }, 10000);

        if (!response.ok) {
          const errBody = await response.text();
          if (response.status === 429 && attempt < maxAttempts) {
            let retrySeconds = 1;
            try {
              const parsed = JSON.parse(errBody);
              if (parsed?.parameters?.retry_after && typeof parsed.parameters.retry_after === 'number') {
                retrySeconds = Math.min(parsed.parameters.retry_after, 5);
              }
            } catch {
              // fallback default retry
            }
            console.warn(`[Telegram] Rate limited (429). Retrying in ${retrySeconds}s...`);
            await new Promise((res) => setTimeout(res, retrySeconds * 1000));
            continue;
          }
          console.error('[Telegram] Failed to send message:', errBody);
          return { ok: false, reason: `telegram_api_error: ${errBody}` };
        }
        return { ok: true };
      } catch (err) {
        if (attempt < maxAttempts) {
          await new Promise((res) => setTimeout(res, 500));
          continue;
        }
        console.error('[Telegram] Network/fetch error sending message:', err);
        return { ok: false, reason: `fetch_error: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    return { ok: false, reason: 'max_retries_exceeded' };
  }

  /**
   * Sends a pre-formatted HTML message to the configured Telegram chat.
   * Targets group chat (TELEGRAM_GROUP_CHAT_ID) first, falling back to personal chat (TELEGRAM_CHAT_ID).
   * Alias for sendMessage — use this when the caller has already built the
   * full message string (e.g., gap-failure exit alerts, system notifications).
   */
  static async sendRawMessage(text: string, chatId?: string): Promise<{ ok: boolean; reason?: string }> {
    const targetChatId = chatId || env.TELEGRAM_GROUP_CHAT_ID || env.TELEGRAM_CHAT_ID;
    return TelegramService.sendMessage(text, targetChatId);
  }

  /**
   * Chat targets for BTST alerts. Alerts are delivered to the group chat only
   * (TELEGRAM_GROUP_CHAT_ID — same destination breakout alerts use); the
   * personal chat is kept solely as a fallback when no group is configured.
   * Env wins; AppSettings is the fallback, mirroring sendMessage /
   * sendBreakoutAlert resolution.
   */
  private static async resolveBtstChatTargets(): Promise<{
    personal: string | undefined;
    group: string | undefined;
  }> {
    let personal = env.TELEGRAM_CHAT_ID;
    let group = env.TELEGRAM_GROUP_CHAT_ID;

    if (!personal || !group) {
      try {
        const settings = await prisma.appSettings.findUnique({ where: { id: 'global' } });
        personal = personal || settings?.telegramChatId || undefined;
        group = group || settings?.telegramGroupChatId || undefined;
      } catch (dbErr) {
        console.error('[Telegram] Failed to load BTST chat targets from AppSettings:', dbErr);
      }
    }

    return { personal, group };
  }

  static async sendBtstAlert(results: (BtstScoreResultEnriched & { optionSuggestion?: OptionSuggestion | undefined })[]): Promise<{ sent: boolean; reason?: string }> {
    const longs = results.filter(r => r.tag === 'LONG' && r.longScore >= MIN_BTST_ALERT_SCORE);
    const shorts = results.filter(r => r.tag === 'SHORT' && r.shortScore >= MIN_BTST_ALERT_SCORE);

    const strongSignalCount = results.filter((r) => {
      const cls = (r as { classification?: string }).classification ?? '';
      const score = r.tag === 'LONG' ? r.longScore : r.tag === 'SHORT' ? r.shortScore : 0;
      return cls.startsWith('STRONG_') || cls === 'INDEX_STRONG' || score >= ADVANCED_SCORE.STRONG;
    }).length;
    const breakoutCount = results.filter((r) => {
      const score = r.tag === 'LONG' ? r.longScore : r.tag === 'SHORT' ? r.shortScore : 0;
      const cls = (r as { classification?: string }).classification ?? '';
      return (
        score >= ADVANCED_SCORE.READY &&
        score < ADVANCED_SCORE.STRONG &&
        (cls === 'BTST_READY' || cls === 'STBT_READY' || cls === 'INDEX_READY')
      );
    }).length;

    const totalConflict = results.filter(r => r.tag === 'NEUTRAL_CONFLICT').length;
    const avoid = results.filter(r => Math.max(r.longScore, r.shortScore) < 30).length;

    const dateStr = new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric', year: 'numeric' });

    // Group chat only (stock + index BTST/STBT). Personal DM is used solely as
    // a fallback when no group chat is configured, so alerts are never dropped.
    const { personal, group } = await this.resolveBtstChatTargets();
    if (!group) {
      console.warn('[Telegram] TELEGRAM_GROUP_CHAT_ID not set; falling back to personal chat for BTST alert');
    }
    const targetChatId = group ?? personal;

    // Only send if strongSignal > 0 OR breakoutReady > 2
    if (strongSignalCount === 0 && breakoutCount <= 2 && longs.length === 0 && shorts.length === 0) {
      const result = await this.sendMessage(
        `📊 <b>CPR PRO — BTST/STBT SCAN</b>\n` +
        `📅 ${dateStr}\n\n` +
        `<i>No qualifying setups found today (score &lt; ${MIN_BTST_ALERT_SCORE}).\n` +
        `Scanner ran successfully.</i>`,
        targetChatId
      );
      return { sent: result.ok, ...(result.ok ? { reason: 'no setups' } : (result.reason ? { reason: result.reason } : {})) };
    }


    const header = `🚨 <b>CPR PRO — BTST/STBT ALERT</b>\n📅 ${dateStr} | ⏰ ${BTST_CLOCK.discoveryStart}–${BTST_CLOCK.discoveryEnd} IST | Engine: Advanced\n\n`;

    const summaryFooter = `⚠️ Conflicts: ${totalConflict} | Avoid: ${avoid}\n📊 Strong Signal: ${strongSignalCount} | Breakout: ${breakoutCount}\n`;

    const formatSetup = (r: typeof longs[0]) => {
      const entry = r.entry.toFixed(2);
      const sl = r.sl.toFixed(2);
      const target = r.target.toFixed(2);
      const rr = escapeTelegramHtml(String(r.rr));
      const score = Math.max(r.longScore, r.shortScore);
      const symbol = escapeTelegramHtml(r.symbol);
      const signals = escapeTelegramHtml((r.signals || []).join(', '));
      const optionStr = r.optionSuggestion?.formattedName
        ? `\n  🎯 Option: <b>${escapeTelegramHtml(r.optionSuggestion.formattedName)}</b>`
        : '';
      return `• <b>${symbol}</b> | Score: ${score}\n  Entry: ₹${entry} | SL: ₹${sl} | Target: ₹${target}\n  RR: ${rr} | Signals: ${signals}${optionStr}\n\n`;
    };

    // Telegram hard-limits messages to 4096 chars. On days with many setups,
    // chunk into multiple messages staying safely under the 3900 character ceiling.
    const TELEGRAM_MAX_CHARS = 3900;
    const sections: string[] = [];

    if (longs.length > 0) {
      sections.push(`🟢 <b>LONG SETUPS (${longs.length})</b>\n\n`);
      for (const r of longs) sections.push(formatSetup(r));
    } else {
      sections.push(`🟢 <b>LONG SETUPS (0)</b>\n<i>None</i>\n\n`);
    }

    if (shorts.length > 0) {
      sections.push(`🔴 <b>SHORT SETUPS (${shorts.length})</b>\n\n`);
      for (const r of shorts) sections.push(formatSetup(r));
    } else {
      sections.push(`🔴 <b>SHORT SETUPS (0)</b>\n<i>None</i>\n\n`);
    }

    sections.push(summaryFooter);

    const messages: string[] = [];
    let currentMsg = header;

    for (const section of sections) {
      if ((currentMsg + section).length > TELEGRAM_MAX_CHARS && currentMsg !== header) {
        messages.push(currentMsg.trimEnd());
        currentMsg = section;
      } else {
        currentMsg += section;
      }
    }
    if (currentMsg.trim().length > 0) {
      messages.push(currentMsg.trimEnd());
    }

    let allOk = true;
    let lastReason: string | undefined;

    for (const msg of messages) {
      const result = await this.sendMessage(msg, targetChatId);
      if (!result.ok) {
        allOk = false;
        lastReason = result.reason;
      }
    }

    return { sent: allOk, ...(allOk ? {} : (lastReason ? { reason: lastReason } : {})) };
  }

  static async sendBreakoutAlert(
    stocks: Array<{
      symbol: string;
      ltp: number;
      entry: number;
      sl: number;
      target: number;
      rr: string;
      target2?: number | null;
      rr2?: string | null;
      score: number;
      sector: string;
      classification?: string;
      alertKind?: 'BREAKOUT' | 'BREAKDOWN';
      signals?: string[];
      /** Pre-attached by breakout-alert.pipeline — never fetched inside this method. */
      optionSuggestion?: OptionSuggestion;
    }>,
    overrideChatId?: string,
    overrideToken?: string,
    options: { audience?: 'group' | 'personal'; watchOnlyLabel?: string } = {}
  ): Promise<{ ok: boolean; reason?: string }> {
    if (!stocks.length) return { ok: false, reason: 'no_breakouts' };

    let groupChatId = env.TELEGRAM_GROUP_CHAT_ID;
    let personalChatId = env.TELEGRAM_CHAT_ID;
    let token = overrideToken || env.TELEGRAM_BOT_TOKEN;

    if ((!overrideChatId && (!groupChatId || !personalChatId)) || !token) {
      try {
        const settings = await prisma.appSettings.findUnique({ where: { id: 'global' } });
        if (settings) {
          if (!groupChatId) {
            groupChatId = settings.telegramGroupChatId || undefined;
          }
          if (!personalChatId) {
            personalChatId = settings.telegramChatId || undefined;
          }
          if (!token && settings.telegramToken) {
            try {
              token = decrypt(settings.telegramToken);
            } catch (err: unknown) {
              if (err instanceof Error && err.message === 'Invalid ciphertext format.') {
                if (env.NODE_ENV !== 'production') {
                  token = settings.telegramToken;
                } else {
                  console.error('[Telegram] Breakout token decryption failed in production; skipping. Re-save token via /settings.');
                }
              } else {
                throw err;
              }
            }
          }
        }
      } catch (dbErr) {
        console.error('[Telegram] Failed to load breakout credentials from AppSettings:', dbErr);
      }
    }

    // 'personal' audience (BREAKOUT_ALERTS=watch) must never fall back to the group chat.
    const chatId =
      options.audience === 'personal' ? overrideChatId || personalChatId : overrideChatId || groupChatId || personalChatId;
    if (options.audience === 'personal' && !chatId) {
      console.warn('[Telegram] BREAKOUT_ALERTS=watch but no personal TELEGRAM_CHAT_ID is configured; alert withheld');
      return { ok: false, reason: 'missing_personal_chat' };
    }

    if (!chatId) {
      console.warn('[Telegram] Neither TELEGRAM_GROUP_CHAT_ID nor TELEGRAM_CHAT_ID is set, skipping breakout alert');
      return { ok: false, reason: 'missing_config' };
    }

    const nowMinute = getISTTime().totalMinutes;
    let watchOnlyCount = 0;
    const stockLines = stocks.map((s) => {
      const isBreakdown =
        s.alertKind === 'BREAKDOWN' || s.signals?.includes('BREAKDOWN');
      const icon = isBreakdown ? '📉' : '🚀';
      // Where CMP stands vs the planned (pullback) entry: honest "wait for retest" / R:R-at-CMP / watch-only text.
      // Display only — entry, stop, target and the send decision are unchanged.
      const entryCtx = assessAlertEntry({
        direction: isBreakdown ? 'SHORT' : 'LONG',
        ltp: s.ltp,
        entry: s.entry,
        sl: s.sl,
        target: s.target,
        target2: s.target2 ?? null,
        nowMinute,
      });
      if (entryCtx.watchOnly) watchOnlyCount++;
      const entryLines = describeAlertEntry(entryCtx, s.entry, s.ltp, isBreakdown ? 'SHORT' : 'LONG')
        .map((l) => `\n   ${escapeTelegramHtml(l)}`)
        .join('');

      const target2Line =
        s.target2 !== undefined && s.target2 !== null
          ? `\n   Target 2: ₹${s.target2.toFixed(2)} (RR: ${escapeTelegramHtml(s.rr2 ?? '')})`
          : '';

      let optionText = '';
      const suggestion = s.optionSuggestion;
      if (suggestion && !suggestion.error && suggestion.formattedName) {
        const priceText = suggestion.ltp ? ` @ ₹${suggestion.ltp.toFixed(2)}` : '';
        const optionLabel = escapeTelegramHtml(suggestion.formattedName);
        optionText = `\n   🎯 Option: <b>${optionLabel}${priceText}</b>`;
      }

      let slFooter = 'Stop loss closes on 15m candle';
      if (s.signals?.includes('RANGE')) {
        slFooter = 'Stop loss closes on 15m candle (RANGE breakout)';
      } else if (s.signals?.includes('TREND')) {
        slFooter = 'Stop loss closes on 15m candle (TREND continuation)';
      }

      return (
        `${icon} <b>${escapeTelegramHtml(s.symbol)}</b> (${escapeTelegramHtml(s.sector)})\n` +
        `   LTP: ₹${s.ltp.toFixed(2)} | Score: ${s.score}\n` +
        `   Entry: ₹${s.entry.toFixed(2)} | SL: ₹${s.sl.toFixed(2)} | Target 1: ₹${s.target.toFixed(2)}${target2Line}\n` +
        `   RR at entry: ${escapeTelegramHtml(s.rr)}${optionText}${entryLines}\n` +
        `   <i>${escapeTelegramHtml(slFooter)}</i>`
      );
    });

    const timeStr = new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: 'short'
    });

    const hasBreakdown = stocks.some(
      (s) => s.alertKind === 'BREAKDOWN' || s.signals?.includes('BREAKDOWN')
    );
    const hasBreakout = stocks.some(
      (s) => s.alertKind === 'BREAKOUT' || s.signals?.includes('BREAKOUT') || !s.alertKind
    );
    const allWatchOnly = watchOnlyCount === stocks.length;
    const baseHeadline =
      hasBreakout && hasBreakdown
        ? 'NEW BREAKOUT / BREAKDOWN SIGNALS'
        : hasBreakdown
          ? `NEW BREAKDOWN SIGNAL${stocks.length > 1 ? 'S' : ''}`
          : `NEW BREAKOUT SIGNAL${stocks.length > 1 ? 'S' : ''}`;
    const headline = options.watchOnlyLabel
      ? `${baseHeadline} (${options.watchOnlyLabel})`
      : allWatchOnly
        ? `${baseHeadline} (WATCH ONLY)`
        : baseHeadline;

    // Get unique classifications and check for volume spike across the batch
    const classifications = Array.from(new Set(stocks.map(s => s.classification || 'NORMAL'))).join(' / ');
    const hasVolumeSpike = stocks.some(s => s.signals?.includes('VOLUME_SPIKE'));
    const volText = hasVolumeSpike ? ' + Volume Spike' : '';

    const footnote = hasBreakdown && !hasBreakout
      ? escapeTelegramHtml(`⚠️ ${classifications} CPR${volText} + Price < BC. Verify before trading.`)
      : hasBreakout && hasBreakdown
        ? escapeTelegramHtml(`⚠️ ${classifications} CPR${volText} at CPR band edge. Verify before trading.`)
        : escapeTelegramHtml(`⚠️ ${classifications} CPR${volText} + Price > TC. Verify before trading.`);

    // B8 fix: Telegram hard-limits messages to 4096 chars. On high-volume days
    // joining all results into one string silently drops the entire alert.
    // Chunk into multiple messages staying safely under the limit.
    const TELEGRAM_MAX_CHARS = 3900;
    const header = `⚡ <b>${headline}</b>\n📅 ${timeStr} IST\n\n`;
    const headerLen = header.length + footnote.length + 4; // +4 for '\n\n' separators

    let allOk = true;
    let firstMessage = true;
    let chunk = '';
    const sendChunk = async (text: string, isLast: boolean) => {
      const prefix = firstMessage ? header : `⚡ <b>${headline} (cont.)</b>\n\n`;
      const suffix = isLast ? `\n\n${footnote}` : '';
      const result = await this.sendMessage(prefix + text + suffix, chatId, overrideToken);
      if (!result || !result.ok) allOk = false;
      firstMessage = false;
    };

    for (let i = 0; i < stockLines.length; i++) {
      const line = stockLines[i]!;
      const separator = chunk.length > 0 ? '\n\n' : '';
      const candidate = chunk + separator + line;
      const isLast = i === stockLines.length - 1;

      if (candidate.length + headerLen > TELEGRAM_MAX_CHARS && chunk.length > 0) {
        await sendChunk(chunk, false);
        chunk = line;
      } else {
        chunk = candidate;
      }

      if (isLast && chunk.length > 0) {
        await sendChunk(chunk, true);
      }
    }

    // Edge case: empty stock list (should be caught by the guard at line 236,
    // but just in case the list is empty after mapping)
    if (stockLines.length === 0) {
      const message = `${header}${footnote}`;
      const emptyRes = await this.sendMessage(message, chatId, overrideToken);
      if (!emptyRes || !emptyRes.ok) allOk = false;
    }

    return { ok: allOk };
  }
}
