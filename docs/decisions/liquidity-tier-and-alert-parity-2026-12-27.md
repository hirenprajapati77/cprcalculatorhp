# Liquidity tier by traded value, and one pick rule set for alert and journal — 2026-12-27

- **Owner:** Hiren. Decision delegated on 2026-12-27 ("For liquid n other do whatever best solution").
- **Scope:** the BTST/STBT stock quality bucket and pick selection. No change to CPR maths, scores, score
  thresholds, entries, stops, targets or order execution.
- **Evaluation memo:** recorded as Amendment 3 to `signal-evaluation-preregistration-2026-12-26.md`. It lands
  before the first eligible Track B session, so no forward evidence is lost.

## 1. Liquidity tier

**Problem.** In `SignalQualityService`, Tier 1 (the only liquidity level that stays TRADEABLE) required **both**
500,000 shares/day **and** Rs15 cr/day. The share count penalises high-priced stocks. On NSE daily data to
2026-12-04, **31 of 211** F&O stocks failed Tier 1, including:

| Stock | Avg shares/day | Avg value/day |
|---|---|---|
| POWERINDIA | 188,604 | Rs608 cr |
| APOLLOHOSP | 488,616 | Rs453 cr |
| BAJAJ-AUTO | 398,580 | Rs400 cr |
| DIXON | 298,707 | Rs382 cr |
| POLYCAB | 461,308 | Rs339 cr |
| ULTRACEMCO | 254,925 | Rs303 cr |
| ABB | 345,900 | Rs258 cr |

Any READY pick in these was held to WATCHLIST, although they trade far more value than many Tier 1 names.

**Decision.** Tiers by traded **value**, keeping the 100,000-share floor that the entry eligibility gate
already applies:
- **Tier 1 (100):** at least Rs15 cr/day;
- **Tier 2 (70):** at least Rs5 cr/day;
- **Tier 3 (40):** below that;
- **0:** under 100,000 shares/day.

On the same data, Tier 1 grows from 180 to **207 of 211**. The 4 still outside Tier 1 (BOSCHLTD, PAGEIND,
BAJAJHLDNG, SHREECEM) trade under 100,000 shares/day, so the entry eligibility gate blocks them anyway.

**Correction and reproduction (2027-01-01).** The counts above were computed in a session without a committed
script. `scripts/analysis/liquidity-tier-moves.ts` now reproduces them:

```
npx tsx scripts/analysis/liquidity-tier-moves.ts <eod2-folder> 2026-12-04
```

- The original figures averaged the 20 sessions **up to and including** 2026-12-04. The app scores at 15:10 with
  the 20 completed sessions **before** the scoring day (`computeAvgDailyVolume`). The script uses the app's
  formula.
- With the app's formula: **30 of 211** failed old Tier 1 (not 31), and Tier 1 grows from **181** to **207 of 211**.
  The 207, and the four stocks under 100,000 shares/day, are unchanged.
- The one stock that differs is **APOLLOHOSP**: 543,832 shares/day with the app's average, so it was already
  Tier 1 under the old rule. The example table's averages (APOLLOHOSP 488,616, etc.) are from the
  including-the-day average; the script prints the app's figures.
- The decision does not depend on the one-stock difference and is unchanged.

## 2. One pick rule set for the 15:10 alert and the 15:25 journal

**Problem.** The 15:10 Telegram alert took up to **5** picks per direction, and in a BEAR regime accepted shorts
from score **75**. The 15:25 journal, which is what the evaluation measures, takes the top **2** from score
**85**. So three alerted picks a day could never be measured.

**Decision.** Both jobs use `OVERNIGHT_PICK_RULES` (`src/services/overnight/overnight-ui-adapter.ts`): score
at least 85 and the top 2 per direction, in every regime. Both then apply the same extension and conflict gates.

**Note.** STBT is watchlist-only (`STBT_TRADEABLE` unset), so the old BEAR-75 short rule could not fire anyway.

## Remaining difference (accepted)

The alert scores at 15:10, while the journal re-scores at 15:25, when the last-15-minutes rule can add up to
20 points. A pick can therefore change between the two runs. Pick selection always uses each stock's latest
scan.
