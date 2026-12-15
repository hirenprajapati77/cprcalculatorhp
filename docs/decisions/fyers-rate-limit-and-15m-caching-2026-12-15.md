# Decision Memo (Proposed): Fyers Rate-Limit, 15m Enrichment & Daily-Bundle Caching

**Date:** 2026-12-15
**Status:** Proposed (Owner decision pending — no code, config, or deploy changes made)
**Scope:** `src/services/market.service.ts`, `src/services/opening-range-volume.service.ts`, `ops/deploy_extract.sh`

---

## 1. Production Evidence (Single-Day Log Snapshots: Dec 14 & Dec 15)

The figures below are from read-only single-day PM2 log and database snapshots on **`2026-12-14`** and **`2026-12-15`**:

| Metric | `2026-12-14` (in-process `09:15:24`) | `2026-12-15` (cron `09:15:01`) |
|---|---|---|
| **First scan `bundleSource=fyers`** | `9` | `15` |
| **First scan Yahoo fallback** | `8` + `200` `Yahoo Fallback OK` | `6` + `195` `Yahoo Fallback OK` |
| **Session `bundleSource=fyers` / `yahoo`** | `190` / `4,068` (`95.5%` Yahoo, to `10:55`) | `750` / `9,652` (`92.8%` Yahoo, to `13:23`) |
| **`PM2_ERR` `HTTP 429` lines** | `2,350` (`~22/min`, to `11:01`) | `5,613` (`~22/min`, to `13:23`) |
| **`OpeningRangeVolume` recorded** | `106` (`11:25`) / `133` (`16:16`) | `22` (`10:30`) / `81` (`13:23`) |

### Key Mechanisms Confirmed
1. **Daily-bundle 8h lock-in:** On the cold `09:15 IST` scan, `ScannerController` dispatches `batchSize = 5` concurrent `getStockData()` calls after `prefetchFyersQuotes()`. The initial burst trips Fyers' global 60s cooldown (`fyersRateLimitedUntilMs` in `src/services/market.service.ts:738-740`), sending ~93–95% of symbols to Yahoo fallback. Those Yahoo daily bundles are cached in Redis for **8 hours** (`DAILY_CANDLES_CACHE_TTL_SEC`), locking in Yahoo for the entire session (including any Yahoo-side anomalies such as `ADANIPOWER` on `2026-12-08`).
2. **Continuous `15m` 429 hammering (`~22/min` all day):** `15m` enrichment (`src/services/market.service.ts:1850-1909`) deliberately does **not** check or trip `fyersRateLimitedUntilMs`. Every 5-minute scan refires `~212` unpaced `15m` calls into an already-throttled window, keeping `429`s running all session, forcing typical-price VWAP fallback, and blanking `openingCandle15m`.
3. **Large-cap bias in `OpeningRangeVolume`:** Across `2026-12-07`–`2026-12-14` (`6` sessions), `54` early-universe large caps had `6/6` days, `32` had `5/6`, and `50` late-universe symbols (`ANGELONE`, `CAMS`, `SWIGGY`, etc.) had only `2/6` (only the clean days `Dec 7` & `Dec 10`). Live `[OrbEvent]` / `FEATURE_ORB_RVOL` baselines (`>= 5` of `10` sessions) therefore exclude ~60% of the universe. *(Offline `IntradayBars` at `16:00 IST` is paced and unbiased.)*

---

## 2. Proposed Remediation (Pending Owner Approval)

1. **Verify real Fyers rate limit first:** Confirm Fyers' actual Data API quota (reconciling the `5 req/s` error message vs `50 req/min` comment in `IntradayBarsService`) from official Fyers documentation or response headers before sizing buckets.
2. **One shared rate limiter across all Fyers calls:** Route daily history, `15m` history, and quotes through a single token-bucket limiter sized safely below the verified limit, honoring `Retry-After` (closing the `15m` cooldown bypass).
3. **Source-dependent daily-bundle TTL + upgrade budget + pre-open warm-up:**
   - Cache Yahoo-sourced daily bundles for **10–15 minutes** (instead of `8h`) so symbols can recover to Fyers mid-session.
   - Cap Fyers upgrade fetches per scan (e.g. `30–40` symbols) to avoid re-tripping `429`s.
   - Warm Fyers daily bundles pre-open (`08:45–09:05 IST`, paced) with a unit test verifying warmed bundles match `09:15` partial-candle expectations.
4. **Once-per-day `openingCandle15m` pass + candidate-only `15m` bar fetch:**
   - Fetch `openingCandle15m` (`09:15–09:30`) once per symbol after `09:35 IST` in a paced pass and cache until close.
   - Prefilter per-scan `15m` bar fetches to candidates near `tc`/`bc`/OR (with a test proving non-candidate signals are unchanged).
5. **PM2 raw-log retention:** In `ops/deploy_extract.sh`, gzip raw `out` and `error` logs to a dated folder (`14`-day retention) before `pm2 flush`, and log a daily provider-count summary line.

---

## 3. Empirical Rate-Limit Test & Yahoo Data Guard

- **Empirical rate-limit ramp test (after-hours, read-only, single run):** `IntradayBars` (`214` calls at `1.25 s` = `48 req/min`) proves only that `48 req/min` is safe, not where the ceiling sits. Run short paced bursts at escalating rates **once**, well after market close (never overnight into the pre-open window), and **stop immediately at the first `HTTP 429`** (do not retry harder) to measure the ceiling safely for the shared token bucket.
- **Yahoo data guard (CA-adjusted cross-check):** Even with a `10–15m` Yahoo TTL, Yahoo will serve some bundles (and was ~12× lower on `ADANIPOWER` `2026-12-08`). Compare any Yahoo-sourced 20-day average against the **corporate-action-adjusted `DailyOhlcv`** 20-day average, logging (or preferring adjusted `DailyOhlcv`) when they diverge by `> 25%`. Must use the CA-adjusted series so recent splits/bonuses (`TECHM`) are not falsely flagged.

---

## 4. Acceptance Criteria (Over `5` Consecutive Sessions)

- `>= 90%` of symbols on a Fyers daily bundle by `09:20 IST`.
- `>= 200` `OpeningRangeVolume` rows recorded by `10:00 IST`.
- `< 100` `HTTP 429` error lines per day outside the first scan (down from thousands on Dec 14–15).
- Cold first scan completes within a single `5`-minute cycle.

---

## 5. Rollout Risk & Suggested Implementation Order

- **Rollout risk:** Routing all Fyers calls through one shared limiter changes timing — a cold `212`-symbol scan paced under a tight ceiling could exceed `5` minutes and interact with cron-vs-scheduler claim windows. State expected cold-scan duration once the empirical ceiling is measured, and adjust scheduler timeouts if needed.
- **Suggested implementation order (one small PR + test each, no market-hours deploy):**
  1. **PM2 raw-log retention** (`ops/deploy_extract.sh` only, independent).
  2. **Source-dependent Yahoo TTL** (`10–15m` for Yahoo bundles).
  3. **Shared limiter including `15m` calls** (closes the cooldown bypass).
  4. **Once-per-day `openingCandle15m`**, then **candidate-only `15m` fetch**.
  5. **Pre-open warm-up** last (depends on verified rate limit).

---

## 6. Owner Decisions Pending

- Approve all five implementation steps in principle, or only Steps 1–2 first.
- Confirm the `5`-session acceptance criteria above.
- Confirm whether the CA-adjusted Yahoo cross-check (`> 25%` guard) should be included in this track or tracked in a separate memo.
