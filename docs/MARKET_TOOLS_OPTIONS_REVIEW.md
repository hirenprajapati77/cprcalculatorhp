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
| MT-5 | P3 | "ATH" means the highest high since the first stored session (at most 2,500), not a true all-time high. When history ≥ 2,500 sessions it equals the 10Y window | Documented: relabel as "Highest since data start" or backfill full history |
| MT-6 | P3 | Momentum Leaders RVOL and turnover use unadjusted volume for ~20 sessions after a split; the circuit-lock flag applies fixed 5/10/20% bands to F&O stocks, which have no fixed circuits (dynamic bands) | Documented |
| MT-7 | P2 | Pattern detectors (VCP, cup & handle, flag, double bottom, flat base) and the A+/A/B tiers are heuristics with no forward-return validation | Documented: validate with the walk-forward harness approach before trading on tiers |
| OP-1 | P2 | **Lot size per stock, not per contract.** During NSE lot transitions the near and next-month contracts of one stock use different lots (Oct 2026 revision: Dec-2026 old lot, Jan-2027 new lot), but the underlying key held whichever CSV row was parsed last | **Fixed** `b38f778`: exact contract row first |
| OP-2 | P2 | **Fallback lot table stale.** 16 entries disagreed with NSE's Oct 2026 circular (HDFCBANK 400→650, TCS 175→225, NTPC 2250→1500, VEDL 1500→1150, BHEL 2100→2625, the 7 downward revisions, SENSEX 10→20). The journal friction estimate always uses this table | **Fixed** for the 43 stocks in that circular + SENSEX (Dec-2026 contract values). Other entries not re-verified (cycle id `NSE_OCT2026_PARTIAL`). Upward revisions go stale again with Jan 2027 expiries |
| OP-3 | P2 | **No hard liquidity gate.** A strike with a 15–20% bid-ask spread could still be suggested (it only lost spread points). On an overnight hold the round-trip spread can exceed the expected move | **Fixed**: candidates wider than 10% of ask are dropped (`OPTION_MAX_SPREAD_PCT`); `ILLIQUID_STRIKE` if none remain; `spreadPct` and `NO_TWO_SIDED_QUOTE` reported |
| OP-4 | P3 | DTE for BSE monthly contracts (SENSEX, BANKEX) used NSE's last-Tuesday rule; BSE monthly expiry is the last Thursday (two-day understatement → wrong theta buffer) | **Fixed** |
| OP-5 | P2 | Symbol-master CSV (multi-MB) read with a 5s timer cleared at headers, leaving the body read unbounded (same class as D-1) | **Fixed** (15s deadline over headers + body) |
| OP-6 | P1 (risk policy) | BTST may select a contract **expiring the next session** (DTE 1 overnight). Only a 10% SL tightening applies; extrinsic value and gamma risk are concentrated in exactly this hold | **Recommendation**: roll to the next expiry when DTE ≤ 2 for overnight holds (owner decision; quantify first with journal data grouped by DTE at entry) |
| OP-7 | P2 | SL/target use fixed deltas by ITM depth (0.52/0.65/0.80) regardless of strike spacing, IV or DTE. Depth-1 on a stock with wide strike intervals can have a delta near 0.8 | Recommendation: derive delta from implied volatility (Black-Scholes on the chain LTP) |
| OP-8 | P3 | Expiry filter uses `symbol.includes(token)`; a weekly numeric token could in theory match inside a strike | Low risk; recommend an exact `prefix + token` match |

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

## 5. Deploy notes

- No migration. Reports refresh at the next precompute (or an authorised `?refresh=true`).
- Expect breakout and breadth counts to change for stocks with a recent split or bonus; that is the fix.
- `OPTION_MAX_SPREAD_PCT` (default 10) controls the spread cap.
