# Decision Memo: Sector Resolution & Overnight Risk Impact

- **Date:** 2026-12-26
- **Status:** Implemented in #439, owner approval: not recorded.
- **Related PR:** #439 (`c391e6d1`)

## Summary
PR #439 added `resolveSector` in `src/services/market.service.ts`, mapping the 63 F&O stocks previously labeled `"Other"` to canonical NSE sector names (`NSE_SECTOR_MAP` + `canonicalizeSector`). Zero F&O stocks remain on `"Other"`.

## F&O Sector → `sectorRisk` Buckets (`212` stocks)

| Canonical Sector | Lower-case Key | `sectorRisk` | F&O Count |
| --- | --- | ---: | ---: |
| `Energy` | `energy` | `1.3` | 15 |
| `IT` | `it` | `1.3` | 14 |
| `Metals` | `metals` | `1.3` | 10 |
| `Financial Services` | `financial services` | `1.2` | 50 |
| `Consumer Goods` | `consumer goods` | `0.8` | 26 |
| `Healthcare` | `healthcare` | `0.8` | 16 |
| `Automotive` | `automotive` | `1.0` (unmatched) | 16 |
| `Capital Goods` | `capital goods` | `1.0` (unmatched) | 17 |
| `Construction` | `construction` | `1.0` (unmatched) | 21 |
| `Materials` | `materials` | `1.0` (unmatched) | 6 |
| `Power` | `power` | `1.0` (unmatched) | 6 |
| `Services` | `services` | `1.0` (unmatched) | 12 |
| `Telecom` | `telecom` | `1.0` (unmatched) | 3 |

## Downstream Usage of `sectorRisk`
- Computed in `src/services/overnight/overnight-risk.service.ts:91-103`.
- Feeds `riskFactor` on line 242:
  ```ts
  const riskFactor = (gapRisk * 0.4) + (volatility * 0.4) + (sectorRisk * 0.2) + (shortSqueezeProb * 0.01) + correlationRisk;
  ```
- Thresholds: `< 1.0` → `'LOW'`, `1.0–2.5` → `'MEDIUM'`, `> 2.5` → `'HIGH'`.
- Worked example: moving `sectorRisk` from `1.0` to `1.3` changes `riskFactor` by `(1.3 - 1.0) * 0.2 = +0.06` (only flips `riskLevel` if already within `0.06` of `1.0` or `2.5`).
- Neither `sectorRisk` nor `riskLevel` is used in overnight scoring, quality gates, alerts, or the journal, so final overnight score and classification (`READY` / `WATCH` / `STRONG` / `TRADEABLE`) are unaffected. The risk object (including `sectorRisk` and `riskLevel`) **is** returned by `/api/btst/[symbol]` and `/api/overnight/[symbol]` for single-symbol display, where `IT`, `Energy`, and `Metals` stocks shift `riskFactor` by `+0.06`.

## Production Impact
- **No sessions yet:** #439 was deployed on Saturday `2026-12-26`; the first post-deploy session is Monday `2026-12-28`.
