# Decision Memo: F&O Breakout Alert Freeze at 15:15 IST (Interim CAS Regime: Dec 1–4, 2026)

**Date:** 2026-11-30  
**Status:** Approved (Immediate operational protection for Dec 1–4, 2026)  
**Scope:** `src/services/alert/breakout-alert.pipeline.ts`, `ops/deploy_extract.sh`, `server-starter.js`

---

## 1. Context & Incident Analysis
On Friday, 2026-11-27 at **03:20 PM IST (15:20 IST)**, an intraday breakdown alert was fired for `DELHIVERY` (an F&O stock) with an attached option suggestion (`DELHIVERY DEC 2026 465 PE`) and instructions `Stop loss closes on 15m candle`, just 10 minutes prior to the 15:30 IST market close.

Earlier at **02:20 PM IST (14:20 IST)**, `DELHIVERY` had alerted as a LONG breakout. Over the subsequent hour, the stock retreated across an ultra-narrow CPR (TC ₹460.77, BC ₹460.59, width ₹0.18 / 0.039%) down to ₹460.00.

---

## 2. Root Cause Analysis
1. **The Clock Mismatch:**
   - Under the SEBI Phase-1 Closing Auction Session (CAS) regime (in effect from August 3, 2026 through December 4, 2026), continuous trading for F&O stocks ends at **15:15 IST**, followed by the Closing Auction Session (15:15–15:35 IST).
   - In production, `/home/ubuntu/cpr-calculator-platform/.env` has `MARKET_PROFILE=CONTINUOUS`. Furthermore, `ops/deploy_extract.sh` did not export `MARKET_PROFILE` into PM2's environment.
   - As a result, the platform ran under `CONTINUOUS_PROFILE`, where `cashContinuousEnd` is 15:30 and `freezeBreakoutsAfterContinuousEnd: false`.
   - At 15:20 IST, DELHIVERY was in the closing auction session where quotes represent auction orders rather than continuous matching. The platform treated these as continuous trades and issued a live alert.
2. **Untradable Intraday Alert:**
   - Indian retail brokers auto-square-off intraday MIS positions at 15:12–15:20 IST. An alert at 15:20 with an 18-point target is unexecutable.
   - A 15-minute candle cannot form in the 10 minutes remaining in the session.

---

## 3. NSE Regime Transition on 7 December 2026
- Effective **7 December 2026**, NSE introduces a revised 10-minute closing auction from **15:30 to 15:40 IST** across all trading days.
- Under the Dec 7 regime, continuous trading will run until **15:30 IST** for F&O stocks as well.
- The 4 sessions between Tuesday Dec 1 and Friday Dec 4 represent the final days of the current 15:15 continuous-close regime.

---

## 4. Immediate Minimal Fix (Dec 1–4, 2026)
Rather than abruptly switching the entire production profile to `CLOSING_AUCTION` (which cascades into BTST discovery, rule-5 windows, and CPR journal cron schedules), we apply a surgical freeze in `notifyBreakoutsFromScan`:
1. **`isFnoContinuousCutoff`:** Evaluates whether current IST time is $\ge$ 15:15 IST (`totalMinutes >= 915`).
2. **Selective F&O Suppression:** If a candidate breakout symbol is in the F&O universe and time is $\ge$ 15:15 IST, it is skipped and logged (`skipped N F&O row(s) — continuous trading ended at 15:15 IST (CAS window)`).
3. **Cash Stocks Unaffected:** Non-F&O cash symbols continue their regular session until 15:30 IST.
4. **Environment Propagation:** `ops/deploy_extract.sh` is updated to export `MARKET_PROFILE` from `.env` to PM2, and `server-starter.js` logs `[MARKET_PROFILE: ...]` in the startup banner.

---

## 5. Next Step: Dec 7 Market Profile
During this week, we will draft and test the new `DEC_07_CLOSING_AUCTION` profile (continuous to 15:30, auction 15:30–15:40, BTST confirm/journal windows aligned) so it is ready for deployment prior to Monday, Dec 7.

## Addendum (2026-11-30): regime-aware end minute, deploy precondition
- The first version hard-coded 15:15 with the regime dates only in comments, so from 2026-12-07, when F&O continuous
  trading returns to 15:30, it would have suppressed valid 15:15-15:30 alerts. `fnoContinuousEndMinute(dateString)` now
  returns 15:15 before 2026-12-07 and 15:30 from that date (`CAS_1530_REGIME_START`), so no follow-up change is needed
  on 12-07 for this filter. The Dec 7 timings come from a Nov 2026 press report of NSE circulars dated 2026-11-06; confirm
  against the circular before relying on 15:30.
- Scheduling and profile clocks (BTST windows, journals, cron windows) are NOT changed here; they need their own memo.
- **Deploy precondition:** `ops/deploy_extract.sh` now exports `MARKET_PROFILE` from the server `.env`. If that file already
  contains `MARKET_PROFILE=CLOSING_AUCTION`, the first deploy will activate the whole CLOSING_AUCTION profile (BTST
  windows, journals and breakout freeze move), which was previously ignored because the variable never reached PM2.
  Check the server `.env` for this variable before deploying and decide deliberately.
