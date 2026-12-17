# Decision Memo: Minimum Completed Sessions & Date Deduplication for `computeAvgDailyVolume` (PR #406)

**PR:** [#406](https://github.com/hirenprajapati77/cprcalculatorhp/pull/406) (`fix(market): deduplicate avgVolume dates and require >= 10 completed sessions`)
**Status:** Pending owner approval (not merged, not deployed)
**Scope:** `src/services/market.service.ts` (`computeAvgDailyVolume`, `AVG_VOLUME_MIN_SESSIONS = 10`)

## Context & Change
1. **Date deduplication:** `computeAvgDailyVolume()` now deduplicates entries by `date` (keeping the last entry per date) before slicing the trailing `AVG_VOLUME_LOOKBACK_SESSIONS` (`20`) window.
2. **Minimum history guard:** If fewer than `AVG_VOLUME_MIN_SESSIONS` (`10`) valid completed sessions remain, `computeAvgDailyVolume()` returns `0`, making the symbol ineligible via the existing `avgVolume < 100000` gate instead of computing an RVOL denominator from thin/broken history.
3. **Production impact check:** A read-only query on `2026-12-17` showed `0` `NIFTY_FNO` symbols with fewer than `10` `EQ` sessions in `DailyOhlcv`, so normal-data behavior is unchanged.
