import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTriggerLevels, evaluateTrigger, MAX_RISK_PCT } from '../../lib/watch-trigger';
import { WatchTriggerService } from '../../services/alert/watch-trigger.service';
import { TelegramService } from '../../services/alert/telegram.service';

test('buildTriggerLevels: trigger = day high, stop = day low capped at 7%', () => {
  const l = buildTriggerLevels(1520, 1478)!;
  assert.equal(l.triggerPrice, 1520);
  assert.equal(l.stopPrice, 1478);
  assert.equal(l.riskPct, 2.76);
  assert.equal(l.stopCapped, false);
  assert.equal(l.buyZoneHigh, 1550.4);
  const wide = buildTriggerLevels(100, 85)!;
  assert.equal(wide.stopCapped, true);
  assert.equal(wide.stopPrice, 93);
  assert.equal(wide.riskPct, MAX_RISK_PCT);
  assert.equal(buildTriggerLevels(0, 0), null);
  assert.equal(buildTriggerLevels(100, 100)!.stopPrice, 99);
});

test('evaluateTrigger: wait below trigger, trigger in zone, no chase above zone, expire after 15:00', () => {
  const base = { triggerPrice: 100, buyZoneHigh: 102 };
  assert.deepEqual(evaluateTrigger({ ...base, ltp: 99, minute: 600 }), { action: 'WAIT', note: 'BELOW_TRIGGER' });
  assert.deepEqual(evaluateTrigger({ ...base, ltp: 101, minute: 600 }), { action: 'TRIGGER', price: 101 });
  assert.deepEqual(evaluateTrigger({ ...base, ltp: 103, minute: 600 }), { action: 'WAIT', note: 'ABOVE_ZONE' });
  assert.deepEqual(evaluateTrigger({ ...base, ltp: 101, minute: 559 }), { action: 'WAIT' });
  assert.deepEqual(evaluateTrigger({ ...base, ltp: 101, minute: 901 }), { action: 'EXPIRE' });
  assert.deepEqual(evaluateTrigger({ ...base, ltp: null, minute: 600 }), { action: 'WAIT' });
});

test('buy message is clear and honest', () => {
  const msg = WatchTriggerService.formatBuyMessage(
    { symbol: 'KPITTECH', sector: 'IT', module: 'MOMENTUM', triggerPrice: 1520, buyZoneHigh: 1550.4, stopPrice: 1478, riskPct: 2.76, stopCapped: false, triggerLtp: 1524.1 },
    new Date(Date.UTC(2026, 11, 29, 5, 5))
  );
  assert.match(msg, /BUY TRIGGER — SWING \(delivery\)/);
  assert.match(msg, /KPITTECH<\/b> \(IT\) — from last night's watchlist \(Momentum Leader\)/);
  assert.match(msg, /Broke yesterday's high ₹1,520\.00 → LTP <b>₹1,524\.10<\/b>/);
  assert.match(msg, /Stop loss: <b>₹1,478\.00<\/b> on a daily close — risk 2\.8%/);
  assert.match(msg, /not a guarantee/);
});

test('checkPendingTriggers: one BUY per stock, claim prevents duplicates, expiry after 15:00, summary sent', async () => {
  const prevMode = process.env.MARKET_TOOLS_TRIGGERS;
  const rows = [
    { id: 'a', symbol: 'AAA', sessionDate: '2026-12-29', status: 'PENDING', triggerPrice: 100, buyZoneHigh: 102, stopPrice: 95, riskPct: 5, stopCapped: false, sector: 'IT', module: 'MOMENTUM', sawAboveZone: false },
    { id: 'b', symbol: 'BBB', sessionDate: '2026-12-29', status: 'PENDING', triggerPrice: 50, buyZoneHigh: 51, stopPrice: 48, riskPct: 4, stopCapped: false, sector: 'IT', module: 'PATTERN', sawAboveZone: false },
  ];
  const wt: Record<string, unknown> = {};
  const origStore = WatchTriggerService.store;
  WatchTriggerService.store = (() => wt) as unknown as typeof WatchTriggerService.store;
  const origFetch = WatchTriggerService.fetchLtps;
  wt.findMany = async (args: { where: { status?: string } }) => rows.filter((r) => !args.where.status || r.status === args.where.status);
  wt.update = async (args: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(rows.find((r) => r.id === args.where.id)!, args.data);
  wt.updateMany = async (args: { where: { id: string; status: string }; data: Record<string, unknown> }) => {
    const r = rows.find((x) => x.id === args.where.id && x.status === args.where.status);
    if (!r) return { count: 0 };
    Object.assign(r, args.data);
    return { count: 1 };
  };
  WatchTriggerService.fetchLtps = async () => new Map([['AAA', { lp: 101 }], ['BBB', { lp: 53 }]]);
  const sent: string[] = [];
  const origSend = TelegramService.sendRawMessage;
  TelegramService.sendRawMessage = async (text: string) => {
    sent.push(text);
    return { ok: true };
  };
  try {
    // 29 Dec 2026 10:30 IST
    const r1 = await WatchTriggerService.checkPendingTriggers(new Date(Date.UTC(2026, 11, 29, 5, 0)));
    assert.equal(r1.triggered, 1);
    assert.equal(rows[0]!.status, 'TRIGGERED');
    assert.equal(rows[1]!.sawAboveZone, true);
    const r2 = await WatchTriggerService.checkPendingTriggers(new Date(Date.UTC(2026, 11, 29, 5, 5)));
    assert.equal(r2.triggered, 0, 'no second alert for AAA');
    // 15:05 IST -> BBB expires
    const r3 = await WatchTriggerService.checkPendingTriggers(new Date(Date.UTC(2026, 11, 29, 9, 35)));
    assert.equal(r3.expired, 1);
    assert.equal(rows[1]!.status, 'EXPIRED');
    assert.equal(sent.filter((m) => m.includes('BUY TRIGGER')).length, 1, 'exactly one BUY alert');
    assert.ok(sent.some((m) => m.includes('WATCHLIST TRIGGERS — 2026-12-29') && m.includes('ran above the buy zone')));
  } finally {
    TelegramService.sendRawMessage = origSend;
    WatchTriggerService.store = origStore;
    WatchTriggerService.fetchLtps = origFetch;
    if (prevMode === undefined) delete process.env.MARKET_TOOLS_TRIGGERS;
    else process.env.MARKET_TOOLS_TRIGGERS = prevMode;
  }
});
