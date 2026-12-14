# Decision Memo (Retroactive): Unified 20-Session `avgVolume` Denominator for Fyers & Yahoo (PR #385)

**PR:** [#385](https://github.com/hirenprajapati77/cprcalculatorhp/pull/385) (`fix(market): unify Fyers and Yahoo RVOL denominator`)
**Merged:** 2026-12-11 (commit `a2130d21703e5685f45bc59c84f4bb7a1205e183`)
**Live in Production:** 2026-12-14 (first trading session after off-market deploy on 2026-12-11 evening)
**Status:** Retroactive documentation of deployed bug fix
**Scope:** `src/services/market.service.ts` (`computeAvgDailyVolume`, `fetchFyersDailyHistory`, `fetchYahooDailyHistory`)

---

## 1. Context & Root Cause
Prior to PR #385, `MarketService.fetchDailyHistoryBundle()` produced inconsistent `avgVolume` denominators depending on provider and time of day:
- **`fetchYahooDailyHistory()` fallback:** Fetched `range=6mo` (~125 trading sessions) and averaged the entire fetched range. When Fyers daily history hit HTTP 429 during scans, this 125-day denominator was cached in Redis for 8 hours (`DAILY_CANDLES_CACHE_TTL_SEC`) and paired with live `FYERS_QUOTE` volume numerators (`MarketSnapshot.avgVolume` / `VolumeTelemetry.avgVolume`).
- **`fetchFyersDailyHistory()` primary:** Sliced `history.slice(-22)`, averaging ~21 sessions during market hours and 22 sessions including today's own candle after the 15:30 IST close (`!isTodayCandleClosed()`).
- **Replay (`src/lib/intraday-replay.ts`):** Always used the 20 completed `DailyOhlcv` (`series='EQ'`) sessions strictly before the replayed date (`daily.slice(ti - 20, ti)`).

For symbols whose recent 20-day volume exceeded their 6-month average (e.g., `PIIND` 2.396x, `TATAELXSI` 1.358x, `SWIGGY` 1.347x, `CDSL` 1.283x on 2026-12-11), live Yahoo-fallback RVOL inflated early breakouts/breakdowns relative to both Fyers-primary and replay.

---

## 2. Deployed Change (PR #385)
Added shared helper `computeAvgDailyVolume(entries, todayStr, lookback = 20)` in `src/services/market.service.ts` and routed both `fetchFyersDailyHistory()` and `fetchYahooDailyHistory()` through it:
- **20-session window:** Averages the unweighted arithmetic mean of the latest **20 completed sessions strictly before `todayStr`** (`AVG_VOLUME_LOOKBACK_SESSIONS = 20`).
- **Date & validity guards:** Excludes missing/empty dates (`!e.date`), excludes `todayStr` and future dates even after 15:30 IST (removing the after-close self-dampening in `avgVolume`), and skips invalid/negative volumes (`null`, `undefined`, `NaN`, `Infinity`, `< 0`) while keeping valid `0`-volume sessions.
- **Deterministic chronological ordering:** Sorts completed sessions ascending by ISO date before slicing `.slice(-20)`.
- **Preserved behavior:** Yahoo `6mo` and Fyers `history` remain intact for `sma20Slope`, `sma50Slope`, and `bundle.history`; CPR formulas, V1/V2 scoring weights, `1.5x` thresholds, feature flags, and `intraday-replay.ts` were untouched.

---

## 3. Telemetry & Analytics Break (`2026-12-14`)
- `SignalService.getSignals()` (`rawVolumeRatio`), `VolumeTelemetry.rawRatio`, `SignalEvent`, intraday `1.5x` breakout/breakdown gates, `EntryManagerService.evaluateEligibility()`, and `BtstRankingService` / `StbtRankingService` all consume `stock.avgVolume`.
- **Definition shift date:** **`2026-12-14`** is the first live trading session using the unified 20-session strictly-prior denominator (whereas `2026-12-11` and earlier sessions reflect the old Fyers 21–22d / Yahoo ~125d denominators).
- When analyzing `VolumeTelemetry.rawRatio` or live `SignalEvent` series across dates, treat **`2026-12-14`** as a volume-denominator break alongside the **`2026-12-07`** NSE closing-session regime break (`docs/decisions/nse-dec7-closing-framework-2026-12-01.md`).

---

## 4. Live Parity Evidence (`2026-12-14`)
On the first live session after deployment (`2026-12-14` morning, with `bundleSource=yahoo` active in logs after Fyers rate limits), comparing `VolumeTelemetry.avgVolume` across all 212 live `NIFTY_FNO` symbols against `DailyOhlcv` 20-day mean (`series='EQ'`, `< 2026-12-14`):
- **209 / 212 symbols (98.6%):** Exact match (`< 0.01%` difference, e.g. `CDSL`, `SWIGGY`, `PIIND`, `TATAELXSI`, `JSWENERGY`, `CAMS`, `ANGELONE` all matched to `0.0000%` rounding precision).
- **3 / 212 symbols (`>= 1%` difference):** Explained by upstream symbol/vendor differences over the exact same 20 sessions, not windowing mismatches:
  1. **`ICICIPRULI` (`-27.65%`):** `DailyOhlcv` under `ICICIPRULI` stops on `2026-10-22` (`300` rows); post-rename NSE Bhavcopy rows (`2026-10-23`–`2026-12-11`, `34` rows) live under `ICICILIFE` (which Fyers/Yahoo already resolve live as `NSE:ICICILIFE-EQ`).
  2. **`ADANIPOWER` (`-63.70%`):** Both feeds cover `2026-11-13`–`2026-12-11`; upstream Yahoo daily bar volume differs from NSE Bhavcopy (`DailyOhlcv` records a `1.173B`-share spike on `2026-12-08`).
  3. **`TECHM` (`+22.75%`):** Both feeds cover `2026-11-13`–`2026-12-11`; upstream Yahoo Finance daily bar volume differs from NSE Bhavcopy over the 20-day window.

---

## 5. Which Volume Averages Remain Separate
PR #385 changed **only** `MarketService.fetchFyersDailyHistory()` and `MarketService.fetchYahooDailyHistory()` (which feed live intraday scanning, `MarketSnapshot`, `VolumeTelemetry`, and live `EntryManagerService` / `BtstRankingService` / `StbtRankingService`). The following compute their own denominators independently and were **not** modified:
- **`src/lib/intraday-replay.ts` (`replaySymbol`):** Uses `DailyOhlcv` `daily.slice(ti - 20, ti)` (`20` completed EQ sessions strictly before `date`) — already matches the 20-session convention.
- **`src/lib/stock-btst-backtest.helper.ts` (`rollingAvgVolume`):** Computes rolling average volume from its `historyForAtr` slice.
- **`src/services/backtest.service.ts` / `src/services/backtest/btst.service.ts`:** Compute rolling average volume from historical backtest windows (`rollingWindow` / `validHistory`).
- **`src/services/market-tools/`:** Computes volume averages directly from adjusted `DailyOhlcv` history for Breakout / Pattern / Breadth tools.

---

## 6. Known Limitation
- `computeAvgDailyVolume()` averages whatever completed sessions exist (`>= 1`) with no minimum-session floor. Newly listed equities with fewer than 20 completed prior sessions can therefore yield noisy RVOL until 20 sessions accumulate; adding a minimum-session guard (e.g., 10 sessions) would require a separate proposal.
