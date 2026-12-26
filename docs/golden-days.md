# Golden-days regression test

`src/tests/unit/golden-signals.test.ts` runs the signal engines' decision code over a fixed set of real NSE
daily bars (`src/tests/golden/daily-fixture.json`: 11 F&O stocks + NIFTY, 140 sessions to 2026-12-04) and
compares every decision with `src/tests/golden/golden-signals.json` (742 records):

- CPR levels and width class (today / tomorrow)
- BTST and STBT scores and classes, and the long/short conflict result
- Index BTST/STBT scores and classes (NIFTY)
- Trade setup (type, bias, entry, stop, target, R:R)
- Alert entry context (CMP vs entry, R:R at CMP, watch-only)
- Watchlist BUY trigger levels
- Intraday CPR breakout replay (BEFORE / AFTER configs) on deterministic 5m bars built from each day

It runs in `npm run test:unit`, so CI fails when any decision changes.

**If the change is intended and approved** (signal changes need owner approval first):
```
npm run golden:update
```
Commit `golden-signals.json` in the same PR and list the changed decisions (the test output prints them).
Never regenerate the snapshot just to make CI green.
