# Track B data log

A factual record of production events that affect the forward evidence for
`docs/decisions/signal-evaluation-preregistration-2026-12-26.md` (Track B starts with signals from 2026-12-28).
Entries record what happened and how the analysis must treat it. **They do not change the memo's methods**;
a method change needs an approved amendment.

Times are IST. "Build" is the production commit.

| # | Sessions affected | What happened | How the analysis treats it |
|---|---|---|---|
| 1 | 2026-12-28 | The funnel (#449) and its migration went live after the close (migration applied 23:48 IST). The session ran without funnel recording or option bid/ask capture. Journal trades were recorded as usual. | Every funnel stage for 12-28 candidates is **MISSING** (memo §4). Their entry and exit quotes are missing, so they are out of the executable test. Not backfilled: quotes cannot be recovered, and a partial rebuild would mix live and after-the-fact data. |
| 2 | 2026-12-29 to 2026-12-31 | Option quotes were stored if the chain had a positive bid or ask, so one-sided or crossed quotes (bid > ask) could be saved with a timestamp. Fixed in #452, live 2027-01-01 00:1x. | At analysis time, treat a stored quote as missing unless bid > 0, ask > 0, bid ≤ ask and `quoteAt` is within ±2 minutes of the event (memo §5). FunnelHealth applies the same rule from 2027-01-01. |
| 3 | 2026-12-28 to 2026-12-31 | Overnight pick selection was done per direction, so a stock that flipped direction in a later scan could still be picked from its older row. Fixed in #452, live 2027-01-01 00:1x. | For each journal BTST/STBT trade on these dates, check that the stock's last scan of the day had the same direction. Report any trade that fails as a selection error; leave it in the data, but count and list it. A check on 2027-01-01 found no `BtstSignal` row scoring 75 or more that was TRADEABLE on these dates, so most likely no stock BTST/STBT trade was affected; confirm this against `OvernightSignal` at analysis time. |
| 4 | 2026-12-30 | FunnelHealth logged 6 CPR scan candidates against 4 funnel rows, because it counted scans written after the CPR journal ran. This affected the log line only; no alert depends on it. Fixed in #452. | None. The funnel rows themselves are complete. |

## How to add an entry

Add a row when a production event changes what was recorded: a missed job, missing data, a recording bug or a
fix that changes recording. Give the dates affected, the facts, and the rule the analysis applies. Link the PR.
