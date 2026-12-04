# Decision Memo: `FEATURE_PACE_VOLUME` held OFF; shadow logging until recalibrated

**Date:** 2026-11-24
**Status:** Proposed (Held OFF in production pending recalibration)
**Scope:** `src/lib/market-hours.ts` (`expectedVolumeFraction`), `src/services/signal.service.ts`, production `.env`

## 1. Context
PR #329/#331/#332 added pace-normalised volume (`volumeRatio = rawVolumeRatio / expectedVolumeFraction`)
behind `FEATURE_PACE_VOLUME`, and #332 documented activating it in production.
Production was later set back to `FEATURE_PACE_VOLUME="false"` via the server `.env`
(PR #339 only exports the flag to PM2 and logs it at boot; it does not change its value).
Date and release of the flag state: **2026-11-24 (enforced in production build `aee7df6fbd27`)**. Boot line confirming it:
`[FEATURE_PACE_VOLUME: false]`.

## 2. Why it stays off (review findings, not new measurements)
- **Thin calibration.** The 0.05 floor and 0.48 midday anchor were fitted to roughly 1–2 sessions of
  telemetry (telemetry only began 2026-11-19 and #328 fixed a BigInt crash that wrote no rows before 2026-11-20).
  The curve's own docstring asks for at least 2 trading days; this is a small sample either way.
- **Floor amplification.** At the open the 0.05 floor divides raw volume by 0.05, up to 20x.
  A stock needs only about 7.5% of its 20-day average volume to pass the 1.5 confirmation bar at ~09:30–09:35,
  which is close to a normal opening.
- **Fit target.** `VolumeTelemetry.rawRatio` is session volume / 20-day average, not the share of that day's final volume.
  Averaging it by minute only approximates a cumulative-volume curve.
- **Shape.** The curve is piecewise linear; NSE volume is typically front-loaded.
- The ORB raw-volume floor (0.08) is a partial guard, not a substitute for a validated curve.

## 3. Consequence of keeping it off
Volume ratio equals raw volume vs the 20-day average, so a breakout needs 1.5x the full-day average.
Expect few early-session (before ~noon) breakouts and almost no early ORB signals. This is the signal
scarcity #329 set out to fix. It is the conservative failure mode and is accepted until recalibration.

## 4. Shadow logging (this change)
While the flag is off, `SignalService` computes the pace ratio and logs one line per symbol per scan
only when pace would clear the bar and raw would not:
`[PaceShadow] {"symbol","date","minuteOfDay","raw","pace","expected","ltp","tc","bc","provenance"}`.
It never changes `volumeRatio` or any signal. Logic lives in `src/lib/pace-shadow.ts` (unit tested).
Review with `pm2 logs | grep PaceShadow` or the PM2 log files.

## 5. Criteria to re-enable (all required)
1. At least 10 full trading sessions of telemetry, with the day's final volume captured so the curve is fitted on
   true cumulative fractions (not currently stored; needs a follow-up schema decision).
2. A refit curve, ideally concave/front-loaded, with the opening floor justified by data.
3. Review of `[PaceShadow]` events against what price did afterwards (hit-rate / false-breakout rate versus
   events that raw volume already confirmed).
4. Owner approval recorded here, then flip `.env`, redeploy via `ops/deploy.ps1`, and confirm the boot log line.

## 6. Follow-ups
- Decide whether to add end-of-day final volume to telemetry (additive migration).
- Replace "active in production" statements in CHANGELOG and the acceptance doc (done in this change).

## 7. Addendum 2026-11-26: Curve v2 (shadow only)
Telemetry joined to bhavcopy volume (`scripts/pace-curve-fit.sql`, sessions 2026-11-23/25/26, F&O universe) shows the
current curve understates expected volume by about 2.3x at 09:30, 1.8x at 10:00, 1.5x at 10:30 and 1.26x at 11:30,
and is accurate from about 13:00. `src/lib/volume-curve-v2.ts` holds provisional empirical knots (bucket medians placed at
bucket start + 5 min), used ONLY by `[PaceShadow]`, which now logs both versions (`gained`/`pace`/`expected` = v1;
`gainedV2`/`paceV2`/`expectedV2` = v2). Live behavior and the flag are unchanged.
- No separate early raw-volume floor is added to v2: with the empirical curve the pace bar already implies
  raw >= 1.5 x F(t) (about 0.19 at 09:35), so a floor of the previous size (0.08) would never bind. The remaining
  early-session uncertainty is the spread across stocks (p25-p75 about 0.08-0.16 at 09:30), which a floor cannot fix.
- Re-enabling still requires the criteria in section 5; v2 knots must be regenerated from the full query-4 output.

## 8. Addendum 2026-12-04: Shadow follows the scanner path; CPR and ORB scored separately
An external review found two defects in the shadow evidence, both fixed:
- **CPR/ORB conflation.** The analyzer mapped `BREAKOUT` and `ORB_LONG` to the same `LONG` event (earliest wins)
  and scored ORB false breaks against CPR TC/BC. Events are now keyed by signal, ORB is scored against the opening-range
  high/low, and the report has separate CPR and ORB rows.
- **First-pass only.** `[PaceShadow]` was logged by `SignalService` (no hold, no reclaim) and compared with first-pass
  live signals. `ScannerService` then adds breakouts through the hold/reclaim path. The line is now logged by
  `ScannerService` after that pass, simulating both passes and comparing with the final live signals. BTST jobs,
  backtests and index discovery, which also call `getSignals`, no longer emit shadow lines.

Lines now carry `schema: 2`, `orHigh`/`orLow` and `holdMinutes`. Lines before this change are schema 1: their counts
include breakouts the scanner would have added anyway and miss hold-path ones, and their ORB false-break rate is
unknown (no opening range was logged). For criterion 3 in section 5, use schema-2 lines only, so the 10-session
clock effectively restarts from the deploy of this change.
