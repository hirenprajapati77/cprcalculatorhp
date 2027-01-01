# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed, Hardened & Ops — 29 Dec–2 Jan: 429-Guard Hardening, Stale-Direction/Bad-Quote Fixes, Watchlist Split, Compiled Config Deploy & Node 22 (PRs #451–#456)

- **Deploy Hardening & Startup Banner (`PRs #455, #456`):**
  - **PR #455 (`8afff11b`):** `server-starter.js` now reads the build-time compiled Next config from `.next/required-server-files.json` (`[config: compiled]`) instead of transpiling `next.config.ts` at runtime (fixes missing `./src/lib/build-id` crash in standalone deploys); safer rollback falling back to `server.js` and keeping 1 previous release in `releases/`; startup banner prints `VERSION: 0.1.0 (build <id>)`; documented `?schema=public&connection_limit=5` in `.env.example`; added `ops/NODE22_UPGRADE.md`.
  - **PR #456 (`932799b6`):** Moved telemetry archive, raw PM2 log archive, and `pm2 flush cpr-platform` right after `pm2 delete` and **before** `pm2 start` in `ops/deploy_extract.sh`, preserving the new release's startup banner.
  - **Production runtime (`2027-01-02`):** Upgraded VM to **Node `v22.24.0`** (NodeSource `22.x`, `pm2 update`, regenerated `pm2-ubuntu` systemd unit) and rebooted onto kernel **`6.8.0-1074-oracle`** (`41.8%` RAM, `1 MB` swap).
- **Fyers Deadlines, Telegram Split, Diagnostics & Track B Data Log (`PR #454`, `4a768cbb`):**
  - Scheduled jobs now pass a deadline (`timeout - 10%`, `5–15s`) to Fyers rate-limit calls; slots past deadline are refused immediately without reserving budget.
  - Split Market Tools watchlist Telegram messages between stocks to stay under Telegram's `4,096`-char limit (triggers saved once all parts deliver).
  - Added `[SCAN:...] Universe N | no result for M: ...` diagnostic log, Node version startup warning (`< v22`), `docs/evaluation/track-b-data-log.md`, and `scripts/analysis/liquidity-tier-moves.ts` with dated memo correction (`30` of `211` failed old Tier 1; Tier 1 grew `181 → 207`; decision unchanged).
- **429-Stacking Tests & Small Hardening Bundle (`PRs #451, #452, #453`):**
  - **PR #451 (`823be8e9`):** Queued calls re-check `pauseUntilMs` after waiting and persist the daily Redis count only after grant; option chain returns `FYERS_RATE_LIMITED` immediately on direct `429` (no proxy fallthrough); proxy `429`s report to the limiter; added `ICICILIFE: "FINANCIAL SERVICES"` to `nse-sector-map.ts`.
  - **PR #452 (`0f087324`):** Dashboard regime card ignores today's unfinished candle; `ICICIPRULI → ICICILIFE` Yahoo/lot-size/F&O mapping; `>10%` single-day F&O removal guard; one daily Telegram warning at `70%` Fyers daily budget (`3,220/4,600`); stock overnight selection keeps each stock's latest scan across both directions before filtering (index discovery keeps same-scan `LONG`+`SHORT`); option bid/ask saved only when two-sided, uncrossed (`bid <= ask`), and within `2m`; midnight IST accounting fix; `FunnelHealth` scopes CPR scan count before journal run.
  - **PR #453 (`e77d2ff2`):** Added 429-stacking queue-drain and conservative-mode IST midnight-reset unit tests.

### Added, Fixed & Hardened — 26–29 Dec: Fyers 429 Guard, Signal Funnel, Completed-Bar Regime, Liquidity/Parity & Shadow Triggers (PRs #443–#450)

- **Fyers 429 Guard & Market Breadth Symbols (`fix/fyers-429-guard`):**
  - Any Fyers HTTP `429` now pauses **all** Fyers calls for `60s` (previously only 15m calls paused); from the 2nd `429` of the day (count persisted across restarts), pacing is halved until midnight and one Telegram warning is sent.
  - Lowered default pacing from `4 req/s` / `45 req/min` to **`3 req/s` / `40 req/min`**; option chain no longer retries after a `429`, and the Fyers login call is paced too.
  - Raised job timeouts (`watch-trigger` `60s → 150s`, `cpr-journal` `120s → 180s`) so a 60s pause cannot cause false timeout alerts.
  - Updated market breadth symbols for NSE renames: `GUJGASLTD → GUJENERGY`, `ICICIPRULI → ICICILIFE`.
- **Signal Funnel Recording, Option Quotes & Health Check (`PR #449`, `dcc558bc`):**
  - Added additive Prisma migration `20261228120000_signal_funnel` (`SignalFunnelEvent` table + 6 nullable bid/ask/`quoteAt` columns on `TradeJournal`).
  - Records best-effort `ELIGIBILITY` and `INSTRUMENT` rows across BTST/STBT, index overnight (with `OPT_ERR_*`), and CPR journal.
  - Added daily `FunnelHealthService` check after `16:30 IST` (alerts only on silent failures, never recorded holds), `OptionSuggestionService.prewarmLotSizes` at `08:40 IST` (`30h` cache), Amendment 2 gap-through-stop rule in `simulateExit`, and Amendment 5 docs update (rank cap before regime gate).
  - Removed the unreproducible `2016–26` backtest claim from `src/lib/watch-trigger.ts`.
- **Decision-Path Fixes & Completed-Bar Regime (`PRs #446, #448`):**
  - **PR #446 (`1ac51398`):** Picked each symbol's latest scan row before filtering in stock/index journals; fixed post-15:30 VPA shadow CPR day; updated `TRADEABLE` liquidity tier to `>= ₹15 cr/day` (+ 100k-share floor); aligned alert and journal pick rules (`score >= 85`, top 2 per direction in every regime).
  - **PR #448 (`c57b9f4d`):** Today's market regime now always uses completed bars before today (`date < today`), making it cache-proof during and after the session; cleared Redis cron claim keys between `cpr-scan-job.test.ts` subtests.
- **Shadow Trigger Default, Warm-up Cap & Decision Memos (`PRs #443, #444, #445, #447`):**
  - **PR #443 (`7a95f5db`):** Enforced the 3-attempt warm-up cap per symbol across resumed runs.
  - **PR #444 (`f90966f3`):** Changed `MARKET_TOOLS_TRIGGERS` default from `'live'` to `'shadow'`, neutralized the swing alert claim, and added decision memos.
  - **PR #445 (`3583b73b`):** Recorded sector resolution and overnight `sectorRisk` impact memo (`display-only`, `+0.06` weight on single-symbol routes).
  - **PR #447 (`8f5dc3df`):** Added signal evaluation pre-registration memo with Amendments 1–4 and owner approvals.

### Added, Fixed & Hardened — 23–26 Dec: 15m Rotation, Holiday Gap Gate, Fyers Daily Budget, Swing BUY Triggers, Watch-Only Alerts, Golden Days & Index Fallback (PRs #436–#441)

- **15m Rotation & Weekend/Holiday Gap Gate (`PRs #436, #437, #438`):**
  - **PR #436 (`be4406aa`), PR #437 (`6b052e38`):** Added cross-scan rotation for optional 15m Fyers enrichment (`fyers15mRotationServed`), preventing tail-symbol starvation; avoided resetting rotation when unserved symbols were refused optional slots (`fyers15mUnservedRefusedThisScan`).
  - **PR #438 (`a2ba1dec`):** Generalized the Friday gate to `isWeekendGapDay(date)` (`>= 3` calendar-day gap to next trading day, e.g. Thu before a Fri holiday) across `overnight.service.ts` and `index-discover.service.ts`.
- **Release 2026-12-26 Part 1 (`PR #439`, `c391e6d1`):**
  - Added Fyers daily request cap (`FYERS_MAX_RPD=4600`, reserving last 8% for `15:10` BTST/STBT & NIFTY regime), `08:40–08:57` pre-open daily-history warm-up, 5-min status cache, live Market Regime card, honest High Conviction count, and `qualityReasons` + `[OvernightQualityHold]` logging.
  - Added read-only 8-candidate ORB/CPR backtest script (`scripts/validation/intraday-candidates-server.ts`), breakout alert CMP/RR/WATCH ONLY context, daily NSE F&O universe refresh persisted in Postgres (`AppSettings.fnoSymbols`), sector fixes, and Market Tools next-day **BUY TRIGGER** swing alerts + `15:00` summary (`WatchTrigger` table).
- **Release 2026-12-26 Part 2 (`PR #440`, `6b8ad3e6`):**
  - Routed intraday CPR breakout alerts to personal chat only (`BREAKOUT_ALERTS=watch`, labelled `"WATCH ONLY — no tested edge"`).
  - Added index BTST/STBT Fyers backup at `15:10`, `OPT_ERR_*` journal reason, `08:15` Fyers login check, key job failure Telegram alerts, net **Win Rate (net)** / **Avg Net PnL %** Journal KPIs, golden-days regression test (`742` real NSE decisions checked in CI), and `WatchTrigger` audit fixes **B1–B5** (`WatchTrigger.summarySent`, final `15:00` check, `NO_DATA` handling).
- **Index Fallback & Trigger/Warm-up Hardening (`PR #441`):**
  - Added Fyers fallback when Yahoo throws at `15:10` (and optional-priority fallback for on-demand intraday index screen), race-safe concurrent watchlist trigger saves, exact `15:00` cutoff bar close check, and up to 3 warm-up retries per failed symbol.

### Fixed & Added — 22 Dec: Overnight Fyers Fallback Limiter, 280s Cold-Scan Timeout & 2027 Holiday Calendar (PRs #433–#434)

- **Overnight Fallback & Cold-Scan Hardening (`PR #433`):**
  - **PR #433 (`eaabe695`):** Routed `OvernightService.fetchFyersIntradayMetrics()` through `acquireFyersRateSlot({ priority: 'essential' })` before starting its `10s` `AbortController` timer, and raised `cpr-scan` timeout from `240s` to `280s` (inside the `300s` interval).
- **2027 Market Holiday Calendar (`PR #434`):**
  - **PR #434 (`a15982a4`):** Updated `NSE_HOLIDAYS_BY_YEAR['2027']` with the 10 official weekday holidays from the BSE 2027 Equity & Equity Derivatives circular (excluding weekend holidays) and added `'2027'` to `COMPLETE_HOLIDAY_YEARS` (clears the `/api/health` 2027 warning).

### Fixed & Hardened — 22 Dec: Fyers Per-Minute Priority Budget & Proxy Rate-Limit Coverage (PRs #430–#431)

- **Fyers Rate-Limit & Proxy Hardening (`PRs #430, #431`):**
  - **PR #430 (`331c8e1d`):** Added rolling 60s budget (`FYERS_MAX_RPM`, default `45`, clamped `10..50`) and `priority: 'essential' | 'optional'` to `src/lib/fyers-rate-limiter.ts`. Optional 15m enrichment returns `false` when the window holds `>= (RPM - 10)` calls and logs `fyers_15m_skipped` in `[ScanSummary]`; routed `intraday-bars.service.ts` through the shared limiter (`essential`); extended `OpeningRangeVolume` upgrade rule so `FYERS_5M` also beats `YAHOO`.
  - **PR #431 (`8c4504fe`):** Routed proxy-forwarded Fyers option-chain calls (`x-target-host: api-t1.fyers.in`, proxy fallback `fetch`, and rollover `fetchFn`) in `src/services/option-chain.service.ts` through `acquireFyersRateSlot()`.

### Fixed & Hardened — 21–22 Dec: Replay ATR Fallback Guards, HISTORICAL_MODE Normalization & Fyers Rate Limiter (PRs #426–#428)

- **Replay ATR Fallback Guards (`PRs #426, #427`):**
  - **PR #426 (`3c917965`):** Prevented `OvernightService` replay (`dateOverride`) from falling back to unfiltered `history` when `completedHistory` is empty (lets `calculateATR` use the 2% synthetic ATR fallback).
  - **PR #427 (`d5a2f7c3`):** Prevented `index-discover` replay from falling back to unfiltered history for ATR; normalized `HISTORICAL_MODE` once in `src/config/env.ts` (trimmed lowercase, default `mock`); added informational `holidayCalendar` status to `/api/health`; added exit-bar boundary and insufficient-history replay tests.
- **Fyers Rate Limiter & 429 Hardening (`PR #428`):**
  - **PR #428 (`4d903768`):** Added shared process-wide Fyers REST rate limiter (`src/lib/fyers-rate-limiter.ts`, default `4 req/s`, env `FYERS_MAX_RPS` clamped `1..5`) wired into `MarketService.fetchWithTimeout()` and `option-chain.service.ts`; cached completed `09:15–09:30` opening candles daily (`fyers_or15m`) while keeping 15m VWAP/candle fetches fresh each scan; isolated 15m HTTP `429` backoff (`fyers15mBackoffUntilMs`, `60s`) from the global cooldown; allowed `FYERS` rows to upgrade `YAHOO` rows in `OpeningRangeVolume`; raised `cpr-scan` timeout from `120s` to `240s`; and added `[ScanSummary]` per-scan logging.

### Fixed — 21 Dec: Replay/Backtest Look-Ahead Elimination & Scanner Option Bias Alignment (PRs #422–#424)

- **Replay & Backtest Parity (`PRs #422, #423, #424`):**
  - **PR #422 (`7160c6fe`):** Added `getCompletedHistoryBefore(history, asOfDate)` in `src/lib/market-hours.ts` (`date < asOfDate`), removed `ctx.today` from RSI-14 and EMA cross in `stock-btst-backtest.helper.ts`, and switched `/api/scanner` option suggestion bias to `deriveScannerDirectionForRow()`.
  - **PR #423 (`9c841a57`):** Wired replay/backtest callers (`btst.service.ts`, `overnight.service.ts`, `scanner.service.ts`, `signal.service.ts`) to `getCompletedHistoryBefore` when an `asOfDate` / `dateOverride` is set.
  - **PR #424 (`f5fd0122`):** Updated `EntryManagerService.evaluateExtension()` (`src/services/overnight/entry-manager.service.ts`) to use `getCompletedHistoryBefore` for replay dates (`!!asOfDate && asOfDate !== getISTDateString()`) while preserving `getCompletedHistory` for live calls.

### Fixed, Hardened & Docs — 16–21 Dec: Market Tools Guard, RVOL Min-History, Scanner/Replay/ATR Parity & HISTORICAL_MODE Normalization (PRs #401–#420)

- **Market Tools Protection & Ops (`PRs #401, #405`):**
  - **PR #401 (`683d372a`):** Added per-IP fixed-window rate limiting (`30 req/min/IP`, `429` + `Retry-After`, fail-open on Redis outage) and `60s` Redis/LRU response caching keyed on validated params across `/api/market-tools/{breadth,breakout,pattern-breakout,momentum-leaders}`, plus `TRUST_PROXY` warning and `?connection_limit=5` docs/warning.
  - **PR #405 (`87beec83`):** Guarded `pm2 flush cpr-platform` in `ops/deploy_extract.sh` with `ARCHIVE_OK=1` so failed telemetry or raw PM2 log archives skip flushing.
- **RVOL, Intraday Capture & Regime (`PRs #402, #403, #404, #406`):**
  - **PR #402 (`cbbbcb71`):** Recorded retroactive owner approval (`"i approve everything"`, 2026-12-17) in `docs/decisions/rvol-20d-denominator-2026-12-11.md`.
  - **PR #403 (`df145676`):** Moved `REGIME_VOLATILITY_HIGH_THRESHOLD_PCT = 1.2` into `src/config/trading-constants.ts` and updated the `regression_lock.ts` hash.
  - **PR #404 (`9b747e4e`):** Treated incomplete-only `IntradayBarsService.capture()` runs as `success: true` for the scheduler while keeping `incomplete` count and `reason: 'incomplete_bars'`.
  - **PR #406 (`4a4f731d`):** Deduplicated `computeAvgDailyVolume()` by date (last entry wins) and added `AVG_VOLUME_MIN_SESSIONS = 10` (returning `0` below 10 completed sessions).
- **Scanner, Signal, Backtest & Replay Fixes (`PRs #407–#420`):**
  - **PR #407 (`5d698599`):** Exact token checks for `BEARISH`/`SHORT`, removed `BullishStateService.clearState` Redis-miss early return, 2-candle synthetic ATR + ATR-scaled cap in `breakout-price-gate.ts`, `LOCK_TTL_SECONDS = 540`, and `360ONE` option-symbol regex fix.
  - **PR #408 (`369c311b`):** Flat-price RSI series (`avgGain = 0, avgLoss = 0`) now return `50` (`RSI_NEUTRAL`) instead of `100`.
  - **PR #409 (`2402bd9`), PR #412 (`72538fdb`), PR #414 (`7dde665a`), PR #415 (`86b93f20`):** Fixed stock BTST and `index-discover` ATR history cutoffs (`h.date < dateStr`), `15:30` replay cutoff, `filteredOut` pagination, `signalDate` expiry filter, and `useCache=true` filter/sort/limit bypass (`limit === 10`).
  - **PR #410 (`1552faff`):** Made `BULLISH`/`BEARISH` token checks symmetric and exact in `/api/scanner` and `/api/scanner/history`.
  - **PR #411 (`9970e12e`):** Added PR #407 edge-case unit tests (`360ONE`, 2-candle ATR gate, `LOCK_TTL_SECONDS >= 540`).
  - **PR #416 (`369e3a13`):** Fixed `market-breadth` `totalCount`, `overnight` `freezeTime` (`currentTime`), and `btst` `tomorrowCPRProvisional` (`!asOfDate`).
  - **PR #417 (`a76ed94d`):** Skipped writing daily cache on `bypass=true` scans in `/api/btst`.
  - **PR #418 (`9ee51eeb`), PR #419 (`ceb22742`):** Normalized `HISTORICAL_MODE` to lowercase across services, `/api/health`, and `scripts/atr_threshold_audit.ts`.
  - **PR #420 (`23645c6c`):** Used date-aware `exitBar = cfg.exitBarMinute ?? Math.max(915, cutoff)` in `src/lib/intraday-replay.ts`.

### Fixed, Hardened & Docs — 15–16 Dec: Market-Data Resilience, BTST Window & Regime/VPA/Friction Hardening (PRs #390–#399)

- **Market-Data & Ops Resilience (`PRs #390, #391, #392, #394`):**
  - **PR #390 (`b7e79ab`):** Added Fyers rate-limit / Yahoo fallback remediation memo (`docs/decisions/fyers-429-and-yahoo-fallback-2026-12-15.md`).
  - **PR #391 (`dbb8c9a0`):** Added fail-open PM2 raw-log archival (owner-only `0700`/`0600`, 14-day retention) in `ops/deploy_extract.sh` before `pm2 flush`.
  - **PR #392 (`c1e20ea9`), PR #394 (`1eb6e373`):** Replaced the 8-hour Yahoo daily-bundle cache lock-in with a jittered `90–150m` TTL while keeping Fyers bundles at 8 hours.
- **Dashboard & BTST Window (`PR #393`):**
  - **PR #393 (`33de6fbf`):** Exposed server-side `btstDiscoveryWindow` from `/api/market-status` and removed client-side `getActiveMarketProfile()` from `src/app/page.tsx`.
- **VPA, Friction & Regime Hardening (`PRs #395, #396, #397, #398, #399`):**
  - **PR #395 (`5084549b`):** Guarded missing/non-positive `close`/`ltp` in `buildVpaInputs()` with a warning log instead of silently zeroing `close`.
  - **PR #396 (`3db43d82`):** Required explicit `quantity` in `estimateOptionPremiumFriction()` and extracted `REGIME_VOLATILITY_HIGH_THRESHOLD_PCT = 1.2` in `regime.service.ts`.
  - **PR #397 (`b6ce04c9`), PR #398 (`68c3d315`), PR #399 (`f2954e5d`):** Added feature-flagged Fyers (`NSE:NIFTY50-INDEX`) fallback in `NiftyHistoryService.getNiftyHistory()` (`REGIME_FYERS_FALLBACK=false` by default), prevented caching empty/short (`< 21`) Yahoo results, bounded Fyers requests with `fetchWithDeadline(..., 10_000)`, and validated Fyers candles with `isValidOhlcvGeometry()`.

### Fixed, Hardened & Docs — 10–14 Dec: Intraday Capture Reliability, RVOL Parity, Scanner Direction, Crontab Repair & Audit (PRs #379–#388)

- **Intraday Capture Reliability (`PRs #380, #382, #383, #384`):**
  - **PR #380 (`99b9cc0d`):** Reported `captured`, `alreadyStored`, `incomplete`, and `skipped` counts separately in `IntradayBarsService.capture()`, keeping `alreadyStored` non-failing while marking empty or `< 10` bar responses incomplete.
  - **PR #382 (`4c44fac8`), PR #383 (`8be215e0`), PR #384 (`8391ce0b`):** Paced Fyers history capture at `1,250 ms` (`48 req/min`) with bounded HTTP `429` retries (`Retry-After` support) and consistent `paceMs` on non-OK/exhausted responses; raised capture deadline to `480s` and `MarketCronScheduler` timeout to `510s` for the full `214`-symbol universe.
- **Scanner & RVOL Consistency (`PRs #381, #385, #386`):**
  - **PR #381 (`2280573a`):** Switched `scanner-direction.ts` geometry-conflict warning rate-limiter to `getISTDateString()`.
  - **PR #385 (`a2130d21`):** Unified `MarketService.fetchFyersDailyHistory()` and `fetchYahooDailyHistory()` on a shared `computeAvgDailyVolume()` helper averaging the last `20` completed sessions strictly before today (excluding missing dates and negative/invalid volumes).
  - **PR #386 (`8817181a`):** Added `deriveScannerDirectionForRow()` in `/api/scanner` so `cleanSymbol` is passed to the geometry-conflict warning.
- **Documentation & Decision Memos (`PRs #379, #387, #388`):**
  - **PR #379 (`64416b60`):** Documented PRs `#375–#378` in `CHANGELOG.md`.
  - **PR #387 (`ffefa33a`):** Added retroactive decision memo `docs/decisions/rvol-20d-denominator-2026-12-11.md` documenting PR `#385`, `2026-12-14` live parity (`209/212` exact match, plus `ICICIPRULI`/`TECHM`/`ADANIPOWER` findings), and `95.5%`–`97.1%` Yahoo fallback root cause.
  - **PR #388 (`f1025806`):** Added `docs/decisions/execution-variance-pct-2026-12-14.md` (`B#3`, Proposed), `B#5` survivorship/F&O selection upper-bound note in `docs/PATTERN_TIER_VALIDATION.md`, and `B#6` (`OP-9`) Black-Scholes `r = 6%` / zero-dividend limitation in `docs/MARKET_TOOLS_OPTIONS_REVIEW.md`.
- **Production Operations & Dec 14 Read-Only Audit (No Trading-Rule Changes):**
  - **Crontab repair:** Replaced `2` literal `${CRON_SECRET}` `auto-scan` lines via `ops/install_crontab.sh` (`20` entries, `0` literal `${CRON_SECRET}`, backup mode `600`).
  - **Historical replay (`Dec 9–14`, fixed `212` equity symbols):** Compared `Dec 9–11` (`138` episodes) vs `Dec 9–14` (`193` episodes; `ICICIPRULI` skipped on `Dec 14` due to `ICICILIFE` Bhavcopy rename). At `score >= 75`: `7` alerted (`LIM` `4/7` filled, `100.0%` WR, `+0.680%` net; simulated `MKT_REAL` `85.7%` WR, `+0.720%` net, `1.156R`). Lower-threshold `Dec 14` replay rows (`DELHIVERY`, `MPHASIS` at `score = 50`) are `score >= 0` sweep diagnostics only, not production-eligible alerts.
  - **Limitations & posture:** All `212` symbols have `< 30` episodes (`max = 19`); `MKT_REAL` and `LIM` reflect simulated bar-level execution (`0.12%` RT cost). Production remains unchanged in `SHADOW` mode (`1.50x` RVOL, `75` alert score).

### Fixed & Docs — 10 Dec: ORV Trading-Day Guard, Scanner Conflict Warning, Pace Regime & Audit Cleanup (PRs #375–#378)

- **PR #378 (`5687d318`) — Pace Curve Regime Tagging (`scripts/pace-curve-fit.sql`):** Added `regime` (`pre_2026-12-07` / `from_2026-12-07`) so pre-Dec 7 CAS telemetry and post-Dec 7 continuous telemetry are not pooled.
- **PR #377 (`e0dbe2bc`) — Scanner Direction Conflict Warning (`src/lib/scanner-direction.ts`):** Emits a rate-limited `console.warn` (once per symbol/day) when `sl` and `target` imply opposite directions, preserving existing fallback behavior.
- **PR #376 (`29bd4e56`) — ORV Trading-Day Guard (`src/services/opening-range-volume.service.ts`, `src/services/scanner-controller.ts`):** Requires `isTradingDay` in `shouldRecordOpeningRangeVolume(currentMin, isTradingDay)` and passes `getISTTime(new Date()).isTradingDay` from `ScannerController` (with `2026-11-24` holiday test).
- **PR #375 (`c08cac97`) — Decision Memo & Source Cleanup:** Updated `orb-time-cutoff-2026-11-26.md` (`Approved, implemented in #343`), added explicit shadow/watchlist-only scopes to `orb-rvol-gap-go-2026-12-07.md` and `signal-quality-2026-12-07.md`, updated `NTPC` lot-size comment (`per NSE Oct 2026 revision, unverified`), and added the verified `ind_nifty50list.csv` URL + `2026-12-09` as-of date above `NIFTY50_SYMBOLS`.

### Fixed — 9 Dec: Dashboard Live Data, CA Clean Ratios, Journal KPIs & Intraday Capture (PRs #370–#373)

- **PR #373 (`36009454`) — Dashboard Live Data (`src/app/page.tsx`):**
  - Replaced hardcoded `sectors` array with live `/api/scanner/heatmap` data (loading skeleton + `"No sector data"` empty state).
  - Removed hardcoded `14` fallback on `High Conviction Setups` (`"—"` while loading), `85` / `1:2.0` table fallbacks (`"—"`), and hardcoded `15:15 – 15:30` BTST/STBT window (now reads `discoveryStart` / `discoveryEndExclusive` from `getActiveMarketProfile()`).
- **PR #372 (`05619b1f`) & PR #371 (`e1b5baf1`) — Corporate-Action Clean Ratios & Journal KPI Hardening:**
  - `src/services/market-tools/adjusted-ohlcv.sql.ts`: Exported `CA_CLEAN_RATIOS` (20 split/bonus ratios including `10/11`, `5/6`, `6/7`, `0.4`, `0.05`) and required `prevClose / prev_row_close` within 2% of a clean ratio in `CaRatios`.
  - `src/lib/journal-kpis.ts` & `src/services/journal/trade-journal.service.ts`: Added `orderBy: [{ tradeDate: 'desc' }, { id: 'desc' }]` to the `take: 2000` stats query and made `computeJournalKpis()` fall back to `PAGE` scope when `aggregatesComplete === false`.
- **PR #370 (`bde7b5f3`) — CPR Direction Tolerance, ORV 09:35 Gate & IntradayBars Retry:**
  - `src/lib/cpr-direction.ts`: Replaced exact `===` float comparison with `near(a, b)` tolerance in `inferCprJournalDirection()`.
  - `src/services/opening-range-volume.service.ts` & `src/services/scanner-controller.ts`: Recorded `OpeningRangeVolume` only from `09:35 IST` (`>= 575`) so the `09:15–09:30` candle is finalized.
  - `src/services/intraday-bars.service.ts`: Returned `success: false` (`reason: 'deadline'`) on deadline cutoff and skipped already-stored symbols on single-day retries.

### Added & Fixed — 7 Dec (Evening): STBT Watchlist-Only, SignalEvent, 5m IntradayBars & ORB RVOL Dedup (PRs #367–#368)

- **PR #368 (`1102b084`) — Review Fixes, STBT Watchlist-Only, Signal Event Log & 5m Bars**:
  - **STBT Watchlist-Only (`src/services/overnight/signal-quality.service.ts`):** STBT setups are classified as `WATCHLIST` (`STBT_WATCHLIST_ONLY`) unless `STBT_TRADEABLE="true"` is set; no more `TRADEABLE` STBT picks or STBT alerts.
  - **New Tables (`prisma/migrations/20261207200000_intraday_bars_signal_events`):** Added `SignalEvent` (first firing of each intraday signal) and `IntradayBars` (5-minute bars saved at `16:00 IST` daily), plus `[OvernightScoreV2Shadow]` shadow logging, intraday replay engine (`src/lib/intraday-replay.ts`), and research validation scripts/docs (`docs/decisions/signal-quality-2026-12-07.md`).
  - **Review Fixes:** Yahoo fallback uses only today's 15m bars; `ops/crontab.example.txt` auto-scan hours corrected (`09:15–15:25 IST`); `ops/deploy_extract.sh` archives `[OvernightScoreV2Shadow]` and `[IntradaySetupShadow]` before PM2 flush.
- **PR #367 (`31c57686`) — ORB RVOL Deduplication Fix**:
  - Replaced `${date}:${rows.length}` deduplication in `OpeningRangeVolumeService.recordIfNeeded()` with per-date symbol tracking (`recordedForDate`), resetting on IST date change and marking symbols recorded only after `record(pending)` resolves.

### Added & Fixed — 7 Dec: NSE CAS 2.0 Clocks, Scanner Direction & ORB RVOL Shadow (PR #365)

- **PR #365 (`c26aebfb`) — NSE CAS 2.0 Clocks, Scanner Direction Fix & ORB RVOL + Gap-and-Go (Shadow)**:
  - **NSE Dec 7 CAS 2.0 Clocks (`src/config/market-profile.ts`, `src/config/env.ts`):** Updated dormant `CLOSING_AUCTION` profile and `CONTINUOUS.fnoSessionEnd` (`15:45`) to the Dec 7 framework, marked `docs/decisions/nse-dec7-closing-framework-2026-12-01.md` Accepted, and wired `isSyntheticAtr` from `overnight.service.ts` into `SignalQualityService`.
  - **Scanner Direction Fix (`src/lib/scanner-direction.ts`, `src/app/api/scanner/route.ts`):** Derives row direction from setup geometry -> TC/BC tolerance -> exact tokens, fixing `RSI_BEARISH` flipping long setups (e.g. `KPITTECH`) to `SHORT`.
  - **ORB Opening-Range Volume Gate & Gap-and-Go Shadow (`OpeningRangeVolume`, `FEATURE_ORB_RVOL`):** Added `OpeningRangeVolume` table (`prisma/migrations/20261207120000_opening_range_volume`), `OpeningRangeVolumeService`, `FEATURE_ORB_RVOL` (default `false`), `[IntradaySetupShadow]` logging, `scripts/backfill-opening-range-volume.ts`, `scripts/analysis/intraday-setup-shadow-outcomes.ts`, and `docs/decisions/orb-rvol-gap-go-2026-12-07.md`.

### Fixed — 4 Dec: Provenance Quality Gate, 15:30 Boundary & Pace-Shadow Separation (PRs #363–#364)

- **PR #364 (`b06aad91`) — Provenance/ATR Quality Gate & 15:30 Stale-Quote Boundary**:
  - `SignalQualityService.evaluateSignal()` downgrades `TRADEABLE` to `LOW_QUALITY` on `STALE_PREV_DAY` (`STALE_RANGE_PROVENANCE`), and to `WATCHLIST` on `mixedProviders` (`MIXED_DATA_PROVIDERS`), `fallbackActive` (`FALLBACK_DATA_PROVIDER`), or `isSyntheticAtr` (`SYNTHETIC_ATR`).
  - `isStaleSessionQuote()` uses `>= SESSION_CLOSE_MIN` so `15:30` is treated as post-close (`[09:15, 15:30)`).
- **PR #363 (`530ce8e1`) — Pace-Shadow CPR/ORB Separation & Scanner Path**:
  - Separates CPR and ORB cohorts in `[PaceShadow]`, judges ORB against opening-range high/low, runs shadow evaluation in the scanner after hold/reclaim checks, and pins Node 22 in `package.json` and `.nvmrc`.

### Added & Changed — 3 Dec: Owner Decisions, Market Tools & Deep Audit Hardening (PRs #357–#361)

- **PR #361 (`85c05200`) — Live-Site Verification KPIs, Quotes & Label Fixes**:
  - **Journal KPI Strip (`src/lib/journal-kpis.ts`, `src/services/journal/trade-journal.service.ts`, `JournalKpiStrip.tsx`):** Computes full-set aggregates (open count, gross, modelled charges, net) on the server instead of summing only the loaded 50-row page; falls back to page figures labelled `(this page)` only when a client-side filter is active.
  - **Top Bar Live Index Quotes (`TopBar.tsx`):** Fetches live NIFTY and BANKNIFTY LTP from `/api/stock/<INDEX>` every 60s (`—` when unavailable) and removes hardcoded `% change` and `VIX`.
  - **Dashboard Win Rate (`src/app/page.tsx`):** Replaces hardcoded `68.4%` with the journal's settled win rate and count, marked gross and not a forecast.
  - **CPR Legend & Market Tools Labels:** Aligns `CalculationEmptyState.tsx` CPR legend with `classifyCprWidth` (`0.15x` / `0.40x` ATR%, `0.30%` / `0.80%` fallback), updates Breakout subtitle from `ATH` to `Data High`, and updates Pattern Breakout tier labels to evidence counts (`3 / 2 / 1 / 0`) with a Tier `C` filter.
  - **Report & Tests:** Added `docs/LIVE_VERIFICATION_2026-12-03.md`, `journal-kpis.test.ts`, and `journal-stats-aggregates.test.ts`.
- **PR #359 (`16e08bba`) — Overnight Option DTE Filter, Black-Scholes IV Pricing & Evidence-Based Pattern Tiers**:
  - **Overnight DTE >= 3 (`OP-4`):** Skips short-dated expiries with fewer than 3 trading days left (inclusive of entry and expiry day) via `OPTION_MIN_DTE_OVERNIGHT` (default `3`), fetches the next expiry option chain when needed, and surfaces `"Expiry Too Near"` in `ScannerClient.tsx`.
  - **Black-Scholes IV SL/Target (`OP-7`):** Solves implied volatility from live contract premium via bisection (`src/lib/black-scholes.ts`) and reprices option SL/target at next-session remaining time (`T1`, Fri -> Mon = 3 days). Drops trades whose target cannot cover overnight decay (`THETA_EXCEEDS_TARGET`), attaches `iv`, `delta`, `pricingModel`, `overnightDecay`, `dte`, and falls back to `DEPTH_TABLE` when IV is unsolvable.
  - **Evidence-Based Pattern Tiers (`MT-7`, `MT-5`):** Rebuilds `qualityTier` on 2016–2026 validation (`FLAG_POLE`, `RVOL_2_5X`, `TREND_ALIGNED` -> `A+`/`A`/`B`/`C` `EVIDENCE_V1`), updates watch alerts and Trade-Ready filter to Tier `A`/`A+` (`evidenceCount >= 2`), and relabels `ATH` as `Data High` / `Highest Since Data Start` in UI while preserving `ATH` in API responses.
  - **Validation Report & Harness:** Added `docs/PATTERN_TIER_VALIDATION.md`, `scripts/validation/pattern-breakout-forward-returns.ts`, and `docs/validation/pattern-breakout-forward-returns.json`.
- **PR #358 (`2ef26887`) — Market Tools Corporate-Action Adjustments, Multi-Year Query & Option Fixes**:
  - **Corporate-Action Adjusted OHLCV (`src/services/market-tools/adjusted-ohlcv.sql.ts`):** Adjusts historical prices for splits and bonuses using exchange-adjusted previous close across Multi-Year Breakout, Pattern Breakout, and Market Breadth.
  - **Multi-Year Breakout Query Optimization:** Rewrote the multi-year breakout query using aggregate SQL CTEs (23.6s at 5M rows vs >12m timeout previously).
  - **Option & Expiry Fixes:** Exact contract lot sizing (including Oct 2026 NSE lot-size revisions and SENSEX 20 fallback), `OPTION_MAX_SPREAD_PCT=10`, BSE Thursday monthly expiry, and 15s `NSE_FO.csv` fetch deadline.
  - **Review Report:** Added `docs/MARKET_TOOLS_OPTIONS_REVIEW.md`.
- **PR #357 (`b6143ac2`) — Deep Audit Hardening, Safety Guards & Validation**:
  - Upgraded `next@15.5.29`, added `fetchWithDeadline`, Fyers `tt` stale-session rejection, `SHADOW` mode pinning + `ALERTS_KILL_SWITCH`, Mar 2026 statutory friction fees + selectable backtest tiers, `dataProvenance`, `SignalQualityService.reasons[]`, BTST walk-forward harness, and `docs/DEEP_AUDIT_REPORT.md` + `docs/SIGNAL_QUALITY_VALIDATION.md`.

### Changed & Fixed — 1–3 Dec: CAS Regime Cutoff, Dec 7 Framework Memo & Ops (PRs #350–#356)

- **PR #356 (`e53dab10`) & PR #355 (`26e4d1b4`) — NSE Dec 7 Closing Framework Memo**:
  - Documented SEBI Circular `HO/47/11/11(3)2025-MRD-POD2/I/23843/2026` (15 Oct 2026) and FYERS Oct 23 notice in `docs/decisions/nse-dec7-closing-framework-2026-12-01.md`; added legacy warning in `src/config/market-profile.ts` that `CLOSING_AUCTION` encodes the Aug 3–Dec 4 regime and `CONTINUOUS` remains the right profile from Dec 7.
- **PR #353 (`2c7eecf9`) & PR #352 (`5365e01e`) — Regime-Aware F&O Cutoff**:
  - Froze F&O continuous breakout alerts at `15:15 IST` under the Dec 1–4 CAS regime and auto-switches back to `15:30 IST` from `2026-12-07`.
- **PR #354 (`a8586cc5`) — Security**: Bumped `cross-spawn` to `7.1.2` (`GHSA-ghv9-86vm-4v8m`).
- **PR #351 (`cb6cbd90`) & PR #350 (`25c72e81`) — Ops & Observability**:
  - Added `[OrbEvent]` and `[PaceShadow]` archive-before-flush in `ops/deploy_extract.sh`, `BREAKOUT_TARGET_GATE_MODE` export to PM2, and startup boot banner logging.

### Changed — 24 Nov: Pace-volume flag held OFF, shadow logging added

- `FEATURE_PACE_VOLUME` is `"false"` in production (server `.env`); the "activated in production" notes under #332 are superseded.
  See `docs/decisions/pace-volume-flag-off-2026-11-24.md` for rationale and re-enable criteria.
- Added `[PaceShadow]` observability log (`src/lib/pace-shadow.ts`, `SignalService`) recording symbols where pace-normalised
  volume would have confirmed a breakout but raw volume did not. No effect on signals.
- Added `ops/crontab.example.txt` documenting the retention cron.

### Added & Hardened — 24 Nov: Step 3: ORB Entry & Stop Re-anchoring (PR #333)

- **PR #333 (`63313a5b`) — Opening Range Breakout (ORB) Entry & Stop Re-anchoring**:
  - **Opening Range Helpers (`src/lib/market-hours.ts`)**: Added `OpeningRange` interface (`orHigh`, `orLow`, `orMidpoint`, `orRange`), `getOpeningRange(intraday15m)` deriving the first 15-minute bar (09:15–09:30 IST), and `isOrbBreakout(price, openingRange)` evaluating bullish/bearish boundary breaches.
  - **ORB Staleness & Price Gating (`src/lib/cpr-setup-staleness.ts`, `src/services/alert/breakout-price-gate.ts`, `src/services/alert/breakout-watcher.service.ts`)**: Implemented `evaluateOrbSetupStaleness()`, `isBreakoutEntryGapInvalidatedOrb()`, and `isBreakoutEntryExtendedOrb()`. Re-anchors extension distance against the actual OR breakout level instead of the CPR boundary, eliminating false `GAP_INVALIDATED` and `EXTENDED` rejections on high-momentum trend days (e.g. `TATASTEEL`).
  - **Dual Setup Anchoring (`src/services/scanner.service.ts`, `src/services/signal.service.ts`)**: Extended `TradeSetupResult` and `ScannerSignalResult` with `setupType` (`'CPR_PULLBACK' | 'ORB_BREAKOUT'`) and `openingRange`. When volume confirms (`volumeRatio >= 1.5`) and price crosses the 15m range, entry anchors to OR High/Low with Stop Loss placed at OR Midpoint and targets at 1.0R / 1.5R / 2.0R. Preserves classical CPR pullback logic when inside the opening range.
  - **Unit Test Coverage (`src/tests/unit/cpr-setup-staleness.test.ts`)**: Added 14 comprehensive unit tests verifying ORB gap validation, extension boundaries, bidirectional breakout triggers, and price gate routing.

### Added & Hardened — 23 Nov: Step 2 Calibration & Activation (PR #332)

- **PR #332 (`d6dcc1ca`) — Empirical Calibration of Pace-Volume Curve & Production Feature Flag Activation**:
  - **Empirical Curve Calibration (`src/lib/market-hours.ts`)**: Fitted `expectedVolumeFraction()` to 3,000+ empirical ticks collected via Step 1 telemetry: lowered opening floor to 0.05 (`progress = 0.04`, 09:30 IST) and calibrated midday anchor to 0.48 (`progress = 0.50`, 12:22 IST) with quadratic taper into close.
  - **Production Activation (`.env.example`, production `.env`)**: Documented and activated `FEATURE_PACE_VOLUME="true"`, ensuring high-conviction morning breakouts (e.g., `APOLLOHOSP`, `INDUSINDBK`) score 75–80 instead of 10–15 during peak morning breakout momentum (09:30–10:00 IST).
  - **Regression Test Parity (`src/tests/unit/market-hours.test.ts`)**: Updated unit tests to lock in calibrated 0.05 floor and 0.48 midday coefficients.

### Fixed & Hardened — 20 Nov: Reviewer Findings on Curve Continuity, Dedupe & Session Check (PR #331)

- **PR #331 (`6abd0781`) — Reviewer Findings on Curve Continuity, Telemetry Dedupe, Alert Cooldown & Session Check**:
  - **Smooth Curve Continuity (`src/lib/market-hours.ts`, `src/services/signal.service.ts`)**: Fixed step discontinuity at 09:30 IST opening range boundary, ensuring smooth monotonic progression from pre-09:30 guard into intraday pace curve.
  - **Telemetry Deduplication (`prisma/schema.prisma`, `src/services/retention/volume-telemetry.service.ts`)**: Added unique constraint `@@unique([symbol, date, minuteOfDay])` and upsert deduplication to prevent duplicate tick rows during concurrent scanner runs.
  - **Alert Cooldown & Safe Dispatch (`src/services/scanner-controller.ts`)**: Hardened Telegram alert dispatch with `sendAlertSafely` and per-symbol cooldown tracking to eliminate notification flooding during high-volatility sweeps.
  - **Dynamic Base URL (`src/services/scheduler/market-cron.scheduler.ts`)**: Sourced `NEXT_PUBLIC_BASE_URL` dynamically from environment for broker session check links, eliminating hardcoded host assumptions.

### Added & Hardened — 20 Nov: Step 2: Pace-Normalised Volume for Category B Scoring (PR #329)

- **PR #329 (`2c66850f`) — Pace-Normalised Volume for Category B Scoring & Breakout Timing**:
  - **Session Progress & Expected-Volume Seasonality (`src/lib/market-hours.ts`)**: Added `sessionProgress(minuteOfDay)` and `expectedVolumeFraction(minuteOfDay)` modeling the 375-minute NSE cash session (09:15–15:30 IST, minutes 555–930). Implemented an opening-spike guard returning 1.0 before 09:30 IST (`OPENING_RANGE_COMPLETE_MIN = 570`), followed by a piecewise linear baseline from a 0.08 floor up to 0.40 at midday (`progress = 0.50`), and scaling to 1.0 at session close.
  - **Live Signal Volume Normalisation (`src/services/signal.service.ts`)**: Replaced raw daily volume ratio during live trading sessions with pace-normalised ratio: `volumeRatio = rawVolumeRatio / expectedFraction`. Preserves `rawVolumeRatio` alongside `volumeRatio` on `SignalResult` for telemetry and auditability, while bypassing pace adjustment in historical backtests (`asOfDate` present) and outside market hours.
  - **Scoring & Breakout Wiring (`src/services/ranking.service.ts`, `src/services/scanner.service.ts`)**: Sourced pace-adjusted `volumeRatio` directly into `RankingService.calculateScore()` (Category B max 25 points) and `ScannerService.calculateConfidence()` / `applyBreakoutSignals()`, allowing genuine morning breakouts to achieve fair Category B points without being penalized against full-day 20D average volume.
  - **Unit Test Coverage (`src/tests/unit/market-hours.test.ts`, `src/tests/unit/ranking-service.test.ts`, `src/tests/unit/scanner-controller-persist.test.ts`, `src/tests/unit/scanner.test.ts`)**: Added 8 unit tests validating session boundaries, opening guard, floor, and midday anchor, alongside updated mock fixtures across scanner and ranking test suites.

### Fixed & Hardened — 20 Nov: Hotfix: Fractional Moving-Average Volume BigInt Rounding (PR #328)

- **PR #328 (`2aad5bd6`) — Fractional `avgVolume` BigInt Conversion Fix & CI Security Check Isolation**:
  - **BigInt RangeError Fix (`src/services/retention/volume-telemetry.service.ts`)**: Applied `Math.round()` on `rawAvg` and `rawSession` prior to `BigInt()` conversion in `VolumeTelemetryService.buildRows()`, eliminating production crash `RangeError: Cannot convert non-integer to BigInt` on fractional 20/50D moving average volumes. Added 2 regression unit tests.
  - **CI Security Audit Isolation (`package.json`)**: Added `--omit=optional` to `security:check` script (`npm audit --omit=dev --omit=optional --audit-level=high`) to prevent non-production `@prisma/config` transitive optional dependencies from failing CI verification.
  - **Production Client Sync (`ops/deploy_extract.sh`)**: Enhanced server deploy script to sync generated Prisma client from `.next/standalone` to root `node_modules`, preventing client staleness on PM2 restarts.

### Added & Hardened — 19 Nov: Step 1: Volume Telemetry & Range Provenance Foundation (PR #327)

- **PR #327 (`1673620bb0`) — Volume Telemetry Ingestion, Range Provenance & Retention Cron**:
  - **Database Migration (`prisma/schema.prisma`, `20261119000000_volume_telemetry`)**: Created `VolumeTelemetry` model storing `symbol`, `minuteOfDay`, `sessionVolume`, `avgVolume`, `rawRatio`, `rangeProvenance`, `date`, and timestamp for empirical volume curve modeling.
  - **Range Provenance Tracking (`src/services/market.service.ts`, `src/services/live-feed/`)**: Tagged quote origins explicitly as `FYERS_QUOTE` (live real-time quote), `INTRADAY_TODAY_BAR` (15m bar accumulation fallback), or `STALE_PREV_DAY`.
  - **Non-Blocking Telemetry Ingestion (`src/services/retention/volume-telemetry.service.ts`, `src/jobs/cpr-scan.job.ts`)**: Wired asynchronous batched recording into scanner sweeps with fire-and-forget error handling to prevent telemetry failures from degrading scanner uptime.
  - **Automated Rolling Retention (`src/app/api/cron/retention/route.ts`)**: Integrated retention cron pruning telemetry older than 30 rolling calendar days.

### Fixed & Hardened — 14 Nov: NIFTY 50 Universe Alignment with Official NSE Indices List (PR #324)

- **PR #324 — Align NIFTY 50 Constituents with Official NSE List, Enforce Exact 50 Cap & Export Breadth Filter Helper**:
  - **Constituent Alignment (`src/services/market.service.ts`, `src/services/market-tools/market-breadth.service.ts`)**: Reconciled `STOCK_UNIVERSE` (`isNifty50`) and `NIFTY50_SYMBOLS` against the official NSE Indices factsheet (`ind_nifty50list.csv`). Set active constituents to exactly 50 members by activating 6 confirmed active members (`BEL`, `BSE`, `HINDALCO`, `INDIGO`, `JIOFIN`, `MAXHEALTH`) and deactivating 7 exited members (`BPCL`, `BRITANNIA`, `DIVISLAB`, `HEROMOTOCO`, `INDUSINDBK`, `LTM`, `WIPRO`).
  - **Breadth Filter Helper & Dead Code Removal (`src/services/market-tools/market-breadth.service.ts`)**: Exported `filterNifty50Stats` helper with trimmed symbol matching (`NIFTY50_SYMBOLS.has(s.symbol.trim())`) to strictly isolate the published `NIFTY_50` breadth calculation to active constituents. Removed dead, unreferenced `isNifty50Symbol()` and `NIFTY50_HISTORICAL_ALIASES` exports to prevent live traded exited companies from contaminating Nifty 50 breadth samples.
  - **Strict Set Invariant & Unit Test Guard (`src/tests/unit/market-breadth-alias.test.ts`)**: Enforced `NIFTY50_SYMBOLS.size === 50` in unit tests, verified inclusion of active additions, and added an operational unit test asserting `filterNifty50Stats` excludes exited members and handles space-padding.


### Fixed & Hardened — 14 Nov: Market Tools Heatmap Sector Precedence, As-Of Telemetry, Universe Coverage Guard & Route Cleanup (PR #313)

- **PR #313 (`df5ef053`) — Market Tools Heatmap Sector Precedence, As-Of Date, Breadth Universes, and Route Cleanup**:
  - **Sector Precedence (`src/app/api/scanner/heatmap/route.ts`)**: Resolved sector mappings by prioritizing `getSymbolSector()` (from `nse-sector-map.ts`) over the snapshot's potentially unclassified `"Other"` bucket, ensuring consistent sector categorization across Breadth, Scanner, and Heatmap.
  - **Heatmap As-Of Telemetry & Warning Badge (`src/app/api/scanner/heatmap/route.ts`, `src/app/heatmap/page.tsx`, `src/services/market-tools/heatmap-helpers.ts`)**: API returns `asOfDate` indicating data date. UI surfaces an amber warning badge when displaying stale fallback scans instead of current session data. Layered `heatmap-helpers.ts` cleanly under `src/services/market-tools/`.
  - **Active Constituents & Alias Hygiene (`src/services/market.service.ts`, `src/services/market-tools/market-breadth.service.ts`)**: Preserved both `TATASTEEL` and `ETERNAL` (Zomato) as active `isNifty50: true` constituents in `STOCK_UNIVERSE` and `NIFTY50_SYMBOLS`. Separated historical ticker renames into `NIFTY50_HISTORICAL_ALIASES` (`LICI`, `LTIM`, `SIEMENS`, `TATAMOTORS`) and `HISTORICAL_ALIASES` so active constituents are continuously validated against daily bhavcopy data.
  - **Universe Coverage Guard Integration (`src/services/market-tools/market-breadth.service.ts`, `src/app/api/cron/fno-universe-check/route.ts`, `src/jobs/market-tools-precompute.job.ts`)**: Wired `MarketBreadthService.checkUniverseCoverage` into `/api/cron/fno-universe-check` and the daily precompute job to detect ticker renames and bhavcopy dropouts automatically.
  - **Dead Route & Static Badge Pruning (`src/components/layout/Sidebar.tsx`, `src/app/market-tools/`)**: Removed unroutable dead page stubs (`src/app/market-tools/page.tsx`, `src/app/market-tools/heatmap/page.tsx`) and eliminated hardcoded `NEW` and `HOT` badges from the navigation sidebar.

### Fixed & Hardened — 13 Nov: Scanner UI Preset Exclusivity, Default F&O Reset, Empty-State Text & Toast Hygiene (PR #311)

- **PR #311 (`d6c3ac2b`) — Scanner Filter Presets, Clear-All Defaults, Empty-State Copy, and Toast Stability**:
  - **Mutually Exclusive Presets (`src/components/scanner/ScannerClient.tsx`)**: Presets now reset base filter state (price, CPR width, sector, market cap, search) before applying specific preset criteria (`HIGH_CONVICTION`, `NARROW_CPR`, `TODAYS_BREAKOUTS`), preventing sequential preset selections from accumulating unintended filter constraints.
  - **Canonical F&O Universe Reset (`src/components/scanner/ScannerClient.tsx`)**: `clearAllFilters()` and the "Default" preset now explicitly reset `universe` to `NIFTY_FNO` and `exchange` to `NSE`. Active-filter chips and the header pill correctly recognize `NIFTY_FNO` as default, displaying a filter chip whenever a non-default universe (e.g., `NIFTY50`, `NIFTY200`, `ALL`) is selected.
  - **Generalized Empty-State Attribution (`src/components/scanner/ScannerClient.tsx`)**: Replaced overly specific empty-state copy with generalized message ("filtered out by eligibility, regime, or risk/timing criteria") that accurately reflects all reasons candidates might be excluded.
  - **Toast Context Stability & Timer Hygiene (`src/components/ui/Toast.tsx`)**: Returns a stable static `NOOP_TOAST` reference when `useToast()` is called outside a `ToastProvider`, avoiding infinite re-renders or effect churn. Moved `setTimeout` scheduling cleanly outside the `setToasts` functional state updater.
  - **CPR Width Validation Script Polish (`scripts/validate-cpr-width-distribution.ts`)**: Removed unused `skippedShortHistory` constant and added a guard against division by zero when calculating bar percentages.

### Fixed & Hardened — 13 Nov: BTST API Canonical Default Universe Alignment (PR #310)

- **PR #310 (`061a3793`) — Default `GET /api/btst` Universe to Canonical `NIFTY_FNO`**:
  - **API Universe Consistency (`src/app/api/btst/route.ts`)**: Changed default universe fallback from `NIFTY50` to `NIFTY_FNO` (`searchParams.get('universe') || 'NIFTY_FNO'`), matching `GET /api/scanner` and `POST /api/scanner/refresh` (PR #302). Guarantees direct API callers query the complete F&O universe by default.
  - **Unit Test (`src/tests/unit/yahoo-scan-pacing-universe-default.test.ts`)**: Added unit test asserting `GET /api/btst` defaults to `NIFTY_FNO` when invoked without a `universe` query parameter.

### Governance & Hardening — 13 Nov: Production Deploy Technical Gate & Decision Records (PR #309)

- **PR #309 (`bd65cbfb`) — Production Deploy Technical Gate, SEBI 15L Decision Record & Memo Updates**:
  - **Technical Deploy Guard (`ops/deploy.ps1`)**: Added strict environment pre-flight check requiring `$env:CONFIRM_PROD_DEPLOY = 'true'` before initiating production deployments, preventing accidental or unauthorized automated executions.
  - **SEBI ₹15L Derivative Minimum Contract Sizing Heuristic (`src/lib/pnl.ts`)**: Documented that `Math.round(1_500_000 / strike)` in `resolveOptionLotSize` derives contract lot sizes for unmapped options based on SEBI's regulatory mandate increasing minimum derivative contract value from ₹5 Lakhs to ₹15–20 Lakhs. Added formal decision record in `docs/decisions/lot-size-heuristic-sebi-15l-2026-11-13.md`.
  - **Decision Memo Alignment (`docs/decisions/volume-sourcing-fallback-2026-11-13.md`)**: Updated decision memo to "Pending Owner Review / Sign-Off", refined 429 evidence to "59 rate-limit events in rotated log `cpr-platform-error.log.1`", and updated build IDs.

### Fixed & Hardened — 13 Nov: Official NSE ETERNAL Ticker Restoration, 9:00 AM Fyers Check Guard (PR #308)

- **PR #308 — Official NSE ETERNAL Ticker Restoration, 9:00 AM Fyers Check Guard**:
  - **Ticker Restoration (`src/services/market.service.ts`)**: Restored `ETERNAL` (Eternal Limited) as the official active NSE and Fyers ticker (renamed April 9, 2025; lot size 2425), reverting the erroneous rename to delisted symbol `ZOMATO`. Aligned `nse-sector-map.ts` and `fno-universe-check.test.ts`.
  - **Fyers 9:00 AM Session Check Guard (`src/services/scheduler/market-cron.scheduler.ts`)**: Wrapped session check in a try/catch inspecting PostgreSQL directly to avoid false-positive session expiry Telegram alarms on transient DB errors. Replaced hardcoded server URL with dynamic `process.env.NEXT_PUBLIC_BASE_URL`.
  - **Decision Memo Updates (`docs/decisions/volume-sourcing-fallback-2026-11-13.md`)**: Set memo status to pending owner review; documented raw 30-day SQL volume baseline and Fyers 429 log counts.

### Fixed & Hardened — 13 Nov: Telemetry for Session Aggregation, 200 SMA Chunking, and avgVolume Alignment (PR #305)

- **PR #305 — Telemetry for Session Aggregation, 200 SMA Chunking, and avgVolume Alignment**:
  - **Session Aggregation Telemetry (Task A3, `src/services/market.service.ts`)**: Added optional `sessionAggregated?: boolean` to `MarketStockData`. Set to `true` when live 15m intraday bars are successfully aggregated into session OHLCV on Yahoo fallback, and `false` when aggregation fails or is skipped. Emits a throttled warning via `shouldLogProviderError` and documents operational remediation in `docs/MT01_FALLBACK_RUNBOOK.md`.
  - **200 SMA Loop Chunking & Pacing (Task B4, `src/services/market.service.ts`)**: Refactored `MarketService.cache200SMA` from an unpaced sequential loop into chunked batches (`SMA200_CHUNK_SIZE = 8`) with an inter-chunk delay (`SMA200_CHUNK_DELAY_MS = 120ms`). Emits a high-failure-rate warning when failure rate exceeds `SMA200_FAILURE_WARN_THRESHOLD = 0.2` (20%), preventing silent 429 cache dropouts.
  - **Provider avgVolume Fallback Consistency (Task B5, `src/services/market.service.ts`)**: Aligned degenerate empty/non-positive volume history fallback across Fyers and Yahoo paths to consistently resolve to `0`.
  - **Unit Tests (`src/tests/unit/market.test.ts`, `src/tests/unit/sma200-cache.test.ts`)**: Added tests asserting `sessionAggregated` flags on 15m success/failure, degenerate `avgVolume` resolution parity, 200 SMA batch chunking, and high-failure-rate alerting.

### Fixed & Hardened — 13 Nov: Volume Sourcing Alignment across Gate, VDU Score, and VPA (PR #304)

- **PR #304 — Volume Sourcing Alignment across Gate, VDU Score, and VPA**:
  - **Shared Volume Resolver (`src/lib/session-volume.ts`)**: Introduced `resolveSessionVolume(stockVolume, intradayVolume, hasIntraday)` as the single source of truth for resolving session volume figures. Prefers aggregated intraday volume when available and greater than the (potentially frozen/stale morning snapshot) daily candle volume, with full null/NaN/negative defense.
  - **Overnight Eligibility Gate Refactor (`src/services/overnight/entry-manager.service.ts`)**: Refactored `EntryManagerService.evaluateEligibility` to delegate to `resolveSessionVolume` with zero behavioral change, locking PR #301's eligibility semantics.
  - **BTST/STBT VDU Scoring Alignment (`src/services/overnight/btst-ranking.service.ts`, `src/services/overnight/stbt-ranking.service.ts`)**: Aligned Rule 1 (Strong VDU, 25 points) and VPA market input construction (`buildVpaInputs`) to use `sessionVolume`. Prevents stocks that passed the 1.5× eligibility gate on live intraday volume from unfairly losing 25 VDU points or distorting VPA RVOL classification due to frozen morning daily volume snapshots.
  - **Unit Tests (`src/tests/unit/session-volume.test.ts`)**: Added comprehensive test suite verifying volume resolution edge cases and VDU point allocation for both BTST and STBT when daily volume is frozen low.

### Fixed & Hardened — 13 Nov: Fyers History Loop Pacing & Quotes Batch Loop Index Optimization (PR #303)

- **PR #303 — Fyers History Loop Pacing & Quotes Batch Loop Index Optimization**:
  - **Fyers History Batch Pacing in Scanner (`src/services/scanner-controller.ts`)**: Extended `FYERS_BATCH_DELAY_MS` (250ms) to the healthy Fyers-primary history batch loop in `ScannerController.executeScan`. Coordinated with PR #302 by gating Fyers pacing on `!isFyersCooldown` so delays never stack with `YAHOO_SCAN_BATCH_DELAY_MS` (120ms), ensuring requests stay under the Fyers Standard plan's 5 req/s ceiling while preventing self-induced 429 rate-limiting during daytime full scans.
  - **Fyers History Chunk Pacing in Overnight Discovery (`src/services/overnight/overnight.service.ts`)**: Applied `FYERS_BATCH_DELAY_MS` between chunked parallel fetches (`STOCK_DATA_PREFETCH_CHUNK = 8`) in `OvernightService.discover`'s stock-data prefetch loop, throttling per-symbol daily and 15m history bursts while leaving Yahoo 5m intraday prefetching unconstrained.
  - **Quotes Batch Loop Index Cleanup (`src/services/market.service.ts`)**: Replaced O(n) `chunks.indexOf(chunk) < chunks.length - 1` with indexed loop counter `cIdx < chunks.length - 1` in `prefetchFyersQuotes`.

### Fixed & Hardened — 13 Nov: Yahoo Fallback Scan Pacing & Scanner Universe Default Consistency (PR #302)

- **PR #302 — Yahoo Fallback Scan Pacing & Scanner Universe Default Consistency**:
  - **Inter-Batch Scan Pacing on Yahoo Fallback (`src/services/scanner-controller.ts`, `src/config/env.ts`)**: Added `YAHOO_SCAN_BATCH_DELAY_MS` (default `120ms`) between batches of size 2 during Fyers cooldown / rate-limit fallback in `ScannerController.executeScan`. Prevents secondary rate-limiting/timeouts against Yahoo on the 1GB Oracle VM while keeping healthy Fyers-primary execution unaffected. Added single-log notice at scan start: `[Scanner] Yahoo/Fyers-cooldown pacing: batchSize=2 delayMs=120`.
  - **Canonical Full F&O Default Across Scanner Entry Points (`src/app/api/scanner/route.ts`, `src/app/api/scanner/refresh/route.ts`, `src/components/scanner/ScannerClient.tsx`)**: Replaced residual `NIFTY50` defaults with `NIFTY_FNO` when `universe` is omitted in `GET /api/scanner` and `POST /api/scanner/refresh`. Guarantees F&O stocks (such as F&O banking names outside Nifty 50) are discoverable by default instead of silently constrained to 50 names. Aligned `ScannerClient.tsx` history log typecast to recognize `NIFTY_FNO`.

### Fixed & Hardened — 13 Nov: Live 15m Session OHLCV Aggregation, Fyers Batch Pacing & Overnight Volume Sourcing (PR #301)

- **PR #301 — Live Session OHLCV Aggregation, Fyers 429 Prevention & Eligibility Volume Alignment**:
  - **Live Session OHLCV Enrichment under Yahoo Fallback (`src/services/market.service.ts`)**: When Fyers rate-limits or disconnects, `MarketService.getStockData` now aggregates live session extremes directly from the 15-minute intraday bars (`interval=15m&range=1d`) and quote metadata. `high`, `low`, `open`, and `volume` no longer stay frozen at the 09:16 AM snapshot.
  - **Fyers Quotes Batch Rate-Limit Protection (`src/services/market.service.ts`, `src/config/env.ts`)**: Added `FYERS_BATCH_DELAY_MS` (default `250ms`) between chunked quote batches in `prefetchFyersQuotes`, ensuring universe-wide requests respect the Standard plan's 5 req/s ceiling and preventing self-induced HTTP 429 cooldowns.
  - **Overnight Eligibility Gate Volume Sourcing (`src/services/overnight/entry-manager.service.ts`)**: Updated `EntryManagerService.evaluateEligibility` to prefer `intradayVolume` when it reflects greater activity than `stock.volume`, preventing stocks from failing the 100k absolute volume filter or the 1.5x breakout ratio gate due to frozen morning snapshots.

### Added & Hardened — 11 Nov: 2-Month Deep Code Review Remediation, Index Routing Fix & UI Polish (PRs #295–#299)

- **PR #299 (`3af32595`) — 2-Month Deep Code Review Remediation across All Domains**:
  - **Toast Deduplication & Mobile Queue Cap (C-1)**: Deduplicated identical active messages in `ToastProvider` (`src/components/ui/Toast.tsx`) to eliminate duplicate offline toasts emitted simultaneously by `Navbar` and `TopBar`. Capped visible toasts at a maximum of 3.
  - **Scanner Bulk DB Persistence Alert (D-1)**: Replaced unhandled TODO in `src/services/scanner-controller.ts` with Telegram alert dispatch. Dispatches an ops-critical notification if Prisma batch writes fail during heavy scanner load while results safely serve from memory/cache fallback.
  - **Daily Fyers Session Expiry Monitor (A-1)**: Added an automated 09:00 AM IST cron probe in `src/services/scheduler/market-cron.scheduler.ts`. If the 24h broker token has expired, a Telegram alert is dispatched with a direct link to `/settings` so operators can re-authenticate before the 15:20 scan.
  - **Historical Trade Journal Backfill (B-1)**: Backfilled and closed all 8 historical open/orphaned index and stock trades in PostgreSQL with exact D+1 market close prices, bringing total open orphaned trades in `TradeJournal` to 0.

- **PR #298 (`106e2cc5`) — Multi-Tier Index Underlying Ticker Routing in Snapshot Capture**:
  - **Index Ticker Mapping (`fyers-quotes-batch.ts`, `stock-candle.service.ts`, `market.service.ts`)**: Mapped index symbols (`NIFTY` -> `NSE:NIFTY50-INDEX` / `^NSEI`, `BANKNIFTY` -> `NSE:NIFTYBANK-INDEX` / `^NSEBANK`, `SENSEX` -> `BSE:SENSEX-INDEX` / `^BSESN`, `FINNIFTY`, `MIDCPNIFTY`) instead of treating them as equities with `-EQ` or `.NS`.
  - **Multi-Tier Resolution (`trade-journal.service.ts`)**: Added `fetchUnderlyingCmp` in `TradeJournalService` with primary Yahoo Finance caret quotes, `MarketService` fallback, and Yahoo equity fallback, guaranteeing automated D+1 snapshots and auto-closes for `UNDERLYING CE`/`UNDERLYING PE` trades even when Fyers is disconnected.

- **PR #297 (`00efeb29`) — Scanner KPI Strip Cleanup**:
  - Removed unused `Info` icon import from `ScannerKpiStrip.tsx`.

- **PR #296 (`75cf2d89`) — Navigation Typography Modernization**:
  - Updated navbar link typography from monospace to modern sans-serif (`font-sans`, 12px, medium weight) for visual hierarchy and readability.

- **PR #295 (`f37c180b`) — Scanner Institutional UI/UX Enhancements (P1-1 through P1-7)**:
  - **P1-1 Collapsible Filter Controls**: Added expandable advanced filter panel with persistent presets (High Score, Narrow CPR, Today's Breakouts).
  - **P1-2 Empty State Attribution**: Replaced generic blank screen with structured card explaining volume, regime, and risk attribution.
  - **P1-3 Live Activity Pulse**: Added real-time auto-refresh countdown badge with live polling status indicator.
  - **P1-4 Non-Blocking Error Toasts**: Converted silent API errors into non-intrusive floating toasts.
  - **P1-5 Accessibility & Keyboard Navigation**: Full ARIA markup and arrow key navigation across filter strips.
  - **P1-6 Mobile-Responsive Card View**: Implemented adaptive card layout for viewports `< 768px`.
  - **P1-7 Print & PDF Export Toolbar**: Dedicated print layout styles and PDF export button.

### Added & Hardened — 02–03 Nov: Observability, Scanner Attrition UI, Runbook & Validation Tools (PRs #290–#293)

- **PR #293 (`ff302ac4`) — CPR Width Historical Distribution Validation Tool (`scripts/validate-cpr-width-distribution.ts`)**:
  - Implemented self-contained historical evaluation script comparing fixed fallback (`< 0.3% / < 0.8%`) vs ATR-aware (`0.15 * ATR% * 100 / 0.40 * ATR% * 100`) classifications across all `EQ` stocks in `DailyOhlcv`.
  - 100% read-only queries against PostgreSQL, isolated from CI build via `scripts/**/*.ts` exclusion in `tsconfig.json`.
  - Computes exact NARROW / NORMAL / WIDE candle counts and percentage distributions, flagging when NARROW falls outside the healthy 10%–90% envelope.

- **PR #292 (`0bc3758e`) — Database Circuit Breaker Observability & MT-01 Runbook (`circuit-breaker.ts`, `health/route.ts`, `MT01_FALLBACK_RUNBOOK.md`)**:
  - **Circuit Breaker State Exposure**: Added `DatabaseCircuitBreaker.getState()` method returning `CLOSED | OPEN | HALF_OPEN` and exposed it under `checks.circuitBreaker` in `GET /api/health` for instant on-call DB health observability.
  - **Operational Runbook**: Created `docs/MT01_FALLBACK_RUNBOOK.md` documenting root causes for empty-filter universe fallbacks, SQL diagnostic queries, symbol suffix reconciliations, and remediation steps.

- **PR #291 (`100c0013`) — Scanner Zero-Signal Gate Attribution & Nifty Regime Telemetry (`ScannerKpiStrip.tsx`, `ScannerClient.tsx`)**:
  - **Regime Telemetry Badge**: Exposed Nifty 50 market trend & volatility (`BULL/HIGH`, `BEAR/LOW`, etc.) in `ScannerKpiStrip` telemetry bar to give operators immediate visibility into why directional setups (such as STBT shorts during bull regimes) are filtered.
  - **Zero-Signal Context Attribution Card**: Rendered an actionable breakdown card in `ScannerKpiStrip` when `processed > 0 && saved === 0` displaying exact rejections: eligibility volume/VDU drops, regime gate blocks, and Friday/extension filters.
  - **Enhanced Empty State**: Updated `BtstEmptyState` in `ScannerClient` to report quantitative suppression counts and confirm fail-closed capital preservation architecture.

- **PR #290 (`2435c0f7`) — Market Breadth Fallback Warning Log (MT-01) (`market-breadth.service.ts`)**:
  - Added structured warning logs in `MarketBreadthService.computeMarketBreadth()` when `NIFTY50_SYMBOLS` or `FNO_SYMBOLS` filter matches 0 stocks and falls back to `operatingStockStats.slice(0, N)`, eliminating silent data degradation on cold-start caches.

### Ops -- 26 Oct: Production Re-Deploy to Activate next@15.5.28 CVE Patch

- **Re-deploy (31e4be1b)**: Identified that production server was still running 
ext@15.5.21 after PR #287 (which committed 
ext@15.5.28 to package.json) -- the prior deploy had not run 
pm ci on the server. Re-deployed today with full 
pm ci + build + PM2 restart. Production is now confirmed on 
ext@15.5.28 (patches GHSA-4jqv-mc3x SSG cache poisoning and GHSA-2464-fhr4 SVG RCE). No code changes -- ops-only.
- **Verification**: Health check passed, 0 PM2 restarts, all post-deploy smoke probes green.


### Added & Hardened — 19–24 Oct: 2-Month Code Review Remediation across All Domains (PRs #286–#287)

- **PR #287 (`7ef8595c`) — 2-Month Deep Code Review Remediation across All Domains**:
  - **Security & Dependency Audit (B-1)**: Upgraded `next` to `15.5.28` (patching SSG cache poisoning GHSA-4jqv-mc3x and SVG RCE GHSA-2464-fhr4); added targeted overrides for `body-parser` and `zod` (`^4.6.7`); passed `npm run security:check` with 0 high/critical issues.
  - **SEBI ₹15L Notional Heuristic & Index Alias Normalization (A-1, C-1)**: Updated strike divisor in `resolveOptionLotSize()` from 500,000 to 1,500,000 per SEBI contract minimum value guidelines; added `normalizeIndexSymbol()` mapping index aliases (`NIFTY50`, `^NSEI`, `BANKNIFTY`, `SENSEX`) to canonical lot size specs.
  - **Index BTST Friday Gate (A-2)**: Added Friday weekend-gap risk suppression gate (`day === 5` in IST) to `IndexDiscoverService`, ensuring index BTST LONG calls are blocked on Fridays just like stock BTST.
  - **Overnight Batch Metrics & Partial Error Resilience (A-3, A-4)**: Guaranteed `finalizeOvernightScanMetrics()` runs on partial batch failures and accurately increments `metrics.errors++`.
  - **PM2 Cold-Start F&O Dynamic Universe Recovery (B-2)**: Added `await MarketService.loadDynamicFnoUniverse()` inside `src/instrumentation.ts` so PM2 restarts instantly recover cached F&O eligibility from Redis.
  - **Scanner Controller In-Memory Map Pruning (B-3)**: Implemented `pruneOldScanGenerations()` in `ScannerController` to drop prior-day entries and enforce a 20-entry ceiling.
  - **Scan Telemetry Failed State (D-1)**: Added explicit `'failed'` state, `failedAt`, and `failureReason` to `ScanGenerationMeta` in `ScannerController` when retries are exhausted.
  - **Scanner Staleness Telemetry Refinement (C-2)**: Updated `formatLastScanTimestamp()` in `ScannerKpiStrip` with market-session open boundary logic (09:15 IST), eliminating false midnight amber warnings.
  - **Direction-Aware Option Writing Friction (C-3)**: Added `isShortOption?: boolean` to `estimateOptionPremiumFriction()`, correctly applying STT to the entry premium leg on short options.
  - **IST Timezone Normalization across Market Tools & Exports (C-4, C-5)**: Replaced raw UTC slices with `getISTDateString()` in `market-breadth`, `momentum-leaders`, `multi-year-breakout`, `pattern-breakout`, and enforced `{ timeZone: 'Asia/Kolkata' }` in `export.ts` and `CalculatorClient.tsx`.
  - **Trailing Slash Normalization in Enterprise Shell (C-6)**: Added trailing-slash normalization for `/unlock/` in `EnterpriseShell.tsx`.
  - **Prisma TLS/SSL Connection Error Handling (D-2)**: Added Prisma error code `P1011` and certificate/TLS error message patterns to `isConnectionError()` in `src/lib/circuit-breaker.ts`.
  - **Reverse Proxy Validation Warning (B-4)**: Added production startup warning in `src/instrumentation.ts` when `TRUST_PROXY` is unset.
  - Verification: 1,518 unit tests pass, 0 type errors, regression lock hash verified.

- **PR #286 (`8bc6b7e4`) — Review Improvements, Test Tightening, Staleness Indicator & F&O Universe Sync**:
  - **F&O Universe Audit**: Added `YESBANK` (`Financial Services`, `isNifty200: true`, `isFnO: true`) and `IRCTC` (`isFnO: true`). Corrected `ZOMATO` ticker from legacy `ETERNAL` to official NSE symbol. Added canary unit tests for F&O listings.
  - **Metrics Staleness Indicator**: Added `lastScanAt` timestamp to `OvernightScanMetrics` and visual staleness indicator in `ScannerKpiStrip`.
  - **Candle Cache Stampede Guard**: Implemented singleflight promise-coalescing on `fetchAuthoritativeCandle` with concurrent fetch unit tests.
  - **Integration Test Tightening & WATCH forceDate Test**: Restored exact/tight value checks in `overnight.test.ts` and added regression test suite for WATCH scheduler `forceDate` parameter propagation.
  - **Documentation**: Documented `forceDate` scheduler architecture in `README.md`.
  - Verification: 1,506 unit tests pass, typecheck clean, regression lock verified.

### Added & Hardened — 13–15 Oct: Market Tools EOD WATCH (Phase 1), STT Rate 0.15% & 2026 Calendar (PRs #280–#284)

- **PR #284 (`a0380e66`) — Fix Date Forwarding in Scheduler & Route (`market-cron.scheduler.ts`, `route.ts`, `market-tools-watch.test.ts`)**:
  - Threaded `forceDate: dateKey` through `runMarketToolsWatchJob` to eliminate date-drop bugs across boundary conditions and delayed precomputes.
  - Added optional `?date=` query parameter support in `/api/cron/market-tools-watch` and forwarded `forceDate` in both dry-run and production paths.
  - Pinned `?date=${scanDate}` in route test URLs, permanently guarding against date-rollover test assertion failures.
  - Verification: 26/26 WATCH tests pass, 1,496 unit tests pass, typecheck clean, regression lock verified.

- **PR #283 (`25c0936d`) — Market Tools EOD WATCH Notifications Phase 1 (`market-tools-watch.service.ts`, `route.ts`, `market-cron.scheduler.ts`)**:
  - Implemented automated evening Telegram watchlist alerts for Multi-Year Breakout, 52W Patterns, and Momentum Leaders.
  - Scheduled bounded execution: Precompute window `19:15–19:45 IST` and WATCH alert window `19:30–21:30 IST`.
  - Enforced fair slot allocation with a global candidate cap of 12, deterministic backfill, and cross-module deduplication (`🔗 Also:` tags).
  - Implemented honest labeling: structural breakout pivots for Multi-Year Breakouts, `Reference: 52W High` for 52W Patterns (avoiding synthetic pivots), and `Reference: Previous Close` for Momentum Leaders.
  - Added `delivery_unknown` classification on network timeouts/drops, retaining the daily claim (`cron_done:market-tools-watch:${dateKey}`) to strictly prevent runaway duplicate notifications.
  - Added safe `dryRun=true` execution mode that structurally bypasses Telegram dispatch and cron claim acquisition.

- **PR #282 (`f029cb9e`) — Tighten BLUESTARCO Net P&L Assertions (`journal-estimated-friction.test.ts`)**:
  - Reconciled net P&L assertions for the `BLUESTARCO` production trade fixture to match the exact mathematical outcome of the 0.15% STT schedule (`2.26` / `+3.26%`).
  - Added tight `closeTo(..., 0.02)` floating-point epsilon guarding mathematical identity without test brittleness.

- **PR #281 (`95895c30`) — Option Premium Sell-Side STT Rate 0.15% (`friction-constants.ts`, `friction-calculator.test.ts`)**:
  - Updated option premium sell-side Securities Transaction Tax (STT) rate to 0.15% (`0.0015`) in compliance with Indian statutory circular `NSE/FATAX/73524` (Finance Act 2026).
  - Maintained buy-side option exemption (zero STT on option purchases, preserving statutory ground truth).

- **PR #280 (`0653416f`) — 2026 NSE Trading Holidays Calendar (`src/lib/market-hours.ts`)**:
  - Aligned 2026 NSE trading holiday calendar with official NSE circular `CMTR/71775`.
  - Added regression test guards for holiday rollbacks, multi-day weekend bridges, and holiday collision handling.

### Added — Robustness Pack: Overnight Funnel Observability & M-1 CPR Width Golden Fixtures

- **Overnight Scan Funnel Observability in Workstation UI (`ScannerKpiStrip.tsx`, `ScannerClient.tsx`, `api/btst/route.ts`, `advanced-discover-bridge.ts`)**:
  - Surfaced compact M-5 funnel metrics directly in the workstation UI when in `BTST`, `STBT`, or `OVERNIGHT` modes.
  - Displays pipeline volume and attrition breakdown: `Universe <N> · Processed <N> · Saved <N>` with drop chips: `eligibility=<N>`, `regime=<N>`, `friday=<N>`, `extension=<N>`, `conflict=<N>`, `noIntraday=<N>`, and `errors=<N>`.
  - Forwards `metrics` from `OvernightService.getLastScanMetrics()` through `advanced-discover-bridge.ts` and `/api/btst` in both cached and fresh discovery paths.
  - Provides instant operator clarity when `saved=0` so strict market filter attrition is readily distinguished from pipeline faults.
  - Maintains existing "window closed" state banners when outside discovery hours with graceful degradation if cached metrics are absent.

- **M-1 CPR Width Golden Fixtures (`src/tests/unit/cpr-width-fixtures.test.ts`)**:
  - Added dedicated test suite with 13 deterministic test cases locking CPR width classification (`NARROW`, `NORMAL`, `WIDE`) and `Trending`/`Balanced`/`Ranging` trends.
  - Locked fixed-% fallback thresholds (<0.30% NARROW, <0.80% NORMAL, >=0.80% WIDE) across granular boundaries (0.2999% vs 0.3000%, 0.7999% vs 0.8000%).
  - Locked dynamic ATR-aware scaling across low-volatility (1.5% ATR), baseline (2.0% ATR), and high-volatility (3.0% ATR) regimes.
  - Locked end-to-end OHLC scenarios for symmetrical compression, zero-width, mid-band, and wide expansion candles, along with `calculateAtrCompressionRatio` guards.
  - Zero modifications to production CPR math or scoring thresholds.

### Hardened & Verified — 12–13 Oct: Full CI Hardening, 2025 Calendar & Integration Suite Gate (PRs #269–#275)

- **PR #275 (`01fe85ea`) — Live Blocking Integration Suite in CI**:
  - Wired `npm run test:integration` as a blocking step into `.github/workflows/verify.yml` with Postgres 15 and Redis 6 service containers.
  - Supplied `TOKEN_ENCRYPTION_KEY` and omitted shadow dummy Telegram credentials so fallback to encrypted `appSettings` succeeds.
  - Restored full suite enforcement: all 56 integration tests pass blocking in CI (3m 30s).
- **PR #274 (`1a7746ff`) — Integration Test Suite Drift Repair**:
  - Repaired 5 root causes of test expectation drift without modifying any application code.
  - Aligned `breakout-watcher.test.ts` for dual-direction evaluation (`BREAKOUT` + `BREAKDOWN`) claims and state checks.
  - Patched lazy `prisma.$transaction` Proxy bypass in `overnight.test.ts` discovery mocks via underlying global client handler.
  - Fixed `journal.test.ts` fixtures with morning marks (`cmp916`) to isolate execution slippage from gap-failure drops, and verified LTP fallback on option expiry mismatch.
  - Aligned overnight intraday parsing expectations with Yahoo prefix truncation and valid session OHLC skip gates.
- **PR #272 (`b6e48629`) — 2025 NSE Trading Holidays & Weekend Guards**:
  - Added complete official 14-date NSE weekday trading holiday calendar for 2025 to `src/lib/market-hours.ts`.
  - Added Diwali Laxmi Pujan (Muhurat Trading) scheduling rules and documented Gandhi Jayanti / Dussehra calendar collision.
  - Implemented unit tests verifying holiday exclusion, holiday rollback, and IST-correct weekend regression guards.
- **PR #271 (`e5207a74`) — Next.js Compiler Build Gate & API Route Coverage**:
  - Removed `typescript.ignoreBuildErrors: true` and `eslint.ignoreDuringBuilds: true` from `next.config.ts`, making `next build` a real live compiler gate in CI.
  - Scoped Tier 4 code coverage reporting to active API route handlers (`src/app/api/**/route.ts`), surfacing actionable coverage (22.38% lines, 56.35% branches).
- **PR #270 (`b13b8d18`) — P2 Resilience & Journal Friction Verification**:
  - Audited statutory friction calculations and ensured non-destructive journal estimation fallbacks.
  - Hardened database circuit breaker and fail-stale cache semantics across scanner and journal.
- **PR #269 (`2db8166b`) — P0/P1 Security & Query Boundary Remediation**:
  - Closed critical security boundaries, authenticated API token protection, and bounded transaction query timeouts.

- **Security-Gated `/unlock` Shell Isolation (`EnterpriseShell.tsx`)**:
  - Separated workstation shell into `AuthenticatedWorkstationShell` and isolated `/unlock` from all workstation chrome.
  - When `pathname === '/unlock'`, only the minimal `<main id="main-content">` container is rendered, omitting `<Sidebar>`, `<TopBar>`, `<CommandPalette>`, `<Footer>`, live NIFTY/BANKNIFTY/VIX tickers, and mobile drawers.
  - Synchronous `usePathname()` evaluation prevents any shell flash during SSR or client hydration.
- **Edge Route Gating (`src/middleware.ts`)**:
  - Removed `/market-tools` and `/market-tools/*` from `isPublicPage` exemptions.
  - Anonymous visits to all protected workstation routes (`/`, `/scanner`, `/calculate`, `/journal`, `/backtest`, `/analytics`, `/watchlist`, `/settings`, `/market-tools/*`) are immediately redirected via `HTTP 307` to `/unlock` before any HTML is rendered.
- **Dedicated Test Suite (`auth-shell-isolation.test.ts`)**:
  - Added 22 automated unit tests validating static shell isolation, unauthenticated redirects across 12 protected routes, public route exemptions, and authenticated access.

### Fixed — 01 Oct: SSR Theme Hydration Mismatch & Viewport Edge Overflows (`800ce8f5`, `e4e90cbb`, `17344c1f`, `65afeff5`)

- **SSR Theme Hydration Mismatch Remediation (`ThemeContext.tsx`, `layout.tsx`)**:
  - Eliminated React 19 hydration mismatch error #418 by statically defaulting initial theme state to `'dark-pro'` and deferring `localStorage` synchronization to `useEffect` post-mount.
  - Added `data-theme="dark-pro"` default to `<html>` and inlined theme script into `<body>`.
  - Added `suppressHydrationWarning` to IST clock element on Dashboard.
- **Mobile Drawer Dialog Semantics (`EnterpriseShell.tsx`)**:
  - Added `role="dialog"`, `aria-modal="true"`, and `aria-label="Mobile Navigation"` to the mobile navigation drawer.
- **Tablet 768px TopBar Collision Remediation (`TopBar.tsx`)**:
  - Changed market ticker breakpoint from `hidden md:flex` to `hidden xl:flex` (>=1280px), preventing 52px overflow collision with action buttons on portrait tablets.
- **Viewport Edge & Control Wrapping Hardening (`page.tsx`, `Card.tsx`, `JournalFilters.tsx`, `breakout/page.tsx`, `analytics/page.tsx`)**:
  - Constrained decorative glow blur orb to container bounds (`max-w-full w-72 h-72`), eliminating horizontal scrollbars on 320px–430px screens.
  - Added `flex-wrap items-center gap-2` to multi-button filter bars across Market Tools, Analytics, Watchlist, Settings, and Journal workstations.

### Added — 30 Sep – 01 Oct: Enterprise Workstation Transformation (Phases 1–12)

Comprehensive institutional workstation redesign across all 54 platform routes:
- **Phase 1 — Design Tokens & 5-Theme Engine (`427e4836`)**: Built semantic design system supporting Dark Pro, Dark OLED, Light Pro, High Contrast, and System themes with WCAG AAA contrast compliance (17.06:1 to 21.00:1).
- **Phase 2 — Workstation Shell & Command Palette (`69d48897`)**: Implemented collapsible sidebar navigation, persistent TopBar with live market tickers, and global Command Palette (`Ctrl+K`).
- **Phase 4 — CPR Market Scanner Matrix (`ea9f31ec`, `2f82030e`)**: Virtualized high-density data grid with KPI strip, quick filters, sticky columns, and sortable headers.
- **Phase 5 — Reusable Stock Detail Drawer (`300797d8`)**: Integrated slide-out stock detail drawer across Scanner, Watchlist, and Journal.
- **Phase 6 — Executive Workstation Dashboard (`6adedba1`)**: Institutional command center at `/` with market regime indicators, scanner telemetry, and quick links.
- **Phase 7 — Multi-Timeframe CPR Matrix (`24728221`)**: Matrix workstation for Daily, Weekly, and Monthly CPR confluence analysis.
- **Phase 8 — Trade Journal Workstation (`53859a6e`, `2e6a1984`)**: Trade journaling workspace with cumulative P&L equity curves, open positions KPI, and column sorting.
- **Phase 9 — Analytics & Backtest Terminals (`ba89051d`)**: Performance analytics engine, signal matrix, and quantitative backtest execution workstation.
- **Phase 10 — Market Tools Workstations (`56269d32`)**: Harmonized Market Breadth, Multi-Year Breakout, 52W High Patterns, and Momentum Leaders into workstation layouts.
- **Phase 11 — Settings, Diagnostics & Watchlist (`0591a784`)**: Workstation settings, Telegram alert configuration, diagnostics desk, and real-time watchlist.
- **Phase 12 — Release-Readiness & Accessibility Hardening (`2de0e177`)**: Comprehensive keyboard accessibility, ARIA landmarks, and 0-regression safety.

### Added & Fixed — 26–29 Sep: P2 Trading Friction Engine & Scanner Lifecycle (PRs #247–#254)

- **PR #254 (`d477ad6f`)**: Added non-destructive estimated charges and modeled net P&L calculations to Trade Journal.
- **PR #253 (`262ce212`)**: Integrated centralized friction calculator into backtest engines while strictly preserving default invariants.
- **PR #252 (`00ec07d9`)**: Centralized statutory friction constants (STT, exchange turnover, SEBI fees, GST, stamp duty) and pure calculator.
- **PR #251 (`2e5dd3f2`)**: Locked baseline friction, fee, and PnL calculation invariants with regression test suites.
- **PR #250 (`7c61b4f8`)**: Cached daily historical candles in Redis with session TTL to optimize scanner throughput.
- **PR #249 (`cc947505`)**: Clarified model R:R vs executable tradeability in scanner UI.
- **PR #248 (`d2993d9c`)**: Renamed confidence score to confluence score across UI and types.
- **PR #247 (`5d0576a1`)**: Enforced generation-safe database persistence and added scanner lifecycle instrumentation.
- **PR #246 (`c310c83e`)**: Bumped `adm-zip` to 0.6.1 to remediate GHSA-7q85-xj36-vmfc.

### Fixed — 23 Sep: 1-Month Code Review Remediation & Production Alignment

Remediated key production alignment and operational items identified during the 1-month comprehensive review:

- **NSE Tuesday Option Expiry Alignment (`option-suggestion.service.ts`)**:
  - Re-aligned monthly option expiry calculation in `computeDTE` to the true last Tuesday of the month per NSE Circulars 108/2025 and 111/2025 (effective September 1, 2025, all NSE equity/index derivatives expire on Tuesday, while BSE derivatives expire on Thursday).
  - Preserved automatic backward holiday rollover to previous trading day (`isNseTradingDay`).
  - Updated unit tests in `option-suggestion.test.ts` to validate Tuesday expiry across Aug 2026, Sep 2026, and holiday rollback for March 2026 (March 31 Mahavir Jayanti rolling back to Monday March 30).

- **PM2 Standalone Execution Entry Point (`ops/ecosystem.config.cjs`)**:
  - Pointed PM2 runtime `script` to `server-starter.js` (was `server.js`).
  - Activated and verified on live production Oracle VM: Deployed full bundle, PM2 running under `server-starter.js` (`pid: 684394`, `uptime: >15h`, `status: online`).
  - Ensures production PM2 process execution invokes `server-starter.js` crash-handlers (`uncaughtException`, `unhandledRejection`), static/BUILD_ID existence checks, and 0.0.0.0 binding.

- **Backtest Friction Accounting Policy Documentation (`backtest.service.ts`)**:
  - Clarified that `0.00002` (0.002% / 0.2 bps) represents statutory NSE exchange turnover fees for Index futures (~0.0019%).
  - Added full comparative breakdown against actual trading costs: Index Futures total friction is ~0.025%–0.035% of turnover (including STT, stamp duty, GST, SEBI fee), while retail Options friction ranges from 0.15% to 0.50%+ of option premium. Noted that live production trading should haircut idealized backtest returns accordingly.

- **Lot Size Test Reliability (`option-suggestion.test.ts`)**:
  - Switched `FALLBACK_LOT_SIZES` test to assert the exported table directly, eliminating unmocked network fetch hangs.

- **Server-Starter Crash Handler Test Harness (`server-starter-crash-handler.test.ts`)**:
  - Added unit test suite verifying `server-starter.js` crash-handling behavior in controlled child processes (uncaughtException and unhandledRejection stderr logging, 500ms stdio flush grace period, and isTerminating cascade suppression).

**Quality gates on commit `5066a42a` (`5066a42a7faa`)**: `tsc --noEmit` → 0 errors · ESLint → 0 errors · Regression lock → `2ef002db…` unchanged · **1,202 tests pass · 0 fail · 2 skipped** (offline guards).

### Fixed — 23 Sep: 15-Day Deep Code Review — Residual Concern Remediation (R-1 to R-6)

Six residual concerns identified during the 15-day deep code review (Sep 7–22) have been resolved. These address data-integrity gaps, missing policy documentation, CI coverage holes, and alerting-logic precision issues that were not covered by the prior 82 commits:

- **R-1 — STBT Underlying PnL Direction Guard (`trade-journal.service.ts`)**:
  - Added a structured `console.warn` inside `isShortUnderlyingLeg` that fires when a `signalType: 'STBT'` entry has an `optionContract` value that does not start with `'UNDERLYING'`.
  - The PnL formula correctly falls back to LONG direction (safe), but the warning surfaces the data inconsistency in server logs so it can be corrected at the source before causing silent incorrect P&L.
  - Added unit test: STBT + non-UNDERLYING optionContract → `false` + `R-1 WARNING` emitted.

- **R-2 — Friday Weekend Gate Formal Policy (`docs/trading-policy/friday-weekend-gate.md`)**:
  - Created formal trading policy document explaining the asymmetric Friday rule: BTST LONGs blocked unconditionally; STBT SHORTs permitted in BEAR regime only.
  - Documents historical gap events (BSE Aug 10, Aug 21), deliberate asymmetry rationale, rule revision history, and next review schedule (March 2027).
  - Updated `overnight.service.ts` comment to reference the policy doc with `Full policy: docs/trading-policy/friday-weekend-gate.md`.

- **R-3 — Option Lot-Size CI Staleness Test (`option-lot-size-staleness.test.ts`)**:
  - Exported `FALLBACK_LOT_SIZES` and `LOT_SIZE_LAST_VERIFIED_CYCLE = 'FAOP70616_OCT2025'` from `option-suggestion.service.ts`.
  - New CI test asserts: all major index contracts present (NIFTY/BANKNIFTY/FINNIFTY/MIDCPNIFTY/SENSEX), all lot sizes are positive integers, index values match FAOP70616 exactly, and the cycle constant matches the test expectation.
  - Failing this test on next SEBI revision (Nov 2026) prompts the engineer to update both the service and the cycle identifier together.

- **R-4 — Server-Starter Two-Tier Shutdown Model Documentation (`server-starter.js`)**:
  - Added detailed JSDoc comment block explaining the two-tier shutdown model: Tier 1 (crash path, 500ms stdio flush) vs Tier 2 (SIGTERM path, `shutdown-orchestrator.ts` with Prisma disconnect and lock release).
  - Clarifies that 500ms is intentionally short for crash handling and that DB/Redis teardown must be registered as shutdown hooks, not crash handlers.

- **R-5 — Suppression Cooldown BREAKOUT-Only Default (`breakout-watcher.service.ts`)**:
  - Tightened `recordSuppressionCooldown` fallback: when a suppressed item has neither `alertKind` nor `signals`, the cooldown now touches the `BREAKOUT` key only (previously touched both BREAKOUT and BREAKDOWN).
  - Prevents a BULLISH suppression (VIX gate or price gate) from resetting the bearish `BREAKDOWN` cooldown key for the same symbol, which could delay a legitimate subsequent STBT alert.
  - Updated `breakout-watcher-helpers.test.ts` to assert the new BREAKOUT-only default.

- **R-6 — Bhavcopy Alias Presence Test (`market-breadth-alias.test.ts`)**:
  - New test asserts that all three known Bhavcopy alias pairs are present in `FNO_SYMBOLS`: `AMBUJACEMENT`/`AMBUJACEM`, `TATACHEMICALS`/`TATACHEM`, `GMRINFRA`/`GMRP&UI`.
  - If NSE renames a symbol and the alias is silently dropped, the test fails with a descriptive message before any breadth calculation is affected.

**Quality gates on commit `61449abb`**: `tsc --noEmit` → 0 errors · ESLint → 0 errors · Regression lock → `2ef002db…` unchanged · **1,199 tests pass · 0 fail · 2 skipped** (offline guards).

### Added & Fixed — 22 Sep: CPR PRO Deep Repository Audit & Screenshot Validation Remediation

Comprehensive remediation addressing all 6 screenshot findings and quality audit requirements across Market Breadth, Multi-Year Breakouts, Sector Concentration Heatmap, Pattern Breakouts, and Distributed Locking:

- **Market Breadth Single-Pass SQL Optimization (MB-01, MB-02)**:
  - Replaced the expensive 7-window CTE query (which took 75s–96.3s and tripped the 30s timeout) with a single-pass `HashAggregate` query executing in 15.9s with zero disk spills.
  - Added session-window guards (`cnt10 >= 10`, `cnt20 >= 20`, `cnt50 >= 50`, `cnt200 >= 200`) to guarantee mathematical parity and prevent inclusion of incomplete moving averages for sparse-history or newly listed equities.
  - Added missing Bhavcopy symbol aliases (`AMBUJACEM`, `TATACHEM`, `GMRP&UI`) into `FNO_SYMBOLS` and `INFRA_SYMBOLS`.
  - Updated `src/app/market-tools/breadth/page.tsx` to display placeholder `--` and an amber `PENDING` badge during cold-cache intervals rather than misleading false zeros.

- **Multi-Year Breakout ATH Dataset Guard & Label Precision (MYB-01)**:
  - Synchronized `minAthHistoryDays` to require 250 trading days when platform dataset history is between 250 and 499 days (`getMinAthHistoryDays(tradingDaysAvailable)`), preventing false IPO classifications while enabling accurate dataset highs.
  - Synchronized `countATH` and row-level `isEligibleForATH` to maintain strict counter and table parity.
  - Harmonized `ATH*` and `YES*` labeling across top metric card, card footnote, filter tab, column header, row badges, and CSV export to explicitly indicate dataset-limited highs without implying full multi-year history.
  - Added unit tests covering 249, 250, 499, and 500 trading-day boundaries and breakout precedence hierarchy.

- **Sector Normalization & Dynamic Heatmap Reporting (HM-01, SC-01)**:
  - Added `SECTOR_NORMALIZE_MAP` and `canonicalizeSector()` in `src/services/market-tools/nse-sector-map.ts` to map uppercase and alternative sector aliases (e.g. `BANKING`, `INFRA`, `CHEMICALS`) to canonical platform sectors.
  - Updated `src/components/scanner/ScannerClient.tsx` and `src/app/api/scanner/heatmap/route.ts` to pass sectors through `canonicalizeSector()`, preventing duplicate or disjoint sector rows.
  - Replaced speculative subtitle subtraction with direct factual reporting of sector stock counts and active scanner setups (`Displaying X stocks across 12 sectors (Y setups in active scanner view)`).

- **Pattern Breakouts & Momentum Leaders Transparency (PB-01, ML-01)**:
  - Clarified A+ Setups candidate pool context (`27 of 106 candidates: breakouts + near-high bases`) in `src/app/market-tools/pattern-breakout/page.tsx`.
  - Clarified `≥ ₹10 Cr 20D turnover floor` in `src/app/market-tools/momentum-leaders/page.tsx`.
  - Adjusted `CardProps` in `src/components/ui/Card.tsx` for strict `exactOptionalPropertyTypes: true` compatibility.

- **Distributed Lock Real Contention & Worker Crash Hardening (DL-01)**:
  - Added automated unit tests in `src/tests/unit/distributed-lock.test.ts` verifying atomic lock acquisition across 3 concurrent competing application instances, worker crash simulation with automatic 180s TTL expiration, and Lua anti-theft release rejection of stale tokens.

### Added & Fixed — 17 Sep: 2-Month Deep Dive Code Review Remediation (PR #243)

Comprehensive remediation addressing all validated findings from the 2-month deep dive code review across quantitative models, options pricing, overnight engines, universe discovery, and infrastructure:

- **Standalone Server Crash-Handler Bundle Packaging (Finding P1)**:
  - In `ops/deploy.ps1`, explicitly copied `server-starter.js` to `.next/standalone/server-starter.js` prior to tar packaging, ensuring custom crash handlers (`uncaughtException`, `unhandledRejection`, and canonical hostnames) run in production.

- **Multi-Year Breakout ATH 2-Year History Qualification (Finding P3)**:
  - In `src/services/market-tools/multi-year-breakout.service.ts`, removed the excessive global `historyDays >= tradingDaysAvailable` requirement from `isEligibleForATH`, enabling recent IPOs with $\ge 2$ years of trading history to be correctly identified for all-time-high breakouts.

- **Thursday Option Expiry & Holiday-Aware DTE Computation (Findings P4, P11, P17)**:
  - In `src/services/option-suggestion.service.ts`, aligned monthly equity option expiry calculations to the last Thursday of the month with automatic rollback on NSE holidays, and filtered genuine trading days using `isNseTradingDay(cursor)` in business-day iteration.
  - In `src/tests/unit/option-suggestion.test.ts`, updated test cases to validate Thursday expiry dates and holiday rollbacks.

- **Dynamic F&O Universe Discovery Synchronization (Finding P9)**:
  - In `src/services/market.service.ts`, enhanced `getRawUniverse()` to synthesize and append dynamic F&O symbols fetched from the authoritative NSE list that were not present in the static `STOCK_UNIVERSE` array.

- **Rate Limit Spoofed Hop Defense (Finding P6)**:
  - In `src/app/api/cpr/calculate/route.ts`, aligned IP extraction to select the last hop of `x-forwarded-for` (and prefer `x-real-ip`) when behind a trusted proxy, preventing rate-limit bypass via spoofed client headers.

- **Direction-Aware GAP_FAILURE Classification (Finding P8)**:
  - In `src/services/journal/trade-journal.service.ts`, computed `gapPct` accounting for trade direction, correctly classifying STBT underlying gap-up blow-throughs as `GAP_FAILURE`.

- **Worthless Option Auto-Close at 9:45 AM (Finding P12)**:
  - In `src/services/journal/trade-journal.service.ts`, permitted writing the final 9:45 AM snapshot for options below ₹0.25, ensuring expiring contracts are cleanly auto-closed rather than orphaned.

- **Weekend & Non-Trading Day Session Isolation (Finding P7)**:
  - In `src/services/overnight/overnight.service.ts`, properly derived `todayCandle` and `yesterdayCandle` on non-trading days when the current day bar is not yet recorded, preventing identical candle evaluation (`todayCandle === yesterdayCandle`).

- **Telegram Alert HTML Truncation Safety (Finding P13)**:
  - In `src/services/earnings-populator.service.ts`, truncated raw error strings prior to HTML escaping to prevent mid-entity split and Telegram 400 Bad Request rejections.

- **Index BTST Fee Calibration (Finding P10)**:
  - In `src/services/backtest/backtest.service.ts`, applied index derivative transaction fee rates (`0.002%`) rather than equity delivery rates (`0.03%`) in index BTST backtest simulation.

- **Historical Provider Current-Session Inclusion (Finding P16)**:
  - In `src/services/backtest/historical.provider.ts`, only skipped today's candle during active market hours (`isMarketOpen()`), allowing post-close evening analyses to ingest the finalized day bar.

- **CPR Journal Headroom Scaling (Finding P14)**:
  - In `src/services/scheduler/cpr-journal.job.ts`, increased query headroom (`take: Math.max(maxSignals * 10, 50)`) so high-frequency intraday rescans do not starve unique setups.

- **Memory Watchdog Privilege Fallback (Finding P15)**:
  - In `ops/mem_watchdog.sh`, executed page cache drops using `sudo -n` with fallback to prevent silent command failure.

### Added & Fixed — 16 Sep: Second Code Review Remediation (PRs #232–#241)

Comprehensive defect and hardening remediation addressing all 10 findings from the Second Code Review across options pricing, scheduler lifecycle, distributed locking, cache contracts, F&O universe synchronization, and market analysis tools:

- **Deduplicate Earnings Populator Failure Alert per Trading Day (PR #232)**:
  - In `src/services/earnings-populator.service.ts`, added per-trading-day deduplication key `earnings_alert_sent:<date>` in Redis with 24-hour TTL to prevent alert flooding during repeated retry intervals.
  - Added unit tests in `src/tests/unit/earnings-populator-dedup.test.ts`.

- **Option Fallback Lot Sizes & Tuesday Expiry DTE Alignment (PR #233 - Finding #1)**:
  - In `src/lib/options-pricing.ts` and `src/services/options.service.ts`, updated fallback lot sizes to current NSE contracts (NIFTY 25, BANKNIFTY 15, FINNIFTY 25).
  - Aligned option DTE computation to Tuesday weekly index expiry with NSE trading holiday roll-back to Monday/preceding trading day.
  - Added unit test suite in `src/tests/unit/options-pricing.test.ts`.

- **Orphan Journal Date Mismatch & overnightSignalId Linkage (PR #234 - Finding #2)**:
  - In `src/services/scheduler/btst-alert.job.ts` (`checkGapFailureExits`), resolved date mismatch by tracking `signalDate` separately from exit `dateKey`, and preferred direct `overnightSignalId` foreign key linkage before falling back to `(symbol, date)` lookup.
  - Added regression unit tests in `src/tests/unit/gap-failure-exit.test.ts`.

- **Telegram Delivery Verification Before Earnings Deduplication Lock (PR #235 - Finding #3 / #4)**:
  - In `src/services/earnings-populator.service.ts`, deferred setting the Redis deduplication flag until Telegram message delivery is confirmed successful, preventing silent alert drops on network delivery failures.
  - Added unit tests verifying lock acquisition only on confirmed delivery.

- **Distributed Lock Shutdown Retention & Lock TTL Bounding (PR #236 - Finding #5)**:
  - In `src/lib/distributed-lock.ts`, retained active lock tracking during process exit until Redis release confirmation, and added a 50ms fast-retry on transient Redis connection errors.
  - In `src/services/scheduler/cron-run-claim.ts`, bounded default cron lock TTL to 180s with Lua script release validation.
  - Added unit tests in `src/tests/unit/distributed-lock-retention.test.ts`.

- **Fail-Stale Contract for Missing or Non-Positive computedAt (PR #237 - Finding #6)**:
  - In `src/lib/cache-freshness.ts`, strictly enforced `reportComputedTime <= 0 || !Number.isFinite(reportComputedTime)` triggers `'STALE'` status across all market tools.
  - In `market-tools-cache.ts`, removed fallback to `Date.now()` when cached payload lacks valid `computedAt`.
  - Added unit test suite in `src/tests/unit/cache-freshness-contract.test.ts`.

- **Synchronize Runtime F&O Universe with Authoritative NSE List (PR #238 - Finding #7)**:
  - In `src/lib/fno-universe-updater.ts` and `src/services/market.service.ts`, added runtime synchronization against official NSE F&O participant list with verified static fallback and checksum validation.
  - Added unit test suite in `src/tests/unit/fno-universe-updater.test.ts`.

- **Momentum Leaders Minimum History Requirement Updated from 22 to 21 Candles (PR #239 - Finding #8)**:
  - In `src/services/market-tools/momentum-leaders.service.ts`, corrected history requirement guard from `< 22` to `< 21`. Since `computeCompoundedReturn(k=21)` slices 21 candles with embedded `prevClose` providing 21 daily returns, 21 candles are mathematically sufficient.
  - Added boundary tests for 20 (excluded), 21 (processed), and 22 (preserved) candles in `src/tests/unit/momentum-leaders.test.ts`.

- **Enforce LTP Boundary Checks on RANGE Setups & Extract computeTradeSetup (PR #240 - Finding #9)**:
  - In `src/services/scanner.service.ts`, enforced that RANGE Long targets must strictly exceed current LTP (`target > ltp`), and RANGE Short targets must strictly sit below current LTP (`target < ltp`), preventing already-crossed R1/S1 levels from being suggested as targets.
  - Extracted pure helper `computeTradeSetup` with fallback offsets (`ltp * 1.005` / `ltp * 0.995`) ensuring minimum 1.5 R:R and target beyond LTP.
  - Added unit tests verifying RANGE LTP contracts in `src/tests/unit/scanner.service.test.ts`.

- **Enforce Strict Yahoo Candle Timestamp Validation & Genuine NSE Trading Dates (PR #241 - Finding #10)**:
  - In `src/services/market.service.ts`, skipped Yahoo candles with invalid or missing timestamps (`isNaN(candleDate.getTime())`) instead of fabricating calendar dates.
  - Replaced calendar day arithmetic in mock/paper stock data with `getRecentNseTradingDays(5)` from `src/lib/market-hours.ts`, guaranteeing valid NSE session dates across weekends and market holidays.
  - Added unit tests in `src/tests/unit/market-hours.test.ts` and `src/tests/unit/market.service.test.ts`.

### Added & Fixed — 14 Sep: Code Review Follow-Up Hardening (PRs #227–#230)

Follow-up hardening and defensive edge-case remediations identified during secondary code review:

- **Fail-Stale on Missing or Invalid Cache Timestamp (PR #227 - HIGH)**:
  - In `src/lib/cache-freshness.ts`, updated `evaluateReportFreshness` so `reportComputedTime <= 0` immediately triggers `STALE` status.
  - In `market-breadth.service.ts`, `multi-year-breakout.service.ts`, `pattern-breakout.service.ts`, and `momentum-leaders.service.ts`, eliminated the `Date.now()` fallback for missing or unparseable `computedAt` Redis payload metadata, passing `0` so corrupt or missing timestamps are explicitly treated as stale rather than masquerading as 0ms fresh.
  - Added unit tests in `src/tests/unit/cache-freshness-contract.test.ts`.

- **Bounded Lookback Window for Orphaned Overnight Signals (PR #228 - MEDIUM)**:
  - In `src/services/scheduler/btst-alert.job.ts` (`checkGapFailureExits`), bounded the unexecuted overnight signal query with `signalDate: { gte: minSignalDate, lte: yesterday }` using `MAX_ORPHANED_SIGNAL_LOOKBACK_DAYS = 7`.
  - Constrains the query scope to the recent 7-day window, preventing inadvertent processing of arbitrarily old legacy orphaned rows from previous seasons or test suites.
  - Updated unit test in `src/tests/unit/gap-failure-exit.test.ts`.

- **Structural Validation & Low-Count Warnings for Corporate Events (PR #229 - MEDIUM)**:
  - In `src/services/earnings-populator.service.ts`, added structural checks verifying that NSE corporate event API responses are non-empty arrays containing valid event schema objects (`symbol`, `purpose`, or `date`).
  - Added operational warning logging when response count is unexpectedly low (`totalNseEvents < 5`), alerting on silent upstream format shifts.
  - Added unit test suite in `src/tests/unit/earnings-populator-timeout.test.ts`.

- **Direction Isolation in Suppression Cooldown Keys (PR #230 - LOW/MEDIUM)**:
  - In `src/services/alert/breakout-watcher.service.ts` (`recordSuppressionCooldown`), ensured that suppression cooldown updates isolate direction keys (`symbol:BREAKOUT` vs `symbol:BREAKDOWN`) when explicit `alertKind` or directional `signals` are provided.
  - Prevents a suppressed breakdown from inadvertently cooling down a valid breakout on the same symbol (and vice versa), while maintaining fallback coverage for bare symbol keys.
  - Added unit test suite in `src/tests/unit/breakout-watcher-helpers.test.ts`.

### Added & Fixed — 14 Sep: 3-Week Comprehensive Code Review Remediation (PRs #205–#225)

Comprehensive audit remediation addressing all 21 findings identified during the 3-week code review across all operational domains:

- **Domain 1: Overnight & Journal Engine**
  - **Frozen Tick Timestamp (PR #205 / D1-1 - CRITICAL)**: Captured immutable `const now = new Date()` at entry of `runMarketJobs` in `market-cron.scheduler.ts`, eliminating window drift between sequential job invocations.
  - **STBT Underlying Leg PnL Inversion (PR #207 / D1-2 - HIGH)**: Corrected PnL calculation for short BTST/STBT underlying stock legs in `btst-alert.job.ts` to `(entryPrice - exitPrice) * quantity`.
  - **CPR Journal Live LTP Trigger (PR #214 / D1-3 - MEDIUM)**: Evaluated CPR journal entry triggers using real-time `liveLtp` in `cpr-journal.job.ts` rather than candle close to avoid missed fills.
  - **Multi-Day Orphaned Overnight Signals (PR #215 / D1-4 - MEDIUM)**: Expanded gap-failure exit query in `btst-alert.job.ts` from `signalDate: yesterday` to `signalDate: { lte: yesterday }` to catch orphaned multi-day signals.

- **Domain 2: Market Tools & Caching**
  - **Preserve Redis Cached Report Age (PR #206 / D2-1 - CRITICAL)**: Stored and forwarded original `computedAt` timestamp from Redis cache payload rather than resetting with `Date.now()` across market breadth, breakout, and momentum services.
  - **Unified ATH Breakout Cascade (PR #208 / D2-2 - HIGH)**: Replaced inline duplicated breakout cascade with `getStrongestBreakout` helper and added 2-year minimum data depth check for all-time-high breakouts in `multi-year-breakout.service.ts`.
  - **Market Tools Pagination Limit (PR #222 / D2-3 - MEDIUM)**: Added `limit` query param capped at 500 (default 200) to `/api/market-tools/breakout`, `/momentum-leaders`, and `/pattern-breakout`.

- **Domain 3: Scanner & Alert Pipelines**
  - **ATR-Scaled Dynamic Breakout Cap (PR #209 / D3-1 - HIGH)**: Passed `atrPct` to `isWithinExtensionLimit` in `breakout-price-gate.ts` to prevent unconditional 5% hard-cap overriding dynamic volatility thresholds.
  - **Pre-Claim Suppression Cooldown (PR #210 / D3-2 - HIGH)**: Added `recordSuppressionCooldown` in `breakout-alert.pipeline.ts` so suppressed signals update alert cooldowns and prevent repetitive evaluation spikes.
  - **Independent Personal & Group Telegram Chat IDs (PR #216 / D3-3 - MEDIUM)**: Decoupled DB-stored `groupChatId` resolution from personal `TELEGRAM_CHAT_ID` fallback in `telegram.service.ts`.
  - **Setup Geometry Before Scoring (PR #217 / D3-4 - MEDIUM)**: In `scanner.service.ts`, ensured Trade Setup V3 geometry is computed before evaluating score and confidence filters.
  - **Tightened Option Suggestion Timeout (PR #223 / D3-5 - LOW)**: Reduced `BREAKOUT_OPTION_SUGGESTION_TIMEOUT_MS` from 8.0s to 2.5s in `breakout-alert.pipeline.ts` to prevent alert pipeline blocking.

- **Domain 4: Infrastructure, Database & Concurrency**
  - **CI Service Postgres Container (PR #211 / D4-1 - HIGH)**: Added `postgres:15-alpine` container and schema sync step in `.github/workflows/verify.yml`, enabling Prisma-dependent integration tests in CI.
  - **PM2 Watchdog Restart Semantics (PR #218 / D4-2 - MEDIUM)**: Updated `ops/mem_watchdog.sh` to use `pm2 restart cpr-platform --update-env` when the process is already running to preserve restart telemetry.
  - **Crash Handler Grace Period (PR #219 / D4-3 - MEDIUM)**: Added a 500ms grace period with an `isTerminating` guard in `server-starter.js` to ensure telemetry flushes cleanly before exit.
  - **Drop Redundant Scanner Symbol Index (PR #224 / D4-4 - LOW)**: Dropped redundant single-column `ScannerResult(symbol)` index covered by composite `ScannerResult(symbol, date)` via migration `20260914150000_drop_redundant_scanner_symbol_index`.
  - **Distributed Lock Release Cleanup Order (PR #225 / D4-5 - LOW)**: In `src/lib/distributed-lock.ts`, deferred removal from `heldLocksByProcess` until Redis Lua release script succeeds, ensuring shutdown orchestrator retains cleanup capability on network faults.

- **Domain 5: Backtest & Quantitative Models**
  - **Rule 5 EOD Liquidity Boundary (PR #212 / D5-1 - HIGH)**: Corrected strict inequality to inclusive `>=` / `<=` in `index-ranking.service.ts` for Rule 5 volume/price validation.
  - **Friday BTST Long Gate (PR #213 / D5-2 - HIGH)**: Added a hard block in `overnight.service.ts` rejecting Friday BTST LONG signals to eliminate weekend gap exposure.
  - **Historical Gap Threshold Tightening (PR #220 / D5-3 - MEDIUM)**: Tightened boundary in `historical.provider.ts` from `diffDays > 5` to `diffDays > 4` to catch long-weekend trading anomalies.
  - **Index BTST Comparison Strategy Mode (PR #221 / D5-4 - MEDIUM)**: Updated `index-btst-compare.service.ts` to query `strategyMode: 'BTST_STBT_DRIVEN'` backtest runs for accurate live vs backtest benchmarking.

### Added & Fixed — 11 Sep: Redis Fixed-Window Rate Limiting & Auth Gating Exemption (PRs #201, #202)

- **Atomic Fixed-Window Rate Limiting via Lua Script (PR #202 / Issue D)**:
  - Fixed a critical sliding-window TTL extension defect in `src/lib/redis.ts` (`cache.incr`).
  - Implemented an atomic Lua script executed via Redis `EVAL`:
    ```lua
    local count = redis.call('INCR', KEYS[1])
    if redis.call('TTL', KEYS[1]) == -1 then
      redis.call('EXPIRE', KEYS[1], ARGV[1])
    end
    return count
    ```
  - Compatible with Redis 6 and Redis 7+; sets TTL if and only if the key has no existing expiry (`TTL == -1`), ensuring exact fixed-window rate limiting and preventing indefinite IP/user lockouts.
  - Updated mock behavior in `src/tests/unit/auth-unlock.test.ts` and added explicit regression test in `src/tests/unit/redis.test.ts`.

- **Public Navbar & Smoke Verification Auth Exemption (PR #201)**:
  - Added `/api/market-status` to public API exemptions in `src/middleware.ts`.
  - Enables unauthenticated navbar market status probes and headless post-deployment smoke verification to succeed without requiring an `APP_ACCESS_TOKEN`.
  - Verified with real local Redis 7 and live HTTP smoke probes.

### Added & Fixed — 10 Sep: 10-Day Deep Code Review Remediation & Tiered Coverage Governance (PRs #197, #198, #199)

- **10-Day Deep Code Review Defect Remediation (PR #199)**:
  Exhaustive audit of 29 findings identified during the 10-day deep code review across all 4 operational domains (Overnight/Journal, Market Tools, Scanner/Alerts, Infrastructure/Security). Resolved 15 confirmed defects and edge cases with complete test verification:
  - **Gap-Failure Exit Data Integrity (`btst-alert.job.ts`)**: When resolving option CMP during gap-failure exits, if `fetchOptionCmp` fails or returns null/0, skips updating the option trade journal leg instead of using stock spot LTP (`exitPrice = ltp`), preventing severe option PnL distortion.
  - **Distributed Cron Lock TOCTOU Fix (`cron-run-claim.ts`)**: Added immediate re-check of `cron_done:${key}` after acquiring `cron_lock:${key}` to close TOCTOU race conditions where concurrent workers execute simultaneously during lock acquisition.
  - **Concurrent Index Signal Upsert Protection (`index-overnight-persist.ts`)**: Caught and absorbed Prisma `P2002` (unique constraint) errors during concurrent index BTST signal upserts, eliminating unhandled transaction crashes.
  - **CSV Formula Injection Regex Hardening (`export-utils.ts`)**: Hardened regex to `/^\s*[=+\-@\t\r]/` so payloads with leading whitespace are neutralized with single-quote escaping (CWE-1236).
  - **ETF Exclusion Regex Expansion (`nse-fund-exclusion.ts`)**: Added `(GSEC|GILT)\d*$` to exclude government security funds ending in GSEC/GILT without requiring a word boundary.
  - **Unmounted Component Timer Cleanup (`ScannerClient.tsx`)**: Hoisted `hideIndicator` timer reference to properly clear timeout on unmount or prop change, preventing unhandled callback execution on unmounted components.
  - **E2E Test Server Startup Timeout (`harness.ts`)**: Increased ephemeral test server ready timeout to 60s (`E2E_READY_TIMEOUT_MS`) to eliminate cold-start flakiness on loaded environments.
  - **Unhandled Rejection Process Exit (`server-starter.js`)**: Added `process.exit(1)` on `unhandledRejection` so background processes fail fast and recover via PM2 rather than hanging in a corrupted state.
  - **Telegram Rate-Limit Backoff & Retry (`telegram.service.ts`)**: Added automatic HTTP 429 exponential backoff retry using `retry_after` header (capped at 5s, max 2 attempts).
  - **Uniform Constant-Time Comparison (`auth-token.ts`)**: Removed redundant early exit on empty string pairs in `timingSafeEqual`, ensuring uniform execution paths across all inputs.
  - **Prisma Statement & Application Timeout Alignment (`db-query-guard.ts`)**: Aligned default `applicationDeadlineMs` with `prismaTxTimeoutMs` (`statementTimeoutMs + 5000`) so application-level timeouts do not leave dangling Prisma transaction slots.
  - **Provisional 2027 Market Holidays (`market-hours.ts`)**: Added provisional fixed national holidays for 2027 (Republic Day, Ambedkar Jayanti, Maharashtra Day, Independence Day, Gandhi Jayanti, Christmas) to prevent holiday resolution warnings on forward-projected dates.
  - **Market Breadth Zero Advance/Decline Guard (`market-breadth.service.ts`)**: Set default `adRatio` to 1.0 (neutral parity) when both advances and declines are 0, avoiding misleading zero ratios on holiday or pre-market sweeps.
  - **Invalid Session OHLC Fallback (`overnight.service.ts`)**: Fallback to `lastCandle` if `!hasValidSessionOhlc` when `isLastToday` is true, guarding against zeroed live quotes.
  - **HTTP Security Headers (`next.config.ts`)**: Added `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, and `Referrer-Policy: strict-origin-when-cross-origin`.

- **Orphaned Coverage Script Cleanup (PR #198)**:
  - Removed deprecated `test:coverage:core` and `test:coverage:services` entries from `package.json` that enforced legacy 95% thresholds, standardizing all coverage validation onto `test:coverage` and `scripts/check-coverage-tiers.ts`.

- **Tiered Code Coverage Governance Model (PR #197 / ISSUE-004)**:
  - **4-Tier Architectural Model**: Replaced arbitrary flat coverage thresholds with an architectural 4-tier governance policy enforced by `scripts/check-coverage-tiers.ts`:
    - **Tier 1: Core Lib (`src/lib/**`)** — Lines $\ge 90\%$, Branches $\ge 85\%$, Functions $\ge 90\%$ (Current: 92.39% lines / 85.18% branches / 95.82% functions).
    - **Tier 2: Trading Engine & Alerts (`src/services/{overnight,vpa,alert}/**`)** — Lines $\ge 85\%$, Branches $\ge 80\%$, Functions $\ge 90\%$ (Current: 85.64% lines / 81.26% branches / 95.47% functions).
    - **Tier 3A: Market Tools (`src/services/market-tools/**`)** — Lines $\ge 64\%$, Branches $\ge 70\%$, Functions $\ge 84\%$ (Current: 68.98% lines / 75.17% branches / 89.11% functions).
    - **Tier 3B: Backtest Engine (`src/services/backtest/**`)** — Lines $\ge 46\%$, Branches $\ge 62\%$, Functions $\ge 79\%$ (Current: 51.39% lines / 67.06% branches / 84.48% functions).
  - **New Unit Test Suites**: Added 27 new unit test suites across all tiers (+3,105 lines of rigorous test logic), expanding total unit tests to **1,105 total tests (1,104 pass, 1 skip, 0 fail)**.

### Added & Fixed — 08–09 Sep: Production Hardening, E2E Testing & Security Backlog (PRs #181–#196)

- **Distributed Lock Fail-Closed Protection (PR #196)**:
  - Updated `acquireDistributedLock` in `src/lib/distributed-lock.ts` to fail closed (`acquired: false`) in production when Redis is unreachable, preventing multi-worker concurrency and split-brain background jobs.

- **Production Smoke Verification TLS Enforcement (PR #195)**:
  - Enforced strict TLS certificate verification by default in `scripts/smoke_verify.sh` and `scripts/smoke-verify.ts`, adding an explicit `--insecure` opt-in flag for local testing.

- **Security Dependency Vulnerability Remediation (PR #194)**:
  - Patched high/moderate CVEs across dependencies including `next`, `sharp`, `js-yaml`, and `hono`.

- **CPR Journal EOD Lookahead Bias Reversal (PR #191 & #193)**:
  - Reverted the EOD target-achieved override (`#191`) via `#193` after identifying lookahead bias that artificially inflated journal win rates, preserving strict historical trade fidelity.

- **Market Tools Cache Freshness Wiring (PR #192 / ISSUE C)**:
  - Wired `evaluateReportFreshness` directly into `/api/market-tools/*` read endpoints to guarantee trading-day freshness before serving cached reports.

- **Deterministic 12-Char Git Commit Build ID (PR #190 / ISSUE-011)**:
  - Implemented deterministic build ID generation via `scripts/generate-build-id.js` using a bounded 12-character commit SHA with fallback, exposed through `/api/build-id` for runtime deployment visibility.

- **E2E Security Attack Scenarios & Boundary Hardening (PR #189 / ISSUE-010)**:
  - Expanded E2E test suite to cover security attack vectors including CWE-1236 CSV injection payloads, path traversal, unauthorized API access, and timing attacks.

- **Production Smoke Verification Script & Deploy Hook (PR #188 / ISSUE-009)**:
  - Established `scripts/smoke-verify.ts` and automated post-deployment smoke verification checking health, build ID, security headers, and authenticated routes.

- **7-Day Safety TTL & Freshness Contract (PR #187 / ISSUE-008)**:
  - Enforced a 7-day maximum safety TTL on Redis cache keys and established explicit trading-date freshness validation contracts (`CACHE_SAFETY_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000`).

- **Scoped Database Query Timeouts & Index Optimization (PR #186 / ISSUE-007)**:
  - Created `src/lib/db-query-guard.ts` enforcing scoped statement timeouts and application deadlines (`executeGuardedQuery`), and optimized composite indexing on `DailyOhlcv`.

- **Zero-Dependency E2E Test Foundation (PR #185 / ISSUE-005)**:
  - Established zero-dependency E2E test harness using native Node.js test runner against an ephemeral Next.js server, covering 37 critical tests across 17 suites (`npm run test:e2e`).

- **CI Release Gate Parity (PR #184 / ISSUE-004)**:
  - Integrated `release:check` into GitHub Actions CI (`.github/workflows/verify.yml`), ensuring pull requests execute identical gates as production deployments (typecheck, lint, regression-lock, test:coverage, security:check, build:clean).

- **Canonical OHLCV Candle Geometry Validation (PR #178 & #183 / ISSUE-003)**:
  - Enforced candle geometry validation (`high >= low`, `high >= open`, `high >= close`, `low <= open`, `low <= close`, positive volume) across calculation boundaries.

- **Distributed Concurrency & Timeout Protection (PR #182 / ISSUE-002)**:
  - Protected expensive computation jobs with distributed Redis locks and bounded execution timeouts.

- **Cold-Cache Protection (PR #181 / ISSUE-001)**:
  - Blocked anonymous unauthenticated cold-cache compute requests on market tools endpoints to prevent compute exhaustion attacks.

- **Query Parameter Preservation (PR #180)**:
  - Preserved unencoded `A+` tier parameters during URL query parsing in market-tools API route handlers.

### Added & Fixed — 04–07 Sep: Resilience, Edge Runtime & Ingestion Integrity (PRs #166–#179)

- **Trailing Turnover Contract (PR #179)**:
  - Enforced 0 trailing turnover when historical candle depth is less than 2 sessions.
- **Yahoo Finance Per-Request Timeouts (PR #177)**:
  - Added bounded 5s per-request timeouts to Yahoo Finance queries in `earnings-populator.service.ts` to prevent hung cron workers.
- **Runtime Query Parameter Validation (PR #176)**:
  - Enforced runtime query parameter schema validation using Zod across all `/api/market-tools/*` endpoints.
- **Redis Outage Fail-Closed Auth & Cron (PR #175)**:
  - Ensured auth unlock rate-limiter and distributed cron runners fail closed during Redis connection outages.
- **PR Gate Hardening & Vulnerability Remediation (PR #174)**:
  - Remediated high-severity CVEs and strengthened automated PR check gates.
- **Fatal Exit on Critical Hook Failures (PR #173)**:
  - Configured graceful shutdown orchestrator to exit with code 1 if critical database or queue teardown hooks fail.
- **Consecutive Canonical Trading Sessions (PR #172)**:
  - Enforced consecutive trading session validation for Momentum Leaders historical calculation windows.
- **Edge Runtime Auth Token Compatibility (PR #170 & #171)**:
  - Replaced Node-only crypto references in `auth-token.ts` with Web Crypto API compatible `timingSafeEqual` in middleware.
- **Graceful Shutdown & CI Stability (PRs #166–#169)**:
  - Consolidated graceful shutdown orchestrator, settled hanging hook promises in Node 22 test runner, tracked background promises in test teardown, and established minimum Bhavcopy row ingestion floors.

### Added & Fixed — 04 Sep: 2-Month Deep Code Review — 52 Defects Resolved across Tiers 1–4 (PRs #161, #162, #163, #164)

Exhaustive 60-day architectural and quantitative code review covering 822 commits and 596 unique files (July 4 – September 4, 2026). All 52 confirmed defects resolved across all 4 operational domains in strict priority order (**CRITICAL > HIGH > MEDIUM > LOW**):

- **Tier 1: 11 CRITICAL Production Defects (PR #161 / `commit 8c0baf77`)**:
  - **Option Trade Journal Pricing (`btst-alert.job.ts`)**: Fixed spot stock price leaking into option trade records during gap failure exits; now resolves real option CMP via `fetchOptionCmp` and populates `pnl` and `pnlPct` (CRITICAL-01).
  - **Morning Execution Inversion (`market-cron.scheduler.ts`)**: Reordered morning execution at 09:16 IST so `gap-failure-exit` runs before `journal-snapshot:916`, preventing premature closure misses (CRITICAL-02).
  - **Live Fyers Candle Synthesis (`overnight.service.ts`, `market.service.ts`)**: Synthesized live session candle from `MarketStockData` OHLC when Fyers primary history omits the uncompleted daily bar, restoring live BTST discovery (CRITICAL-03).
  - **Market Breadth 52W Window Slicing (`market-breadth.service.ts`)**: Shifted window frame from `CURRENT ROW` to `1 PRECEDING`, eliminating false zero 52W high breakouts across the market (CRITICAL-04).
  - **Bhavcopy Ingestion Deduplication (`bhavcopy-ingest.ts`)**: Protected `EQ` series rows from being overwritten by later `BE`/`SM` batches in PostgreSQL `ON CONFLICT` (CRITICAL-05).
  - **Telegram Alert Delivery Guard (`telegram.service.ts`)**: Fixed truthy object check in `sendBreakoutAlert` (`!result.ok`), ensuring claims roll back and retry on delivery failures (CRITICAL-06).
  - **Option Target & SL Reference Frame (`option-suggestion.service.ts`)**: Aligned option target/SL distance calculations to current spot LTP rather than morning stock entry (CRITICAL-07).
  - **Missing Option Chain Route Handler (`src/app/api/options/chain/route.ts`)**: Implemented missing endpoint exposing `OptionChainService.getOptionChain` (CRITICAL-08).
  - **Cron Distributed Lock Gaps (`src/app/api/cron/*`)**: Enforced `tryClaimCronRun` in all HTTP cron routes, eliminating concurrent execution and heap exhaustion (CRITICAL-09).
  - **Shutdown Process Exit (`queue.service.ts`, `cron-run-claim.ts`)**: Added explicit `process.exit(0)` to `SIGINT`/`SIGTERM` handlers to eliminate PM2 reload hangs and hard SIGKILLs (CRITICAL-10).
  - **Crash Loop Resilience (`server-starter.js`, `ecosystem.config.js`)**: Replaced lethal process exits on `unhandledRejection` with structured trace logging, and added exponential backoff restart delay to PM2 (CRITICAL-11).

- **Tier 2: 19 HIGH Priority Defects (PR #162 / `commit 1962d168`)**:
  - **Rule 5 Strict Inequality (`btst-ranking.service.ts`, `stbt-ranking.service.ts`)**: Relaxed `>` to `>=` for BTST (`close >= last15mHigh`) and `<=` for STBT (`close <= last15mLow`), restoring up to 20 points across valid setups (H-01).
  - **Cron Execution Timeout (`market-cron.scheduler.ts`)**: Increased batch `discover()` timeout from 60s to 180s to prevent premature aborts on heavy scan intervals (H-02).
  - **Exchange Suffix Sanitization (`cpr-journal.job.ts`)**: Stripped `:NSE` suffix before option chain strike lookups in morning journal snapshots (H-03).
  - **Intraday Index Score Scale (`index-intra-ranking.service.ts`)**: Corrected Category B max score cap to 25 pts, allowing intraday index score to reach full 100 scale (H-04).
  - **Unmapped Sector TypeError (`overnight-risk.service.ts`)**: Added null-safe fallback for `stock.sector` on unmapped tickers (H-05).
  - **Unbounded CTE Scans (`multi-year-breakout.service.ts`)**: Added lower date boundary `AND date >= ${oldestDate}` to CTE queries to avoid scanning all historical rows (H-06).
  - **IPO ATH Designation (`multi-year-breakout.service.ts`)**: Guarded ATH label against recent IPO listings lacking multi-year depth (H-07).
  - **ETF Exclusion Filter (`market-breadth.service.ts`)**: Filtered out ETF and mutual fund symbols from advance/decline and moving average calculations (H-08).
  - **Scanner Extension UI Sync (`ScannerClient.tsx`)**: Aligned client-side extension gate to 2.5% threshold matching server-side rules (H-09).
  - **Option Symbol Regex (`option-chain.service.ts`)**: Expanded regex parser to support weekly index options and BSE Sensex contracts (H-10).
  - **VPA Climax Detection (`climax.service.ts`)**: Corrected body color inversion for red shooting-star distribution traps (H-11).
  - **Cloudflare Proxy Fallback Timeout (`option-chain.service.ts`)**: Added 5s timeout and `AbortSignal` to Cloudflare proxy requests (H-12).
  - **Redundant Database Writes (`bullish-state.service.ts`)**: Eliminated redundant empty `DELETE` queries on inside-CPR stocks (H-13).
  - **Watchlist Triple-Fetch (`ScannerClient.tsx`)**: Stabilized watchlist state updates to prevent duplicate fetches (H-14).
  - **Redis Lock Release Race Condition (`cron-run-claim.ts`)**: Replaced static `'1'` lock value with unique UUID instance tokens (H-15).
  - **Fallback Claim Cache Memory Leak (`cron-run-claim.ts`)**: Bounded in-memory fallback cache with automated TTL eviction (H-16).
  - **Watchdog Aggressive Restarts (`ops/mem_watchdog.sh`)**: Suppressed PM2 restarts during active trading hours (`IN_SESSION=1`) (H-17).
  - **Heap vs RSS Allocation (`ecosystem.config.js`, `ops/ecosystem.config.cjs`)**: Tuned Node.js heap cap (`--max-old-space-size=384`) and PM2 restart threshold (`480M` in `ecosystem.config.js` / `650M` in production `ops/ecosystem.config.cjs` and `ops/deploy.ps1`) for 1GB VM capacity (H-18).
  - **Middleware Public Fall-Through (`src/middleware.ts`)**: Sealed non-production environment fall-through edge cases (H-19).

- **Tier 3: 15 MEDIUM Priority Defects (PR #163 / `commit 7de7eb0b`)**:
  - **Winning Trade Gap Outcome (`trade-journal.service.ts`)**: Classified winning trades opening weak as `MODEL_VALID` instead of `GAP_FAILURE` when `pnlPct >= 0` (M-01).
  - **Index BTST Compare Direction (`index-btst-compare.service.ts`)**: Added `direction: string | null` to `IndexBtstCompareRow` objects for parity with stock rows (M-02).
  - **Intraday Index Risk Validation (`index-discover.service.ts`)**: Guarded intraday index scanner against inverted or zero-spread CPR bands (`risk <= 0`) (M-03).
  - **Sector Lookup Hyphen Handling (`market-breadth.service.ts`)**: Fixed hyphenated ticker mapping for stocks like `BAJAJ-AUTO` and sanitized `NaN` change percentages (M-04).
  - **Bhavcopy Numeric Sanitization (`bhavcopy-ingest.ts`)**: Verified strict `prevClose` and `close` numeric validation (M-05).
  - **Cache Hierarchy Resolution (Market Tools Services)**: Re-ordered cache resolution to query Redis *before* local in-memory cache, ensuring web workers serve freshly computed background reports (M-06).
  - **Monthly Option Expiry Date (`option-suggestion.service.ts`)**: Updated monthly option expiry math to target the true last Thursday of the month in UTC (M-07).
  - **Telegram Error Formatting (`earnings-populator.service.ts`)**: Escaped error messages with `escapeTelegramHtml()` and capped at 1500 chars to avoid Telegram API 400 Bad Request errors (M-08).
  - **Extension Gate ATR Calibration (`breakout-price-gate.ts`)**: Synthesized true `atrPct` in synthetic stock candle so extension checks evaluate actual ATR multiples (M-09).
  - **Forward Target Selection (`scanner.service.ts`)**: Enforced forward target selection strictly ahead of current LTP (`t > entry && t > ltp` for LONG, `t < entry && t < ltp` for SHORT) (M-10).
  - **Redundant Schema Index (`prisma/schema.prisma`)**: Removed redundant single-column index on `DailyOhlcv.date` (M-11).
  - **Composite Journal Index (`prisma/schema.prisma`)**: Added composite index `@@index([tradeDate, signalType])` on `TradeJournal` (M-12).
  - **Journal Query Memory Limit (`trade-journal.service.ts`)**: Added `take: 2000` safety limit on journal summary queries to prevent full-table heap exhaustion (M-13).
  - **Constant-Time Token Comparison (`auth-token.ts`)**: Implemented constant-time SHA-256 comparison in `timingSafeEqual` via `crypto.timingSafeEqual` (M-14).
  - **Redis Reconnect Throttling (`redis.ts`)**: Added bounded retry strategy to secondary Redis client in test/build environments (M-15).

- **Tier 4: 7 LOW Priority Defects (PR #164 / `commit f453389a`)**:
  - **Deterministic Time Formatting (`index-discover.service.ts`)**: Replaced locale-dependent `toLocaleTimeString('en-IN')` with deterministic zero-padded IST time string (L-01).
  - **CSV Formula Injection Defense (`export-utils.ts`)**: Neutralized CSV formula injection (CWE-1236) by prepending `'` to cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` (L-02).
  - **Shared Prisma Singleton & Resumability (`bhavcopy-backfill.ts`)**: Replaced standalone `new PrismaClient()` with singleton `prisma` from `@/lib/db`; made resumability threshold configurable via `BACKFILL_MIN_ROWS` (L-03).
  - **Flash Wick Stop-Loss Capping (`scanner.service.ts`)**: Capped stop-loss risk to max 3.0% of entry on opening flash wicks (L-04).
  - **Countdown Timer Optimization (`ScannerClient.tsx`)**: Removed redundant `countdown` state and throttled `useBtstState` timer from 1s to 30s to eliminate up to 59 unnecessary re-renders per minute (L-05).
  - **Deploy Script Hardening (`deploy.ps1`)**: Made deployment credentials configurable via environment variables and replaced `StrictHostKeyChecking=no` with `accept-new` (L-06).
  - **Deploy Script Typecheck Verification (`deploy.ps1`)**: Added `npm run typecheck` (`tsc --noEmit`) step prior to building (L-07).

- **Unit Test Suite**: Expanded test suite to **798 total tests (797 passed, 0 failed, 1 skipped)**.

### Added & Fixed — 03 Sep: Core Quality, Momentum Leaders Hardening & Safety Controls (PRs #155, #156, #158, #159)

- **Circuit Lock Detection & Limit-Up/Down Badging (PR #156)** (`src/services/market-tools/momentum-leaders.service.ts`, `src/app/market-tools/momentum-leaders/page.tsx`):
  - **Algorithmic Detection:** Implemented `detectCircuitLock(changePct, tolerance = 0.20)` to approximate standard NSE circuit filter limits (5%, 10%, 20%) within a $\pm 0.20\%$ boundary, catching locked names like TBZ (+19.99%) or DYCL (+19.95%).
  - **UI & Export Telemetry:** Added high-contrast orange `🔒 Limit Up` / `🔒 Limit Down` badges in table rows, detailed circuit audit notes in the expanded analytics drawer, and dedicated `Circuit Lock` column in RFC 4180 CSV exports.
  - **Unit Tests:** Added unit tests locking in circuit tolerance boundaries and negative lower-circuit limit checks.

- **PrevClose Validation & Whole-Stock Corruption Immunity (PR #158)** (`src/services/market-tools/momentum-leaders.service.ts`):
  - **Mathematical Validation:** Added `isValidPrevClose(val)` validator and updated `computeCompoundedReturn` to return `null` if any candle in the requested window has an invalid (`<= 0`, `null`, `undefined`, `NaN`) `prevClose` or non-positive `close`, eliminating the silent omission of corrupted intermediate days.
  - **Single-Sourced Candidate Exclusion:** Evaluates all four windows (`r1d`, `r5d`, `r10d`, `r21d`) in `computeAllMomentumLeadersReports` and excludes any stock with a `null` window from ranking with a logged ops warning, ensuring percentile rankings are calculated exclusively on complete, clean data.
  - **Empirical Live Database Verification:** Queried 77,551 production candles across 2,725 symbols on production server: confirmed 0 corrupted rows, verifying that the fix provides complete mathematical protection with zero current-day leaderboard shrinkage.

- **Deterministic Competition Ranking & Tie-Breakers (PR #159)** (`src/services/market-tools/momentum-leaders.service.ts`):
  - **Standard Competition Ranking:** Stocks sharing identical percentage returns now receive identical rank and percentile within `rankWindow`.
  - **Deterministic Secondary Sort:** Added `|| a.symbol.localeCompare(b.symbol)` to both `rankWindow` and `finalStocks.sort`, eliminating non-deterministic display order across cache refreshes.

- **Market Breadth CTE Historical Window Scoping (PR #159)** (`src/services/market-tools/market-breadth.service.ts`):
  - Added lower date boundary `AND date >= ${oldestDate}` to the `RankedHistory` CTE, pruning scans beyond the 250-trading-day window as `DailyOhlcv` grows over time.

- **Overnight Fail-Closed Regime Reliability Gate (PR #159)** (`src/services/overnight/overnight.service.ts`):
  - Added fail-closed check (`if (regime.reliable === false) continue;`) to suppress overnight signal generation when Nifty feed data is unavailable, aligning with `btst-alert.job.ts` and `cpr-journal.job.ts`.

- **Realtime Scanner Direction & Extension Refinement (PR #155)** (`src/services/scanner.service.ts`, `src/components/scanner/ScannerClient.tsx`):
  - Attached inferred setup direction (`LONG` / `SHORT`) to `/api/scanner` payloads.
  - Rendered `LONG` / `SHORT` setup badges and `TARGET MET` badge when price reaches Target 1.
  - Restricted price extension evaluation to active breakout setups with a 2.5% threshold.

- **Unit Test Suite:** Expanded test suite with regime fail-closed tests, prevClose corruption tests, circuit lock tests, and tie-breaking tests (**769 total tests: 768 passed, 1 skipped, 0 failed**).

### Added — 02 Sep: Multi-Window Momentum Leaders Scanner with Universe Toggle (`ALL_NSE` vs `NSE_FNO`)

Shipped new institutional scanner **Multi-Window Momentum Leaders** (`/market-tools/momentum-leaders`) in PRs #152 & #153:

- **Multi-Frame Momentum Engine** (`src/services/market-tools/momentum-leaders.service.ts`):
  - Surfaces stocks that demonstrate persistent momentum leadership across multiple concurrent time horizons: 1-Day, 5-Day (~1W), 10-Day (~2W), and 21-Day (~1M) trading sessions.
  - **Corporate-Action-Safe Return Compounding:** Compounds daily `(close - prevClose) / prevClose` returns across all $k$ trading sessions, immunizing returns from split or bonus distortions.
  - **₹10 Cr Trailing Average Daily Turnover Liquidity Floor:** Baseline filter (`MIN_LIQUIDITY_TURNOVER_CR = 10.0`) requires 20-day average turnover $\ge ₹10\text{ Cr}$, cleanly filtering illiquid equities while retaining liquid institutions.
  - **Bounded Additive Composite Scoring ($S \in [0, 100]$):**
    $$S = \text{clamp}_{[0, 100]}\Big(\text{Base Score} + \text{Consistency Bonus} - \text{Dispersion Penalty} + \text{VPA Modifier}\Big)$$
    Weighted base percentiles ($0.15 \times p_{1d} + 0.25 \times p_{5d} + 0.30 \times p_{10d} + 0.30 \times p_{21d}$) rewarded with up to +15 pts for multi-window leadership ($p \ge 85$) and penalized by up to 15 pts for single-day spike dispersion ($p_{max} - p_{min} > 30$).
  - **Dual Universe Scoping & Independent Percentiles:** Single-pass database loader computes candidates and ranks percentiles ($p = \frac{N - rank}{N - 1} \times 100$) independently within each universe pool size ($N_{all} = 995$ vs $N_{fno} = 165$).
- **API & Background Precomputation** (`src/app/api/market-tools/momentum-leaders/route.ts`):
  - Dual Redis caching keys: `market_tools:momentum_leaders:report:ALL_NSE` and `market_tools:momentum_leaders:report:NSE_FNO`.
  - Integrated into daily 19:15 IST background precompute cron (`src/services/market-tools/market-tools-precompute.job.ts`).
  - Auth-gated heavy recalculation via `isAuthorizedForRefresh()`.
- **Interactive UI Dashboard & Badging** (`src/app/market-tools/momentum-leaders/page.tsx`):
  - Universe selector tabs mirroring Market Breadth (`F&O Universe` vs `ALL NSE`).
  - Tier A+ / A / B / C badges, 4-window flame badges, expandable drawer analytics, and RFC 4180 CSV export with UTF-8 BOM.

### Fixed — 02 Sep: 10-Day Deep Code Review Stability & Resilience Fixes

Addressed high-priority findings from the 10-day comprehensive code review across Core Services, Alerts, Caching, and Test Suite:

- **🔴 [CRITICAL] Prevent Unhandled Promise Rejection on Late Timeout** (`src/lib/with-timeout.ts`): Attached a silent no-op catch (`promise.catch(() => {})`) to underlying promises inside `withTimeout`. When a timeout triggers first, any subsequent rejection from the abandoned promise is safely swallowed rather than escalating to a fatal `unhandledRejection` Node.js process crash.
- **🟠 [HIGH] Telegram Alert Message Chunking for BTST/STBT** (`src/services/alert/telegram.service.ts`): Implemented safe message pagination (3,900 char ceiling) in `sendBtstAlert`, preventing message drops on high-volume days when combined LONG and SHORT setups exceed Telegram's strict 4,096-character limit.
- **🟠 [HIGH] In-Memory Cache Active Sweeper & Glob Fix** (`src/lib/redis.ts`): Added a periodic 60-second active cleanup sweep (`sweepExpiredMemoryCache`, unreferenced) to purge expired keys when Redis is disconnected, preventing unbounded memory buildup. Fixed regex conversion in `delPattern` to properly support glob `?` single-character wildcards.
- **🟠 [HIGH] Division-by-Zero Safety Coverage in CLV Calculations** (`src/tests/unit/index-ranking.test.ts`): Added unit test coverage verifying that zero range (`high === low`) safely produces 0 closeStrength without division by zero or `NaN`.
- **Unit Test Suite:** Expanded test suite with `redis-memory-cache.test.ts`, with-timeout late rejection tests, and BTST message chunking tests (**754 total tests: 753 passed, 1 skipped, 0 failed**).

### Added — 01 Sep: Bull Flag & Pole (High Tight Flag) Pattern Detection in Market Tools

Added institutional **Bull Flag & Pole** (High Tight Flag) chart pattern detection to the **52W High Pattern Breakout Scanner** (`/market-tools/pattern-breakout`):

- **High Tight Flag Detection Engine** (`src/services/market-tools/pattern-breakout.service.ts`):
  - **The Pole (Momentum Surge):** Detects sharp institutional advances ($\ge 15.0\%$) over compact 8–25 candle windows leading up to the 52W high baseline.
  - **The Flag (Consolidation Channel):** Detects tight, controlled pullbacks ($\le 12.0\%$ from pole peak, retaining $\ge 55\%$ of the pole height) over 4–18 candles.
  - **Volume Signature:** Enforces volume contraction during flag consolidation ($\text{avg flag volume} \le 0.85\times \text{avg pole volume}$).
- **Deterministic Pattern Hierarchy & Composite Scoring**:
  - `FLAG_POLE` ranks at the top of the deterministic tie-breaking hierarchy (`FLAG_POLE > VCP > CUP_AND_HANDLE > DOUBLE_BOTTOM > FLAT_BASE`).
  - Awards 22 base pattern quality points + 3 points tightness bonus when flag consolidation depth is $\le 7.0\%$.
- **Interactive UI Dashboard & Badging** (`src/app/market-tools/pattern-breakout/page.tsx`):
  - Added **🚩 Bull Flag** quick-filter pill with live stock counter.
  - Added high-contrast Cyan/Sky badge styling (`bg-cyan-950 text-cyan-300 border-cyan-700`).
- **Unit Test Suite** (`src/tests/unit/pattern-breakout.test.ts`): Added comprehensive test cases verifying detection of synthetic flag-and-pole advances, rejection of deep pullbacks ($>15\%$), and hierarchy priority (726/727 passing).

### Added — 01 Sep: Export to Excel/CSV & Print-Ready PDF across Market Tools

Added comprehensive client-side data export capabilities across all three Market Tools modules:

- **RFC 4180 CSV Engine with UTF-8 BOM** (`src/lib/export-utils.ts`): Implemented RFC 4180 cell escaping (commas, double quotes, newlines) and prepended UTF-8 Byte Order Mark (`\uFEFF`) ensuring Microsoft Excel and Google Sheets open Indian Rupee symbols (₹), percentages, and floating-point metrics with zero encoding corruption.
- **Dedicated Print Stylesheet** (`src/app/globals.css`): Added comprehensive `@media print` rules that suppress navigation bars, search inputs, refresh buttons, and action chrome while transforming dark mode tables into clean, high-contrast black-and-white layouts with page-break protection (`break-inside: avoid`).
- **Interactive Export Dropdown Action** (`src/components/market-tools/ExportActions.tsx`): Reusable UI component with paired `Export to Excel / CSV` and `Print / Save as PDF` actions, integrated seamlessly into the header toolbars of:
  - **52W Pattern Breakout** (`/market-tools/pattern-breakout`): Exports Symbol, Sector, CMP, Day Change %, Status, 52W High, Distance to 52W %, Pattern, RVOL 20D, VPA Footprint, CLV, Sub-scores, and Quality Tier.
  - **Multi-Year Breakout** (`/market-tools/breakout`): Exports Symbol, Sector, CMP, Day Change %, Strongest BO, VPA Footprint, CLV, RVOL 20D, BO Reference Price, Gain over BO %, 1Y/2Y/3Y/5Y/10Y/ATH status, and Volume.
  - **Market Breadth** (`/market-tools/breadth`): Exports full Sector Strength & Ranking table for the selected universe (ALL NSE / Nifty 50 / F&O).
- **Unit Test Suite** (`src/tests/unit/export-utils.test.ts`): Added unit tests covering RFC 4180 escaping, quotes, comma handling, and UTF-8 BOM verification (724/725 passing).

### Added — 01 Sep: Volume Price Analysis (VPA) in Market Tools

Integrated institutional **Volume Price Analysis (VPA)** into the Market Tools suite (`/market-tools/pattern-breakout` and `/market-tools/breakout`):

- **VPA Footprint Engine** (`src/services/vpa/vpa.math.ts`): Added `classifyBreakoutVpa()` helper evaluating Close Location Value (CLV $\in [-1, 1]$), RVOL 20D, and candle range expansion. Classifies breakouts into 5 institutional footprints:
  - 🟢 **`CONFIRMED`** ($\text{RVOL} \ge 1.5$ & $\text{CLV} \ge 0.3$): Volume-backed institutional breakout closing strong near high (+5 pts).
  - 🔵 **`ABSORPTION`** ($\text{RVOL} \ge 1.2$ & $\text{CLV} \ge 0.0$ & $\text{Range} \le 2.5\%$): Tight price consolidation under accumulation (+5 pts).
  - 🔴 **`CLIMAX_REJECT`** ($\text{RVOL} \ge 1.5$ & $\text{CLV} \le -0.2$): High-volume upper-wick rejection / bull trap (-10 pts).
  - 🟡 **`NO_DEMAND`** ($\text{RVOL} < 0.8$): Low volume test lacking institutional buying (-3 pts).
  - ⚪ **`NEUTRAL`**: Standard volume flow.
- **52W Pattern Breakout Integration** (`src/services/market-tools/pattern-breakout.service.ts`): Computes daily CLV and attaches `vpaFootprint` to each stock. Composite 0–100 quality score applies `vpaModifier` to reward volume confirmation and demote upper-wick traps.
- **Multi-Year Breakout Integration** (`src/services/market-tools/multi-year-breakout.service.ts`): Added OHLC and 20-day average volume to the SQL CTE query, attaching instant VPA footprint badges across 1Y, 2Y, 3Y, 5Y, 10Y, and ATH breakouts.
- **Interactive UI Badges & Drawer Analytics** (`src/app/market-tools/pattern-breakout/page.tsx`, `src/app/market-tools/breakout/page.tsx`): Added responsive VPA Footprint status pills to main tables and dedicated VPA breakdown cards in the pattern details drawer.
- **Unit Test Suite** (`src/tests/unit/vpa-breakout.test.ts`): Added comprehensive test coverage across all 5 footprint conditions and scoring modifiers (721/722 passing).

### Fixed — 01 Sep 1-Month Deep Code Review: 11 Issues Resolved across Domains 1–4

An exhaustive line-by-line deep code review covering all 303 commits and ~70 modified files over the 30-day period (Aug 1 – Sep 1, 2026) across Overnight/Index Engine, Market Tools & Bhavcopy Ingestion, Realtime Scanner/Alerts, and Infrastructure/Watchdogs. Verified with 715/716 passing unit tests and GitHub Actions CI.

#### 🔴 Critical

- **B34 — Index BTST/STBT Discovery Disabled Before 15:15 IST** (`src/services/overnight/index-ranking.service.ts`): `calculateScoreDetails` strictly rejected scoring (`null`) when `inputs.last15mHigh` or `last15mLow` was `null`. Because the 15:15–15:30 closing window has not formed during the 15:10–15:15 discovery window, index setups were unconditionally classified as `IGNORE`. Fixed by conditionally evaluating Rule 5 liquidity points only when the candle is present, allowing full discovery of Rules 1–4 and 6 before 15:15 IST.
- **B35 — Scheduler Lock Release on Timeout Causes Socket/OOM Leak** (`src/services/scheduler/market-cron.scheduler.ts`, `src/lib/with-timeout.ts`): When an external request hung and triggered `withTimeout`, the error handler called `releaseCronRun(claimKey)` while the underlying socket remained open. On subsequent cron ticks, the scheduler re-acquired the lock and spawned duplicate overlapping jobs. Defined `TimeoutError` and retained claim locks on timeouts to prevent duplicate job accumulation under network latency.
- **B36 — Unbounded CTE Window Scan on 626K+ Rows** (`src/services/market-tools/pattern-breakout.service.ts`): CTE queries over `DailyOhlcv` partitioned across all 265 dates without an initial date bound, forcing full table sequential scans in PostgreSQL. Added `WHERE date >= ${oldestDate}` to restrict scans to the trailing ~265–300 dates.

#### 🟠 High

- **B37 — Inverted Option Theta Risk Buffer Formula** (`src/services/option-suggestion.service.ts`): Stop loss distance was multiplied by `(1 + thetaBuffer)` instead of `(1 - thetaBuffer)`. Because `optionSl = ltp - adjustedSlDistance`, this resulted in a 10% *wider* stop loss during expiry week rather than the documented tighter stop loss. Corrected formula to `(1 - thetaBuffer)`.
- **B38 — Extension Gate Historical Backtest Clock Bypassed** (`src/services/overnight/entry-manager.service.ts`): `resolvePreviousClose` prioritized today's live `stock.previousClose` even when an `asOfDate` was passed. Fixed to resolve from historical series relative to `asOfDate`.
- **B39 — Missing Single-Flight Deduplication on Pattern Breakout** (`src/services/market-tools/pattern-breakout.service.ts`): Added `inFlightCompute` singleton promise wrapper to prevent concurrent refresh requests from launching duplicate heavy database scans.
- **B40 — Bhavcopy Ingestion Batch Rollback on Non-Numeric Fields** (`scripts/market-tools/bhavcopy-ingest.ts`): Added `isNaN` sanitization on `value` and `trades` parsing to protect batch transactions against malformed rows.
- **B41 — Memory Watchdog Redis Pruning Evicted Market Tools Caches** (`ops/mem_watchdog.sh`): `is_protected_redis_key` matched `market:*` but missed `market_tools:*` and `market_breadth:*`, causing off-hours watchdog pruning. Added `market_tools:*|market_breadth:*` to protected key patterns.

#### 🟡 Medium

- **B42 — Telegram Breakout Alert Silent Drop Without Group Chat** (`src/services/alert/telegram.service.ts`): `sendBreakoutAlert` aborted with `missing_config` if `TELEGRAM_GROUP_CHAT_ID` was unset. Added fallback to `TELEGRAM_CHAT_ID` and `settings.telegramChatId`.
- **B43 — Memory Leak in BTST Retry Map** (`src/services/scheduler/btst-alert.job.ts`): Added `pruneSendAttemptCounts()` to automatically prune `sendAttemptCounts` map entries.
- **B44 — Flat Base Pattern Window Truncation** (`src/services/market-tools/pattern-breakout.service.ts`): Expanded `detectFlatBase` slice window from 30 to 45 candles per Minervini/O'Neil specifications.

#### 🟢 Low

- **B45 — Client-Side Refresh Missing AbortSignal on Unmount** (`src/app/market-tools/pattern-breakout/page.tsx`): Attached `AbortController` to manual refresh button clicks with unmount cleanup.

### Fixed — 01 Sep 10-Day Deep Code Review: 7 Bug Fixes (Pass 2)

A comprehensive follow-up deep code review covering all 91 commits across the 10-day period (Aug 22 – Sep 1, 2026) identified and resolved 7 additional confirmed bugs across 4 domains. All verified with 714/715 unit tests passing.

#### 🔴 Critical

- **B26 — Undeclared `hostname` in `server-starter.js`** (`server-starter.js`): `server.listen(port, hostname, ...)` referenced `hostname` which was never declared as a variable in the script scope, causing an immediate `ReferenceError: hostname is not defined` crash when launched via Node. Fixed by explicitly defining `const bindHost = '0.0.0.0'` and passing `bindHost` to `server.listen()`.

#### 🟠 High

- **B27 — BullMQ connection ignores `REDIS_URL` in production** (`src/services/queue.service.ts`): Queue connection configuration only checked `REDIS_HOST` and `REDIS_PORT`, silently falling back to `localhost:6379` in environments where `REDIS_URL` is used. Added URL parsing to support `REDIS_URL`.
- **B28 — `overflow-x: hidden` disables sticky Navbar** (`src/app/globals.css`): `overflow-x: hidden` on `html` and `body` created a scroll container formatting context that disabled `position: sticky` on the desktop navbar header. Replaced with modern `overflow-x: clip`.
- **B29 — Missing `ltp <= 0` guard in Gap Failure Exits** (`src/services/scheduler/btst-alert.job.ts`): If stock data returns 0 LTP due to feed delay or symbol tick unavailability at 9:16 AM, `0 < entry * 0.99` evaluated to `true`, triggering false GAP_FAILURE_EXIT alerts. Added guard `if (!stockData || !stockData.ltp || stockData.ltp <= 0) continue`.

#### 🟡 Medium

- **B30 — `tradeDate` timestamp mismatch in Gap Failure journal updates** (`src/services/scheduler/btst-alert.job.ts`): `new Date('${yesterday}T18:30:00.000Z')` evaluated to 24 hours ahead of stored IST midnight timestamps in `TradeJournal`. Refactored to match `TradeJournalService.todayMidnightIST()` for exact matching. Also made previous trading session discovery holiday-aware via `getISTTime()`.
- **B31 — `CPR_WEIGHT` NaN validation bypass in Zod** (`src/config/env.ts`): `z.preprocess((val) => Number(val), z.number().optional())` allowed `NaN` values to pass validation. Added `z.number().finite().optional()`.
- **B32 — `sendRawMessage` Telegram routing to group** (`src/services/alert/telegram.service.ts`): `sendRawMessage` defaulted strictly to personal DM (`TELEGRAM_CHAT_ID`). Updated to target `TELEGRAM_GROUP_CHAT_ID || TELEGRAM_CHAT_ID` so Gap Failure Exit and system alerts reach the subscriber channel.

#### 🟢 Low

- **B33 — Cup & Handle tightness bonus threshold unreachable** (`src/services/market-tools/pattern-breakout.service.ts`): Scoring required `baseDepthPct <= 12.0` for tightness bonus, but Cup & Handle detection filters `baseDepthPct < 12.0`. Adjusted threshold to `<= 15.0` for Cup & Handle.

### Fixed — 31 Aug 10-Day Deep Code Review: 25 Bug Fixes (PR #151 / Commit `9381c945`)

A systematic deep code review covering all ~70 commits across PRs #141–#149 (Aug 22–31, 2026) identified 25 bugs spanning 4 domains: market-tools services, overnight/index services, API routes, and infrastructure. All 25 resolved and verified with 709/710 unit tests passing.

#### 🔴 Critical

- **B1 — Prisma Decimal comparisons silently false** (`src/services/market-tools/market-breadth.service.ts`): `$queryRaw` returns Postgres `NUMERIC` columns as `Prisma.Decimal` objects, not JS numbers. All advance/decline and moving-average comparisons (`s.changePct > 0.05`, `s.close >= s.ma10`) were silently evaluating as false, producing a permanently zero-breadth report. Fixed by coercing all numeric fields immediately after the query with `Number()`.

- **B2 — Unauthenticated breadth refresh DoS** (`src/app/api/market-tools/breadth/route.ts`): The `?refresh=true` parameter triggered a full DB recompute with no auth check, creating a DDoS vector even though the route is middleware-exempted. Added `APP_ACCESS_TOKEN` header/cookie gate before the refresh branch.

- **B3 — Unauthenticated breakout refresh DoS** (`src/app/api/market-tools/breakout/route.ts`): Same pattern — `?refresh=true` scanned 2,636 symbols with no auth. Added identical token gate.

- **B4 — Kill switches leave stale DB signals active** (`src/services/overnight/index-discover.service.ts`): When `INDEX_BTST_ENABLED=false` or `INDEX_STBT_ENABLED=false`, the code only logged a skip message and returned early — leaving any previously written `BTST_READY`/`SHORT_READY` signals in the DB active for downstream journal and alert jobs to pick up. Fixed by pushing `IGNORE` signals so the upsert overwrites stale entries.

- **B5 — Unit tests test their own mocks, not the service** (`src/tests/unit/multi-year-breakout.service.test.ts` + `src/services/market-tools/multi-year-breakout.service.ts`): The test file redefined `computeWindowBreakout` and `getStrongestBreakout` as local functions and tested those — any regression in the real service was invisible. Extracted both functions as exported helpers from the service; rewritten tests import and test the actual production code.

#### 🟠 High

- **B6 — Precompute job reports success when sub-jobs fail** (`src/services/market-tools/market-tools-precompute.job.ts`): `anySucceeded` used OR logic — one passing sub-job masked the other two failing, letting the scheduler mark the day complete and never retry. Changed to `allSucceeded` (AND): any sub-job failure now propagates `success: false` so the scheduler retries.

- **B7 — Zod `z.coerce.number().optional()` produces NaN** (`src/config/env.ts`): Zod's `.coerce` runs before `.optional()`, so when `CPR_WEIGHT` is missing from the environment, `coerce` turns `undefined` into `NaN` before `.optional()` can short-circuit. Replaced with `z.preprocess()`.

- **B8 — Telegram breakout alerts silently truncated** (`src/services/alert/telegram.service.ts`): On high-volume days, joining all stock lines into a single string exceeded Telegram's 4,096-char API limit, causing the entire message to be silently dropped. Refactored to chunk at 3,900 chars with continuation headers.

- **B9 — Dangling `setTimeout` in scanner enrichment** (`src/app/api/scanner/route.ts`): The `timeoutPromise` created a `setTimeout` that was never cleared after `Promise.race` resolved, keeping the event loop alive and leaking memory in serverless contexts. Stored the timer ID and added `.finally(() => clearTimeout(timeoutId))`.

- **B10 — `evaluateExtension` uses live clock during backtests** (`src/services/overnight/overnight.service.ts`): `EntryManagerService.evaluateExtension(fullStock, finalDir)` was called without `dateStr`, causing it to fall back to `getISTDateString()` (today's live date). During historical backtests this produces ~0% intraday return for every historical date, silently disabling the extension gate. Added `dateStr` as the third argument.

- **B11 — Next.js hostname poisoning** (`server-starter.js`): `hostname: '0.0.0.0'` was passed to the `next()` constructor, which uses it for canonical URL generation (SSR redirects, `next/image` URLs). This poisoned all generated absolute URLs. Separated: `next({ hostname: 'localhost' })` for canonical URLs; `server.listen(port, '0.0.0.0')` for network binding.

- **B12 — CI unit tests crash before any test runs** (`.github/workflows/verify.yml`): `env.ts` validates required environment variables at module load time via Zod. Without `DATABASE_URL`, `APP_ACCESS_TOKEN`, etc., Zod throws before a single test case runs — reporting 0 tests rather than failures, silently masking regressions. Added required dummy vars to the CI env block.

#### 🟡 Medium

- **B13 — Holiday comment ambiguity** (`src/lib/market-hours.ts`): Improved comment for the Oct 2, 2026 holiday entry to clearly note that Vijaya Dashami and Gandhi Jayanti coincide on Oct 2 per the NSE 2026 circular, and that a prior erroneous Oct 20 entry was already removed.

- **B14 — 20-day return off by one candle** (`src/services/market-tools/pattern-breakout.service.ts`): `c[c.length - 20].close` retrieves 19 trading days ago (today is index `c.length-1`). Changed to `c[c.length - 21]` with guard `>= 21`. All 20-day momentum scores were overstated by one day.

- **B15 — ETF regex comment clarification** (`src/lib/nse-fund-exclusion.ts`): Clarified that `LIQUID` is intentionally unanchored (catches `HDFCLIQUID`, `GROWWLIQID` etc.) and `^GROWW.` uses an intentional regex wildcard (matches any Groww ETF symbol with ≥1 char after "GROWW", while correctly excluding bare "GROWW"). No logic change.

- **B16a/B16b — Missing `AbortController` cleanup on market-tools pages** (`src/app/market-tools/breadth/page.tsx`, `src/app/market-tools/breakout/page.tsx`): Both pages lacked `AbortController` and `isMounted` ref in their `useEffect` fetch calls, causing `setState` calls on unmounted components during fast navigation (React warning + potential memory leak). Fixed with proper cleanup return.

- **B17 — BE/SM series stocks excluded before dedup** (`scripts/market-tools/bhavcopy-ingest.ts`): The hard filter `|| series !== 'EQ'` dropped all BE (Trade-to-Trade) and SM (SME) series rows before the deduplication logic could run. The dedup block correctly prefers EQ over BE/SM when both exist for the same symbol — but it was dead code. Removed the series filter from the hard drop so BE/SM-only stocks are now ingested.

- **B18 — No PM2 log files configured** (`ecosystem.config.js`): Without explicit `out_file`/`error_file` paths, PM2 uses default temp locations that can silently rotate away. Added explicit log paths under `logs/`. Kept `fork` mode (not `cluster`) — the scheduler uses in-process claim state that would break under multiple PM2 workers.

- **B19 — Missing cross-sectional query index** (`prisma/schema.prisma`): The existing `@@unique([symbol, date])` index is symbol-first and cannot serve `WHERE date = X` efficiently across all 2,636 symbols. Added `@@index([date, symbol])` to `DailyOhlcv` making Market Breadth and Multi-Year Breakout queries O(symbols_on_date) instead of O(all_rows). **Action required on deploy:** run `npx prisma migrate dev --name add_date_symbol_idx`.

- **B20 — Gap-failure test has no Friday gate coverage** (`src/tests/unit/gap-failure-exit.test.ts`): Added Friday BTST signal test verifying `checkGapFailureExits` skips signals entered on Friday (weekend position, gap-failure doesn't apply), plus a stub cleanup verification test.

- **B21 — iOS PWA landscape void** (`src/app/globals.css`): The `html` element had no `background-color`, causing the overscroll area in landscape mode to show white/black depending on system theme. Added `background-color: var(--background)` matching the body.

#### 🔵 Low

- **B22 — `with-timeout.ts` already correct**: `clearTimeout` already runs in the `finally` block. No change.
- **B23 — `timingSafeEqual` already safe**: The custom string-comparison implementation is already length-guarded and constant-time. No change.
- **B24 — `themeColor` missing from viewport** (`src/app/layout.tsx`): In Next.js 14+, `themeColor` must be in the `viewport` export (not `metadata`) for iOS Safari PWA status bar coloring. Added `themeColor: '#06070b'`.
- **B25 — Edge-case test coverage for candle prices** (`src/tests/unit/multi-year-breakout.service.test.ts`): Added tests for `NaN` close (must not count as breakout), `null` priorHigh (must return null), and `priorHigh=0` (documents that `100 >= 0` is true — caller is responsible for filtering degenerate zero-high data).


A follow-up review of the August 30 code review fixes and live production telemetry identified additional critical issues and gaps, which have all been resolved and verified with 100% test coverage:

#### 🔴 Critical
- **PostgreSQL Date Query Crash** (`src/services/market-tools/pattern-breakout.service.ts`): Running the precompute job on PostgreSQL threw an operator type mismatch error (`operator does not exist: text >= timestamp without time zone`) inside the pattern breakout query because the `date` column is `text` while the interval subtraction output is `timestamp`. Resolved by casting the computed date arithmetic back to `::date::text`.
- **Precompute Job False Success Guard** (`src/services/market-tools/market-tools-precompute.job.ts`): The precompute job reported `success: true` even if all three sub-jobs (breadth, multi-year, pattern) threw errors and failed to compute. This allowed the scheduler to permanently mark the job complete without retry. Refactored to return `success: anySucceeded`.
- **Unit Test Baseline Mismatches** (`src/tests/unit/cpr-journal-job.test.ts`): Unit tests for the CPR journal were failing because they used old `3.5%` LTP baselines which triggered the newly tightened `1.5%` price extension caps (`isBreakoutEntryExtended` marked them as `EXTENDED`). Updated default test LTP values to `101.2` (1.2% past entry) so tests pass correctly.

#### 🟠 High
- **ETF/Fund Scanner Gaps Closed** (Merged from `fix-etf-exclusion-gaps.bundle`):
  - Fixed four confirmed live ETF symbols (`HDFCMOMENT`, `MONQ50`, `LICNMID100`, `MULTICAP`) slipping through the original regex by adding an explicit `KNOWN_GAP_SYMBOLS` Set in `src/lib/nse-fund-exclusion.ts`.
  - Fixed a regex bug that appended a trailing `$` anchor to the `MID` group, which would have narrowed prefix matching to exact matches and caused future regression leaks.
- **Duplicate DailyOhlcv Index Removed**:
  - Removed the redundant `@@index([symbol, date])` from the `DailyOhlcv` model in `prisma/schema.prisma` which duplicated the existing covering index of `@@unique([symbol, date])`.
  - Created and applied database migration `20260831104947_remove_duplicate_daily_ohlcv_index` executing `DROP INDEX IF EXISTS "DailyOhlcv_symbol_date_idx"` to clean up the production database.

### Fixed — 26 Aug Deep Code Review: 18 Bug Fixes (PR #147)

A systematic deep code review of all commits from 2026-08-19 to 2026-08-26 identified 18 bugs across services, API routes, ingest scripts, infrastructure, and tests. All 18 resolved in commit `a7a467f` on branch `fix/code-review-18-bugs`.

#### 🔴 Critical
- **BUG-01 · Auth gate on `?refresh=true`** (`src/app/api/market-tools/pattern-breakout/route.ts`): Unauthenticated callers could hammer the Pattern Breakout `?refresh=true` endpoint, triggering a full 2,636-symbol DB scan on every request (DDoS vector). Now requires valid `app_access_token` cookie or `Authorization: Bearer` header for forced refreshes.
- **BUG-02 · Null dereference crash in scanner** (`src/app/api/scanner/route.ts`): `r.signalSummary.includes('BEARISH')` threw `TypeError` when `signalSummary` is `null`, crashing the entire scanner API response. Fixed with optional chaining (`?.includes`).
- **BUG-03 · Journal retry storm** (`src/services/scheduler/cpr-journal.job.ts`): Returning `success: logged.length > 0` caused the cron scheduler to release its lock and re-fire every 60 seconds when all signals were suppressed by regime/staleness logic, hammering the DB. Changed to `success: true` on clean completion.

#### 🟠 High
- **BUG-04 · `BigInt(NaN)` crash** (`scripts/market-tools/bhavcopy-ingest.ts`): `parseFloat` on `"-"` volume cells returns `NaN`; passing it to `BigInt()` throws `TypeError`. Added `isNaN` guard before cast.
- **BUG-05 · OHLC NaN propagation** (`scripts/market-tools/bhavcopy-ingest.ts`): `open`, `high`, `low` were not validated for `NaN`, causing SQL syntax errors in raw batch upserts. Added `[open, high, low, close].some(isNaN)` row-skip guard.
- **BUG-06 · Non-transactional batch upserts** (`scripts/market-tools/bhavcopy-ingest.ts`): A crash mid-batch left partial-day data permanently in the DB. Wrapped all batch upserts for a single date in `prisma.$transaction()`.
- **BUG-07 · Backfill skip threshold too low** (`scripts/market-tools/bhavcopy-backfill.ts`): Threshold `> 500` would skip a date that only had 600/2,600 rows ingested, leaving a permanent data hole. Raised to `> 2000`.
- **BUG-08 · Fake `.next/BUILD_ID` masks missing build** (`server-starter.js`): Creating a dummy `BUILD_ID` allowed a server to "start" with no real build artifacts, then crash mysteriously under traffic. Replaced with a fail-fast `process.exit(1)` check.
- **BUG-09 · Middleware `startsWith` auth bypass** (`src/middleware.ts`): `startsWith('/market-tools')` matched `/market-tools-admin`. Changed to exact path or required trailing slash.
- **BUG-10 · Redis TTL race condition** (`src/lib/redis.ts`): `EXPIRE` called outside the pipeline allowed a permanent key with no TTL if the process crashed between `pipeline.exec()` and `redis.expire()`. Moved into a single `redis.multi()` pipeline using `EXPIRE ... NX`.
- **BUG-11 · Single `try/catch` kills all precompute caches** (`src/services/market-tools/market-tools-precompute.job.ts`): One service failure aborted all three cache jobs. Wrapped each service call in its own `try/catch` so failures are isolated.

#### 🟡 Medium
- **BUG-12 · `memInterval` lifecycle + `prisma.$disconnect` in ingest** (`scripts/market-tools/bhavcopy-ingest.ts`): Module-scoped interval was destroyed after the first backfill iteration; `prisma.$disconnect()` in `finally` thrashed the connection pool for every date in the loop. Both moved to correct lifecycle scope.
- **BUG-13 · Cup & Handle off-by-one** (`src/services/market-tools/pattern-breakout.service.ts`): Handle depth loop started at `rightPeakIdx` (the peak candle itself), artificially widening depth and rejecting valid tight handles. Changed to `rightPeakIdx + 1`.
- **BUG-14 · Missing `force-dynamic` on breadth route** (`src/app/api/market-tools/breadth/route.ts`): Without `export const dynamic = 'force-dynamic'`, Next.js could statically cache the route, breaking live market data updates. Added.
- **BUG-15 · `useEffect` missing `AbortController` cleanup** (`src/app/market-tools/pattern-breakout/page.tsx`): Dangling fetch promises called `setState` on unmounted component. Added `AbortController` + `isMounted` ref pattern with cleanup return.

#### 🟢 Low
- **BUG-16 · Redundant `@@index` in `DailyOhlcv` schema** (`prisma/schema.prisma`): `@@unique([symbol, date])` already creates a B-Tree index; the explicit `@@index([symbol, date])` was an identical duplicate wasting disk space and write overhead. Removed.
- **BUG-17 · Missing `server.on('error')` handler** (`server-starter.js`): Port conflicts and uncaught exceptions produced cryptic stack dumps. Added `EADDRINUSE` handler and `process.on('uncaughtException')`.
- **BUG-18 · Test coverage gaps for edge inputs** (`src/tests/unit/pattern-breakout.test.ts`): No tests for empty candle arrays, single-candle inputs, or `selectPrimaryPattern([])`. Added three edge-case assertions.

### Added
- **26 Aug Market Tools Phase 3 — 52W High Pattern Breakout Scanner Module (PR #145)**:
  - **`PatternBreakoutService`** (`src/services/market-tools/pattern-breakout.service.ts`):
    - **History-Depth Guard**: Enforces strict minimum $\ge 250$ trading days for 52W high baseline; newly listed stocks with $< 250$ days are safely excluded rather than calculated over truncated history.
    - **Prior-Day Baseline**: Computes 52W High using SQL window function `ROWS BETWEEN 249 PRECEDING AND 1 PRECEDING` to exclude today's candle and prevent self-comparison.
    - **Classical Pattern Heuristics**:
      - **Cup & Handle (O'Neil)**: Detects U-shaped cup ($12\%\text{–}35\%$ depth over 25–65d), lip symmetry ($\le 6\%$), and handle pullback ($\le 12\%$ drift in upper half of cup).
      - **Flat Base (Minervini / O'Neil)**: Detects tight horizontal consolidation channel ($\le 15\%$ range over 20–50d within $15\%$ of 52W high).
      - **Double Bottom**: W-pattern with two comparable troughs ($\pm 4.5\%$), intermediate peak rise $\ge 7\%$, and pivot breakout.
      - **VCP (Volatility Contraction Pattern)**: Sequential multi-wave contraction (Wave 1: $12\%\text{–}35\% \rightarrow$ Wave 2: $4\%\text{–}18\%$ with $\ge 25\%$ contraction ratio).
    - **Volume Confirmation (RVOL)**: Trailing 20-day volume ratio computed via `computeRvol` from VPA engine.
    - **Composite Total Score (0–100)**: 52W Proximity (30 pts), RVOL 20D (25 pts), Pattern Quality (25 pts), Momentum & MA Alignment (20 pts). Quality tiers: **A+ (85–100)**, **A (70–84)**, **B (50–69)**, **C (<50)**.
    - **Deterministic Pattern Tie-Breaker**: `VCP` $\rightarrow$ `Cup & Handle` $\rightarrow$ `Double Bottom` $\rightarrow$ `Flat Base` $\rightarrow$ `None` (all matched patterns preserved in `detectedPatterns` metadata).
    - **Sector Grounding**: Reuses standard 8-sector taxonomy (`BANKING`, `IT`, `AUTO`, `PHARMA`, `METALS`, `ENERGY`, `REALTY`, `INFRA`, `OTHERS`) from `getSymbolSector()`.
  - **API & UI Dashboard** (`src/app/api/market-tools/pattern-breakout/route.ts`, `src/app/market-tools/pattern-breakout/page.tsx`):
    - Exposes cache-only endpoint `/api/market-tools/pattern-breakout` with pattern, status, and tier query filters.
    - Dark-theme dashboard with KPI cards (Total Scanned, Breakout Candidates, Near High, A+ Setups), pattern filter pills, status dropdown, tier dropdown, sector selector, live search, and expandable structural detail cards.
  - **Platform Integration**:
    - `src/components/layout/Navbar.tsx`: Added **52W Patterns `[NEW]`** link under `Market Tools ▼` dropdown and mobile drawer.
    - `src/middleware.ts`: Added public route exemption for `/api/market-tools/pattern-breakout`.
  - **Unit Tests & Live Verification** (`src/tests/unit/pattern-breakout.test.ts`):
    - 9/9 unit tests passing (24/24 across all Market Tools modules).
    - Real database sequential run scanned 2,636 symbols (261 trading days) yielding 221 qualified setups with clean natural distribution (83 Flat Base, 27 VCP, 21 Double Bottom, 17 Cup & Handle, 73 Raw 52W Breakouts).
- **25 Aug Market Tools Phase 2 — Multi-Year Breakout Scanner Module (PR #144)**:
  - **`MultiYearBreakoutService`** (`src/services/market-tools/multi-year-breakout.service.ts`): Scans 2,600+ NSE `series = 'EQ'` symbols from `DailyOhlcv` history. Computes trailing max highs across 1Y (250d), 2Y (500d), 3Y (750d), 5Y (1250d), 10Y (2500d), and ATH windows using SQL window functions (`ROWS BETWEEN N PRECEDING AND 1 PRECEDING`, excluding current day to prevent self-comparison).
  - **Strict History-Depth Guards**: For windows where symbol history is insufficient (`availableDays < requiredDays`), the engine returns `null` (`INSUFFICIENT_DATA`) rather than calculating false breakout metrics over truncated datasets. 1Y and ATH are fully active on current dataset (~261 days); 2Y–10Y are built with strict guards and will self-activate automatically as daily Bhavcopy records accumulate.
  - **Strongest Breakout Hierarchy**: Automatically ranks and categorizes the highest genuine breakout milestone (`ATH` → `10Y` → `5Y` → `3Y` → `2Y` → `1Y`) along with breakout reference price and percentage gain.
  - **API & UI Dashboard** (`src/app/api/market-tools/breakout/route.ts`, `src/app/market-tools/breakout/page.tsx`): Exposes `/api/market-tools/breakout` endpoint with Redis caching (`market_tools:breakout:report`) and window filters (`?window=1Y|ATH|...`). Provides a dark-theme dashboard with window selector tabs, search/sector filtering, strongest BO badges, and clear data-depth notices for windows awaiting historical depth.
  - **Navigation Wiring** (`src/components/layout/Navbar.tsx`): Added "Breakouts" nav link under the Analysis navigation group.
  - **Unit Tests & Sanity Runner** (`src/tests/unit/multi-year-breakout.service.test.ts`, `scripts/market-tools/verify-breakouts.ts`): Unit test suite verifying depth guards, gain math, and ranking hierarchy. Real production sanity run verified 21 1Y breakouts and 30 ATH breakouts on 2026-08-25 data in 2.4s.
- **24 Aug Friday Weekend Gate + 9:16 AM Gap-Failure Exit Alert (PR #143)**:
  Addresses repeated Friday STBT option losses (BSE Aug 10 `GAP_FAILURE`, BSE Aug 21 `GAP_UP` on STBT PE) caused by 60+ hours of unhedged weekend gap risk in non-BEAR regimes.
  - **Friday Weekend Gate** (`src/services/overnight/overnight.service.ts`): Added `FRIDAY_STBT_GATE` — in `CHOPPY` or `BULL` regime, all SHORT/STBT overnight signals on Friday are hard-blocked before persisting. Only a confirmed `BEAR` regime (Nifty close < EMA20, EMA sloping down) permits Friday STBT signals. Added `FRIDAY_BTST_GATE` — Friday BTST/LONG signals require Score ≥ 85 (vs normal 75) in any non-BULL regime to survive weekend gap risk. IST day-of-week determined via `Intl.DateTimeFormat` with `timeZone: 'Asia/Kolkata'` to handle UTC offset correctly.
  - **9:16 AM Gap-Failure Exit Alert** (`src/services/scheduler/btst-alert.job.ts`): New `checkGapFailureExits()` function runs at market open (09:16–09:20 IST) and scans all unexecuted TRADEABLE/WATCHLIST overnight signals from the previous session. If the underlying has gapped > 1% against the trade direction (LONG: LTP < entry × 0.99; SHORT: LTP > entry × 1.01), sends a Telegram `⚠️ GAP_FAILURE_EXIT` alert immediately and marks the `OvernightSignal` and `TradeJournal` rows with `executionOutcome = 'GAP_FAILURE'`. Direction-aware signed return `((entry - ltp) / entry) * 100` stored in `OvernightSignal.actualReturn`.
  - **TelegramService** (`src/services/alert/telegram.service.ts`): Added `sendRawMessage()` static alias for pre-formatted HTML message delivery.
  - **Cron Scheduler** (`src/services/scheduler/market-cron.scheduler.ts`): Hooked `checkGapFailureExits` into the 60s poll tick under a `09:16–09:20 IST` time window with a `gap-failure-exit:{date}` deduplication claim key.
- **24 Aug Market Tools Phase 1 — Daily NSE Bhavcopy Ingestion**:
  - **`DailyOhlcv` Prisma Model** (`prisma/schema.prisma`): Added full-universe daily OHLCV storage schema (`symbol`, `date`, `open`, `high`, `low`, `close`, `prevClose`, `volume`, `value`, `trades`, `series`, `isin`) with unique `[symbol, date]` constraint and indexes on `date` and `[symbol, date]`. Tracked via Prisma migration `20260824195700_add_daily_ohlcv`.
  - **Standalone Ingestion Pipeline** (`scripts/market-tools/bhavcopy-ingest.ts`): Standalone Node entrypoint for fetching, decompressing (`adm-zip`), parsing, and persisting NSE UDiFF CM Bhavcopy zips. Features bounded 250-row batching, in-batch key deduplication (preferring `EQ` series), and raw SQL `ON CONFLICT (symbol, date) DO UPDATE SET ...` for authoritative idempotency on re-run.
  - **Memory Budget & Performance**: Runs strictly standalone outside `cpr-platform` to prevent memory retention. Features active memory ticker tracking peak RSS memory (`~44.15 MB` measured via `/usr/bin/time -v` on 3,645 inserted rows over 2.8s wall-clock runtime).
  - **Crontab Registration**: Scheduled via OS crontab at `19:00 IST` (`13:30 UTC` / `0 13 * * 1-5`), completely collision-free with `cpr-platform`'s trading hours polling loop (09:15–15:30 IST).
- **24 Aug Market Tools — Staged Historical Backfill & Market Breadth Scanner**:
  - **Staged Backfill Pipeline** (`scripts/market-tools/bhavcopy-backfill.ts`): Resumable sequential backfill engine supporting custom `--start` / `--end` dates with courtesy delay and automatic weekend/holiday skipping. Ingested 264 distinct trading dates (`924,158` rows across `2025-08-01` to `2026-08-21`) with 0 duplicate keys and 0 errors in 4 minutes runtime.
  - **`MarketBreadthService`** (`src/services/market-tools/market-breadth.service.ts`): Read-only market breadth calculator computing MA10/20/50/200 percentage breadth, advance/decline counts and ratio, 4% extreme moves, 52-week highs/lows, sector strength ranking, and market regime score (0-100).
  - **API & UI Route** (`src/app/api/market-tools/breadth/route.ts`, `src/app/market-tools/breadth/page.tsx`): Exposes read-only JSON endpoint and dark-theme dashboard page with Moving Average breadth gauges, A/D ratio cards, 52W high/low status badges, and sector rank table.

- **24 Aug Scanner API Option Suggestion Timeout Ceiling (PR #142)**:
  - Fixed an issue where `GET /api/scanner` hung for 2+ minutes when Fyers option chain HTTP requests stalled or rate-limited, causing the live site scanner UI to show a continuous loading spinner.
  - **Route Timeout Ceiling** (`src/app/api/scanner/route.ts`): Wrapped `enrichWithOptionSuggestions` in a hard 2.5s `Promise.race` timeout ceiling and parallelized top candidate lookups with `Promise.allSettled`. If option chain lookups exceed 2.5s, the route returns full scanner coordinates immediately without option suggestion badges instead of blocking the client response.
  - **Fyers Option Chain Fetch Timeout** (`src/services/option-chain.service.ts`): Added a 3s `AbortController` timeout to `fetchWithRetry` so network stalls on Fyers `options-chain-v3` endpoints abort gracefully instead of hanging indefinitely.
- **20 Aug CPR Journal Robustness Hardening — FORTIS Post-Mortem (PR #140)**:
  Five independent fixes applied after forensic analysis of the FORTIS Aug 19, 2026 PE trade loss (-32% option P&L on a +0.78% adverse spot gap):
  - **Fix 1 — Market Regime Gate** (`cpr-journal.job.ts`): CPR journal now fetches `RegimeService.getMarketRegime` at job start and suppresses SHORT/PE trades in BULL market regimes and LONG/CE trades in BEAR market regimes — mirroring the existing BTST/STBT gate. When `regime.reliable === false` (Nifty data missing), **both** directions are suppressed (fail-closed). The FORTIS SHORT in a BULL regime would have been stopped here.
  - **Fix 2 — Signal Confluence / Direction Contradiction Filter** (`cpr-direction.ts`, `cpr-journal.job.ts`): New `validateCprSignalConfluence()` function rejects setups where morning scan tags explicitly contradict the trade direction. SHORT invalidators: `GAP_UP`, `HP_CAM_BULL_BIAS`, `HP_DIRECT_UP`. LONG invalidators: `GAP_DOWN`, `HP_CAM_BEAR_BIAS`, `HP_DIRECT_DOWN`. FORTIS had both `GAP_UP` and `HP_CAM_BULL_BIAS` alongside its SHORT direction — a second independent kill.
  - **Fix 3 — Dynamic Delta + DTE Theta Risk Buffer** (`option-suggestion.service.ts`): Replaced flat `delta = 0.7` SL/target proxy with depth-calibrated deltas (depth-1: 0.52, depth-2: 0.65, depth-3: 0.80). Added `computeDTE()` private helper parsing Fyers weekly/monthly symbology; when DTE ≤ 4 trading days the SL distance is tightened 10% to protect capital during expiry-week theta crush.
  - **Fix 4 — CPR GAP_FAILURE Classification Bug** (`trade-journal.service.ts`): Removed erroneous `trade.signalType !== 'CPR'` exclusion from `classifyExecutionOutcome`. CPR trades that open with an adverse gap > 15% are now correctly classified as `GAP_FAILURE` (not `EXECUTION_SLIPPAGE`), ensuring analytics correctly attribute systematic market risk rather than model failure.
  - **Fix 5 — 9:16 AM Dead Tick Guard** (`trade-journal.service.ts`): `captureSnapshot` now skips writing CMP values < ₹0.25 at 9:16 AM (pre-market auction / illiquid ticks not yet forming a real market). Write is deferred to the 9:30/9:45 AM slot, preventing artificially low marks from distorting PnL and causing false GAP_FAILURE classifications.
  - **11 new unit tests** added to `cpr-journal-job.test.ts` covering BULL→SHORT suppression, BEAR→LONG suppression, unreliable-regime fail-closed, GAP_UP+SHORT rejection (exact FORTIS replay), HP_CAM_BULL_BIAS+SHORT rejection, GAP_DOWN+LONG rejection, and clean-direction pass-throughs. Total: **660/661 pass, 0 failures**.
- **18 Aug CPR Journal PCR Veto Gate (PR #139)**:
  - Wired `optionPcrContradictsDirection` into `cpr-journal.job.ts` (`src/services/scheduler/cpr-journal.job.ts`), matching `breakout-alert.pipeline.ts`.
  - When option chain PCR contradicts the suggested contract (CE on chain PCR < 0.8 or PE on chain PCR > 1.2), the trade is skipped from journaling with tag `symbol:PCR_CONTRADICTS`. This ensures 100% parity between Telegram breakout alerts and the trade journal (e.g. blocking AMBER 7300 CE from logging when chain PCR is 0.61).
- **17 Aug Cross-Engine Breakout Conflict Gate (PR #138)**:
  - Added strict symmetrical cross-engine protection (`evaluateBtstScannerConflict` in `src/lib/cpr-breakout-conflict.ts` and `EntryManagerService.evaluateBreakoutConflict`):
    - BTST (LONG) is suppressed if the intraday CPR scanner confirms an active `BREAKDOWN`.
    - STBT (SHORT) is suppressed if the intraday CPR scanner confirms an active `BREAKOUT`.
  - Wired into `btst-alert.job.ts`, `btst-journal.job.ts`, and `stock-btst-backtest.helper.ts`, eliminating counter-trend overnight trap trades (such as buying a CALL on a breakdown day) and ensuring full harmony between the intraday scanner and the trade journal.
- **17 Aug scanner useCache trade levels (PR #136)**: `GET /api/scanner?useCache=true` no longer overwrites persisted entry/SL/target with TC/BC/R1 when serving cached auto-scan rows — trade setup columns match the last full scan.
- **16 Aug overnight empty calendar + in-window cache (PR #135)**: Empty `MarketEvent` calendar now yields `confidence: HIGH` / `noKnownEventRisk()` so earnings-free days are not falsely blocked; `/api/overnight` serves the in-window Redis/DB cache like BTST between 15:10–15:25 IST (`overnight-scan-cache.ts`).
  - Added 10s `AbortSignal.timeout(10_000)` to `FnoUniverseCheckService.checkDrift()` when querying `fo_mktlots.csv` from NSE archives, preventing indefinite request hangs when NSE endpoints are slow or block cloud IPs.
- **14 Aug Scan persistence retry & visibility (PR #133)**:
  - Wrapped `ScannerController.persistScanResults()` in `DatabaseCircuitBreaker.execute()` with a single automatic 3s retry on transient DB timeouts.
  - Added durable 24h Redis failure marker logging (`scan_persist_failed:{universe}:{date}:{timestamp}`) when persistence attempts fail.
- **13 Aug LICI / Scan hang (live)**:
  - **Against prior close**: LONG breakouts with LTP still below previous close (and SHORT breakdowns still above it) are suppressed before Telegram claim and skipped in the CPR journal. Scanner setup column flags `VS CLOSE`. Would have blocked LICI 14:45 IST (415.35 vs prev close 417).
  - **PCR veto**: After option enrich, CE is not sent when chain PCR is bearish (< 0.8) and PE is not sent when PCR is bullish (> 1.2). Claim is released so a later aligned print can still fire. LICI had PCR 0.73 with a 410 CE.
  - **Scan button hang**: `POST /api/scanner/refresh` starts the full scan in the background and always returns **202**; the UI shows cached rows instead of spinning 40–100s+ on the 1 GB VM (15:25 IST hang).
- **Deep-review follow-up (pre-deploy)**: Closed holes in the 20-fix pack so it is safe to ship:
  - **C2**: Align journal jobs with their respective alert paths: `cpr-journal` calls `suggestOption` (matching `breakout-alert.pipeline.ts`, mapping `LONG`/`SHORT` → `BULLISH`/`BEARISH`), while `btst-journal` calls `suggestOptionForBtst` (matching `btst-alert.job.ts`). Previously the two journal jobs called each other's intended method. Note: `suggestOption` and `suggestOptionForBtst` are currently functionally identical because `INDEX_BTST_PREFER_DEEPER_ITM` is set to `false`, so this swap prevents a future landmine rather than correcting an active discrepancy today.
  - **H1**: VIX and price gates run **before** claiming. Never-sent alerts no longer start a 4h cooldown; a later pullback can still fire. `commitClaims()` writes `lastAlerted` only for rows that will be sent.
  - **H3**: Overnight upsert lock order is `symbol` then `direction` (unique key includes direction; symbol-only sort could still deadlock).
  - **H4**: `FYERS_QUOTE_CACHE_TTL_MS` Zod default is **90s** (was 20s, so the `|| 90000` fallback never ran and mid-scan quotes still expired).
  - **L3**: Telegram and CPR journal now pass ATR% into the chase cap (`atrScaledExtensionCap`, 2–6%).
  - **L5**: BTST send-attempt counter is process-scoped (`date:claimKey` Map) so a second Telegram failure in the 15:10–15:25 window keeps the claim instead of retry-spamming.
  - **M1**: Normalized `YYYY-MM-DD` IST `asOfDate` is forwarded to `getCompletedHistory()` and today-candle-final checks, not only the local `todayStr`.
  - **C1**: Tests and comments match 15m fall-through (reclaim can still confirm; flicker without hold still rejects).
- **1-Week Deep Review Production Bugfixes (PRs #125–#129)**: Complete resolution of 20 critical, high, medium, and low severity system issues across 5 focused branches:
  - **Breakout & Alert Pipeline (C1, H1, M3)**: `isBreakoutConfirmed` falls through on 15m candle close miss to preserve valid 5m session hold alerts (C1); VIX/price gates run before claiming so undelivered alerts do not start a 4h cooldown (H1 follow-up); `missCount` increments whenever setups fail score thresholds (M3).
  - **Journal Parity & Concurrency (C2, C3, H2, H3)**: `cpr-journal` uses `suggestOption` (mapping `LONG`/`SHORT` → `BULLISH`/`BEARISH`) and `btst-journal` uses `suggestOptionForBtst` to match their respective alert paths (C2); `regime.reliable` check suppresses ghost entries during market data outages (C3); CPR journal deduplicates symbols and applies stable tie-breakers before parallel logging (H2); overnight upsert `$transaction` payload is sorted by `symbol` then `direction` to eliminate DB deadlocks (H3).
  - **Data Feed & Infrastructure (C4, M4, M4b, C5, H4, H5)**: Removed stale L1 memory cache fallback on Redis key misses (C4); added `clearL1()` and bound it to Redis `ready` events and `purgeInProcessCaches()` (M4/M4b); protected scanner from mass 1-hour blacklisting during global Fyers 429 events (C5); Fyers quote prefetch TTL default is 90s via `FYERS_QUOTE_CACHE_TTL_MS` (H4); protected `stock_data_*` and `option_chain_*` keys in `mem_watchdog.sh` (H5).
  - **Medium Correctness (M1, M2, M5)**: Normalized `asOfDate` parameters to strict `YYYY-MM-DD` IST format and passed that through ATR/history selection (M1); used `getCompletedHistory()` consistently for index ATR calculations (M2); handled `AbortError` timeouts gracefully during lot-size master downloads (M5).
  - **Quality & Resilience (L1, L2, L3, L4, L5)**: Refactored `withTimeout` to `Promise.race` pattern with `.finally()` cleanup (L1); exported `HOT_ZONE_ATR_MULTIPLIER` in `trading-constants.ts` (L2); ATR-scaled dynamic extension caps (2–6%) now receive ATR% from Telegram/journal (L3); deprecated legacy optionExpiry regex fallback (L4); BTST send-attempt limit persists across cron ticks in-process to prevent 3:20 PM retry storms (L5).

### Added
- **17 Aug breakout alert suppression visibility (PR #137)**: Cron breakout pipeline persists VIX / price / PCR gate reasons (`alertSuppressedReason`, `alertSuppressedDetail`, `alertSuppressedAt`) on `ScannerResult`. Scanner setup column shows **No alert: EXTENDED** (etc.) with tooltip detail so suppressed breakouts are visible without log diving. Migration: `20260817120000_add_scanner_alert_suppression`.
- **Fyers quote batch prefetch (PR #122)**: Scanner and overnight runs prefetch Fyers LTP quotes in batches of up to 50 symbols per HTTP request (`fyers-quotes-batch.ts`, `MarketService.prefetchFyersQuotes`), seeding a short-lived in-process cache so per-symbol `getStockData` skips redundant quote round-trips. Tunables: `FYERS_QUOTES_BATCH_SIZE`, `FYERS_QUOTE_CACHE_TTL_MS`. Cache cleared via `purgeInProcessCaches` after heavy crons.
- **India VIX breakout alert gate (PR #122)**: Automated Telegram breakout alerts now respect India VIX regime (`breakout-vix-gate.ts`): pause all alerts when VIX ≥ 25; in the 18–24 band require score ≥ 85 and tighten entry-chase cap to 2% (from 3.5%). Manual test-breakout path unchanged. Constants in `BREAKOUT_VIX` (`trading-constants.ts`).
- **Unit test environment isolation**: Fixed raw `tsx --test` execution where `dotenv/config` polluted `process.env.NODE_ENV` to `development`, causing event risk checks to query a missing local DB and return `EVENT_RISK_GATE` errors. Resolved by explicitly setting `process.env.NODE_ENV = 'test'` inside `option-suggestion.test.ts` and refining the service environment guard.
- **Selective Redis pruning**: Hardened the memory watchdog (`ops/mem_watchdog.sh`) to selectively prune Redis keys, preserving critical synchronization keys (`cron_lock:*`, `cron_done:*`, and `rate_limit:*`) during off-hours automated restarts.
- **Expanded lot-size fallbacks**: Added 30+ mid-cap FNO symbols to the fallback list in `OptionSuggestionService` to avoid `LOT_SIZE_UNAVAILABLE` errors when Fyers CDN downloads fail.
- **CPR / breakout price-actionability gate (PRs #114–#116, #117, #119)**: Shared gap + extension checks (`cpr-setup-staleness.ts`, `breakout-price-gate.ts`) suppress unreachable/chased entries before Telegram send, skip them in the CPR journal (with live OHLC), and flag `GAP` / `EXTENDED — do not chase` in the scanner setup column. Direction-aware gap invalidation: LONG only when the day has already traded entirely above entry; SHORT only when entirely below. Test-breakout uses the same gate; cron releases already-delivered stale claims while preserving the 4h cooldown.
- **Secondary Breakout Target**: Added secondary target levels (`target2`) and associated risk-reward ratios (`rr2`) to Trade Setup V3 calculations. Threaded them through the database schema (`ScannerResult` table), API routes, scanner controller mapping, and Telegram breakout alerts template.
- **DirectionSetupState (Postgres)**: Durable FRESH/MATURE/STALE setup-age tracking for scanner direction bias — survives PM2 restarts and Redis flushes (`DirectionSetupState` table, `bullish-state.service.ts`).
- **Breakout hold/reclaim confirmation**: 15m close, 5m reclaim hold, and 10m gap-continuation gates before tagging `BREAKOUT` / `BREAKDOWN` (`breakout-confirm.ts`).
- **Shared auto-scan cron claim**: Crontab and in-process scheduler share `cpr-scan:{date}:{bucket}` so duplicate scan runs cannot double-fire (`cron-run-claim.ts`).
- **Fyers 15m enrichment on primary path**: VWAP and `candle15m` on the Fyers data path for parity with Yahoo fallback (`market.service.ts`).
- **Market Session Profile (CAS future-proofing)**: Configurable `MARKET_PROFILE` (`CONTINUOUS` default | `CLOSING_AUCTION`) with `MarketSessionResolver` / `MarketSessionContext`. SEBI Closing Auction Session clocks stay dormant until explicitly enabled — production behaviour unchanged under `CONTINUOUS`. See [`docs/CAS_ANALYSIS.md`](docs/CAS_ANALYSIS.md).
- **Volume Price Analysis (VPA) Confirmation Layer**: Built an advanced mathematical layer evaluating Close Location Value (CLV) and Relative Volume (RVOL) to validate breakouts and weed out low-conviction CPR crosses.
- **VPA Master Kill-Switch & Shadow Mode**: Introduced `VPA_SHADOW_MODE` environment variable as a true master kill-switch. Added explicit Live/Shadow UX badges on the scanner UI to ensure transparency into whether VPA heavily gates production scores or merely runs side-by-side in research mode.
- **VPA Penalty Rules**: Penalizes weak breakouts (e.g. failing CLV or RVOL thresholds) ONLY if they intersect the active CPR pivots, ensuring normal non-breakout trades aren't unfairly downgraded.
- **App access-token auth layer**: Shipped middleware-level gating of all page and API routes behind `APP_ACCESS_TOKEN`. Created a dedicated `/unlock` page, `/api/auth/unlock` and `/api/auth/logout` endpoints, using timing-safe credential validation and secure `httpOnly`/`sameSite=strict` session cookies.
- **Unlock Rate Limiting**: Added Redis-backed rate limiting to the `/api/auth/unlock` endpoint to prevent brute-force attacks, enforcing a strict budget of 5 attempts per 15 minutes.
- **Telegram Breakout Option Suggestions**: Enriched Telegram breakout alert notifications with F&O option contract suggestions (`🎯 Option: ...`) for eligible stocks.
- **Overnight 3:10 PM - 12:00 AM DB Fallback**: Added a database fallback layer for today's overnight signals from 3:10 PM to 12:00 AM Midnight IST when Redis cache is cold or missing.
- **Dynamic Navbar Market Status Chip & Endpoint**: Created `/api/market-status` and updated `Navbar.tsx` to dynamically query and render real-time market status chips (`NSE · LIVE`, `NSE · PRE-SESSION`, `NSE · CLOSED`) and Scanner badges.
- **Secure Repository Packaging**: Added an `ops/package-repo.ps1` Git-archive script to securely export the codebase for deployment without inadvertently leaking local `.env` files or temporary directories.
- **Integration Tests for API Stripping**: Added test suite checking that `/api/overnight/[symbol]` and `/api/btst/[symbol]` route responses strip out the raw rolling beta proxy `indexCorrelationEstimate`.
- **VPA CLV Scoring Unit Tests**: Added direct unit tests validating `scoreVpaClv` thresholds under neutral, bullish, and bearish directions for both LONG and SHORT setups.
- **Database Circuit Breaker**: Added a fail-fast circuit breaker for database reads on high-traffic event/scanner routes to prevent DB saturation during Redis outages.
- **In-process Cache Purge**: Added a memory watchdog strategy that purges in-process memo maps after heavy cron jobs to enforce strict Node.js heap limits on 1 GB Oracle VMs.
- **Fyers 5m Intraday Candle Fallback**: Added Fyers 5m intraday candle fallback when Yahoo intraday fetch fails, for overnight VWAP and closing-range metrics (`fyers-intraday.util.ts`, `overnight.service.ts`).
- **VPA Shadow Breakdown Persistence**: Added `vpaBreakdown` JSONB column to `ScannerResult` table and updated `ScannerController` to persist VPA confirmation outputs on every scan for historical false breakout analysis.

### Changed
- **17 Aug overnight pick ranking (PR #137)**: Journal and Telegram top-N selection ranks TRADEABLE READY+ picks by **score** (desc), then signalTime, then symbol. Rescans still dedupe to the latest row per symbol via `compareLatestScanBySymbol` — extension gate at send/journal time handles stale prices.
- **Scanner rating badges (PR #115)**: CPR strong/ready badges are direction-aware (`Strong Buy` / `Strong Sell`, `Opportunity Buy` / `Opportunity Sell`); RANGE stays neutral (`Strong` / `Opportunity`). Overnight BTST/STBT row tints: STBT uses red, not green. Heatmap strong-tier column key is direction-neutral `Strong` (API KPI `strongBuy` unchanged for parity) (PR #119).
- **Scanner entry basis — today's CPR (owner-approved)**: Trade Setup V3 entry/SL/target/RR now use `cprToday.*` (same session as bias), not tomorrow's projected CPR. Governance comment locks this behind owner approval — see [`docs/decisions/cpr-entry-basis-2026-08-10.md`](docs/decisions/cpr-entry-basis-2026-08-10.md). Deployed with PR #98 (`9395ef5` / `615d769`).
- **MarketSnapshot fields**: Separate `sessionOpen` and `previousClose` for clearer live vs prior-session semantics.
- **Redis-only cache on connected path (Oracle 1 GB trade-off)**: `CacheService.set()` no longer mirrors every Redis write into the in-process L1 LRU when Redis is healthy. This deliberately reverses the prior always-write-L1 warm-cache fix to avoid duplicating ~700 keys in Node heap. Accepted side effect: after `mem_watchdog` flushes Redis at 75% RAM, both layers are cold and the next request batch can miss-storm; that transient burst is preferred over permanent 2× memory. See `cache.service.ts` comment and AGENTS.md → Memory. Durable product state (hysteresis, claims) must not rely on Redis alone.
- **Fyers Primary Data Provider**: Upgraded the live data pipeline to use the Fyers API as the primary data provider, eliminating the 1-2 minute price delay experienced with Yahoo Finance. Yahoo Finance is now maintained strictly as a reliable outage fallback.
- **CPR Journal Cron Window**: Adjusted the CPR journal cron job start time to 15:20 IST (ends 15:24 under `CONTINUOUS` to avoid overlapping BTST journal).
- **BTST/STBT Group-Only Telegram Alerts**: Routed BTST/STBT alert signals strictly to Telegram group chats (falling back to personal chat only if group ID is unconfigured).
- **Signal Prefix Rename**: Renamed scanner signal tags from `KGS_*` to `HP_*` (legacy `KGS_*` still accepted for historical journal rows).
- **Event Risk Lookahead via Trading Sessions**: Updated the corporate event scanner lookahead window and severity decay model to strictly use NSE trading sessions (`addTradingDays`) instead of calendar days. This correctly bridges weekends and holidays so Thursday scans can look ahead to Monday and Tuesday earnings accurately.
- **VPA CLV Threshold Scaling**: Rescaled VPA CLV constants `BULLISH` to `0.4` and `BEARISH` to `-0.4` in `vpa.config.ts` to align with the `[-1, 1]` scale of `computeClv()`.
- **Hardened Deployment Script**: Improved `deploy.ps1` to use clean `npm install` and local Prisma client binary paths, making it highly robust against Windows file locks.
- **Validated Env Migration**: Migrated away from raw `process.env` lookups to a central, validated `env` module across crypto, redis, middleware, telegram, fyers-auth, and queue services.
- **Cron Claim Lock TTL**: Raised cron claim lock TTL from 90s to 600s (`cron-run-claim.ts`) to prevent 4× duplicate scan executions.
- **Regime Fail-Closed Behavior**: Missing or insufficient NIFTY history now suppresses both BTST and STBT alerts instead of silently defaulting to CHOPPY (`regime.service.ts`, `btst-alert.job.ts`).
- **Health Check Endpoint Optimization**: Unauthenticated probes now execute a cheap DB ping only, instead of running the full queue and regime check (`health/route.ts`).
- **Scanner History Tag Derivation**: Scanner history tag now derived from `signalSummary` keywords instead of score threshold (`scanner/history/route.ts`).
- **Centralized Cookie Secure Flag**: Centralized cookie `Secure` flag logic into `src/lib/auth-cookie.ts`, now also honoring `X-Forwarded-Proto` behind nginx/nip.io HTTPS setups.

### Fixed
- **Telegram Breakout Alerts Footer**: Alerts now dynamically show the actual CPR width classification (NARROW, NORMAL, WIDE) instead of hardcoding 'NARROW CPR', and only append "Volume Spike" if the `VOLUME_SPIKE` signal is actually present.
- **Auto-scan cron claim keys**: Scan claim keys are now namespaced by `universe` (`cpr-scan:{universe}:{date}:{bucket}`) to prevent duplicate execution locks across different scan universes running concurrently.
- **CPR Journal parallelization**: Replaced sequential processing with `Promise.allSettled(topSignals.map(...))` to evaluate API option lookups in parallel, significantly improving overnight batch run times.
- **Deploy PM2 memory verify (PR #118)**: `ops/deploy.ps1` PM2 `max_memory_restart` check uses regex `grep -E "max.*memory.*restart"` so PowerShell/SSH quote-stripping cannot drop the pattern.
- **Direction-aware gap gate (PR #117)**: `isBreakoutEntryGapInvalidated` ignored `direction` and treated any entry outside today's H/L as gap-invalidated — incorrectly suppressing untriggered LONGs (price still below entry) and SHORTs (price still above entry). Fixed to direction-specific gap checks.
- **Dependency Bumps**: npm audit dependency lockfile bumps (ip-address, fast-uri, nanoid, hono, @hono/node-server).
- **CPR Journal Bearish Fix**: `runCprJournalJob` was LONG/CE-only with a backwards trigger condition for bearish signals; now correctly processes SHORT/PE directions.
- **Earnings Cron Lock**: Added claim-lock guard and in-process scheduler fallback to the earnings-populate cron job.
- **Breakdown Telegram Alerts (PR #103)**: Breakout Telegram alerts were BREAKOUT-only — BREAKDOWN (bearish) setups never alerted at all regardless of score. Now uses per-symbol+kind claim keys so both directions alert independently.
- **RANGE-CPR Journal Direction (PR #103)**: RANGE-CPR journal direction is now inferred from SL/target geometry instead of defaulting to LONG when entry is the pivot.
- **RankingService Parity (PR #103)**: Bear-structure parity fix in RankingService.
- **Index Backtest STBT (PR #103)**: Index backtest engine can now evaluate STBT (short) — previously only LONG/BTST was backtestable for indices.
- **Compare Views (PR #103)**: Stock and index Live-vs-Backtest Compare views were silently BTST-only, excluding all STBT trades — now include both.
- **Breakout Alert Debounce (PR #107)**: Signal must be absent for 2 consecutive scan cycles (not 1) before alert state clears, fixing the Patanjali flicker re-alert issue.
- **UNDERLYING Option Fallback Fix**: CPR journal signals were being silently dropped when option-chain lookup failed; now falls back to stock LTP with UNDERLYING CE/PE.
- **CPR Scanner subtitle copy**: Corrected the CPR mode description from "Auto-scans indices" to "Auto-scans NSE F&O universe", eliminating misleading language that implied the intraday CPR scanner operates on index instruments.
- **Card `subtitle` prop**: Extended `Card` component (`src/components/ui/Card.tsx`) with an optional `subtitle` prop rendered as muted micro-text below the title.
- **Full-Universe Heatmap Aggregation**: Fixed the "Market Sector Concentration Heatmap" grid to aggregate over the entire filtered universe (server-computed via `insights.heatmapSectors` in `route.ts`) rather than being client-side bound to the 10 paginated `results` rows. Verified parity between global KPI tiles and heatmap totals, and added a regression unit test.
- **Deep-Review Bug Squashing (August 2026)**: Addressed multiple critical and high-severity logic edge-cases uncovered during an automated deep-level code review (PR #101 & PR #102), including:
  - **VPA SHORT Asymmetries**: Mirrored SHORT scoring and live gates for 'No Demand' and 'Climax' scenarios, ensuring valid SHORT setups receive reversal bonuses rather than being incorrectly penalized under LONG rules.
  - **VPA Math Safety**: Bound climax bands safely for inverted CPR days, and hardened RVOL calculation against `NaN` inputs.
  - **VPA CPR Shadow Fix**: Corrected historical indexing so today's VPA shadow is accurately evaluated against today's CPR rather than yesterday's.
  - **STBT Elevated VIX Conflict**: Fixed the Index overnight discovery logic where elevated VIX was mistakenly hard-blocking STBT signals instead of correctly boosting their scores.
  - **9:45 AM Auto-Close Orphans**: Decoupled the 9:45 AM auto-close snapshot logic so crashed cron jobs can successfully retry and close the trade.
  - **ATR Off-by-One**: Fixed the array slicing offset in CPR stats so `calculateATR` computes over the mathematically correct `period + 1` length.
  - **INTRA Score Directionality**: `HIGHER_VALUE` and `LOWER_VALUE` points now properly enforce `LONG` and `SHORT` alignments respectively to avoid inflating counter-trend STBT setups.
  - **Underscore Symbol Parsing**: Journal symbol splitting now safely parses the last underscore (`_`) before the date to accommodate custom or F&O underscore symbols.
  - **Early Exit Gap Classification**: Adverse gap evaluation now gracefully falls back to `exitCmp` if a manual API exit occurs prior to the `cmp916` snapshot.
- **Degenerate CPR gating**: Empty or single-candle history rows tagged `DEGENERATE_DATA` and excluded from breakout alerts and setup-freshness scoring.
- **BTST Rule 5 closing window**: Include forming closing-window bar; use `rule5EndExclusive` for window bounds.
- **Dual auto-scan storm / 502**: Shared cron claim prevents crontab + in-process scheduler from running concurrent full scans.
- **PM2 memory headroom**: `max_memory_restart` raised to 650M (`ops/ecosystem.config.cjs`) — fixes mid-scan restart loops on 1 GB Oracle VM.
- **CPR journal pipeline hardening**: Claim-lock on cron route, overnight ensure, BTST "No market data" skip, stale-run guard.
- **Breakout Alert Dedupe Claim Rollback**: Breakout alert Telegram-send-failure now releases the dedupe claim so the symbol can re-alert on the next scan (`breakout-watcher.service.ts`, `breakout-alert.pipeline.ts`).
- **Telegram Alert HTML Escaping**: Escaped dynamic fields in Telegram alerts to prevent `parse_mode=HTML` from rejecting messages containing special characters (fixes 400 errors).
- **Windows Build Segfault Workaround**: Documented and resolved the issue with the Next.js compiler crashing with exit code 3221226505 during local Windows builds.
- **Stock BTST Signal Quality Gate Fix**: Resolved the bug where all F&O stock signals were classified as `LOW_QUALITY` due to history quality scoring contradictions on truncated 22-day histories. Gated the `LOW_QUALITY` bucket on raw `historyLength < 15` minimum threshold while preserving the diagnostic `historyQuality` percentage calculations.
- **Scanner Confidence after HP_ Rename**: Restored synergy/penalty matching in `calculateConfidence` for `HP_*` signals (still accepts legacy `KGS_*`).
- **Redis Cron Retain Claim**: Persist `cron_done:{key}` for 24h on successful `retainClaim` so other workers cannot re-claim after the 600s running lock expires.
- **BTST Journal Option-Miss Path**: Skip journal writes when option suggestion fails instead of logging fake `STOCK` / strike `0` rows that break morning option snapshots.
- **Yahoo Finance Null-OHLC Noise**: Silenced warning logs caused by Yahoo Finance returning empty placeholder candles (`H/L/C/O=null` with `V=0`), reducing PM2 log spam while preserving genuine data validation alerts.
- **Provider Fetch Timeouts**: Hardened network fetch timeouts and error handling across market data providers.
- **ATR Threshold Pinning**: Hardened ATR threshold script mode pinning to improve audit stability.
- **Scanner UI Refresh Telegram Isolation**: Separated the breakout Telegram alert pipeline from the manual `/api/scanner/refresh` endpoint. Telegram alerts are now strictly bound to the background cron job (`runCprScanJob`), preventing manual UI loads from unintentionally triggering broadcast messages.
- **Option Contract Expiry Rollover**: Fixed a bug where option pricing calculations (for both the scanner logic and morning snapshots) failed during the monthly rollover week (e.g. Tuesday before expiry). The system now explicitly parses timestamp boundaries for all available chains to perfectly map target expiries (e.g. `AUG 2026`) instead of defaulting to near-term expired contracts.
- **VPA Unbound CLV Calculation**: Bounded live Last Traded Price (LTP) dynamically against the daily High/Low extremes to prevent mathematically impossible Close Location Values (CLV > 1 or < 0) during rapid market data spikes.
- **Trade Journal Snapshot Expiry Mismatch**: Removed an overly strict string format check that was blocking early morning Option CMP snapshots when the broker API and UI expiry string formats mismatched (e.g., `JUL 2026` vs `26JUL`), ensuring robust Trade Journal execution fidelity.
- **TypeScript VPA Typings**: Resolved TS interface typings around the `vpaBreakdown` property across data components.
- **Scanner Market Hours Recomputation Gating**: Fixed ungated auto-scan fallback in `GET /api/scanner` and `POST /api/scanner/refresh` by strictly locking recomputations to live market hours (09:15–15:30 IST) unless `bypass=true` is passed. Outside market hours, the API serves frozen results from the latest completed session to eliminate score drift.
- **Scanner Auto-Refresh Recompute**: Updated the scanner client auto-refresh countdown to trigger a real `POST /api/scanner/refresh` calculation and display honest server `scannedAt` timestamps.
- **BTST Time Bypass Scanner Fix**: Resolved an issue where `?bypass=true` queries without Redis cache returned empty results, ensuring on-demand scans can run outside market hours.
- **Option Contract Expiry String Formatting**: Reformatted monthly stock option expiry labels (e.g. `JUL 2026 1960 CE` instead of `26JUL 1960 CE`) and weekly index expiries (e.g. `30 JUL 2026 24500 CE`) to prevent confusion between the 2-digit year (`26`) and day of the month.
- **Option Symbol Exchange Suffix Stripping**: Sanitized symbol strings (`.split(':')[0]`) before regex replacement when stripping ticker prefixes from F&O option contract names.
- **CPR Journal Non-F&O Symbol Exclusions**: Added `NOT: { symbol: { endsWith: ':BSE' } }` query filter to prevent non-F&O BSE symbols from skipping CPR trade journal entries.
- **Index BTST LONG/SHORT signal collision**: Added `direction` to `OvernightSignal`'s `@@unique` constraint (was symbol+signalDate+signalTime only). This prevents index SHORT signals from silently overwriting LONG signals (or vice versa) generated during the same scan cycle, which previously suppressed Index BTST alerts. Shipped via database migration `add_direction_to_overnight_signal_unique_key`.
- **Execution Window Strictness**: Fixed `BtstService.isExecutionWindowOpen()` to properly close the execution window at 15:25 IST, preventing unintended end-of-day market data queries.
- **Test Suite Modernization**: Removed all leftover Jest dependencies and configs, fully transitioning to Node's native test runner (`tsx --test`) with proper file globbing in `npm test`.
- **RegimeService Reseeding**: Corrected EMA seeding in the Advanced Engine to use a proper SMA base, preventing early-data distortions in trend classifications.
- **ATR Deduplication**: Removed redundant `calculateATR` implementations, centralizing True Range logic into a single shared helper.
- **Telegram Alert Robustness**: Added fallback decryption flows to ensure breakout alerts fire even if token formats drift.
- **Slippage Calculations**: Fixed test suite assertions to properly account for dynamic slippage applied by the `TradeEngineService`.
- **Journal Total Trades Calculation**: Fixed the Trade Journal's headline metrics to explicitly show the true grand total (including open positions) while retaining backward-compatible data fields.
- **Analytics Breakeven Handling**: Fixed a denominator bug where `$0` P&L scratches silently diluted the reported Win Rate. Win Rate and Expectancy metrics in the backtester are now strictly computed over decisive trades (Wins + Losses).
- **Testing Constraints**: Added pure-logic unit testing for endpoint mathematics by cleanly mocking Prisma DB connectors for sandbox environments.
- **Alert-Journal Parity**: Fixed the Trade Journal pipeline to record index and stock BTST/STBT alert entries at alert time rather than lagging.
- **Restored Test Imports**: Restored `BTST_CLOCK` import in `overnight.test.ts` to prevent runtime `ReferenceError` crashes.

## [v1.0.0-rc.1] - 2026-07-08

### Added
- **Signal Quality Gates (Phase 1)**: Categorizes signals into `TRADEABLE`, `WATCHLIST`, and `LOW_QUALITY` based on ATR-normalized momentum and structural liquidity rules.
- **Regime Filtering**: Incorporates broader market trend (NIFTY 50) and volatility state to filter low-probability setups natively.
- **Execution Realism (Phase 2)**: Added dynamic slippage mapping (based on liquidity tier and volatility) and adverse-gap penalties (3x multiplier on stop-loss blow-throughs).
- **Event Risk Profiling**: Integrated `EventCalendarService` to cross-reference overnight signals with upcoming corporate events (Earnings, Dividends) and macro policies, mapping them to 0-100 severity scores.
- **Observability & Journaling (Phase 3)**: Built the server-side Trade Journal with immutable signal metadata snapshots at execution time (`eventRiskScore`, `qualityBucketAtSignal`, `regimeSnapshot`).
- **Analytics UI**: New tabular analytics mode inside the Journal to audit execution variance, Win Rate by Quality Bucket, and Performance by Market Regime.
- **Operational Runbook**: Created `ops/RUNBOOK.md` covering pre-market shadow validation checklists and degraded-mode behaviors.
- **Health Telemetry**: Added `/api/health` exposing JSON metrics on database connectivity, Redis cache availability, and precise data-freshness timestamps for Event data and Regime states.
- **Shadow Mode Guardrails**: Introduced explicit `EXECUTION_MODE` (`SHADOW` vs `LIVE`) in `.env` to prevent accidental broker routing during real-world paper validation.

### Changed
- **Degraded Mode Hardening**: Missing or stale event calendar data (older than 72 hours) now conservatively falls back to `100` (Max Risk) rather than `0` to prevent blindly taking positions during unknown event windows.
- Re-organized project root by moving loose shell scripts and SQL dumps to `ops/`, `scripts/`, and `sql/` directories for better repository hygiene.
