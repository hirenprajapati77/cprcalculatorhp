# Trading Logic Audit

Audit date: 2026-12-03 · Base commit `e53dab1` · Branch `feature/cpr-pro-deep-audit-hardening`

Scope: every formula on the signal path (Market data → History → Indicators → CPR → Regime → VPA →
Quality gates → Score → Entry/SL/Target → Tradeability → Alerts → Journal). Expected values for the
core formulas were **computed by hand**, independently of the code, in
`src/tests/unit/audit-math-fixtures.test.ts` (all passing).

## 1. Formula verification

| Formula | Location | Implementation | Verdict |
|---|---|---|---|
| Pivot P = (H+L+C)/3 | `lib/cpr-engine.ts` | ✓ | Correct |
| BC = (H+L)/2, TC = 2P − BC, swap if TC < BC | `lib/cpr-engine.ts` | ✓ | Correct (normalisation tested) |
| Width % = (TC−BC)/P × 100 | `lib/cpr-engine.ts` | ✓ via `safeRatio` | Correct; equals \|2C−H−L\|/3P (closed form verified) |
| Width class: NARROW < 0.15·ATR%, NORMAL < 0.40·ATR% (fallback 0.3/0.8 %) | `classifyCprWidth` | ✓ | Correct as specified. Thresholds are labelled PROVISIONAL in code; see §4 |
| R1 = 2P−L, S1 = 2P−H, R2/S2 = P ± (H−L), R3 = H + 2(P−L), S3 = L − 2(H−P), R4/S4 = R3/S3 ± (R2−R1) | `lib/cpr-engine.ts` | ✓ | Correct (standard floor pivots; R4/S4 is the common extension) |
| Virgin CPR | `isCprVirgin` | ✓ | Correct |
| Camarilla R3/S3 = C ± 1.1(H−L)/4 | `signal.service.ts` | ✓ | Correct. Only R3/S3 are used (HP_CAM bias tags) |
| ATR = SMA of true range over last `period` TRs | `lib/atr.ts` | ✓ | Correct as documented (SMA, not Wilder). See finding T-3 |
| RSI (Wilder) | `lib/rsi.ts` | ✓ | Correct, including the seed. See finding T-4 |
| EMA (SMA seed, k = 2/(n+1)) | `lib/ema.ts` | ✓ | Correct |
| Close strength (C−L)/(H−L) | ranking services | ✓ | Correct; range = 0 handled |
| Journal P&L (long exit−entry, short entry−exit) | `lib/pnl.ts` | ✓ | Correct |
| STT futures 0.05% sell / options 0.15% sell premium | `config/friction-constants.ts` | ✓ | Correct for the Budget 2026 schedule effective 1 Apr 2026 |
| NSE transaction charges | `config/friction-constants.ts` | ✗ → fixed | Was the Oct 2024 schedule; NSE revised the charges from 1 Mar 2026 (futures 0.00183%, cash 0.00307%, options 0.03553%) |
| Lot-size fallback (≈ ₹15 L / strike) | `lib/pnl.ts` | heuristic | Documented as an estimate; prefer real lot sizes (owner memo exists) |

No incorrect CPR, pivot, Camarilla, ATR, RSI, EMA or P&L formula was found.

## 2. Findings

| ID | Sev | Finding | Status |
|---|---|---|---|
| T-1 | **P1** | Index-BTST backtests deduct 0.2 bps per leg (exchange fee only) by default, omitting STT (0.05% on the sell leg), stamp duty, brokerage and GST: about 15× below all-in cost. Index-BTST net P&L in the analytics UI is a **paper figure**. The owner's own regression test documents the gap. | **Mitigated**: `BACKTEST_INDEX_BTST_FRICTION_TIER=STATUTORY_FUTURES` (and `BACKTEST_STOCK_BTST_FRICTION_TIER`) selects executable costs, and the tier used is written into each trade's context. Default unchanged so regression-locked baselines stay comparable. **Recommend flipping the default after owner sign-off.** |
| T-2 | P2 | Stale NSE exchange transaction charges (see table). | **Fixed** (`bb5bcf3`), fixtures recomputed by hand |
| T-3 | P2 | `calculateATR` silently returns 2% of close when history has fewer than 2 candles. Downstream CPR classification, hot-zone and build/unwind thresholds then run on a synthetic volatility with no flag. | Documented. Recommend returning `{ atr, synthetic: true }` and having the quality gate refuse TRADEABLE when synthetic |
| T-4 | P3 | `calculateRSI` returns 50 with < 15 candles, and `SignalService` then always pushes `RSI_NEUTRAL`, a fabricated tag on short history. | Documented. Recommend omitting the RSI tag when history is insufficient |
| T-5 | P2 | `SignalService.getSignals` with one history candle sets yesterday = today's candle, so "today's CPR" and "tomorrow's CPR" come from the same bar and the value relationship is meaningless. When history is empty, today's live quote is used as yesterday. Upstream scanners normally supply 60+ days, so the impact is limited to new listings and provider failures. | Documented. Recommend a `minHistory` guard that marks the result incomplete |
| T-6 | P2 | Scoring structure (see §3): R2 narrow CPR (30 pts) shows no out-of-sample marginal value and conflicts with R6; R3 and R4 overlap (phi 0.83); VDU rewards STBT although it predicts *up* moves. | Evidence in `SIGNAL_QUALITY_VALIDATION.md`. **Not changed**: needs owner approval |
| T-7 | P1 (strategy) | STBT is negative net of costs out of sample in every split and regime (daily-component test). | Recommendation only: STBT WATCHLIST-only pending intraday validation |
| T-8 | P3 | `moneyZone` VAH/VAL/POC is a range proxy (pivot ± 0.25 × range), not a volume profile. Correctly documented in code; make sure the UI does not label it as true VAH/VAL. | Documented |
| T-9 | P3 | `HP_HP_RTP` uses today's SMA200 for yesterday's cross test. Commented as intentional; negligible effect. | Accepted |

Checks with no defect found: candle indexing in `SignalService` (IST date handling, weekend/holiday
branch, distinct older candles required for ascending/descending CPR), use of completed history for
ATR/RSI/EMA (no intraday look-ahead), `previousClose` used for price-change % during market hours,
`safeRatio` guards against NaN/∞, direction-aware journal P&L.

## 3. Advanced Overnight Engine (0–130): per-component audit

Source: `src/services/overnight/btst-ranking.service.ts`, `stbt-ranking.service.ts`. Thresholds:
STRONG ≥ 100, READY ≥ 85, WATCH ≥ 70 (`ADVANCED_SCORE`).

| Rule | Formula (BTST; STBT mirrored) | Inputs | Weight / max | Missing-data behaviour | Out-of-sample marginal value (test 2023–26, next open) |
|---|---|---|---|---|---|
| R1 VDU | session volume ≥ 2.0 × avgVolume | volume, intraday volume, avgVolume | 25 | avgVolume ≤ 0 → 0 pts | LONG **+0.128%** (t 10.9) · SHORT **−0.128%** (t −10.9): harmful for STBT |
| R2 CPR narrow | tomorrow CPR NARROW | today's H/L/C, ATR% | 30 | — | LONG **−0.011%** (t −2.3): no value |
| R3 Higher/Lower value | tomorrow BC,TC vs today BC,TC | two CPRs | 20 | — | +0.087% / +0.085% |
| R4 Price confirm | close > TC **and** close > VWAP | close, CPR, VWAP | 20 | VWAP null → whole score null (INVALID) | CPR leg: +0.087% / +0.087% (VWAP leg untested) |
| R5 EOD liquidity | close ≥ high of 15:15–15:30 | last-15m high | 20 | null before 15:15 → 0 pts (not invalid) | untested (needs intraday) |
| R6 Close strength | (C−L)/(H−L) > 0.70 | H/L/C | 15 | range 0 → 0 pts | +0.083% / +0.072% |
| R7 Trend confluence | EMA9/21 + RSI band | history | shadow only (not in total) | — | not tested |

Score-level gates: missing VWAP, missing/zero intraday volume, or no confirmation candles →
score `null` → `IGNORE`. This is correct fail-closed behaviour. R5 is the one exception: before 15:15 it
scores 0 instead of failing, which is documented and intentional (H-1 fix).

Higher score → higher forward return? For BTST at the next open, broadly yes (bucket means rise from
0.106% to 0.322%, non-monotone at 65–79). At the next close, no. For STBT, no. Full tables are in `SIGNAL_QUALITY_VALIDATION.md`.

## 4. Look-ahead / survivorship review of the app's own backtester

- `backtest.service.ts` BTST legs enter at today's evaluation and exit on `ohlc.slice(i+1, i+2)`: no look-ahead found.
- The app's backtester uses the **current** universe for history, so it carries the same survivorship
  bias described in the validation report.
- CPR width thresholds (0.15 / 0.40 × ATR%) are marked "PROVISIONAL, pending backtest confirmation".
  The validation found the NARROW flag carries no next-session value, so these thresholds were not tuned.

## 5. Tradeability classification

`SignalQualityService` (`overnight/signal-quality.service.ts`) already classifies each overnight signal as
**TRADEABLE / WATCHLIST / LOW_QUALITY**:

| Bucket | Rule (any) |
|---|---|
| LOW_QUALITY | history < 15 bars · liquidity score < 50 · event risk ≥ 80 · \|long−short\| < 15 |
| WATCHLIST | regime mismatch (LONG in BEAR / SHORT in BULL) · liquidity tier 2 · event calendar unavailable |
| TRADEABLE | otherwise |

The regime rule agrees with the validation result (BTST ≈ break-even in NIFTY down-trends).

**Added on this branch:** `reasons: string[]` on every result, e.g. `INSUFFICIENT_HISTORY(10<15)`,
`EVENT_RISK(85:Earnings Announcement)`, `REGIME_MISMATCH(LONG vs BEAR)`. Classification is unchanged and
the field is additive. It is **not** yet written to `OvernightSignal.rejectionReason`, because the scanner
UI counts any row with a `rejectionReason` as rejected, and WATCHLIST rows would change that count (owner decision).

**Still missing from the gate (fail-closed inputs):** quote staleness, synthetic ATR (T-3), provider mixing
(`dataProvenance`), and option-chain liquidity for the suggested contract. Execution assumptions and
data-quality status are also not yet carried on the signal record. These change alert behaviour, so they
are listed as the top remaining item in DEEP_AUDIT_REPORT §8.
