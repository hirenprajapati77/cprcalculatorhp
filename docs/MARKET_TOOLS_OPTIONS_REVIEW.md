# Market Tools & Option Logic Review

Date: 2026-12-03 · Base `main` @ `b6143ac` (after #357) · Branch `fix/market-tools-option-review`

Follow-up to DEEP_AUDIT_REPORT §1, which listed market tools and option logic as not reviewed line by line.

## 1. Scope (line-by-line)

| Area | Files | Lines |
|---|---|---|
| Market tools services | `multi-year-breakout`, `pattern-breakout`, `momentum-leaders`, `market-breadth` (queries + aggregation), `historical-window-validation`, `market-tools-precompute.job` | ~3,500 |
| Market tools routes | `api/market-tools/{breadth,breakout,momentum-leaders,pattern-breakout}` + `lib/market-tools-refresh-auth` | ~430 |
| Options | `option-suggestion.service.ts`, `option-chain.service.ts` (fetch, rollover, retry, caching) | ~1,300 |

`nse-sector-map.ts` (a static symbol→sector table) was spot-checked only.

## 2. What is already solid

- Every heavy report is precomputed off-request with single-flight, distributed locks, `SET LOCAL statement_timeout`,
  stale-while-refresh and an explicit "pending" state. Anonymous `?refresh=true` is rejected on all four routes.
- OHLCV geometry validation drops malformed bars. Momentum Leaders compounds returns from NSE's adjusted
  previous close (immune to splits), checks for missing sessions, and has a ₹10 Cr liquidity gate and deterministic ranks.
- Option chain: expiry-day rollover, explicit-expiry fetch for journal pricing, 429 back-off, crossed-market guard,
  holiday-aware DTE, warm-cache fallback for lot sizes.

## 3. Findings

| ID | Sev | Finding | Status |
|---|---|---|---|
| MT-1 | **P1** | **Unadjusted prices.** `DailyOhlcv` stores raw bhavcopy prints, and Multi-Year Breakout, Pattern Breakout and Market Breadth compared today with raw highs, lows and MAs across ex-dates. After a 1:1 bonus all earlier highs are 2× today's price (no breakout for years), MA200 sits 2× above price, and today prints a false 52-week low. Reverse splits do the opposite. Pattern detectors saw a 50% "crash" inside the base | **Fixed** `d47629c` |
| MT-2 | P2 | Multi-year window highs used per-row sliding `MAX()` over up to 2,500 rows (PostgreSQL recomputes it for every row). At 5M rows it ran for more than 12 minutes against a 45s production timeout | **Fixed**: one aggregate pass, identical frames |
| MT-3 | P3 | Breadth: a symbol with enough total history but gaps inside the MA window was counted as eligible and permanently "below MA", biasing every above-MA % down | **Fixed** |
| MT-4 | P3 | Pattern score gave 8 volume points when RVOL was unknown (defaulted to 1.0) | **Fixed** (0 points) |
| MT-5 | P3 | "ATH" means the highest high since the first stored session (at most 2,500), not a true all-time high | **Fixed** `f7a4a06`: shown as "Data High" / "Highest Since Data Start" (API value `ATH` unchanged) |
| MT-6 | P3 | Momentum Leaders RVOL and turnover use unadjusted volume for ~20 sessions after a split; the circuit-lock flag applies fixed 5/10/20% bands to F&O stocks, which have no fixed circuits (dynamic bands) | Documented |
| MT-7 | P2 | Pattern tiers came from totalScore, which did not predict forward returns (order reversed in 2016–2020) | **Fixed** `f7a4a06`: evidence tiers (flag & pole, RVOL ≥ 2.5×, trend alignment; selected on 2016–2022, confirmed 2023–2026). See [PATTERN_TIER_VALIDATION](PATTERN_TIER_VALIDATION.md) |
| OP-1 | P2 | **Lot size per stock, not per contract.** During NSE lot transitions the near and next-month contracts of one stock use different lots (Oct 2026 revision: Dec-2026 old lot, Jan-2027 new lot), but the underlying key held whichever CSV row was parsed last | **Fixed** `b38f778`: exact contract row first |
| OP-2 | P2 | **Fallback lot table stale.** 16 entries disagreed with NSE's Oct 2026 circular (HDFCBANK 400→650, TCS 175→225, NTPC 2250→1500, VEDL 1500→1150, BHEL 2100→2625, the 7 downward revisions, SENSEX 10→20). The journal friction estimate always uses this table | **Fixed** for the 43 stocks in that circular + SENSEX (Dec-2026 contract values). Other entries not re-verified (cycle id `NSE_OCT2026_PARTIAL`). Upward revisions go stale again with Jan 2027 expiries |
| OP-3 | P2 | **No hard liquidity gate.** A strike with a 15–20% bid-ask spread could still be suggested (it only lost spread points). On an overnight hold the round-trip spread can exceed the expected move | **Fixed**: candidates wider than 10% of ask are dropped (`OPTION_MAX_SPREAD_PCT`); `ILLIQUID_STRIKE` if none remain; `spreadPct` and `NO_TWO_SIDED_QUOTE` reported |
| OP-4 | P3 | DTE for BSE monthly contracts (SENSEX, BANKEX) used NSE's last-Tuesday rule; BSE monthly expiry is the last Thursday (two-day understatement → wrong theta buffer) | **Fixed** |
| OP-5 | P2 | Symbol-master CSV (multi-MB) read with a 5s timer cleared at headers, leaving the body read unbounded (same class as D-1) | **Fixed** (15s deadline over headers + body) |
| OP-6 | P1 (risk policy) | BTST could select a contract **expiring the next session** | **Fixed** `749ffa2`: nearest expiry with ≥ 3 trading days (today and expiry inclusive; `OPTION_MIN_DTE_OVERNIGHT`); that expiry's chain is fetched explicitly. Decided on option-pricing grounds; production journal outcomes by DTE could not be read from the audit sandbox, so check them after deployment |
| OP-7 | P2 | SL/target used fixed deltas by ITM depth regardless of IV, strike spacing or DTE | **Fixed** `749ffa2`: Black-Scholes at the contract's implied vol; SL/target = model value at stockSl/stockTarget at the next session (decay priced in). `THETA_EXCEEDS_TARGET` when the target can't beat decay. Depth table kept as fallback |
| OP-8 | P3 | Expiry filter uses `symbol.includes(token)`; a weekly numeric token could in theory match inside a strike | Low risk; recommend an exact `prefix + token` match |
| OP-9 | P3 | **Black-Scholes `r = 6%` and no dividend adjustment.** `src/lib/black-scholes.ts` uses European pricing with fixed `RISK_FREE_RATE = 0.06` and no dividend yield (`q = 0`). If a stock goes ex-dividend inside the contract life without strike adjustment, spot drops on the ex-date (CE target overestimated / SL underestimated; PE vice versa) | **Documented limitation** (no pricing change): production `MarketEvent` stores `EARNINGS` only (788 rows; 0 dividend/ex-dividend rows), so no ex-dividend calendar exists in the repo to flag contracts |

## 4. Verification

- **Real PostgreSQL** (embedded PostgreSQL, run locally): the repo's migrations applied, synthetic universe with a known
  ground-truth adjusted series.
  - 270/270 symbols without actions: **identical** to the old query on all 8 window columns.
  - 25/25 bonus (1:1) and reverse-split (1:5) symbols: match ground truth.
  - 5/5 symbols with a 5-day BE-series stint and a 20% move: correctly **not** adjusted.
  - Breadth MA10/20/50/200 and 52-week high/low, and pattern 52-week high: 295/295 match.
- **Timing at 5M rows** (2,000 symbols × 2,500 sessions, `work_mem` 4 MB):

  | Query | Old | New |
  |---|---|---|
  | Multi-year breakout | > 12 min (cancelled) | 23.6 s |
  | Pattern candidates (300 sessions) | 4.2 s | 2.6 s |
  | Breadth (250 sessions) | 0.16 s | 1.6 s |
  | Pattern candles (300 symbols) | — | 0.17 s |

  The full NSE universe is ~2,636 symbols, so multi-year breakout should scale to roughly 31s at 2,500 sessions.
  That is inside the 45s timeout, but measure on the server (§5 of ORACLE_1GB_OPTIMIZATION).
- **Tests**: `market-tools-adjusted-ohlcv` unit (7) and integration (2, run on real PostgreSQL through a local pg
  shim because the Prisma engine is unavailable in this sandbox; CI runs it with Prisma); `option-suggestion-liquidity` (9).
  Existing market-tools (154 subtests) and option tests pass. Three tests were updated with sourced values
  (SENSEX lot 20, spread-tier test lifts the cap, lot-size cycle id).

## 5. Owner decisions (delegated 2026-12-03, implemented)

| Decision | Implemented | Evidence |
|---|---|---|
| Skip contracts with ≤ 2 trading days for overnight BTST | Yes (`OPTION_MIN_DTE_OVERNIGHT`, default 3) | Option-pricing grounds (time decay and gamma concentrate in the final sessions). Check journal outcomes by DTE after deployment |
| Black-Scholes IV-based delta / pricing | Yes (`pricingModel: 'BS'`, depth table fallback) | Textbook-verified model; unit tests check SL/target against independent BS values |
| Pattern tier validation + ATH relabel | Yes (EVIDENCE_V1 tiers, "Data High") | 88,546 stock-days, selection on 2016–2022, out-of-sample 2023–2026 monotonic: C −0.64% → A+ +1.68% 20-day excess |

## 6. Deploy notes

- No migration. Reports refresh at the next precompute (or an authorised `?refresh=true`).
- Expect breakout and breadth counts to change for stocks with a recent split or bonus; that is the fix.
- `OPTION_MAX_SPREAD_PCT` (default 10) controls the spread cap; `OPTION_MIN_DTE_OVERNIGHT` (default 3) the expiry roll.
- New suggestion errors shown in the scanner: `ILLIQUID_STRIKE` (Spread Too Wide), `THETA_EXCEEDS_TARGET` (Decay > Target), `NO_EXPIRY_WITH_MIN_DTE` (Expiry Too Near).
- Pattern tiers will change on deployment (score-based → evidence-based); Watch alerts for patterns now need tier A/A+.
