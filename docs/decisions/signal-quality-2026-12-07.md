# Signal quality changes — 2026-12-07

Owner approval: Hiren, 2026-12-07 ("Confirmed from my side fix it", with the condition that confidence is
measured before and after each fix). Full numbers: `docs/validation/signal-quality-before-after-2026-12-07.md`.
Owner approval scope: STBT watchlist-only.

Nothing here promises profitability. All live changes are reversible by env flag or by not merging.

## Decisions

| # | Change | Status | Why |
|---|---|---|---|
| 1 | Intraday: time-of-day RVOL gate (vs same-time median of 10 sessions) | **Shadow** (replay only) | Alone: mean −0.092% vs −0.036% before. Not better. |
| 2 | Intraday: realistic entry (market fill, ATR-capped stop, ≥1.5R target) | **Shadow** (replay only) | Alone: −0.132%. Worse. |
| 1+2 | Both together ("AFTER") | **Shadow** | Same mean as today (−0.039% vs −0.036%), fires 4.5 h earlier, 49× more fills; no edge after costs. |
| — | AFTER + NIFTY-aligned direction | **Shadow, candidate** | Only pre-registered filter that beat BEFORE in design and holdout and was positive in holdout (+0.031%, CI includes 0). |
| 3 | STBT watchlist-only | **LIVE** | Negative after costs in every walk-forward period 2016–2026 with production's regime rule (CI below zero each time) and −3.7% / 33% win in the live journal. Revert: `STBT_TRADEABLE=true`. |
| 4 | NIFTY ≥ 50-DMA gate for BTST | **Dropped** | Adds nothing on top of production's EMA20 regime rule (2026: +0.034% vs +0.069%). |
| 5 | Overnight score re-weight (narrow CPR 0, higher value 0, VDU LONG only) | **Shadow** (`[OvernightScoreV2Shadow]` log) | Better 2016–2025 (+0.31 vs +0.19), but flat in 2026 (+0.001 vs +0.069). Scoring changes need live evidence first. |
| 6 | Signal first-fire event log (`SignalEvent` table) | **LIVE** (recording only) | Durable record of when each BREAKOUT/BREAKDOWN/ORB first fired, to measure live vs replay. |
| 7 | 5-minute bar storage (`IntradayBars` table, 16:00 IST capture) | **LIVE** (recording only) | Lets the replay run on our own Fyers data every night instead of borrowed Yahoo data. |

## Promotion rule for shadow items

Promote intraday AFTER(+NIFTY) or the overnight v2 weights only when, on data recorded **after** 2026-12-07
(`npx tsx scripts/validation/intraday-replay-server.ts --from 2026-12-08`, `~/overnight-v2-shadow.log`):
- at least 20 sessions and 300 replay trades (intraday) / 100 picks (overnight);
- mean net after costs above the BEFORE configuration **and** above zero;
- owner sign-off.

## Operations

- Migration `20261207200000_intraday_bars_signal_events` (two new tables, no change to existing ones).
- Optional one-off seed: `npx tsx scripts/backfill-intraday-bars.ts --days 60` (read-only Fyers, ~1 min).
- New cron line in `ops/crontab.example.txt` archives `[OvernightScoreV2Shadow]` at 16:20 IST; `deploy_extract.sh`
  archives it before the PM2 log flush.
- Storage: ~214 symbols × ~75 bars per day ≈ 0.6 MB/day in `IntradayBars`.
