import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildTriggerLevels, evaluateTrigger, MAX_RISK_PCT } from '../../lib/watch-trigger';
import { WatchTriggerService } from '../../services/alert/watch-trigger.service';
import { TelegramService } from '../../services/alert/telegram.service';
import { FyersAuthService } from '../../services/fyers-auth.service';
import { env } from '../../config/env';

test('MARKET_TOOLS_TRIGGERS schema defaults to shadow', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/config/env.ts'), 'utf8');
  assert.match(src, /MARKET_TOOLS_TRIGGERS:\s*z\.enum\(\['live',\s*'shadow',\s*'off'\]\)\.default\('shadow'\)/);
});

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

type Row = Record<string, unknown> & { id: string; symbol: string; sessionDate: string; scanDate: string; status: string };

/** Minimal in-memory WatchTrigger store supporting the filters the service uses. */
function fakeStore(rows: Row[]) {
  const match = (r: Row, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'scanDate_symbol') {
        const w = v as { scanDate: string; symbol: string };
        return r.scanDate === w.scanDate && r.symbol === w.symbol;
      }
      if (v && typeof v === 'object' && 'lt' in (v as object)) return String(r[k]) < String((v as { lt: string }).lt);
      return r[k] === v;
    });
  let seq = 0;
  return {
    findMany: async (a: { where?: Record<string, unknown> } = {}) => rows.filter((r) => match(r, a.where)),
    findUnique: async (a: { where: Record<string, unknown> }) => rows.find((r) => match(r, a.where)) ?? null,
    create: async (a: { data: Omit<Row, "id"> }) => {
      const data = a.data as Row;
      const r: Row = { sawAboveZone: false, alertSent: false, summarySent: false, ...data, id: `n${++seq}` };
      rows.push(r);
      return r;
    },
    update: async (a: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(rows.find((r) => r.id === a.where.id)!, a.data),
    updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows.filter((r) => match(r, a.where));
      hit.forEach((r) => Object.assign(r, a.data));
      return { count: hit.length };
    },
  };
}

function row(over: Partial<Row> & { id: string; symbol: string }): Row {
  return {
    sessionDate: '2026-12-29', scanDate: '2026-12-28', status: 'PENDING', triggerPrice: 100, buyZoneHigh: 102, stopPrice: 95,
    riskPct: 5, stopCapped: false, sector: 'IT', module: 'MOMENTUM', sawAboveZone: false, alertSent: false, summarySent: false,
    triggerLtp: null, ...over,
  } as Row;
}

const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 29, h, m) - 330 * 60_000); // IST clock on 29 Dec

async function withHarness(
  rows: Row[],
  ltps: Record<string, number>,
  sendOk: (text: string, n: number) => boolean,
  fn: (sent: string[]) => Promise<void>,
  bars: Record<string, { high: number; low: number }> = {},
  cutoff?: Record<string, number>
) {
  const origStore = WatchTriggerService.store;
  const origFetch = WatchTriggerService.fetchLtps;
  const origBars = WatchTriggerService.loadSignalDayBars;
  const origCutoff = WatchTriggerService.fetchCutoffPrices;
  const origSend = TelegramService.sendRawMessage;
  const origMode = env.MARKET_TOOLS_TRIGGERS;
  (env as { MARKET_TOOLS_TRIGGERS: 'live' | 'shadow' | 'off' }).MARKET_TOOLS_TRIGGERS = 'live';
  const sent: string[] = [];
  let n = 0;
  WatchTriggerService.store = (() => fakeStore(rows)) as unknown as typeof WatchTriggerService.store;
  WatchTriggerService.fetchLtps = async () => new Map(Object.entries(ltps).map(([k, v]) => [k, { lp: v }]));
  WatchTriggerService.loadSignalDayBars = async () => new Map(Object.entries(bars));
  // Default: the 15:00 cutoff price equals the test's current price map (tests override when they differ).
  WatchTriggerService.fetchCutoffPrices = async (syms: string[]) =>
    new Map(syms.filter((x) => ltps[x] !== undefined).map((x) => [x, (cutoff ?? ltps)[x]!] as [string, number]).filter(([, v]) => v !== undefined));
  TelegramService.sendRawMessage = async (text: string) => {
    n++;
    const ok = sendOk(text, n);
    if (ok) sent.push(text);
    return ok ? { ok: true } : { ok: false, reason: 'telegram down' };
  };
  try {
    await fn(sent);
  } finally {
    WatchTriggerService.store = origStore;
    WatchTriggerService.fetchLtps = origFetch;
    WatchTriggerService.loadSignalDayBars = origBars;
    WatchTriggerService.fetchCutoffPrices = origCutoff;
    TelegramService.sendRawMessage = origSend;
    (env as { MARKET_TOOLS_TRIGGERS: 'live' | 'shadow' | 'off' }).MARKET_TOOLS_TRIGGERS = origMode;
  }
}

test('checkPendingTriggers: one BUY per stock, claim prevents duplicates, expiry after 15:00, summary sent', async () => {
  const rows = [row({ id: 'a', symbol: 'AAA' }), row({ id: 'b', symbol: 'BBB', triggerPrice: 50, buyZoneHigh: 51, stopPrice: 48, module: 'PATTERN' })];
  await withHarness(rows, { AAA: 101, BBB: 53 }, () => true, async (sent) => {
    const r1 = await WatchTriggerService.checkPendingTriggers(at(10, 30));
    assert.equal(r1.triggered, 1);
    assert.equal(rows[0]!.status, 'TRIGGERED');
    assert.equal(rows[0]!.alertSent, true);
    assert.equal(rows[1]!.sawAboveZone, true);
    const r2 = await WatchTriggerService.checkPendingTriggers(at(10, 35));
    assert.equal(r2.triggered, 0, 'no second alert for AAA');
    const r3 = await WatchTriggerService.checkPendingTriggers(at(15, 5));
    assert.equal(r3.expired, 1);
    assert.equal(rows[1]!.status, 'EXPIRED');
    assert.equal(r3.summarySent, true);
    assert.equal(sent.filter((m) => m.includes('BUY TRIGGER')).length, 1, 'exactly one BUY alert');
    assert.ok(sent.some((m) => m.includes('WATCHLIST TRIGGERS — 2026-12-29') && m.includes('ran above the buy zone')));
    const r4 = await WatchTriggerService.checkPendingTriggers(at(15, 10));
    assert.equal(r4.summarySent, false, 'summary only once');
    assert.equal(sent.filter((m) => m.includes('WATCHLIST TRIGGERS')).length, 1);
  });
});

test('B1: a BUY alert that failed to deliver is re-sent next scan while price is still in the buy zone', async () => {
  const rows = [row({ id: 'a', symbol: 'AAA' })];
  const ltps: Record<string, number> = { AAA: 101 };
  await withHarness(rows, ltps, (_t, n) => n > 1, async (sent) => {
    await WatchTriggerService.checkPendingTriggers(at(10, 30));
    assert.equal(rows[0]!.status, 'TRIGGERED');
    assert.equal(rows[0]!.alertSent, false, 'first send failed');
    const r2 = await WatchTriggerService.checkPendingTriggers(at(10, 35));
    assert.equal(r2.resent, 1);
    assert.equal(rows[0]!.alertSent, true);
    const r3 = await WatchTriggerService.checkPendingTriggers(at(10, 40));
    assert.equal(r3.resent, 0, 'no duplicate after delivery');
    assert.equal(sent.filter((m) => m.includes('BUY TRIGGER')).length, 1);
  });
});

test('B1: no re-send once price has left the buy zone; summary flags the undelivered alert', async () => {
  const rows = [row({ id: 'a', symbol: 'AAA' })];
  const ltps: Record<string, number> = { AAA: 101 };
  await withHarness(rows, ltps, (t) => !t.includes('BUY TRIGGER'), async (sent) => {
    await WatchTriggerService.checkPendingTriggers(at(10, 30));
    ltps.AAA = 105; // above zone
    const r2 = await WatchTriggerService.checkPendingTriggers(at(10, 35));
    assert.equal(r2.resent, 0);
    await WatchTriggerService.checkPendingTriggers(at(15, 5));
    assert.ok(sent.some((m) => m.includes('AAA ✅') && m.includes('alert not delivered')));
  });
});

test('B2: day summary is sent even when every trigger fired before 15:00', async () => {
  const rows = [row({ id: 'a', symbol: 'AAA' }), row({ id: 'b', symbol: 'BBB' })];
  await withHarness(rows, { AAA: 101, BBB: 100.5 }, () => true, async (sent) => {
    const r1 = await WatchTriggerService.checkPendingTriggers(at(11, 0));
    assert.equal(r1.triggered, 2);
    const r2 = await WatchTriggerService.checkPendingTriggers(at(15, 5));
    assert.equal(r2.expired, 0);
    assert.equal(r2.summarySent, true);
    assert.equal(sent.filter((m) => m.includes('WATCHLIST TRIGGERS')).length, 1);
  });
});

test('B3: a failed day summary is retried on the next scan; stale PENDING from past sessions expires', async () => {
  const rows = [row({ id: 'a', symbol: 'AAA' }), row({ id: 'old', symbol: 'OLD', sessionDate: '2026-12-24', scanDate: '2026-12-23' })];
  await withHarness(rows, {}, (t, n) => !(t.includes('WATCHLIST TRIGGERS') && n === 1), async (sent) => {
    const r1 = await WatchTriggerService.checkPendingTriggers(at(15, 5));
    assert.equal(rows[1]!.status, 'EXPIRED', 'past-session PENDING expired');
    assert.equal(r1.summarySent, false, 'first summary send failed');
    assert.equal(rows[0]!.summarySent, false);
    const r2 = await WatchTriggerService.checkPendingTriggers(at(15, 10));
    assert.equal(r2.summarySent, true);
    assert.equal(rows[0]!.summarySent, true);
    assert.equal(sent.filter((m) => m.includes('WATCHLIST TRIGGERS')).length, 1);
  });
});

test('B5: NO_DATA triggers are filled when the signal-day bar appears (on save and on the next scan)', async () => {
  const rows: Row[] = [];
  const bars: Record<string, { high: number; low: number }> = {};
  await withHarness(rows, { AAA: 120.5, BBB: 50 }, () => true, async () => {
    const cands = [
      { symbol: 'AAA', module: 'MOMENTUM', sector: 'IT' },
      { symbol: 'BBB', module: 'PATTERN', sector: 'IT' },
    ] as unknown as Parameters<typeof WatchTriggerService.saveFromWatchlist>[2];
    await WatchTriggerService.saveFromWatchlist('2026-12-28', '2026-12-29', cands);
    assert.deepEqual(rows.map((r) => r.status), ['NO_DATA', 'NO_DATA']);
    bars.AAA = { high: 120, low: 116 };
    await WatchTriggerService.saveFromWatchlist('2026-12-28', '2026-12-29', cands); // re-save fills AAA
    assert.equal(rows.find((r) => r.symbol === 'AAA')!.status, 'PENDING');
    assert.equal(rows.find((r) => r.symbol === 'AAA')!.triggerPrice, 120);
    bars.BBB = { high: 49, low: 48 };
    const r = await WatchTriggerService.checkPendingTriggers(at(10, 0)); // scan fills BBB
    assert.equal(rows.find((x) => x.symbol === 'BBB')!.status === 'PENDING' || rows.find((x) => x.symbol === 'BBB')!.status === 'TRIGGERED', true);
    assert.equal(rows.find((x) => x.symbol === 'AAA')!.status, 'TRIGGERED');
    assert.ok(r.triggered >= 1);
    // An existing non-NO_DATA row is never overwritten.
    bars.AAA = { high: 999, low: 1 };
    await WatchTriggerService.saveFromWatchlist('2026-12-28', '2026-12-29', cands);
    assert.equal(rows.find((x) => x.symbol === 'AAA')!.triggerPrice, 120);
  }, bars);
});

test('new B3: delayed first scan after 15:00 still does one final price check before expiring', async () => {
  // Last scan ran at 14:50 (price below trigger); the 14:55 bucket was skipped; next scan runs at 15:03.
  const rows = [row({ id: 'a', symbol: 'AAA' }), row({ id: 'b', symbol: 'BBB' }), row({ id: 'c', symbol: 'CCC' })];
  const ltps: Record<string, number> = { AAA: 99, BBB: 99, CCC: 99 };
  await withHarness(rows, ltps, () => true, async (sent) => {
    await WatchTriggerService.checkPendingTriggers(at(14, 50));
    assert.ok(rows.every((r) => r.status === 'PENDING'));
    ltps.AAA = 101; // broke into the buy zone around 14:57
    ltps.CCC = 104; // ran above the zone
    const r = await WatchTriggerService.checkPendingTriggers(at(15, 3));
    assert.equal(r.triggered, 1, 'AAA triggered on the final check');
    assert.equal(rows[0]!.status, 'TRIGGERED');
    assert.equal(rows[1]!.status, 'EXPIRED');
    assert.equal(rows[2]!.status, 'EXPIRED');
    assert.equal(rows[2]!.sawAboveZone, true);
    assert.equal(sent.filter((m) => m.includes('BUY TRIGGER') && m.includes('AAA')).length, 1);
    // Only one final check: a later scan does nothing new.
    ltps.BBB = 101;
    const r2 = await WatchTriggerService.checkPendingTriggers(at(15, 8));
    assert.equal(r2.triggered, 0);
  });
});

test('new B1: NO_DATA rows are reported separately and not counted as watched (no ₹0.00 text)', async () => {
  const rows = [
    row({ id: 'a', symbol: 'AAA', status: 'TRIGGERED', alertSent: true, triggerLtp: 101 }),
    row({ id: 'b', symbol: 'BBB', status: 'EXPIRED' }),
    row({ id: 'n', symbol: 'NNN', status: 'NO_DATA', triggerPrice: 0, buyZoneHigh: 0, stopPrice: 0 }),
  ];
  await withHarness(rows, {}, () => true, async (sent) => {
    await WatchTriggerService.checkPendingTriggers(at(15, 5));
    const summary = sent.find((m) => m.includes('WATCHLIST TRIGGERS'))!;
    assert.match(summary, /Triggered: <b>1<\/b> of 2 \(1 not watched: no signal-day data\)/);
    assert.match(summary, /NNN — no signal-day data/);
    assert.doesNotMatch(summary, /₹0\.00/);
  });
});

test('B3: a concurrent save that hits the unique key is treated as existing (row kept, NO_DATA still filled)', async () => {
  const rows: Row[] = [];
  const bars: Record<string, { high: number; low: number }> = { AAA: { high: 120, low: 116 } };
  await withHarness(rows, {}, () => true, async () => {
    const store = WatchTriggerService.store() as unknown as { create: (a: unknown) => Promise<unknown> };
    const realCreate = store.create;
    const origStore = WatchTriggerService.store;
    // Simulate the other process inserting a NO_DATA row between our findUnique and create.
    WatchTriggerService.store = (() => ({
      ...origStore(),
      create: async () => {
        rows.push(row({ id: 'other', symbol: 'AAA', status: 'NO_DATA', triggerPrice: 0, buyZoneHigh: 0, stopPrice: 0 }));
        const e = new Error('Unique constraint failed') as Error & { code: string };
        e.code = 'P2002';
        throw e;
      },
    })) as unknown as typeof WatchTriggerService.store;
    try {
      const saved = await WatchTriggerService.saveFromWatchlist('2026-12-28', '2026-12-29', [
        { symbol: 'AAA', module: 'MOMENTUM', sector: 'IT' },
      ] as unknown as Parameters<typeof WatchTriggerService.saveFromWatchlist>[2]);
      assert.equal(saved, 1);
      assert.equal(rows.length, 1, 'still exactly one row');
      assert.equal(rows[0]!.status, 'PENDING', 'NO_DATA row filled with levels');
      assert.equal(rows[0]!.triggerPrice, 120);
    } finally {
      WatchTriggerService.store = origStore;
      void realCreate;
    }
  }, bars);
});

test('P2a: final check uses the price AT the 15:00 cutoff, not a later live price', async () => {
  const rows = [row({ id: 'a', symbol: 'AAA' }), row({ id: 'b', symbol: 'BBB' })];
  // Live price at 15:03 would trigger both; at the 15:00 cutoff AAA was in the zone, BBB still below trigger.
  await withHarness(rows, { AAA: 101, BBB: 101 }, () => true, async (sent) => {
    const r = await WatchTriggerService.checkPendingTriggers(at(15, 3));
    assert.equal(r.triggered, 1);
    assert.equal(rows[0]!.status, 'TRIGGERED');
    assert.equal(rows[0]!.triggerLtp, 100.6, 'recorded the cutoff price');
    assert.equal(rows[1]!.status, 'EXPIRED');
    const msg = sent.find((m) => m.includes('BUY TRIGGER'))!;
    assert.match(msg, /price at the 15:00 cutoff <b>₹100\.60<\/b> \(final check\)/);
  }, {}, { AAA: 100.6, BBB: 99.5 });
});

test('P2b: no cutoff price -> EXPIRED_NO_QUOTE (unknown), shown as not confirmed in the summary', async () => {
  const rows = [row({ id: 'a', symbol: 'AAA' })];
  await withHarness(rows, {}, () => true, async (sent) => {
    await WatchTriggerService.checkPendingTriggers(at(15, 3));
    assert.equal(rows[0]!.status, 'EXPIRED_NO_QUOTE');
    assert.ok(sent.some((m) => m.includes('AAA — no price at the 15:00 cutoff (not confirmed)')));
  });
});

test('fetchCutoffPrices picks the close of the 5m bar ending at 15:00', async () => {
  const origToken = FyersAuthService.getAccessToken;
  const origCreds = FyersAuthService.getCredentials;
  const origFetch = global.fetch;
  FyersAuthService.getAccessToken = async () => 'tok';
  FyersAuthService.getCredentials = () => ({ appId: 'APP-100', secretId: 'x', redirectUrl: 'http://localhost' });
  const t = (h: number, m: number) => Date.parse(`2026-12-29T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+05:30`) / 1000;
  global.fetch = (async () =>
    new Response(JSON.stringify({ s: 'ok', candles: [[t(14, 50), 1, 1, 1, 100.1, 0], [t(14, 55), 1, 1, 1, 100.6, 0], [t(15, 0), 1, 1, 1, 103, 0]] }), { status: 200 })) as typeof fetch;
  try {
    const m = await WatchTriggerService.fetchCutoffPrices(['AAA'], '2026-12-29');
    assert.equal(m.get('AAA'), 100.6);
    global.fetch = (async () => new Response('x', { status: 500 })) as typeof fetch;
    assert.equal((await WatchTriggerService.fetchCutoffPrices(['AAA'], '2026-12-29')).size, 0);
  } finally {
    FyersAuthService.getAccessToken = origToken;
    FyersAuthService.getCredentials = origCreds;
    global.fetch = origFetch;
  }
});
