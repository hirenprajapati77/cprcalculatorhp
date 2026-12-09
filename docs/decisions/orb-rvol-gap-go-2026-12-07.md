# Decision Memo: ORB opening-range volume gate and gap-and-go (shadow first)

**Date:** 2026-12-07
**Status:** Accepted by the owner ("take whatever makes the system robust"). Shadow by default; live promotion is a flag flip
after the evidence below.
**Owner approval scope:** shadow only. Live promotion of `FEATURE_ORB_RVOL` requires a separate explicit owner approval.

## 1. Problem (live, 2026-12-07)
An outside channel posted IT-sector option buys (KPITTECH, TECHM, PERSISTENT, HCLTECH) on a strong trend day. The live scanner
tagged all four BULLISH/MOMENTUM, but:
- **ORB could not fire.** 0 ORB_LONG/ORB_SHORT across 212 F&O stocks. With `FEATURE_PACE_VOLUME=false`, ORB compares
  cumulative session volume with a full-day average and needs 1.5x. That is about 20x normal pace at 09:45, 13x at 10:00
  and 4.3x at the 11:30 ORB cut-off. Median ratio at 12:25 was 0.32.
- **No momentum entry.** The only entry is a pullback to TC/BC; on gap-and-trend days price never returns, so targets are hit
  without an entry. Gap-up stocks are also STALE by about 10:45 (90 minutes after crossing the CPR).
- **Direction bug (fixed in this branch, first commit):** `RSI_BEARISH` flipped 31 of 212 long setups to SHORT in the API.

## 2. Change
1. **`OpeningRangeVolume` table** (migration `20261207120000_opening_range_volume`): the 09:15-09:30 volume per symbol per
   session, written once a day by the scanner after 09:30 (Fyers or Yahoo 15m candle). This is durable Postgres state, not
   Redis. Seed it with `npx tsx scripts/backfill-opening-range-volume.ts --days 20` (read-only Fyers history, about 4 req/s).
2. **OR RVOL** = today's opening-range volume / median of the stock's own last 10 sessions (at least 5 required). This is the
   same time window on both sides, with no intraday volume curve and no dependence on the pace-volume calibration.
3. **ORB gate:**
   - With `FEATURE_ORB_RVOL=true`, ORB (signals and trade setup) uses price beyond the OR plus OR RVOL >= 1.5.
   - With no baseline, or with the flag off, ORB keeps the legacy gate, so there is no change in production until the flag is flipped.
4. **Gap-and-go (shadow only):** all of the following:
   - gap >= 0.5% from the previous close;
   - the gap held through the OR (OR low above the previous close for a long);
   - price breaks the OR in the gap direction and is on the right side of VWAP;
   - OR RVOL >= 1.5.

   Entry would be the OR extreme.
5. **`[IntradaySetupShadow]` log:**
   - Logged once per symbol, day, setup and direction, with levels, OR RVOL, gap and whether the live ORB/breakout fired.
   - Score with `npx tsx scripts/analysis/intraday-setup-shadow-outcomes.ts <pm2 log>`. The report gives close-to-trigger
     return and false-break rate, by setup and by RVOL bucket.

## 3. Promotion criteria (FEATURE_ORB_RVOL=true)
- At least 10 sessions and n >= 30 in-window ORB_RVOL events.
- Median close-to-trigger return > 0 and win rate >= 50% after about 0.1% friction.
- False-break rate no worse than the legacy ORB events (`scripts/analysis/orb-outcomes.ts`).
- The rvol_1.5-2 bucket checked separately; raise `ORB_RVOL_MIN` if it carries the losses.

Gap-and-go needs its own memo (entry, stop, target, alert template) before going live.

**What the flag does and does not change (review 2026-12-07):**
- **Telegram alerts are triggered only by `BREAKOUT`/`BREAKDOWN`** (`BreakoutWatcherService.evaluateKind`). `ORB_LONG`
  and `ORB_SHORT` on their own never send an alert, with or without this flag.
- **Turning the flag on changes:**
  - the ORB signals shown in the scanner;
  - the ORB trade setup (entry at the OR high or low, stop near the OR midpoint);
  - the entry, stop and staleness checks of an alert, when a CPR breakout fires on an ORB row.
- **ORB-only alerts need a separate owner decision.** They would need the watcher to treat ORB_* as triggers, plus a
  claim key and cooldown for them.

## 4. Not changed
Scoring weights, the STALE_SETUP penalty, pace volume (stays off), BTST/STBT, and live alerts for gap-and-go.
