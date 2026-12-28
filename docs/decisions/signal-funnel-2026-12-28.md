# Signal funnel recording and pipeline health check — 2026-12-28

Implements the recording parts of `signal-evaluation-preregistration-2026-12-26.md` (§4, §9, §10 step 2, and
Amendment 2). Nothing here changes CPR maths, scores, thresholds, entries, stops, targets, which picks are
made, or order execution.

## What is recorded

**`SignalFunnelEvent`** (new table, additive migration `20261228120000_signal_funnel`) holds one row per
(unit, symbol, signalDate, direction, stage). A later scan on the same day overwrites the earlier row.

| Unit | ELIGIBILITY rows written by | Reasons |
|---|---|---|
| BTST / STBT | `btst-journal.job.ts`, for every latest-scan stock row with score ≥ 85 | `ELIGIBLE`, `REGIME_SUPPRESSED`, `QUALITY:<reasons>`, `NOT_READY`, `RANK_LIMIT`, `EXTENDED`, `DIRECTION_CONFLICT`, `NO_MARKET_DATA` |
| INDEX_BTST / INDEX_STBT | `index-overnight-persist.ts`, for every latest-scan index row | `ELIGIBLE`, `REGIME_SUPPRESSED`, `NOT_READY` (this covers the green-session block, which changes the classification), `MISSING_LEVELS`, `RANK_LIMIT` |
| CPR_CE / CPR_PE | `cpr-journal.job.ts`, for every scanner row with score ≥ 75 (one per symbol) | `ELIGIBLE`, `RANK_LIMIT`, `REGIME_SUPPRESSED`, `CONFLUENCE`, `SECTOR_DIVERGENCE`, `NOT_TRIGGERED`, `STALE:<reason>` |

**INSTRUMENT rows:**
- `OPTION_FOUND` or `NO_OPTION` for every journaled pick.
- Index rows also carry the `OPT_ERR_*` code in `detail`.

**Option quotes on `TradeJournal`:**
- `entryBid`, `entryAsk` and `entryQuoteAt` are written at the journal write.
- `exitBid`, `exitAsk` and `exitQuoteAt` are written at the 09:45 snapshot.
- `quoteAt` is when the option chain was fetched from Fyers: `OptionChainResult.fetchedAt`, which is kept
  through the 60-second cache. It is not when the chain was read.
- Chains cached before this release have no fetch time, and underlying fallback legs have no option. For
  both, nothing is written, which the scorecard treats as MISSING.

**Rebuilt from existing tables, not duplicated:**
- alerts (BTST alert claims);
- journal fills and exits (`TradeJournal`);
- BUY-trigger outcomes (`WatchTrigger`);
- intraday CPR and ORB outcomes (`IntradayBars` plus the replay).

All recording is best effort: a failed write is logged and never blocks a job.

## Pipeline health check (memo §9)

`FunnelHealthService` runs once a day after 16:30 IST and sends one Telegram message only if a condition fires.
**A hold with a recorded reason is a decision, not a failure,** so it never alerts. Without this rule, the
regime gate, which holds every CPR candidate on most days (seen 2026-12-28), would raise an alert every day.

The three conditions:
1. **CPR journal:** a candidate was ELIGIBLE but no CPR journal row was written; or the scan had candidates but
   no CPR funnel row exists, meaning the journal did not run or record.
2. **BTST/STBT:** on a day with 3 or more READY+ candidates, 80% or more were held by `QUALITY:` rules.
   `QUALITY:STBT_WATCHLIST_ONLY` alone is by design and is not counted.
3. **Missing data:** more than 10% of the day's candidates either lack an ELIGIBILITY row or are option journal
   legs without an entry quote.

## Other changes in this release

- **Amendment 2 gap rule in `simulateExit`:** a bar after the fill bar that opens beyond the stop exits at its
  open. The golden-days snapshot is unchanged.
- **Symbol master refreshed in the 08:40 warm-up** (`OptionSuggestionService.prewarmLotSizes`), with a 30-hour
  cache. The first option lookup of the session no longer downloads about 91,000 symbols inline (the SONACOMS
  timeout of 2026-12-28).
- **The unreproducible 2016–26 backtest claim is removed** from the `src/lib/watch-trigger.ts` header.

## Memo wording to correct (needs owner approval as Amendment 5)

Appendix A, units 5 and 6, says "the top `CPR_JOURNAL_MAX_SIGNALS` after the regime gate". The code applies the
rank limit **before** the regime gate: the top 5 by score, then the regime gate. The funnel records what the
code does: `RANK_LIMIT` for candidates cut by the cap, and the gate reason for the rest. The appendix wording
should be corrected to match the code. No code change is proposed.
