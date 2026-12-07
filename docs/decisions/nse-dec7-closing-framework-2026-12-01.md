# Decision Memo: NSE closing framework effective 2026-12-07 (platform clocks)

**Date:** 2026-12-01
**Status:** Accepted: option A for production, plus the `CLOSING_AUCTION` profile retargeted to the Dec 7 clocks (addendum 2026-12-07)
**Scope:** `src/config/market-profile.ts`, session-state helpers in `src/lib/market-hours.ts`, BTST/journal windows
(`src/config/trading-constants.ts`), telemetry/volume-curve assumptions, breakout alert cutoff

## 1. Facts and their source
Source: Kotak Neo news article dated 2026-11-09, summarising two NSE circulars issued 2026-11-06. **The primary circulars have
not been read; verify every time below against them before relying on this memo.**
- New 10-minute closing auction session (CAS) **15:30-15:40 on all trading days** for securities with derivatives
  (F&O stocks), with exceptions. First minute: reference-price calculation and transition from continuous trading.
  Order entry 15:31-15:36 (market and limit), limit only 15:36-15:40, random close in the last two minutes, matching and
  confirmation 15:40-15:45, post-close session 15:50-16:00.
- Reference price = VWAP of 15:15-15:30 (last traded price if no trades). 3% band applies in CAS.
- **Continuous trading in F&O stocks therefore runs to 15:30 again** (it ends 15:15 under the 2026-08-03 regime).
- Stock derivatives trade to 15:45 including expiry days; index contracts expiring that day stop at 15:30; futures get
  3% bands from 15:30-15:45; expiry settlement price uses VWAP 15:00-15:30.
- Revised treatment of unexecuted orders starts 2027-02-08 (out of scope).
- Current regime until 2026-12-04: continuous trading in F&O stocks ends **15:15**, CAS 15:15-15:35.

## 2. Platform findings
1. **The default `CONTINUOUS` profile already matches the Dec 7 continuous session** (open 09:15, continuous end 15:30,
   BTST discovery 15:10-15:25, rule 5 15:15-15:30, journals before 15:30). The CAS phases (15:30-15:45) are not used by any
   core flow under `CONTINUOUS`: `getSessionState` returns `CLOSED` from 15:30, scanning stops, alerts stop.
2. **The existing `CLOSING_AUCTION` profile encodes the superseded regime** (continuous end 15:15, CAS end 15:35, F&O end
   15:40, journals 15:35-15:40). Enabling it after 2026-12-04 would be wrong. It is dormant (`MARKET_PROFILE` is
   `CONTINUOUS` on the server and the variable now reaches PM2 via `deploy_extract.sh`).
3. **Since 2026-08-03 production has run `CONTINUOUS` clocks while F&O stocks were in auction from 15:15.** BTST windows
   15:15-15:25 and scans to 15:30 therefore saw auction-period prices for F&O names. Likely effect: frozen or indicative LTPs
   (unverified; check BTST alert logs for 15:15-15:25 before the change). The interim breakout cutoff (#352/#353) covers
   only CPR breakout alerts and is date-aware: 15:15 through 2026-12-04, 15:30 from 2026-12-07.
4. **Hard-coded close assumptions** are all minute 930 (15:30): volume curves, telemetry clamp (555-930), ORB event log gate,
   `EQUITY_SESSION_END_MIN`. They are correct again from 12-07 and were wrong for 15:15-15:30 between 08-03 and 12-04.
5. **Telemetry / calibration regime break.** All telemetry since 2026-11-20 is from the "continuous ends 15:15" regime, so
   late-session cumulative fractions (and the v2 knots at 15:15-15:30, a flat auction tail) will shift once 15:15-15:30
   trades continuously again. Final-day volume from bhavcopy will also include CAS volume (15:30-15:40). Treat 12-07 as a
   regime break; tag analyses by regime and refit late-day knots on post-12-07 data.
6. Option-chain helpers use `getSessionState`; after 15:30 they report `CLOSED` under `CONTINUOUS`, while stock derivatives
   will trade to 15:45. No core alert needs live option data after 15:30, so no change is proposed.

## 3. Options
- **A (recommended): keep `CONTINUOUS` in production for 12-07; mark `CLOSING_AUCTION` as legacy.** No behavior change on
  12-07. Add a warning comment (included in this change) and defer any CAS-aware profile until a flow needs 15:30-15:45 data.
- **B: retarget `CLOSING_AUCTION` to the Dec 7 clocks and switch production to it** (continuous end 15:30, CAS end 15:40,
  official close 15:45, F&O end 15:45, breakout freeze at 15:30, journals after 15:45). Wider change: moves journals and
  `getSessionState` phases; needs its own tests and a decision on BTST journal timing.
- **C: do nothing.** Not recommended: leaves a profile that is wrong after 12-04 selectable.

## 4. Decisions needed
1. Choose A, B or C.
2. Whether to cut F&O breakout alerts off earlier than the continuous end (broker MIS square-off for CAS stocks was 15:12
   under the current regime; the Dec 7 square-off times are unknown, check broker notices).
3. Whether to audit BTST alerts sent 15:15-15:25 between 2026-08-03 and 2026-12-04 for frozen-price effects.

## 5. Verification plan
- Before 12-04 close: read the primary NSE circulars (both dated 2026-11-06) and confirm 15:30/15:40 and the eligibility rule.
- 2026-12-07 first session: F&O breakout alerts can appear 15:15-15:29 and none at or after 15:30; scans and telemetry show
  real volume increments 15:15-15:30; `/api/market-status` is `LIVE` until 15:30; boot banner `MARKET_PROFILE: CONTINUOUS`.
- Tag post-12-07 telemetry as a separate regime in all analyses (`scripts/pace-curve-fit.sql`, shadow comparisons).

## 6. Out of scope
2027-02-08 order-treatment changes, index-contract expiry-day behavior, any change to BTST scoring.

## Addendum (2026-12-02): primary sources and corrections
- **Primary source found:** SEBI circular HO/47/11/11(3)2025-MRD-POD2/I/23843/2026 dated 2026-10-15 (revises the 2026-01-16 CAS
  circular). Corroborated by the FYERS notice of 2026-10-23, which restates the timings below. The section 1 timings are
  now confirmed against the regulator's circular, not only a news article: CAS 15:30-15:40; 15:30-15:31 reference price and
  transition; 15:31-15:36 market and limit orders; 15:36-15:40 limit only; order entry closes at a random time between 15:38
  and 15:40; matching at a single price after the random close (this becomes the official closing price); stock derivatives
  trade to 15:45 including expiry day; expiring index contracts stop at 15:30; post-close session 15:50-16:00; reference price
  is the VWAP of the last 15 minutes of continuous trading; expiry settlement uses the VWAP of the last 30 minutes.
- **Effective dates:** everything above from 2026-12-07; changes to carried-forward limit and iceberg orders from 2027-02-08.
- **Eligibility:** CAS applies to stocks on which derivatives contracts are available ("F&O stocks", per SEBI's 2026-09-12
  consultation paper), which matches the platform's `isFnO` flag. The earlier "exceptions" wording (news summary) is not
  detailed in the sources read; the F&O universe drift check should keep running.
- **Correction on broker square-off times:** no published Dec 7 MIS times were found. Zerodha's 15:25 (equity) and 15:26
  (F&O) figures are its general timings since 2025-12-26, and its CAS-stock timing under the current regime is 15:12;
  FYERS' notice says any new MIS times will be communicated separately; other brokers differ (FYERS 15:05 and Share.market
  15:00 for CAS stocks under the current regime). Any earlier alert cutoff must be anchored to the owner's own broker.
- An NSE circular number cited in a review session (NSE/CMTR/77355) was not confirmed by any source read here; do not cite it.

## Addendum (2026-12-07): framework live; code audit
Re-checked on the first day of the new framework (sources: Zerodha 2026-10-16 notice, Kotak Neo 2026-11-09, plus the
primary circular above).

**Already correct in production (`MARKET_PROFILE=CONTINUOUS`), no change needed:**
- Continuous session 09:15-15:30 for all stocks (CAS stocks no longer stop at 15:15): `isMarketOpen`, scanner, ORB and
  telemetry gates, and BTST windows (discovery 15:10-15:25, Rule 5 15:15-15:30, journals 15:20-15:30).
- CPR breakout-alert cutoff: `fnoContinuousEndMinute` moves from 15:15 to 15:30 on 2026-12-07 (`fno-breakout-freeze.test.ts`).
- The Rule 5 / last-15-minute window (15:15-15:30) is continuous trading again for F&O stocks. From 2026-08-03 to
  2026-12-04 it covered the auction for those stocks.
- Expiring index contracts stopping at 15:30 and expiry settlement at the 15:00-15:30 VWAP: the platform never trades a
  contract on its expiry day. The option chain rolls to the next expiry on expiry day, overnight option trades need DTE >= 3,
  and intraday journals finish before 15:30. Nothing in the code uses the CAS closing price for settlement.

**Changed (branch `fix/nse-dec7-cas2-clocks`):**
- `CLOSING_AUCTION` retargeted from the superseded Aug-Dec clocks to the Dec 7 framework, so enabling it can no longer
  apply the old regime:
  - continuous trading to 15:30 and CAS/matching to 15:45 (`getSessionState` goes CAS 15:30-15:45, then CLOSED);
  - official close and F&O end 15:45;
  - breakout freeze from 15:30;
  - Rule 5 at 15:15-15:30;
  - CPR journal at 15:46-15:47 and BTST journal at 15:48-15:50, after final prices.

  Production stays on `CONTINUOUS`; switching is still an owner decision (journals would move to after 15:45).
- `CONTINUOUS.fnoSessionEnd` corrected to 15:45. This is informational only: it is used only for `CLOSING_AUCTION` phases.

**Known residuals (no code change):**
- **Calibration regime break.** Pace-curve v2 knots and telemetry for 15:15-15:30 were fitted while F&O stocks were in
  auction (a flat tail). Refit late-day knots on data from 2026-12-07 onwards, and tag every analysis by regime.
- **Daily volume.** Bhavcopy volume includes CAS volume (15:30-15:40), which live intraday volume never sees. This is a
  small, constant bias in the volume ratio near the close.
- **Option-chain cache.** Under `CONTINUOUS` the cache uses the closed-session TTL from 15:30, although F&O trades to 15:45.
  No core flow needs option data after 15:30.
