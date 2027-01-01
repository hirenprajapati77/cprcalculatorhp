import test from 'node:test';
import assert from 'node:assert/strict';
import { splitTelegramHtmlMessage, telegramVisibleLength, TelegramService } from '@/services/alert/telegram.service';
import { MarketToolsWatchService } from '@/services/alert/market-tools-watch.service';
import { WatchTriggerService } from '@/services/alert/watch-trigger.service';

test('telegramVisibleLength ignores tags and counts entities as one character', () => {
  assert.equal(telegramVisibleLength('<b>AB</b> &amp; <i>C</i>'), 6);
});

test('short messages are not split', () => {
  assert.deepEqual(splitTelegramHtmlMessage('<b>x</b>\n\ny'), ['<b>x</b>\n\ny']);
});

test('long messages split only at blank lines, each part under the limit, nothing lost', () => {
  const blocks = Array.from({ length: 30 }, (_, i) => `• <b>STOCK${i}</b>\n   Setup: <b>${'x'.repeat(150)}</b>`);
  const html = blocks.join('\n\n');
  const parts = splitTelegramHtmlMessage(html, 1000);
  assert.ok(parts.length > 1);
  for (const p of parts) {
    assert.ok(telegramVisibleLength(p) <= 1000);
    assert.equal((p.match(/<b>/g) ?? []).length, (p.match(/<\/b>/g) ?? []).length, 'tags balanced per part');
  }
  assert.equal(parts.join('\n\n'), html);
});

test('watchlist longer than Telegram allows is sent in parts; triggers saved once all parts arrive', async () => {
  const long = Array.from({ length: 30 }, (_, i) => `• <b>S${i}</b>\n   ${'y'.repeat(200)}`).join('\n\n');
  const origAssemble = MarketToolsWatchService.assembleWatchReport;
  const origSend = TelegramService.sendRawMessage;
  const origSave = WatchTriggerService.saveFromWatchlist;
  const sent: string[] = [];
  let saved = 0;
  MarketToolsWatchService.assembleWatchReport = (async () => ({
    ready: true,
    scanDate: '2026-12-31',
    nextSessionDate: '2027-01-01',
    candidates: [{ symbol: 'S0', sector: 'X', module: 'MOMENTUM', previousClose: 1, setupDetail: '', context: '' }],
    candidateCount: 1,
    message: long,
  })) as typeof origAssemble;
  TelegramService.sendRawMessage = async (text: string) => {
    sent.push(text);
    return { ok: true };
  };
  WatchTriggerService.saveFromWatchlist = (async () => {
    saved++;
    return 0;
  }) as unknown as typeof origSave;
  try {
    const res = await MarketToolsWatchService.dispatchWatchAlerts();
    assert.equal(res.deliveryStatus, 'delivered');
    assert.ok(sent.length >= 2);
    for (const t of sent) assert.ok(telegramVisibleLength(t) < 4096);
    assert.match(sent[1]!, /cont\. 2\//);
    assert.equal(saved, 1);
  } finally {
    MarketToolsWatchService.assembleWatchReport = origAssemble;
    TelegramService.sendRawMessage = origSend;
    WatchTriggerService.saveFromWatchlist = origSave;
  }
});
