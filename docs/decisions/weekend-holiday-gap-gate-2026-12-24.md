# Decision Memo: Weekend / Holiday Gap Gate

- **Date:** 2026-12-24
- **Status:** Implemented in #438, owner approval: not recorded.
- **Related PRs:** #434, #438

## Rule
`isWeekendGapDay(date: Date | string)` in `src/lib/market-hours.ts` returns `true` when:
1. `date` is an NSE trading day (`isNseTradingDay`), AND
2. the next NSE trading day (`getNextNseTradingDay`) is `>= 3` calendar days later (for example, normal Fridays and a Thursday before a Friday holiday such as `2026-12-24` before Christmas).

Non-trading days and 2-day gaps (such as a Monday before a Tuesday holiday) return `false`.

## Behaviour
Applied in `src/services/overnight/overnight.service.ts` and `src/services/overnight/index-discover.service.ts`:
- `BTST LONG` is suppressed unconditionally on gap days.
- `STBT SHORT` is suppressed unless the market regime is `BEAR`.
- Metric name (`droppedFridayGate`) and existing Friday log strings remain unchanged; non-Friday gap days log `"Weekend/holiday gap gate active — BTST LONG suppressed"`.
