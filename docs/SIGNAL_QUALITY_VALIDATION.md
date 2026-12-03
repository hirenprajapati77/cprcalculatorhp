# Signal Quality Validation — Advanced Overnight Engine (0–130)

Audit date: 2026-12-03 · Branch: `feature/cpr-pro-deep-audit-hardening` · Base commit: `e53dab1`

> **Bottom line.** On 2016–2026 NSE daily data, the BTST (long) daily components show a statistically
> significant out-of-sample edge **over the market's own overnight drift**, if the position is exited at
> the next open. The STBT (short) side is **negative net of costs in every split, in 8 of 9 walk-forward
> years and in every regime**. The heaviest-weighted rule (narrow tomorrow CPR, 30 pts) has **no positive
> marginal value**, and two rules are near-duplicates (phi 0.83). None of this promises profitability
> (see §6). **No live scoring was changed**: per AGENTS.md pitfall #1, scoring changes need owner
> approval first.

## 1. What was tested and how

Harness: `scripts/validation/btst-daily-walkforward.ts` (re-runnable; full output committed as
`docs/validation/btst-daily-walkforward-results.json`). It imports the production `calculateCPR`,
`classifyCprWidth`, `calculateATR` and `calculateIndexBtstFriction`, so it tests the maths that ships.

| Item | Setting |
|---|---|
| Data | eod2_data (github.com/BennyThadikaran/eod2_data): NSE daily OHLCV, split-adjusted prices; NIFTY 50 for regime |
| Universe | 211 symbols = current `STOCK_UNIVERSE` F&O list (ICICIPRULI absent from the source) |
| Period / sample | 2016-01-01 → 2026-11-12 · 991,950 symbol-day-direction observations |
| Splits | Train 2016–2020 · Validation 2021–2022 · Test 2023-01-03 → 2026-11-12, with a 1-day embargo at each boundary (labels span 1 day, so no further purging is needed) |
| Walk-forward | Yearly; score threshold re-selected on all prior years only |
| Fitted parameters | Only the score threshold (from {50, 65, 80, 95}, min. 200 trades), chosen on train/prior data. Rule definitions are production's, not fitted |
| Labels | Close(t) → Open(t+1) (BTST exit at next open) and Close(t) → Close(t+1) |
| Costs | Statutory futures round trip via the production friction calculator (STATUTORY_FUTURES, ₹5 L notional) = **6.58 bps**, plus 0/5/10/20 bps round-trip slippage (headline: 5 bps) |
| Look-ahead guard | Unit test: features for day t are unchanged when every bar after t is mutated |

Rules evaluated (mirroring `BtstRankingService` / `StbtRankingService`):

| Rule | Pts | BTST (long) | STBT (short) | Evaluable on daily data? |
|---|---|---|---|---|
| R1 VDU | 25 | volume ≥ 2.0× prior-20-day average | same | yes |
| R2 CPR narrow | 30 | tomorrow CPR NARROW (ATR-14 aware) | same | yes |
| R3 Value | 20 | tomorrow BC & TC above today's | both below today's | yes |
| R4 Price confirm | 20 | close > today TC **and > VWAP** | close < BC **and < VWAP** | CPR leg only (VWAP needs intraday) |
| R5 EOD liquidity | 20 | close ≥ last-15m high | close ≤ last-15m low | **no** |
| R6 Close strength | 15 | (C−L)/(H−L) > 0.70 | < 0.30 | yes |

The daily-computable maximum is therefore 110, not 130. Thresholds 80/95 here roughly match production
READY/STRONG (85/100) **only if** R5 also passes, so treat them as optimistic proxies.

## 2. Results by split (net of 6.58 bps statutory + 5 bps slippage)

| Dir | Exit | Split | Threshold | Trades | Win | Avg win | Avg loss | Expectancy | PF | Max DD* | Max consec. losses | Sharpe** | Sortino** | Gross mean | Unconditional gross mean |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| LONG | next open | train | ≥95 | 3442 | 60.2% | +0.860% | -0.785% | +0.205% | 1.66 | 17.5% | 11 | 2.76 | 4.64 | +0.321% | +0.187% |
| LONG | next open | validation | ≥95 | 1499 | 65.9% | +0.796% | -0.634% | +0.308% | 2.43 | 7.3% | 8 | 5.05 | 7.94 | +0.424% | +0.226% |
| LONG | next open | test | ≥95 | 2571 | 58.9% | +0.749% | -0.571% | +0.207% | 1.88 | 9.9% | 20 | 3.90 | 6.66 | +0.322% | +0.161% |
| LONG | next close | train | ≥80 | 17049 | 47.8% | +2.028% | -1.659% | +0.103% | 1.12 | 72.8% | 29 | 0.40 | 0.56 | +0.219% | +0.069% |
| LONG | next close | validation | ≥80 | 8243 | 48.9% | +2.025% | -1.569% | +0.187% | 1.23 | 28.7% | 23 | 0.69 | 0.92 | +0.303% | +0.106% |
| LONG | next close | test | ≥80 | 16849 | 47.0% | +1.736% | -1.481% | +0.031% | 1.04 | 88.1% | 55 | -0.17 | -0.22 | +0.147% | +0.086% |
| SHORT | next open | train | ≥95 | 1966 | 29.8% | +1.361% | -0.801% | -0.158% | 0.72 | 221.0% | 21 | -3.41 | -4.89 | -0.042% | -0.187% |
| SHORT | next open | validation | ≥95 | 528 | 27.1% | +1.221% | -0.866% | -0.301% | 0.52 | 101.8% | 14 | -5.25 | -6.14 | -0.185% | -0.226% |
| SHORT | next open | test | ≥95 | 1550 | 27.1% | +0.916% | -0.752% | -0.300% | 0.45 | 170.2% | 27 | -3.99 | -5.54 | -0.184% | -0.161% |
| SHORT | next close | train | ≥80 | 18110 | 47.0% | +1.655% | -1.734% | -0.141% | 0.85 | 172.3% | 44 | -1.52 | -2.17 | -0.025% | -0.069% |
| SHORT | next close | validation | ≥80 | 7333 | 49.7% | +1.644% | -1.695% | -0.035% | 0.96 | 72.9% | 34 | -1.78 | -2.41 | +0.080% | -0.106% |
| SHORT | next close | test | ≥80 | 15021 | 46.6% | +1.482% | -1.563% | -0.146% | 0.83 | 196.0% | 50 | -2.51 | -3.19 | -0.030% | -0.086% |

\* Max DD is on the cumulative sum of the equal-weighted daily signal-portfolio return (fraction of capital per day), not a compounding account.
\*\* Annualised over days with ≥1 signal (√252). Inflated by survivorship and the overnight drift (§6); use only for comparison.

**Read every row against the last column.** The unconditional close→next-open return of *every*
stock-day in this universe is already +0.16% to +0.23%: Indian equities drift up overnight and fall
intraday (NIFTY itself, 2016–2026: +0.111% overnight vs −0.062% intraday). On the test split the BTST
signal earns gross +0.322% against a +0.161% baseline, i.e. **≈ +0.16% per trade above holding everything
overnight**. Most of the headline expectancy is market drift, and part of that drift is survivorship (§6).

## 3. Walk-forward by year (next-open exit, net of costs + 5 bps)

| Dir | Year | Threshold (from prior years) | Trades | Win | Expectancy | PF | Max DD | Max consec. losses |
|---|---|---|---|---|---|---|---|---|
| LONG | 2018 | ≥95 | 647 | 52% | +0.004% | 1.01 | 17.5% | 11 |
| LONG | 2019 | ≥95 | 653 | 59% | +0.118% | 1.38 | 10.2% | 7 |
| LONG | 2020 | ≥95 | 855 | 69% | +0.517% | 2.47 | 10.2% | 9 |
| LONG | 2021 | ≥95 | 824 | 71% | +0.426% | 3.32 | 5.4% | 8 |
| LONG | 2022 | ≥95 | 677 | 59% | +0.166% | 1.65 | 7.3% | 8 |
| LONG | 2023 | ≥95 | 713 | 63% | +0.245% | 2.37 | 3.6% | 9 |
| LONG | 2024 | ≥95 | 725 | 65% | +0.395% | 2.84 | 5.5% | 11 |
| LONG | 2025 | ≥95 | 635 | 56% | +0.131% | 1.58 | 9.9% | 13 |
| LONG | 2026 | ≥95 | 500 | 48% | -0.025% | 0.93 | 8.5% | 20 |
| SHORT | 2018 | ≥65 | 11012 | 28% | -0.231% | 0.48 | 57.0% | 72 |
| SHORT | 2019 | ≥95 | 421 | 33% | -0.251% | 0.48 | 58.2% | 17 |
| SHORT | 2020 | ≥95 | 356 | 32% | +0.332% | 1.45 | 52.9% | 21 |
| SHORT | 2021 | ≥95 | 193 | 25% | -0.427% | 0.39 | 53.7% | 14 |
| SHORT | 2022 | ≥95 | 335 | 28% | -0.228% | 0.61 | 50.3% | 14 |
| SHORT | 2023 | ≥95 | 339 | 23% | -0.305% | 0.35 | 48.8% | 27 |
| SHORT | 2024 | ≥95 | 375 | 23% | -0.464% | 0.35 | 60.1% | 22 |
| SHORT | 2025 | ≥95 | 441 | 27% | -0.236% | 0.56 | 38.3% | 24 |
| SHORT | 2026 | ≥95 | 396 | 34% | -0.211% | 0.55 | 39.7% | 17 |

BTST was positive out of sample in 8 of 9 years. **2026 year-to-date is negative** (PF 0.93, 20
consecutive losses), the first losing year in the walk-forward. STBT lost in 8 of 9 years.

## 4. Component diagnostics (test split, gross)

### 4.1 Marginal value of each rule (Welch t of on − off)

| Dir | Rule | Fires | Next-open on | Next-open off | on − off | t | Next-close on | Next-close off |
|---|---|---|---|---|---|---|---|---|
| LONG | vdu | 8.0% | +0.278% | +0.151% | +0.128% | 10.9 | +0.138% | +0.081% |
| LONG | cprNarrow | 53.0% | +0.156% | +0.167% | -0.011% | -2.3 | +0.075% | +0.098% |
| LONG | value | 46.7% | +0.207% | +0.121% | +0.087% | 19.0 | +0.112% | +0.063% |
| LONG | closeVsCpr | 44.9% | +0.209% | +0.122% | +0.087% | 19.2 | +0.117% | +0.060% |
| LONG | closeStrength | 28.8% | +0.220% | +0.137% | +0.083% | 16.4 | +0.149% | +0.060% |
| SHORT | vdu | 8.0% | -0.278% | -0.151% | -0.128% | -10.9 | -0.138% | -0.081% |
| SHORT | cprNarrow | 53.0% | -0.156% | -0.167% | +0.011% | 2.3 | -0.075% | -0.098% |
| SHORT | value | 44.6% | -0.114% | -0.199% | +0.085% | 18.4 | -0.061% | -0.106% |
| SHORT | closeVsCpr | 44.7% | -0.113% | -0.200% | +0.087% | 18.7 | -0.056% | -0.109% |
| SHORT | closeStrength | 33.6% | -0.113% | -0.185% | +0.072% | 14.2 | -0.036% | -0.111% |

- **R2 CPR narrow (30 pts, the largest weight) has no positive marginal value** (LONG −0.011%, t −2.3),
  and its next-close effect is also negative.
- **R1 VDU is not direction-aware.** High-volume days drift up overnight whichever way they closed, so VDU
  helps BTST (+0.128%, t 10.9) and **hurts STBT** (−0.128%, t −10.9) while giving STBT 25 points.
- R3, R4 (CPR leg) and R6 each add roughly +0.08–0.09% in both directions. For STBT they shrink losses but
  cannot overcome the drift.

### 4.2 Double counting (phi correlation between binary rules)

| Dir | Pair | phi |
|---|---|---|
| LONG | cprNarrow ~ vdu | -0.14 |
| LONG | cprNarrow ~ value | +0.01 |
| LONG | value ~ vdu | +0.09 |
| LONG | closeVsCpr ~ vdu | +0.10 |
| LONG | closeVsCpr ~ cprNarrow | -0.01 |
| LONG | closeVsCpr ~ value | +0.83 |
| LONG | closeStrength ~ vdu | +0.06 |
| LONG | closeStrength ~ cprNarrow | -0.35 |
| LONG | closeStrength ~ value | +0.34 |
| LONG | closeStrength ~ closeVsCpr | +0.49 |
| SHORT | cprNarrow ~ vdu | -0.14 |
| SHORT | cprNarrow ~ value | -0.04 |
| SHORT | value ~ vdu | -0.07 |
| SHORT | closeVsCpr ~ vdu | -0.06 |
| SHORT | closeVsCpr ~ cprNarrow | -0.06 |
| SHORT | closeVsCpr ~ value | +0.83 |
| SHORT | closeStrength ~ vdu | -0.04 |
| SHORT | closeStrength ~ cprNarrow | -0.34 |
| SHORT | closeStrength ~ value | +0.35 |
| SHORT | closeStrength ~ closeVsCpr | +0.51 |

- **R3 Value ~ R4 close-vs-CPR: phi = 0.83.** These 40 points mostly encode one fact: today's close sits
  above (or below) today's CPR, which pulls tomorrow's CPR the same way.
- **R2 narrow CPR ~ R6 close strength: phi = −0.35.** This is structural, not noise. Tomorrow's CPR
  width is |2C−H−L| / 3P, so both rules can hold only when the day's range is below 0.45·ATR% / (2s−1),
  where s is the close position in the range. That means a range under 1.125×ATR% at s = 0.7, and under
  0.56×ATR% at s = 0.9. Proved in `src/tests/unit/audit-math-fixtures.test.ts`.

### 4.3 Does a higher score mean better forward returns? (test split, gross)

| Dir | Score bucket | n | Next-open mean | t | Next-close mean | t |
|---|---|---|---|---|---|---|
| LONG | 0-29 | 49663 | +0.106% | 19.9 | +0.067% | 6.7 |
| LONG | 30-49 | 59439 | +0.137% | 36.9 | +0.050% | 6.1 |
| LONG | 50-64 | 35027 | +0.210% | 40.2 | +0.138% | 12.2 |
| LONG | 65-79 | 35405 | +0.190% | 40.6 | +0.090% | 8.2 |
| LONG | 80-94 | 14278 | +0.232% | 25.5 | +0.160% | 8.1 |
| LONG | 95-110 | 2571 | +0.322% | 14.4 | +0.076% | 1.3 |
| SHORT | 0-29 | 46751 | -0.226% | -46.2 | -0.126% | -12.0 |
| SHORT | 30-49 | 63604 | -0.180% | -52.6 | -0.111% | -13.9 |
| SHORT | 50-64 | 40115 | -0.093% | -16.1 | -0.040% | -3.6 |
| SHORT | 65-79 | 30892 | -0.124% | -22.9 | -0.060% | -5.2 |
| SHORT | 80-94 | 13471 | -0.130% | -13.9 | -0.012% | -0.7 |
| SHORT | 95-110 | 1550 | -0.184% | -5.7 | -0.182% | -2.8 |

BTST next-open returns rise broadly with score (0.106% → 0.322%), though 65–79 is no better than 50–64.
By the next close the ordering breaks down (95–110: +0.076%, t 1.3). STBT buckets are negative throughout.

### 4.4 Regime segmentation (test split, selected threshold, net)

NIFTY trend = close vs its 50-DMA; volatility = NIFTY ATR% vs its trailing 250-day median (both use data ≤ t).

| Dir | NIFTY trend | Vol | Trades | Win | Expectancy | PF |
|---|---|---|---|---|---|---|
| LONG | UP | HIGH | 666 | 63% | +0.396% | 2.89 |
| LONG | UP | LOW | 998 | 63% | +0.230% | 2.36 |
| LONG | DOWN | HIGH | 591 | 50% | +0.031% | 1.09 |
| LONG | DOWN | LOW | 316 | 55% | +0.062% | 1.22 |
| SHORT | UP | HIGH | 330 | 24% | -0.413% | 0.36 |
| SHORT | UP | LOW | 472 | 24% | -0.337% | 0.32 |
| SHORT | DOWN | HIGH | 506 | 30% | -0.281% | 0.55 |
| SHORT | DOWN | LOW | 242 | 33% | -0.114% | 0.67 |

The BTST edge sits mostly in NIFTY up-trends; in down-trends it is close to break-even after costs.
STBT is negative even in down-trends.

### 4.5 Slippage sensitivity (BTST, next open, test split)

| Round-trip slippage | Expectancy | PF | Sharpe |
|---|---|---|---|
| 0 bps | +0.257% | 2.20 | 4.86 |
| 5 bps | +0.207% | 1.88 | 3.90 |
| 10 bps | +0.157% | 1.61 | 2.93 |
| 20 bps | +0.057% | 1.19 | 0.99 |

The edge survives 10 bps of round-trip slippage and is mostly gone at 20 bps.

## 5. Recommendations (owner decisions; live scoring unchanged)

Each item needs owner approval (AGENTS.md pitfall #1) **and** confirmation on intraday data (15:25
decision time, VWAP and R5), ideally using the production `OvernightSignal` / `TradeJournal` history.

1. **STBT: allow WATCHLIST only (no TRADEABLE)** until an intraday-aware validation shows positive net
   expectancy. Evidence: negative in train, validation and test, in 8 of 9 walk-forward years and in all 4 regimes.
2. **Make VDU direction-aware for STBT**, or drop it from the STBT score; it is currently a measurable negative for shorts.
3. **Re-weight or remove R2 (narrow tomorrow CPR, 30 pts):** no positive marginal value, and a structural conflict with R6.
4. **Merge R3 with R4's CPR leg** (phi 0.83) into one 20-point rule, or keep R4 for its VWAP leg only.
5. **Exit at the next open.** Next-close exits gave back most of the edge (test PF 1.04, Sharpe −0.17).
6. **Consider a NIFTY-trend gate for BTST** (no TRADEABLE when NIFTY < 50-DMA). This gate was found after
   looking at the data, so confirm it on intraday data before adopting it.
7. **Watch the 2026 drawdown** (PF 0.93 YTD). If it persists, treat the edge as decaying.

## 6. Limitations (read before acting)

- **Survivorship bias.** The universe is *today's* F&O list: delisted or demoted names are missing, and later
  entrants are included for years before they were F&O. The pooled stock overnight drift (+0.185%) exceeds
  NIFTY's (+0.111%), consistent with this bias. Absolute expectancy is overstated; *relative* results
  (component on/off, STBT vs baseline) are less affected.
- **Decision-time optimism.** Production decides at ~15:25 IST on partial volume; this harness uses the 15:30 close and full-day volume.
- **Unadjusted volume.** Prices are split-adjusted but volume appears not to be, so R1 can misfire for ~20 sessions after a split or bonus.
- **Spot proxy.** Returns are cash-equity close→open. Trading via stock futures adds basis/roll effects;
  via options, premium, IV and theta. **Index CE/PE buying and option-premium P&L were not validated** (no option-premium history).
- **Not validated:** the VWAP leg of R4, R5 (last 15 minutes), Camarilla bias tags, VPA confirmation, CLV, ORB,
  intraday breakout alerts, and index BTST/STBT. All need intraday or option-chain history.
- **No portfolio limits.** Every qualifying stock is taken at equal weight. Real capital, lot sizes and correlated exposure change drawdowns.
- These are paper results, not executable returns. **Do not size real capital from these tables.**

## 7. Reproduce

```bash
# Put one eod2-format CSV per symbol plus "nifty 50.csv" in a folder (see the harness header), then:
npx tsx scripts/validation/btst-daily-walkforward.ts /path/to/eod2_daily out.json
```
