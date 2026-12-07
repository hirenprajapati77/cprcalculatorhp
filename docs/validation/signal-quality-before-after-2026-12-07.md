# Signal quality: before / after confidence — 2026-12-07

Three independent measurements. "Mean net" is per trade after costs. The 95% CI is a bootstrap or normal
interval on that mean: if it includes 0, the result cannot be told apart from zero edge.

## 1. Live journal baseline (before any change)

Source: live `/api/journal`, captured 2026-12-07 14:41 UTC, 174 closed trades, option premium % after charges
(`journal-baseline-2026-12-07.json`).

| Type | Trades | Win | Mean net | 95% CI | PF |
|---|---|---|---|---|---|
| CPR intraday | 41 | 56.1% | +12.58% | [+1.07, +24.93] | 2.83 |
| BTST | 94 | 51.1% | +4.48% | [−2.18, +12.05] | 1.59 |
| **STBT** | 39 | **33.3%** | **−3.70%** | [−11.9, +5.72] | **0.67** |

This is the yardstick the live changes will be compared against after 20+ sessions.

## 2. Overnight (BTST / STBT): 10-year walk-forward

NSE daily data 2016 – 4 Dec 2026, 211 F&O symbols, top 5 READY picks per day and direction, exit next open,
cost 0.116% round trip. Every policy includes production's EMA20 regime rule (`overnight-policy-before-after-2026-12-07.json`).

**BTST, mean net % per trade [95% CI]**

| Period | BEFORE (today) | AFTER (live) | V2 weights (shadow) | + SMA50 gate (dropped) |
|---|---|---|---|---|
| 2016–2023 | +0.190 [0.162, 0.218] | same | +0.312 [0.273, 0.349] | +0.181 |
| 2024–2025 | +0.193 [0.146, 0.243] | same | +0.274 [0.218, 0.329] | +0.190 |
| 2026 to 13 Nov | +0.069 [−0.007, 0.140] | same | +0.001 [−0.320, 0.218] | +0.034 |
| 14 Nov – 4 Dec (unseen) | +0.150 [−0.010, 0.315] | same | +0.199 [−0.018, 0.455] | +0.150 |
| 8 Sep – 4 Dec (60 d) | +0.175 [0.054, 0.300] | same | +0.174 [−0.041, 0.386] | +0.188 |

**STBT, mean net % per trade [95% CI]** (AFTER = 0 trades, watchlist only)

| Period | Trades | BEFORE |
|---|---|---|
| 2016–2023 | 3,388 | −0.240 [−0.287, −0.193] |
| 2024–2025 | 913 | −0.266 [−0.344, −0.183] |
| 2026 to 13 Nov | 583 | −0.176 [−0.262, −0.091] |
| 14 Nov – 4 Dec | 0 | (regime blocked all) |
| 8 Sep – 4 Dec | 160 | −0.134 [−0.215, −0.051] |

**Combined BTST + STBT book, mean per trade:** 2016–23 +0.041 → +0.190; 2024–25 +0.021 → +0.193;
2026 to 13 Nov −0.068 → +0.069; 60-day +0.007 → +0.175. Removing STBT is the only change that improves
every period. The v2 weights improve 2016–2025 but not 2026, so they stay in shadow.

## 3. Intraday CPR breakouts: 60-session replay

Production code (`applyBreakoutSignals`, `computeTradeSetup`, staleness, alert debounce and cooldown) replayed on
5-minute bars, 212 F&O symbols, 8 Sep – 7 Dec 2026. Design: 8 Sep – 30 Oct. Holdout: 2 Nov – 7 Dec.
Cost 0.12% round trip (`intraday-before-after-2026-12-07.json`).

| Config | Trades | Win | Mean net | 95% CI | PF | Median first fire |
|---|---|---|---|---|---|---|
| BEFORE (today) | 151 (404 limit orders never filled) | 41.7% | −0.036% | [−0.157, +0.084] | 0.88 | 14:40 |
| Fix 1 only (time-of-day gate) | 3,122 | 37.9% | −0.092% | [−0.123, −0.061] | 0.77 | — |
| Fix 2 only (realistic entry) | 729 | 36.8% | −0.132% | [−0.185, −0.079] | 0.60 | — |
| AFTER (fix 1 + 2) | 7,452 | 44.3% | −0.039% | [−0.067, −0.012] | 0.92 | 10:00 |

Pre-registered filters on AFTER (pass = beat BEFORE in design −0.057 **and** holdout +0.006, **and** positive in holdout):

| Filter | Design | Holdout | Pass |
|---|---|---|---|
| NIFTY aligned | +0.024 | +0.031 [−0.025, +0.088] | **yes** |
| Narrow CPR | +0.024 | −0.043 | no |
| RVOL ≥ 2.5 | −0.028 | 0.000 | no |
| Fired before 11:00 | −0.017 | −0.016 | no |
| *Exploratory, not pre-registered:* NIFTY + narrow CPR | +0.123 [0.059, 0.185] | +0.061 [−0.013, 0.141] | watch |

**Reading:** the current intraday signal fires late (median 14:40) and its CPR-level limit entry rarely fills,
so live results are dominated by few trades. The fixes make it fire early and fill, but do not add edge on
their own. NIFTY alignment is the one filter that held up out of sample, and its CI still includes zero —
so intraday changes stay in shadow and are re-measured nightly on our own stored bars.

## How "after" will be verified

1. **STBT:** compare the live journal 20+ sessions after deploy against section 1 (BTST-only book).
2. **Intraday:** `npx tsx scripts/validation/intraday-replay-server.ts --from 2026-12-08` on stored Fyers bars —
   same table as section 3, plus a fidelity check of replay BEFORE fires vs live `SignalEvent` rows.
3. **Overnight v2:** join `~/overnight-v2-shadow.log` with next-day opens; compare v1 vs v2 picks.

## 4. Follow-up tests (same day): exit rules and BTST sector cap

Data: `intraday-exit-rules-2026-12-07.json`, `btst-sector-cap-2026-12-07.json`. Workbook with all tables and the
10-year BTST pick list: `CPRPRO-exit-and-sector-study-2026-12-07.xlsx` (delivered separately).

**Intraday exits** (same trades, paired difference vs the production stop/target/15:15 plan, AFTER signal set):

| Exit rule | Diff vs BASE, all | Design | Holdout | Verdict |
|---|---|---|---|---|
| No target (stop or 15:15) | +0.010 [0.001, 0.019] | +0.008 | +0.013 | marginal; within noise in each half |
| Breakeven stop after 1R | −0.001 | −0.002 | +0.001 | neutral |
| Trail 1R after 1R | +0.009 | −0.001 | +0.024 | inconsistent |
| Half at 1R | −0.012 [−0.019, −0.004] | −0.012 | −0.010 | worse |
| Flat at 13:30 | −0.035 [−0.049, −0.022] | −0.034 | −0.037 | clearly worse |

Exits are not the lever: the spread between rules is a few hundredths of a percent. What separates trades is
NIFTY agreement (aligned +0.027 vs against ≈ −0.15) and fire time (09:xx −0.005 → 15:xx −0.184).

**BTST sector cap** (max picks per sector per night; live policy, exit next open):

| Period | Uncapped | Cap 2 (backfill) | Cap 1 (backfill) |
|---|---|---|---|
| 2016–2023 | +0.190 | +0.190 | +0.185 |
| 2024–2025 | +0.193 | +0.186 | +0.187 |
| 2026 to 13 Nov | +0.069 | +0.067 | +0.069 |
| Last 60 days | +0.175 | +0.166 | +0.174 |

No change worth making: picks already span about 4 sectors a night, and the worst night (−7.6%) was market-wide.
