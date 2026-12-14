# Pattern Breakout Tier Validation (EVIDENCE_V1)

Date: 2026-12-03 · Harness: `scripts/validation/pattern-breakout-forward-returns.ts` · Results: `docs/validation/pattern-breakout-forward-returns.json`

## Question

Do the Pattern Breakout tiers (A+/A/B/C) identify stocks that do better afterwards? If not, what does?

## Method

- **Data:** eod2_data NSE daily OHLCV (split-adjusted), the 211 current F&O stocks, 2016-01 → 2026-11.
  88,546 stock-days within 5% of (or above) their 52-week high with ≥ 250 sessions of history.
- **Production code:** each day is evaluated with `PatternBreakoutService.detectAllPatterns`, `selectPrimaryPattern`
  and `computeScore`, with inputs rebuilt exactly as `computePatternBreakoutReport` builds them (prior-249-session 52W
  high, 105-session candle window, RVOL vs the prior 20 sessions, VPA footprint). A unit test proves day-t results don't
  change when later bars change (no look-ahead).
- **Labels:** entry at the next session's open; returns to the close after 5/10/20 sessions; **excess** = return minus
  the equal-weighted return of all 211 stocks over the same window. Excess return removes market drift, which the raw
  numbers in a rising 2023–26 market overstate. Net returns deduct 0.25% (cash delivery round trip).
- **No look-back fitting:** signals were selected using **2016–2022 only**, with the rule "positive 20-day excess in both
  2016–2020 and 2021–2022". 2023–2026 was used only once, to test them.

## Result 1: the score-based tiers did not work

20-day excess return by old tier (totalScore ≥ 85 / 70 / 50):

| Old tier | 2016–2020 | 2021–2022 | 2023–2026 |
|---|---|---|---|
| A+ | -0.12% (t -0.8, n 3,387) | +0.31% (t +1.2, n 2,221) | +0.38% (t +2.5, n 4,321) |
| A | +0.08% (t +0.8, n 6,521) | -0.21% (t -1.2, n 3,656) | +0.16% (t +1.7, n 8,651) |
| B | +0.32% (t +5.2, n 17,449) | -0.30% (t -2.8, n 8,727) | +0.02% (t +0.3, n 22,510) |
| C | +0.56% (t +5.0, n 4,007) | -0.23% (t -0.9, n 1,441) | -0.45% (t -4.8, n 5,655) |

The order was **reversed** in 2016–2020 (C best, A+ worst) and mixed in 2021–2022. The proximity, VPA and mid-volume
components showed no consistent relationship with forward returns.

## Result 2: by pattern

| Primary pattern | 2016–2020 | 2021–2022 | 2023–2026 |
|---|---|---|---|
| FLAG_POLE | +0.14% (t +1.8, n 12,526) | +0.21% (t +1.7, n 8,032) | +0.67% (t +9.2, n 16,603) |
| VCP | +0.11% (t +1.3, n 7,855) | -0.23% (t -1.5, n 3,043) | -0.24% (t -3.1, n 9,297) |
| CUP_AND_HANDLE | +0.03% (t +0.2, n 3,537) | -1.24% (t -6.0, n 2,236) | -0.36% (t -2.6, n 4,266) |
| DOUBLE_BOTTOM | +0.59% (t +3.2, n 1,629) | -0.49% (t -1.3, n 593) | -0.21% (t -1.6, n 2,805) |
| FLAT_BASE | +0.95% (t +8.3, n 3,091) | -2.68% (t -10.8, n 884) | -1.29% (t -14.9, n 4,952) |
| NONE | +0.47% (t +3.1, n 2,726) | +1.12% (t +3.0, n 1,257) | +0.13% (t +0.9, n 3,214) |

Only **Flag & Pole** was positive in every period. Flat Base flipped from the best in 2016–2020 to strongly negative
since 2021. Cup & Handle and VCP were ≤ 0 after 2020.

## Result 3: the validated signals (selected on 2016–2022)

| Signal | 2016–2020 | 2021–2022 | 2023–2026 (test) |
|---|---|---|---|
| FLAG_POLE | +0.14% (t +1.8, n 12,526) | +0.21% (t +1.7, n 8,032) | +0.67% (t +9.2, n 16,603) |
| RVOL_2_5X | +0.06% (t +0.3, n 2,278) | +0.66% (t +2.0, n 1,476) | +1.13% (t +5.6, n 2,582) |
| TREND_ALIGNED | +0.25% (t +2.8, n 11,147) | +0.09% (t +0.7, n 7,719) | +0.90% (t +10.6, n 14,127) |

- **FLAG_POLE:** primary pattern is Bull Flag & Pole.
- **RVOL_2_5X:** session volume ≥ 2.5× the prior-20-session average (the score's top volume band).
- **TREND_ALIGNED:** 20-day return ≥ 10% and close > SMA20 > SMA50 (the score's full momentum band, 20 points).

## New tier = number of validated signals

| New tier | 2016–2020 | 2021–2022 | 2023–2026 (test) |
|---|---|---|---|
| A+ (3) | +0.07% (t +0.2, n 529) | +1.23% (t +1.9, n 493) | +1.68% (t +3.4, n 589) |
| A (2) | +0.20% (t +1.8, n 7,602) | +0.34% (t +2.1, n 5,416) | +1.16% (t +11.4, n 10,117) |
| B (1) | +0.17% (t +1.9, n 9,160) | -0.43% (t -3.1, n 4,916) | +0.03% (t +0.3, n 11,311) |
| C (0) | +0.34% (t +5.7, n 14,073) | -0.65% (t -5.2, n 5,220) | -0.64% (t -12.5, n 19,120) |

Out-of-sample 2023–2026 detail:

| Tier | Stock-days | Excess 5d | Excess 10d | Net 20d (after 0.25%) | Hit rate 20d |
|---|---|---|---|---|---|
| A+ | 589 | +0.26% | +0.59% | +4.34% | 62% |
| A | 10,117 | +0.23% | +0.47% | +3.01% | 59% |
| B | 11,311 | +0.01% | +0.03% | +1.72% | 56% |
| C | 19,120 | -0.07% | -0.22% | +0.70% | 52% |

## Decision implemented (`f7a4a06`)

- `qualityTier` = A+ (3 signals) / A (2) / B (1) / C (0), with `evidenceSignals`, `evidenceCount` and
  `tierModel: 'EVIDENCE_V1'`. `totalScore` is kept as a descriptive number, not a grade.
- Report sorted by evidence, then score. **Watch alerts** use pattern candidates with tier A/A+ (≥ 2 signals) instead of
  `totalScore ≥ 65`. **Trade-Ready** filter = tier A/A+.
- "ATH" is shown as **Data High / Highest Since Data Start** (highest since the first stored session, at most 2,500).

## Limitations

- **Survivorship (upper-bound):** historical point-in-time F&O constituent lists are not archived in the repo, so the study runs on today's 211 F&O stocks across 2016–2026. This introduces survivorship bias and overstates absolute returns — treat raw forward returns (e.g., Net 20d) as an **upper bound**. Using the same surviving universe for both legs removes common survivorship drift, but does not remove F&O selection bias (e.g., stocks added after a rally).
- **Overlap:** the same stock appears on consecutive days and 20-day windows overlap, so t-statistics are overstated
  (treat |t| < 3 as weak). Training-period evidence for RVOL_2_5X was weak (2016–2020 t 0.3).
- **Daily bars:** the scanner runs after the close, so entry at the next open is realistic. Intraday breakout timing
  is not tested.
- **Unadjusted volume:** eod2 volume appears unadjusted around splits. Production now adjusts (adjusted-ohlcv.sql.ts).
- Re-run the harness quarterly. If the A/A+ excess turns negative on new data, the signals are decaying.
