# Pre-registration: how signals are evaluated and promoted — 2026-12-26

- **Status:** Approved. Fixed for the duration of the evaluation.
- **Owner approval:** Hiren, **2026-12-26** ("Approved", in the Claude session, 19:13 IST). §11 choices: defaults, with programme-wide error control.
- **Forward evidence (Track B) starts:** signals dated **2026-12-28** (the first NSE session after approval) onwards.
- **Changes nothing live.** No scoring, threshold, entry, stop, target or order change. Any change that this
  evaluation recommends needs its own separate owner approval (standing rule; see also AGENTS.md pitfall #1 for the score path).

## 1. Why this exists

Every rule here is fixed before anyone looks at the results. Once approved, it does not change during the
evaluation. That stops the evaluation from being tuned to whatever the data happens to show.

## 2. What is evaluated

Each **(setup, direction)** pair is its own strategy. A rule that helps longs is not assumed to help shorts.

| Unit | Current live state | Exit rule used for evaluation (as of approval) |
|---|---|---|
| BTST long (stocks) | TRADEABLE allowed | as documented for the setup on the approval date |
| STBT short (stocks) | WATCHLIST only (reason `STBT_WATCHLIST_ONLY` unless `STBT_TRADEABLE=true`) | same |
| Index BTST / STBT (options) | live, journal records `OPT_ERR_*` | same |
| Intraday CPR breakout / breakdown | watch only (`BREAKOUT_ALERTS=watch`) | same |
| ORB (OR RVOL ≥ 1.5) | shadow | same |
| Market Tools BUY trigger (swing) | shadow (`MARKET_TOOLS_TRIGGERS=shadow`, #444) | 20 sessions, or a daily close below the stop |

The exit rule for each setup is written down when this is approved and stays the same throughout the evaluation.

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

**Track B: forward shadow.** Only candidates whose signal date is **after the approval date** (the date written in the approval line at
the top, not the memo's date) count towards
promotion.
- The F&O list is persisted daily from 2026-12-26 (`AppSettings.fnoSymbols`), so this track is point-in-time
  for the universe.
- Intraday and options setups can only be judged on Track B, because there is no usable intraday or
  expired-option history for them.

## 4. What is measured

**Observation.** One candidate = (setup, direction, symbol, signal date). Every candidate that reaches
"generated" is included, whether or not it was traded.

**Funnel.** Each candidate records these stages, each with a reason code:
generated → eligible / held back → alerted → instrument available → order attempted → filled / not filled → exit.

Each candidate gets two outcomes:

- **Signal outcome:** from the intended entry price at decision time to the setup's exit rule. The entry price
  is the close of the last *completed* 5-minute bar at the production run time, not the 15:30 close and not
  full-day volume. This measures the idea, whether or not it could be traded.
- **Executable outcome:** from the actual or simulated fill. A no-fill is recorded as `NO_FILL` with its
  reason, and counts as **0 return** in the executable outcome. It is never dropped, and never counted as a
  signal loss. Fill rate is always reported next to performance.

**Costs.**
- Statutory charges via the production friction calculator, plus round-trip slippage of **5 bps (base)**,
  with **10 and 20 bps** as stress cases.
- Options use the journal's estimated charges, plus the quoted bid–ask spread at entry and at exit.

**Paired baseline (stock setups).** The signal trade itself *is* the same stock over the same window, so it
cannot be its own baseline. The baseline is what the signal is compared against over the **identical entry and
exit times, in the same direction**:
- **Primary:** the equal-weight return of the eligible F&O universe on that date, **gross (no costs)**. Only
  the signal side pays costs. If both sides paid the same costs they would cancel out of the difference, and
  the slippage scenarios would mean nothing.
- **Secondary:** the same symbol's average return over the same clock window on its previous 60 non-signal
  sessions.

**Two paired differences, both against the primary baseline.**
- **Signal paired difference:** signal net return (statutory charges + the slippage scenario) minus the gross
  baseline over the intended entry → exit window.
- **Executable paired difference:** for a filled candidate, the fill-based net return minus the gross baseline
  over the *actual* fill → exit window. Costs at the **same 10 bps stress scenario** as the signal test:
  - real fills: recorded prices + statutory charges + **10 bps** (recorded prices already contain the real
    slippage, so the extra 10 bps is a deliberate margin that keeps both tests comparable);
  - simulated fills: simulated price + statutory charges + 10 bps.
  A no-fill had no position and no baseline exposure, so its executable paired difference is **0**. It stays
  in the sample. A fill rate below 50% therefore pulls the median to 0, and the setup cannot pass.

**Primary metrics.** The **median** of each paired difference, for each (setup, direction).

**Index options use their own unit, never the stock benchmark.** An option's percentage move on premium is
not comparable with a stock's percentage move.
- **Executable outcome:** net return on premium paid, reported in % of premium **and** ₹ per lot. The
  benchmark is **0** (not trading). A no-fill or `NO_OPTION` counts as 0.
  - Base costs: actual fill prices + the journal's estimated charges.
  - **Stress scenario (used for promotion):** base costs + **one extra full quoted bid–ask spread** (entry
    spread + exit spread). A flat 10 bps of premium would be meaningless next to option spreads, so the extra
    spread plays the role that 10 bps plays for stocks.
- **Signal outcome:** the direction-adjusted move of the underlying index over the window, minus the same
  index's average move over the same clock window on its previous 60 sessions (baseline gross). This judges
  the direction call, not the option.
  - **Stress scenario (used for promotion):** subtract **10 bps of index notional** from the signal side, the
    same as the stock stress scenario. That is roughly the cost of expressing the call in index futures.
- Option results are reported in a separate section. Stock-universe comparisons are never used as evidence of
  an options edge.

**Also reported, never used on their own to promote:**
- mean, and 10% trimmed mean;
- net win rate;
- profit factor;
- maximum drawdown;
- worst losing streak;
- fill rate and funnel counts;
- results by regime: NIFTY above or below its 50-day average on the signal date.

## 5. Uncertainty

- **Method:** moving-block bootstrap over trading days, with **20,000** resamples (the promotion bound sits far
  in the tail) and the seed recorded. All
  candidates from the same day are resampled together, so a day when ten stocks fire counts once.
- **Block length:** the holding period in sessions, minimum 1. For example, 20 for the swing trigger, whose
  holds overlap.
- **Reporting and retirement:** two-sided 95% percentile interval.
- **Promotion:** a **one-sided** lower percentile bound, because promotion asks one question: is the edge
  above the hurdle? The error rate is **programme-wide**. α = 0.05 is split (Bonferroni) across every
  (setup, direction) unit in §2 **and** both promotion looks: **K = 9 units × 2 looks = 18** →
  α = 0.05 / 18 ≈ 0.0028 per test → the **99.72% one-sided lower bound**. The 9 units are BTST long, STBT
  short, index BTST, index STBT, CPR intraday long, CPR intraday short, ORB long, ORB short and the BUY
  trigger. Requiring both promotion tests (a) and (b) to pass is an intersection, so it needs no further
  correction.
- **Approximate only.** Bootstrap coverage is approximate, and Bonferroni is conservative. So the realised
  chance of any false promotion across the programme is *nominally* at most about 5%, not an exact
  guarantee.
- **Sample size.** A count of trades is not a count of independent evidence. The scorecard always shows both
  the number of candidates and the number of distinct signal days.

## 6. Verdicts (Track B only)

**Looks.**
- **Status checkpoints** at 100 and 200 completed candidates, and 3 months after approval. These report
  sample size, data quality and RETIRE only. **They can never promote.**
- **Promotion looks:** exactly two, at **6 months** and, only if the first ended in NOT ENOUGH EVIDENCE or
  KEEP AS WATCHLIST, a final one at **12 months**. Both use the §5 one-sided 99.72% lower bound, which
  already accounts for the two looks and all 9 units.
- The nightly scorecard shows numbers but no verdicts.
- Stopping early to RETIRE does not raise the chance of a false promotion, so it is allowed at any look.

| Verdict | Rule |
|---|---|
| **DATA INCOMPLETE** | More than 10% of candidates have a missing funnel stage or missing prices. No other verdict until fixed. |
| **NOT ENOUGH EVIDENCE** | Fewer than 100 completed candidates, or fewer than 40 distinct signal days. |
| **PROMOTE (eligible)** | Only at a promotion look. All of: (a) the one-sided 99.72% lower bound of the median **signal** paired difference is **> 0 at 10 bps stress slippage**; (b) the one-sided 99.72% lower bound of the median **executable** paired difference is **> 0 at the same 10 bps scenario** (§4 definition, no-fills = 0). **Index options:** (a) uses the index signal outcome with its 10 bps stress, and (b) uses the median net return on premium under the options stress scenario (one extra full spread), both defined in §4; (c) total net P&L stays **> 0 after removing the single best calendar month** (equal-weight sum of per-candidate executable net %, by signal month). The owner still decides. |
| **RETIRE (candidate)** | The minimum sample is met, and the upper 95% bound of the median signal paired difference is < 0 at 5 bps. |
| **KEEP AS WATCHLIST** | The minimum sample is met, and none of the rules above applies. |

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
- Measure the change in the median paired net difference on the test split, with the §5 bootstrap.

**Multiple comparisons.** Holm correction across all 10 tests, at α = 0.05.

**Reporting.**
- **Every** rule's result is reported, including results that look bad or unremarkable.
- Daily data after 2026-11-12 is reported as a separate small "fresh" slice.

**Status of the result.** The test split has already been seen, so the output is labelled a *seen-data
robustness check*. A change it suggests must still pass Track B before it can go live.

## 8. Frozen during the evaluation

The following stay fixed for the whole evaluation:
- thresholds, score weights, and entry, stop, target and exit rules;
- the universe rule;
- the cost model;
- the bootstrap settings.

**Bug fixes.** A bug fix that changes decisions **restarts the Track B clock** for the setups it affects.
Whether decisions changed is shown by the golden-days snapshot, `docs/golden-days.md`. Fixes to recording or
routing that leave decisions unchanged do not restart the clock.

## 9. Operational health alerts

These alerts are part of the evaluation: a silent pipeline failure must not look like a weak signal. Each is
a Telegram system alert at most once per day:
- The CPR journal records zero entries on a trading day when the scan produced candidates.
- At least 80% of a day's READY picks are held back, on a day with 3 or more READY picks.
- More than 10% of a day's candidates have an incomplete funnel by 16:30 IST.

## 10. Order of work after approval

1. Fix the BTST hold-back and the empty CPR journal (Monday 2026-12-28 logs).
2. Add the funnel events table and the §9 alerts. This only adds data and changes no decisions.
3. Build scorecard v1, a read-only nightly snapshot. It leads with data completeness and sample size,
   then shows performance.
4. Run the Track A ablation report.
5. Track B runs from approval until the checkpoints.

## 11. Open choices for the owner (defaults shown)

- **Promotion hurdle:** the lower bound must be > 0 at 10 bps slippage. A stricter option is > +0.05% per trade.
- **Error-rate scope:** programme-wide across 9 units and 2 looks (99.72% one-sided). This is strict: a small
  setup will rarely pass. The looser alternative is **per unit** (2 looks only): 97.5% one-sided, with a higher
  chance that some setup in the programme is promoted by luck.
- **Minimum distinct signal days:** 40.
- **Looks:** status checkpoints at 100 and 200 candidates and 3 months (no promotion); promotion looks at 6
  and 12 months only.

This memo makes no claim that any setup will pass. Paper and shadow results are not executable returns.
