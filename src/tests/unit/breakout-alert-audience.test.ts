import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramService } from '../../services/alert/telegram.service';
import { env } from '../../config/env';

const stock = {
  symbol: 'ICICIPRULI', ltp: 443.2, entry: 448.21, sl: 453.15, target: 439.97, rr: '1:1.7', score: 80,
  sector: 'Financial Services', classification: 'NORMAL', alertKind: 'BREAKDOWN' as const, signals: ['BREAKDOWN'],
};

test('BREAKOUT_ALERTS defaults to watch (owner chat only)', () => {
  assert.equal(env.BREAKOUT_ALERTS, 'watch');
});

test('watch audience: labelled headline, sent to the given personal chat', async () => {
  const orig = TelegramService.sendMessage;
  const sent: Array<{ text: string; chat?: string }> = [];
  TelegramService.sendMessage = async (text: string, chat?: string) => {
    sent.push({ text, ...(chat ? { chat } : {}) });
    return { ok: true };
  };
  try {
    const r = await TelegramService.sendBreakoutAlert([stock], 'personal-123', 'tok', {
      audience: 'personal',
      watchOnlyLabel: 'WATCH ONLY — no tested edge',
    });
    assert.equal(r.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.chat, 'personal-123');
    assert.match(sent[0]!.text, /NEW BREAKDOWN SIGNAL \(WATCH ONLY — no tested edge\)/);
  } finally {
    TelegramService.sendMessage = orig;
  }
});

test('watch audience never falls back to the group chat when no personal chat exists', async () => {
  const orig = TelegramService.sendMessage;
  const origPersonal = env.TELEGRAM_CHAT_ID;
  const origGroup = env.TELEGRAM_GROUP_CHAT_ID;
  let calls = 0;
  TelegramService.sendMessage = async () => {
    calls++;
    return { ok: true };
  };
  (env as unknown as Record<string, unknown>).TELEGRAM_CHAT_ID = undefined;
  (env as unknown as Record<string, unknown>).TELEGRAM_GROUP_CHAT_ID = 'group-999';
  try {
    const r = await TelegramService.sendBreakoutAlert([stock], undefined, 'tok', { audience: 'personal' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'missing_personal_chat');
    assert.equal(calls, 0);
  } finally {
    TelegramService.sendMessage = orig;
    (env as unknown as Record<string, unknown>).TELEGRAM_CHAT_ID = origPersonal;
    (env as unknown as Record<string, unknown>).TELEGRAM_GROUP_CHAT_ID = origGroup;
  }
});
