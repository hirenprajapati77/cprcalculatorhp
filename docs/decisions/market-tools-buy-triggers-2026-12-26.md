# Decision Memo: Market Tools Next-Day BUY Triggers

- **Date:** 2026-12-26
- **Status:** Proposed — shadow by default; promotion to live needs a separate explicit owner approval.
- **Related PRs:** #439, #440, #441

## Scope
`MARKET_TOOLS_TRIGGERS` controls the Market Tools next-day swing **BUY TRIGGER** alerts (`WatchTrigger` table, checked `09:20–15:00 IST` with a final `15:00` cutoff check and day summary).

- Valid values: `live` | `shadow` | `off`
- Default changed from `live` to `shadow` (log-only, no Telegram messages) so unverified historical claims do not auto-dispatch live alerts.

## Evidence Note
The previously embedded alert claim (`"2016–26 back-test (F&O stocks): ... averaged +1.6% to +4.3% after costs ... (54–57% winners); same-day exits lost money"`) could not be traced to a script, query, or validation JSON in this repository. It has been replaced with a neutral warning line.

## Promotion Criteria
Promotion from `shadow` to `live` requires live shadow outcome tracking via `scripts/analysis/watch-trigger-outcomes.ts` and a separate explicit approval from the owner.
