# Pre-registration: how signals are evaluated and promoted — 2026-12-26

- **Status:** Approved, including Amendments 1–5. Fixed for the duration of the evaluation.
- **Owner approval (original):** Hiren, **2026-12-26** ("Approved", in the Claude session, 19:13 IST).
  Locked choices: the defaults, with programme-wide error control. After merging, Hiren also confirms
  approval in a comment on the GitHub PR, so the record lives in the repository under his own account.
- **Owner approval (Amendment 1):** Hiren, **2026-12-26** ("Approved", in the Claude session, 19:50 IST).
- **Owner approval (Amendment 2):** Hiren, **2026-12-27** ("Yes approve", in the Claude session, 18:54 IST).
- **Owner approval (Amendment 3):** Hiren, **2026-12-27** (decision delegated: "For liquid n other do whatever best
  solution", in the Claude session, 21:10 IST).
- **Owner approval (Amendment 4):** Hiren, **2026-12-27** ("Approve", in the Claude session, 22:50 IST).
- **Owner approval (Amendment 5):** Hiren, **2026-12-28** ("Yes", in the Claude session, 23:31 IST).
- **Forward evidence (Track B) starts:** with signals dated after the approval date. A unit added or redefined
  by Amendment 1 starts after the amendment's approval date. For both, the first eligible NSE session is
  **2026-12-28** if approval comes before then.
- **Changes nothing live.** No scoring, threshold, entry, stop, target or order change. Any change that this
  evaluation recommends needs its own separate owner approval (standing rule; see also AGENTS.md pitfall #1
  for the score path). **No unit places real broker orders:** live order execution is disabled, so every
  executable outcome below is a simulation or a paper journal leg.

## 1. Why this exists

Every rule here is fixed **before any prospective (Track B) result is evaluated**, and does not change during
the evaluation. Some historical daily and intraday results have already been examined (§3), so those can only
be research, never promotion evidence. Fixing the rules first stops the evaluation from being tuned to
whatever the forward data happens to show.

## 2. What is evaluated

Each **(setup, direction)** pair is a separate unit, **11 in all**. A rule that helps longs is not assumed to
help shorts. Exact entry, exit, stop, target, timing and price-source rules for each unit are frozen in
**Appendix A**.

| # | Unit | Live state today | Executable instrument |
|---|---|---|---|
| 1 | BTST long (stocks) | journal: top 2 TRADEABLE/READY per day | journal option leg |
| 2 | STBT short (stocks) | WATCHLIST only (reason `STBT_WATCHLIST_ONLY` unless `STBT_TRADEABLE=true`) | journal option leg |
| 3 | Index BTST (long) | live journal; failures tagged `OPT_ERR_*` | journal option leg |
| 4 | Index STBT (short) | same | journal option leg |
| 5 | CPR overnight long (CE, CPR journal) | journal, up to `CPR_JOURNAL_MAX_SIGNALS` (5) a day | journal option leg |
| 6 | CPR overnight short (PE, CPR journal) | same | journal option leg |
| 7 | CPR intraday breakout (long) | watch only (`BREAKOUT_ALERTS=watch`) | simulated stock trade |
| 8 | CPR intraday breakdown (short) | same | simulated stock trade |
| 9 | ORB long (OR RVOL ≥ 1.5) | shadow | simulated stock trade |
| 10 | ORB short (OR RVOL ≥ 1.5) | shadow | simulated stock trade |
| 11 | Market Tools BUY trigger (swing, long) | shadow (`MARKET_TOOLS_TRIGGERS=shadow`, #444) | simulated cash-delivery trade |

## 3. Two evidence tracks, kept apart

**What has already been looked at.**
- The 2016 → 2026-11-12 daily history, including its test split, was examined in
  `docs/SIGNAL_QUALITY_VALIDATION.md` and in later chat analysis.
- The 2026-09-22 → 2026-12-24 5-minute bars were used for the intraday candidate test
  (`intraday-alerts-watch-only-2026-12-26.md`).
- None of this is a clean holdout any more.

**Track A: research on daily history.** This is descriptive only. It can *recommend* a change, but it can never
*promote* one on its own. It uses today's F&O list, so it has survivorship bias (§6 of the validation report).
That mostly affects absolute returns; comparisons between rules are less affected.

**Track B: forward shadow.** Only candidates whose signal date is after the relevant approval date (see the
header) count towards promotion.
- The F&O list is persisted daily from 2026-12-26 (`AppSettings.fnoSymbols`), so this track is point-in-time
  for the universe.
- Intraday and options units can only be judged on Track B, because there is no usable intraday or
  expired-option history for them.

## 4. What is measured

**Observation.** One candidate = (unit, symbol, signal date). Appendix A defines what counts as "generated"
for each unit. Every generated candidate is included, whether or not it was traded.

**Funnel.** Each candidate records these stages, each with a reason code:
generated → eligible / held back → alerted → instrument available → order attempted → filled / not filled → exit.

Every stage takes **one** of three states:
- **DONE**, with its reason code;
- **NOT_APPLICABLE_BY_DESIGN**, when the unit never has that stage. Examples: "order attempted" for every unit
  while live execution is disabled; "alerted" for shadow units; "instrument available" for stock-only units;
- **MISSING**, when the stage should have been recorded and wasn't.

Only **MISSING** counts towards DATA INCOMPLETE (§6).

Each candidate gets two outcomes:
- **Signal outcome:** from the intended entry at decision time to the unit's exit rule (Appendix A). This
  measures the idea, whether or not it could be traded.
- **Executable outcome:** from the simulated fill or paper journal leg defined in Appendix A. A no-fill is
  recorded as `NO_FILL` with its reason, and counts as **0 return**. It is never dropped, and never counted as a
  signal loss. Fill rate is always reported next to performance.

**Decision-time and exit prices.** These general bar rules apply to **underlying signal outcomes** (units 1–10)
and **simulated stock trades** (units 7–10). Appendix A's own rules **override** them where they differ: the
option bid/ask rules (executable outcome of units 1–6) and the BUY-trigger entry and daily-close rules (unit 11).
- **Price source:** Fyers 5-minute bars (live, or `IntradayBars` once captured). Daily rules use the NSE daily
  bar (`DailyOhlcv`).
- **Entry bar:** the last bar whose **end time is at or before the candidate's actual generation timestamp**,
  meaning the time the candidate row was written, not the scheduled run time. A late scan therefore uses its
  real time, and the price never comes from the future.
- **Stale entry bar:** if that bar ends more than **10 minutes** before the generation timestamp, the entry price
  is **MISSING**.
- **Exit at a clock time:** the close of the bar ending at that time. If that bar is missing, use the next bar
  that ends within **15 minutes**. If there is none, the exit price is MISSING.
- **Exit on a stop or target:** the first bar that trades through the level, using the pessimistic rule in
  Appendix A.

**Costs (signal side and simulated stock trades).** Statutory charges come from the production friction
calculator, plus round-trip slippage of **5 bps (base)**, with **10 and 20 bps** as stress cases. The tiers are
fixed:
- overnight and intraday stock legs: `calculateIndexBtstFriction(…, 'STATUTORY_FUTURES')` at ₹5 lakh notional,
  as in the validation report;
- the 20-session swing: `calculateStockBtstFriction(…, 'STATUTORY_CASH_DELIVERY')` at ₹1 lakh notional.

**Paired baseline (stock units: 1, 2, 5–11).** The signal trade itself *is* the same stock over the same window,
so it cannot be its own baseline. The baseline is the **equal-weight return of the eligible universe on the
signal date, excluding the candidate's own symbol**, over the **identical entry and exit times, in the same
direction**, and **gross (no costs)**.
- **Units 1, 2, 5–10:** the eligible universe is the F&O list for that date (`AppSettings.fnoSymbols`).
- **Unit 11 (BUY trigger):** the nightly watchlist also draws from all NSE `EQ` stocks: the multi-year and
  pattern modules scan every `EQ` series in `DailyOhlcv`. So its eligible universe is every NSE `EQ` stock in
  `DailyOhlcv` on that date, excluding ETFs and funds (`isLikelyEtfOrFund`). Intraday prices are not available
  for that whole universe, so for unit 11 both sides of the paired comparison use daily closes, from the
  **trigger day's close to the exit close**. The signal's own net return (trigger entry → exit) is still
  reported, and the entry-day part (entry → trigger-day close) is reported separately, outside the paired
  test.
- Only the signal side pays costs. If both sides paid the same costs, the costs would cancel out of the
  difference and the slippage scenarios would mean nothing.
- A constituent with no price at either timestamp (suspended, halted or missing bar) is left out of that
  candidate's baseline.
- If fewer than **100** constituents have both prices, the baseline is MISSING.
- **Secondary baseline**, reported but not used for verdicts: the same symbol's average return over the same
  clock window on its previous 60 non-signal sessions.

**Two paired differences (stock-traded units 7–11).**
- **Signal paired difference:** signal net return (statutory charges + the slippage scenario) minus the gross
  baseline over the intended entry → exit window.
- **Executable paired difference:** the simulated-fill net return (statutory charges + the **same 10 bps
  stress**) minus the gross baseline over the *actual* fill → exit window.
- A no-fill had no position and no baseline exposure, so its executable paired difference is **0**. It stays in
  the sample. A fill rate below 50% therefore pulls the median to 0, and the unit cannot pass.
- **Unit 11 (BUY trigger) has its own rules (Amendment 4).**
  - **Evaluated sample:** only candidates whose **trigger was reached** (a trade signal fired). `NOT_TRIGGERED`
    rows are counted and reported as the trigger rate, but they are in **neither** promotion test, because no
    trade signal occurred. The 100-candidate and 40-day minimums count triggered candidates.
  - **Signal paired difference (test a):** the **trigger-day close → exit close** window for the candidate *and*
    the all-`EQ` benchmark, so both sides cover the same period. The candidate pays its full round-trip costs at
    the 10 bps stress.
  - **Executable outcome (test b): the actual simulated fill → exit net return, against zero (cash), not against
    a benchmark.** Costs are statutory plus 10 bps. A triggered candidate that was not filled (`ABOVE_ZONE`)
    counts as **0**. So the unit can only pass if the trades it would actually have taken made money after costs.
  - **Close-to-close executable paired difference:** reported as a diagnostic only, not a gate.
  - **Also reported, outside the tests:**
    - the trigger entry → exit return;
    - the entry → trigger-day close return;
    - the no-fill rate and reasons.

**Option-traded units (1–6) use their own unit for execution.** An option's percentage move on premium is not
comparable with a stock's percentage move.
- **Executable outcome:** net return on premium paid, in % of premium **and** ₹ per lot. The benchmark is **0**
  (not trading). A no-fill, `NO_OPTION`, or a journal row that fell back to the underlying leg because no option
  quote arrived, counts as 0.
  - Base costs: the fill prices in Appendix A + `estimateOptionPremiumFriction` (`RETAIL_STATUTORY`).
  - **Stress scenario (used for promotion):** base costs + **one extra full quoted bid–ask spread** (entry
    spread + exit spread). A flat 10 bps of premium would be meaningless next to option spreads, so the extra
    spread plays the role that 10 bps plays for stocks.
  - **Quotes must be recorded.** Bid and ask at entry and exit are required; the journal records only the LTP
    today, so the funnel work must add quotes.
    - **Entry:** the quote must be timestamped within **±2 minutes** of the journal write.
    - **Exit:** the quote must be timestamped within **±2 minutes** of 09:45 on the exit day.
    - A missing quote, a stale quote, or a quote with a zero or crossed bid or ask makes the executable outcome
      **MISSING**. It counts towards DATA INCOMPLETE, never as 0 and never as a loss.
    - A recorded manual exit uses its recorded price and needs no exit quote.
- **Signal outcome:**
  - **units 1, 2, 5, 6:** the underlying stock against the stock baseline above;
  - **units 3, 4:** the direction-adjusted index move minus the same index's average move over the same clock
    window on its previous 60 sessions (gross), with **10 bps of index notional** subtracted in the stress
    scenario.
- Option results are reported in their own section. Stock-universe comparisons are never used as evidence of
  an options edge.

**Primary metrics.** The **median** signal paired difference and the **median** executable outcome (paired
difference for units 7–11, net return on premium for units 1–6), for each unit.

**Also reported, never used on their own to promote:**
- mean, and 10% trimmed mean;
- net win rate;
- profit factor;
- maximum drawdown;
- worst losing streak;
- fill rate and funnel counts;
- results by regime: NIFTY above or below its 50-day average on the signal date.

**Aggregate equal-weight return.** The sum of per-candidate net returns in %, with each candidate weighted
equally. **It is not portfolio P&L:** it ignores position sizing, lot sizes, overlapping capital and
compounding. It is used only for the concentration test in §6.

## 5. Uncertainty

- **Method:** moving-block bootstrap over trading days, with **100,000** resamples. Every report records the
  seed, the implementation file and its commit. All candidates from the same day are resampled together, so a
  day when ten stocks fire counts once.
- **Block length:** the holding period in sessions, minimum 1. For example, 20 for the swing trigger, whose
  holds overlap.
- **Reporting and retirement:** two-sided 95% percentile interval.
- **Promotion: a one-sided lower percentile bound**, because promotion asks one question: is the edge above the
  hurdle?
  - **Error control is programme-wide.** α = 0.05 is split (Bonferroni) across all **11 units × 2 promotion
    looks = 22 tests**, giving α = 0.05 / 22 ≈ 0.00227 per test, which is the **99.77% one-sided lower bound**.
  - At 100,000 resamples, about 227 resamples fall below that bound.
  - Requiring both promotion tests, (a) and (b), to pass is an intersection, so it needs no further correction.
- **Approximate only.** Bootstrap coverage is approximate, and Bonferroni is conservative. So the realised
  chance of any false promotion across the programme is *nominally* at most about 5%, not an exact guarantee.
- **Sample size.** A count of trades is not a count of independent evidence. The scorecard always shows both
  the number of candidates and the number of distinct signal days.

## 6. Verdicts (Track B only)

**Looks.**
- **Status checkpoints:** at 100 and 200 completed candidates, and 3 months after approval. These report sample
  size, data quality and RETIRE only. **They can never promote.**
- **Promotion looks:** exactly two. The first is at **6 months**. The second, at **12 months**, happens only if
  the first ended in NOT ENOUGH EVIDENCE or KEEP AS WATCHLIST. Both use the §5 one-sided 99.77% lower bound,
  which already accounts for both looks and all 11 units.
- The nightly scorecard shows numbers but no verdicts.
- Stopping early to RETIRE does not raise the chance of a false promotion, so it is allowed at any look.

| Verdict | Rule |
|---|---|
| **DATA INCOMPLETE** | More than 10% of candidates have a **MISSING** funnel stage or price. NOT_APPLICABLE_BY_DESIGN stages do not count. No other verdict until this is fixed. |
| **NOT ENOUGH EVIDENCE** | Fewer than 100 completed candidates, or fewer than 40 distinct signal days. |
| **PROMOTE (eligible)** | Only at a promotion look, and only if all of (a), (b) and (c) below hold. The owner still decides. |
| **RETIRE (candidate)** | The minimum sample is met, and the upper 95% bound of the median signal paired difference is < 0 at 5 bps. |
| **KEEP AS WATCHLIST** | The minimum sample is met, and none of the rules above applies. |

**The three promotion tests:**
- **(a) Signal:** the one-sided 99.77% lower bound of the median **signal** paired difference is **> 0 at the
  10 bps stress**. For units 3 and 4 this is the index measure, with its 10 bps stress.
- **(b) Execution:** the one-sided 99.77% lower bound of the median **executable** outcome is **> 0** under its
  stress scenario:
  - units 7–10: the paired difference at 10 bps;
  - unit 11: the actual fill → exit net return at 10 bps, against zero (triggered candidates only; no-fill = 0);
  - units 1–6: net return on premium, with one extra full spread.

  No-fills count as 0.
- **(c) Concentration:** the aggregate equal-weight return of the executable outcomes stays **> 0 after removing
  the single best calendar month**, grouped by signal month. A unit whose total is zero or negative fails this
  automatically.

Two further points:
- Results by regime are reported, but promotion restricted to one regime is **not** allowed in this round.
  That would be a filter chosen after seeing the data.
- "Not enough evidence" is a valid final answer.

## 7. Track A ablation (BTST and STBT score)

**Rules tested.** These are the rules that can be computed on daily data:
- R1 VDU;
- R2 narrow CPR;
- R3 value;
- R4, CPR leg only;
- R6 close strength.

That is 5 rules for each direction, **10 tests** in all. R5 (the last 15 minutes) and the VWAP leg of R4 need
intraday data, so they are excluded.

**Method.**
- Harness: `scripts/validation/btst-daily-walkforward.ts`, with its splits, costs and threshold selection
  unchanged.
- For each rule, set its points to 0, keep the threshold, and separately re-select the threshold on the train
  split.
- Measure the change in the median paired net difference on the test split, using the §4 baseline (candidate
  excluded, gross) and the §5 bootstrap.

**Multiple comparisons.** Holm correction across all 10 tests, at α = 0.05.

**Reporting.**
- **Every** rule's result is reported, including results that look bad or unremarkable.
- Daily data after 2026-11-12 is reported as a separate small "fresh" slice.

**Status of the result.** The test split has already been seen, so the output is labelled a *seen-data
robustness check*. A change it suggests must still pass Track B before it can go live.

## 8. Frozen during the evaluation

The following stay fixed for the whole evaluation:
- thresholds, score weights, and everything in Appendix A;
- the universe rule;
- the cost model and tiers;
- the bootstrap settings.

**Bug fixes.** A bug fix that changes decisions **restarts the Track B clock** for the units it affects.
Whether decisions changed is shown by the golden-days snapshot (`docs/golden-days.md`). Fixes to recording or
routing that leave decisions unchanged do not restart the clock.

## 9. Operational health alerts

These alerts are part of the evaluation: a silent pipeline failure must not look like a weak signal. Each is
a Telegram system alert at most once per day:
- The CPR journal records zero entries on a trading day when the scan produced candidates.
- At least 80% of a day's READY picks are held back, on a day with 3 or more READY picks.
- More than 10% of a day's candidates have a **MISSING** funnel stage by 16:30 IST.

## 10. Order of work after approval

1. Fix the BTST hold-back and the empty CPR journal (Monday 2026-12-28 logs).
2. Add the funnel events table, with the three stage states, option bid/ask capture and the §9 alerts. This only
   adds data and changes no decisions.
3. Build scorecard v1, a read-only nightly snapshot. It leads with data completeness and sample size, then shows
   performance.
4. Run the Track A ablation report.
5. Track B runs from approval until the promotion looks.

## 11. Locked evaluation decisions

- **Promotion hurdle:** the lower bound must be > 0 at 10 bps slippage (1 extra spread for options).
- **Error control:** programme-wide, 11 units × 2 looks, one-sided 99.77%.
- **Minimum evidence:** 100 completed candidates **and** 40 distinct signal days. These make a unit eligible for a
  verdict; they do not make the estimate reliable on their own.
- **Looks:** status checkpoints at 100 and 200 candidates and 3 months (no promotion); promotion looks at 6 and
  12 months only.

This memo makes no claim that any unit will pass. Paper and shadow results are not executable returns.

---

## Appendix A — Frozen rules per unit (from `main` at `3583b73`)

The rules below describe production as it is today, so the evaluation tests what actually ships. Times are IST.
"Bar" means a Fyers 5-minute bar. Prices are chosen as described in §4.

**Shared rule for stop and target exits** (based on `simulateExit` in `src/lib/intraday-replay.ts`, with the
Amendment 2 gap rule; the evaluation code must implement this exactly):
- Walk forward bar by bar from the bar after a market fill, or from the fill bar for a limit fill.
- **Gap through the stop (Amendment 2):** if a bar *after the fill bar* **opens** at or beyond the stop (long:
  open ≤ stop; short: open ≥ stop), exit at that bar's **open**, not at the stop. The fill bar is exempt: the
  position was opened inside that bar, so its open came before the entry.
- Otherwise, if a bar touches the stop, exit at the stop.
- Otherwise, if a bar touches the target, exit at the target, even if it opened beyond the target (no gap
  improvement is credited: the pessimistic choice). The fill bar itself can only stop out.
- If a bar touches both the stop and the target, count it as the stop (the pessimistic order).
- Otherwise, exit at the close of the session's last bar.

### Units 1 and 2: BTST long and STBT short (stocks)

- **Generated:** every stock `OvernightSignal` row for the signal date and direction with overnight score ≥ 85
  (`MIN_OVERNIGHT_SCORE`, `src/services/scheduler/btst-journal.job.ts`). The generation time is the row's
  write time.
- **Eligible:** the top 2 per direction after the regime gate, as picked by `selectTradableOvernightPicks`
  (`src/services/overnight/overnight-ui-adapter.ts`).
  - BTST is suppressed in a BEAR or unreliable regime; STBT in a BULL or unreliable regime.
  - Every other row is held back, with reason `RANK_LIMIT`, `REGIME_SUPPRESSED` or its `qualityReasons`.
- **Signal outcome:**
  - **Entry:** the underlying stock at the §4 entry bar.
  - **Exit:** the close of the **09:40–09:45 bar on the next trading day**, which matches the journal's 09:45
    auto-close (`captureSnapshot`, `src/services/journal/trade-journal.service.ts`).
  - **Direction:** long for unit 1, short for unit 2.
- **Executable outcome:** the journal option leg (`btst-journal.job.ts` at 15:25–15:30; contract chosen by
  `OptionSuggestionService`).
  - **Entry:** the quoted **ask** at the journal write.
  - **Exit:** the quoted **bid** at the 09:45 snapshot.
  - **Manual exit:** if the owner exits manually earlier, the recorded manual exit price is used.
  - **Not filled:** a non-eligible candidate, an underlying fallback leg or `OPT_ERR_*` counts as 0.

### Units 3 and 4: Index BTST and Index STBT (NIFTY, BANKNIFTY, SENSEX options)

- **Generated:** each index pick persisted by the 15:10 run (`persistIndexBtstOvernightSignals`,
  `src/services/overnight/index-overnight-persist.ts`), with the Yahoo → Fyers fallback from #441.
- **Signal outcome:**
  - **Entry:** the index at the §4 entry bar.
  - **Exit:** the close of the next trading day's 09:40–09:45 bar.
  - **Measure:** the direction-adjusted move, minus the same index's average move over that same window across
    its previous 60 sessions.
- **Executable outcome:** the journal option leg (`logIndexBtstJournalEntries` / `logIndexStbtJournalEntries`).
  - **Entry:** the ask at the journal write.
  - **Exit:** the bid at the 09:45 snapshot.
  - **Not filled:** `NO_OPTION`, `OPT_ERR_*` or an underlying fallback leg counts as 0.

### Units 5 and 6: CPR overnight long (CE) and short (PE), the CPR journal

- **Generated:** every non-BSE `scannerResult` for the date with score ≥ 75, one row per symbol (the highest
  score kept), at the 15:20–15:24 run (`runCprJournalJob`, `src/services/scheduler/cpr-journal.job.ts`). The
  direction comes from `inferCprJournalDirection` (`src/lib/cpr-direction.ts`). A row skipped by the
  confluence check (`validateCprSignalConfluence`) is held back, with that reason.
- **Eligible:** the top `CPR_JOURNAL_MAX_SIGNALS` (default 5) **by score, then** the regime gate (PE suppressed
  in a BULL or unreliable regime, CE in a BEAR or unreliable regime), then the confluence, sector, trigger and
  staleness gates, as `cpr-journal.job.ts` does (Amendment 5). Candidates beyond the cap are held with reason
  `RANK_LIMIT`; the others carry the reason of the gate that stopped them.
- **Signal outcome:**
  - **Entry:** the underlying at the §4 entry bar.
  - **Exit:** the close of the next trading day's 09:40–09:45 bar.
  - **Comparison:** the stock baseline.
- **Executable outcome:** the journal option leg. Entry is the ask, exit is the bid at the 09:45 snapshot (or a
  recorded manual exit). A non-eligible candidate or a fallback leg counts as 0.

### Units 7 and 8: CPR intraday breakout (long) and breakdown (short), watch-only alerts

- **Generated:** each breakout or breakdown that passes every gate in `breakout-alert.pipeline.ts`. With
  `BREAKOUT_ALERTS=watch` it is sent to the owner's personal chat; with `off` it is logged as
  `[BreakoutAlertWithheld]` instead. Either way it is a candidate, so the audience setting never changes the
  sample.
- **Levels:** the alert's own entry (TC for long, BC for short), stop and target 1, from `computeTradeSetup`
  (`src/lib/trade-setup.ts`). No overrides.
- **Signal outcome:** a market entry at the alert bar's close, then the stop and target rule above, otherwise
  out at the close of the session's last bar (cut-off `fnoCutoffMinute`, currently 15:30).
- **Executable outcome:** a **limit order at the alert entry level**.
  - **Price already at or through the entry when the alert fires:** filled at the alert bar's close.
  - **Otherwise:** filled at the entry price on the first later bar that trades through it, within
    **60 minutes** of the alert and no later than **15:00** (`RETEST_VALID_MINUTES`, `RETEST_LAST_MINUTE`,
    `src/lib/alert-entry-context.ts`, which are the validity stated in the alert text).
  - **Not filled:** otherwise `NO_FILL`, reason `NO_RETEST`.
  - **After a fill:** the same stop and target rule, from the fill bar.

### Units 9 and 10: ORB long and short (shadow)

These rules are as pre-registered in `src/lib/intraday-candidates.ts` (`ORB_A`).
- **Opening range:** 09:15–09:30 from bars.
- **Generated:** the first bar that closes beyond the range between 09:30 and **11:30**, with one candidate per
  direction per day, and **OR RVOL ≥ 1.5**. OR RVOL is the opening-range volume divided by the median
  opening-range volume of the last 10 sessions (the `FEATURE_ORB_RVOL` rule).
- **Levels:** the production ORB stop and target from `computeTradeSetup`. A candidate whose stop or target is on
  the wrong side of the fill is recorded as **NOT_APPLICABLE_BY_DESIGN** (invalid geometry), not as a trade.
- **Signal and executable outcome:** a market entry at that bar's close, then the stop and target rule, otherwise
  out at the session's last bar close. They are identical apart from the slippage scenario.

### Unit 11: Market Tools BUY trigger (swing, long)

These rules come from `src/lib/watch-trigger.ts` and `src/services/alert/watch-trigger.service.ts`.
- **Generated:** each `WatchTrigger` row saved from the nightly watchlist.
  - **Trigger:** the signal day's high.
  - **Stop:** the signal day's low, but never more than **7%** below the trigger.
  - **Buy zone:** from the trigger up to **+2%** above it.
- **Signal outcome:**
  - **Entry:** the trigger price, if the stock trades at or above it between 09:20 and 15:00 on the trigger day.
  - **Not reached:** recorded as `NOT_TRIGGERED`. It is not a loss and not part of either promotion test (no trade
    signal fired). It is reported as the trigger rate (Amendment 4).
- **Executable outcome:**
  - **Fill:** filled at the 5-minute check price, if that price is inside the buy zone. The final check uses the
    15:00 cutoff price (#441).
  - **No fill:** above the zone counts as `NO_FILL`, reason `ABOVE_ZONE` (not chased). No price at the cutoff is
    `EXPIRED_NO_QUOTE`, which is MISSING.
- **Exit (both outcomes):** at the close of the first day that closes below the stop. Otherwise, at the close of
  the **20th** trading session after entry (`SWING_HOLD_SESSIONS`). The outcome is measured on daily closes.

---

## Amendments

### Amendment 1 — 2026-12-26, before the first eligible Track B signal (approved by Hiren, 2026-12-26)

These changes come from an independent review, made before any Track B data existed. They tighten the
definitions; they do not relax any approved choice.

1. **Units.** The CPR journal's overnight option trades (units 5 and 6) were missing from the original 9
   units, so there are now **11**. The promotion bound tightens from 99.72% to **99.77%** one-sided, which is
   stricter.
2. **Funnel stage states.** NOT_APPLICABLE_BY_DESIGN is now separate from MISSING; only MISSING counts as
   incomplete. It is also stated that no unit places real orders.
3. **Simulated fills.** The fill rules are now defined for every unit (Appendix A).
4. **Bootstrap.** Resamples go from 20,000 to **100,000**, with the seed and implementation recorded.
5. **Baseline.** The candidate's own symbol is excluded from its benchmark. Missing or suspended constituents
   are left out, and fewer than 100 priced constituents makes the baseline MISSING.
6. **Appendix A.** It freezes the exact rules per unit, replacing "as documented on the approval date".
7. **Concentration measure.** "Total net P&L" is renamed **aggregate equal-weight return**, and it is stated
   that this is not portfolio P&L.
8. **Section 11.** It is now titled "Locked evaluation decisions".
9. **Section 1.** It now says the rules are fixed before *prospective* results are evaluated.
10. **Bar selection.** It is now defined how the entry and exit bars are chosen, including missing bars and
    late scans.
11. **Option quotes.** Bid and ask at entry and exit are required for the option units, within ±2 minutes;
    a missing or stale quote makes the outcome MISSING.
12. **Which price rule applies.** The general bar rules apply to underlying signal outcomes and simulated stock
    trades; Appendix A's option-quote and BUY-trigger rules override them.
13. **BUY-trigger baseline.** Watchlist candidates can be outside F&O, so unit 11 is benchmarked against all
    NSE `EQ` stocks (excluding ETFs and funds), close to close from the trigger day. Unit 11 is exempt from the
    actual fill → exit window: both of its paired differences use trigger-day close → exit close for the
    candidate and the benchmark. The entry-day and fill-based returns are reported separately.

### Amendment 2 — 2026-12-27, before the first eligible Track B signal (approved by Hiren, 2026-12-27)

**Change.** In Appendix A's shared stop and target rule, a bar after the fill bar that **opens at or beyond the
stop** now exits at that bar's **open**. Before, it exited at the stop price.

**Why.** The old rule assumed an exit at the stop even when the price had already jumped past it, which a real
order cannot get. So it slightly flattered stop-loss results. The new rule can only make results equal or worse,
never better. Gaps beyond the target still exit at the target, with no improvement credited.

**Scope.**
- **Units affected:** 7–10 (CPR intraday and ORB), the only units that exit on an intraday stop.
- **Nothing else changes:** no other unit, threshold, hurdle, error control or verdict rule. Nothing live changes.
- **Code:** the evaluation code (`simulateExit` in `src/lib/intraday-replay.ts`) must implement the gap rule
  before any Track B result for units 7–10 is computed. Only the replay and validation scripts, tests and the
  golden-days snapshot call `simulateExit`; no live service does (`intraday-bars.service.ts` imports only its
  types). The golden snapshot includes the intraday replay, so that code change will update the snapshot on
  purpose (`npm run golden:update`). This is an evaluation-rule change approved here, not a change to a live
  decision, and no Track B result exists yet, so it does not restart any clock.

**Timing.** Proposed before the first eligible Track B session (2026-12-28). If approved after that session has
started, it applies to all units 7–10 candidates from 2026-12-28 anyway: no result will have been computed yet,
because the scorecard does not exist until step 3 of §10.

### Amendment 3 — 2026-12-27, before the first eligible Track B signal (approved by Hiren, 2026-12-27)

**Changes**, in the same release as the decision-path review fixes:
1. **Liquidity tier.** The stock liquidity tier is set by traded value: Tier 1 at Rs15 cr/day or more, with the
   existing 100,000-share floor. Before, Tier 1 also needed 500,000 shares/day. Details are in
   `docs/decisions/liquidity-tier-and-alert-parity-2026-12-27.md`.
2. **One pick rule set.** The 15:10 alert and the 15:25 journal use the same rules (`OVERNIGHT_PICK_RULES`):
   score 85 or more, top 2 per direction.
3. **Latest scan first.** Pick selection keeps each symbol's latest scan row before filtering. This is a bug
   fix, and it applies to the stock and index journals.
4. **Regime from completed bars.** During the session the regime uses completed daily bars only (it excludes
   today's forming candle), so every run of the day sees the same regime. This corrects the "10-minute
   refresh" first described here; see Amendment 4.

**Effect on the evaluation.**
- **What changes:** these alter which candidates are eligible and journaled for units 1–6. Appendix A's wording
  ("top 2 per direction after the regime gate", the `qualityReasons` hold) is unchanged; the threshold behind it
  is now the value-based tier.
- **Start date:** Track B for units 1–6 starts with the **first session after the deploy that contains this
  release**. If it is deployed before 2026-12-28 09:15 IST, nothing changes from the dates in the header.

### Amendment 4 — 2026-12-27, before the first eligible Track B signal (approved by Hiren, 2026-12-27)

These changes come from the review of #446 and #447.

1. **Unit 11 must make money on actual fills.** Before, test (b) for the BUY trigger used a close-to-close paired
   difference. A unit could then pass even though the trades it actually took lost money. Test (b) is now the
   **actual fill → exit net return against zero** (statutory plus 10 bps; no-fill = 0). The close-to-close paired
   comparison stays as test (a) and as a diagnostic.
2. **Unit 11 sample.** Only candidates whose trigger was reached are evaluated. `NOT_TRIGGERED` is reported as the
   trigger rate and is in neither test. Without this, a trigger rate below 50% would pull every median to 0 no
   matter how the trades did.
3. **Regime wording.** Amendment 3 item 4 is corrected. The release uses completed daily bars during the
   session, not a 10-minute refresh: the refresh read from a history cache without a time limit, so it could not
   see new data.

Nothing else changes.

### Amendment 5 — 2026-12-28 (approved by Hiren, 2026-12-28)

**Wording fix only.** Appendix A, units 5 and 6, said the CPR journal takes "the top `CPR_JOURNAL_MAX_SIGNALS`
after the regime gate". The code applies the rank cap **before** the regime gate. The appendix now describes the
code. No code, threshold or verdict rule changes, and the funnel (`docs/decisions/signal-funnel-2026-12-28.md`)
records exactly this order.
