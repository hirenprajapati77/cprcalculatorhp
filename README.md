# CPR PRO — Algorithmic BTST/STBT Execution Engine

A production-grade algorithmic validation engine built with Next.js 15, TypeScript, Tailwind CSS, Prisma, PostgreSQL, and Redis caching. This platform has evolved from a standalone Central Pivot Range (CPR) charting terminal into a high-fidelity, execution-aware overnight trading system designed for disciplined shadow validation and eventual live deployment.

---

## ⚡ Features

- **Overnight Validation Engine:** Advanced Engine (`OvernightService`, score 0–130) drives live UI, Telegram alerts, and Trade Journal picks from one `OvernightSignal` source of truth. Simple Engine remains for backtests and research Shadow scoring only.
- **Volume Price Analysis (VPA) Confirmation Layer**: Implements algorithmic footprint tracking (Close Location Value & Relative Volume) to computationally filter weak breakouts. Features a robust `VPA_SHADOW_MODE` master kill-switch to execute mathematically without interfering with base production scores until proven.
- **End-to-End Journaling UI (Phase 3):** Full-stack trade journal with interactive data tables, inline editing for manual exits, CSV export, and signal analytics dashboards tracking Win Rate, Avg PnL, and Exec Variance.
- **Intraday Snapshots (T+1):** Automated cron jobs capture exact option prices at 9:16, 9:30, 9:45, and 10:00 AM on the next trading day, locking in true execution data for journal fidelity.
- **Advanced CPR Analytics:** Rolling 20-day CPR compression checks, dynamic Pivot-Distance grading, and relationship matching (Higher/Lower/Inside/Overlapping).
- **Strict Quality Gates:** Filters low-probability setups utilizing broader market regime alignment (NIFTY 50 trend), structural liquidity rules, and 15-day ATR momentum histories.
- **Event-Risk Profiling:** Automatically cross-references setups against corporate (Earnings/Dividends) and macro events, applying a hard fallback if calendar data goes stale.
- **Server-Side Journaling:** Immutable signal metadata snapshots — **Advanced** score (authoritative) plus optional **Shadow** (Simple V2 research), regime, and event risk — bound to every generated trade.
- **Aesthetic Terminal UI:** Responsive dark-themed dashboard mapping raw CPR calculations alongside execution telemetry (Recharts).
- **Resilient Fallback Design:** Database Circuit Breaker pattern with gracefully degraded cached responses, ensuring 99.9% uptime for the UI even during database outages. Includes live session OHLCV aggregation on Yahoo Fallback and inter-batch scan pacing (`YAHOO_SCAN_BATCH_DELAY_MS`) so session extremes and cumulative volume remain accurate during broker rate limits or disconnects without secondary provider throttling on low-memory VMs.
- **Strict Environment Validation:** Zod-enforced environment variable schemas fail fast at startup if configuration is invalid. **`APP_ACCESS_TOKEN` is required in production.**
- **Market Session Profile (CAS-ready):** Timings come from `MARKET_PROFILE` (`CONTINUOUS` default = current production clocks). `CLOSING_AUCTION` is dormant until explicitly enabled — see [`docs/CAS_ANALYSIS.md`](docs/CAS_ANALYSIS.md).
- **Tiered Code Coverage Governance:** Enforces strict coverage floors across 4 architectural tiers (`Tier 1 Core Lib: >=90% lines, >=85% branches, >=90% functions; Tier 2 Trading Engine: >=85% lines, >=80% branches, >=90% functions; Tier 3A Market Tools: >=64% lines, >=70% branches; Tier 3B Backtest: >=46% lines, >=62% branches`) via `scripts/check-coverage-tiers.ts`.
- **Zero-Dependency E2E Testing & Security Hardening:** 37 automated E2E integration tests across 17 test suites verifying critical user workflows, concurrency resilience, and security attack vectors (CWE-1236 CSV injection, timing attack immunity, path traversal, auth bypasses).
- **Deterministic Build Identity & Deploy Visibility:** Bounded 12-character git commit SHA build ID (`scripts/generate-build-id.js`) exposed via `/api/build-id` and verified during deployments.
- **Production Smoke Verification:** Standalone smoke verification script (`scripts/smoke-verify.ts` / `npm run smoke`) with default TLS enforcement verifying health, build ID, security headers, and authenticated endpoints.
- **Scoped Database Query Protection:** Strict transaction-scoped statement timeouts and application-level deadlines (`executeGuardedQuery` in `src/lib/db-query-guard.ts`) preventing runaway queries and dangling Prisma transaction slots.
- **ORB Entry & Stop Re-anchoring (Step 3)**: Implements dual-mode trade setup anchoring (`CPR_PULLBACK` vs `ORB_BREAKOUT`). When 15-minute Opening Range boundaries are breached on volume confirmation, entry anchors to OR High/Low with Stop Loss at OR Midpoint and ORB-aware price gating, eliminating false `GAP_INVALIDATED` and `EXTENDED` rejections on momentum trend days.
- **Pace-Normalised Intraday Volume (Step 2)**: Dynamically scales live volume ratios by expected session progress (`expectedVolumeFraction`) across the 375-minute NSE session (09:15–15:30 IST) with opening-spike protection (< 09:30 IST), eliminating artificial score penalties on early-morning breakout candidates against 20-day full-day averages.
- **Volume Telemetry & Range Provenance (Step 1)**: Asynchronous non-blocking telemetry engine recording quote source provenance (`FYERS_QUOTE`, `INTRADAY_TODAY_BAR`, `STALE_PREV_DAY`) and minute-of-day ratios into `VolumeTelemetry` with automated rolling retention cron pruning (`/api/cron/retention`).
- **Redis First Caching:** All module-level maps replaced with TTL-managed Redis caches for horizontal scalability.
- **Black-Scholes IV Option Pricing & DTE Filter:** Overnight option suggestions enforce `OPTION_MIN_DTE_OVERNIGHT` (default `3` trading days), solve live IV via bisection (`src/lib/black-scholes.ts`), re-price SL/target at next-session remaining time (`THETA_EXCEEDS_TARGET` rejection), and enforce `OPTION_MAX_SPREAD_PCT` (`10%`) with exact contract lot sizes.
- **Corporate-Action Adjusted Market Tools & Evidence Tiers:** Multi-Year Breakout, Pattern Breakout, and Market Breadth adjust historical OHLCV for splits/bonuses via exchange-adjusted previous close, and pattern grading uses validated `EVIDENCE_V1` tiers (`A+`/`A`/`B`/`C`; see [`docs/PATTERN_TIER_VALIDATION.md`](docs/PATTERN_TIER_VALIDATION.md)).
- **Opening-Range Volume Gate & Gap-and-Go Shadow (`FEATURE_ORB_RVOL`):** Persists daily 09:15–09:30 IST `OpeningRangeVolume` baselines in PostgreSQL and logs `[IntradaySetupShadow]` for ORB RVOL >= 1.5x and gap-and-go setups (shadow by default until `FEATURE_ORB_RVOL=true`).
- **STBT Watchlist-Only & Intraday Bar/Event Store:** STBT setups are `WATCHLIST` (`STBT_WATCHLIST_ONLY`, reversible via `STBT_TRADEABLE="true"`), while `SignalEvent` and `IntradayBars` (5m bars saved at 16:00 IST with deadline-aware retry) record intraday signals and bars for replay validation.
- **Look-Ahead-Free Replay & Backtest Parity:** Replay and backtest paths use `getCompletedHistoryBefore(history, asOfDate)` (`date < asOfDate`) across signal, scanner, BTST, overnight, index-discover, and extension-gate ATR/RSI/EMA calculations (never falling back to unfiltered history in replay), while live calls retain close-aware `getCompletedHistory()`. Scanner option suggestions derive bias from `deriveScannerDirectionForRow()` to match displayed row direction.
- **Shared Fyers Rate Limiter, 429 Guard & ORV Upgrade:** All direct, proxy-forwarded (`x-target-host`), overnight 5m fallback, and login `api-t1.fyers.in` REST calls share a process-wide rate limiter (`FYERS_MAX_RPS`, default `3 req/s`, clamped `1..5`; `FYERS_MAX_RPM`, default `40 req/min`, clamped `10..50`; `FYERS_MAX_RPD`, default `4600/day`, one daily Telegram warning at `70%`) with `'essential'` / `'optional'` / `'reserved'` priority, job-deadline refusal (timeout minus 10%, 5–15s), daily `08:40–08:57` pre-open warm-up (plus `lot-size-prewarm`), cross-scan 15m rotation, and `[ScanSummary]` logging. Any Fyers HTTP `429` pauses **all** Fyers calls for `60s`; queued calls re-check the pause after waiting (daily Redis count committed only after grant); from the 2nd `429` of the day pacing is halved until midnight with a Telegram warning. Option-chain calls no longer retry directly or via proxy after a `429`. Official weekday holiday calendars are marked complete through `2027`, and the overnight gap gate uses `isWeekendGapDay()` (`>= 3` calendar days to next trading day).
- **Watch-Only Intraday Alerts, Swing BUY Triggers, Funnel Recording & Golden Days:** Intraday CPR breakout alerts default to `BREAKOUT_ALERTS=watch` (personal chat only, `"WATCH ONLY — no tested edge"`). Nightly Market Tools watchlists split cleanly across Telegram's `4,096`-char limit and persist durable next-day swing **BUY TRIGGER** alerts (`WatchTrigger` table, `09:20–15:00` checks, `15:00` summary, `MARKET_TOOLS_TRIGGERS=live|shadow|off`, default **`shadow`**). Today's market regime (and dashboard regime card) uses completed bars before today only (cache-proof across the session), and overnight selection picks each stock's latest scan across both directions before filtering. `SignalFunnelEvent` + validated two-sided, uncrossed `TradeJournal` bid/ask quotes (`<= 2m`) record per-candidate eligibility/instrument outcomes, verified daily after `16:30 IST` by `FunnelHealthService`. Journal headline KPIs report **Win Rate (net)** and **Avg Net PnL %** after estimated charges, and CI enforces a `742`-decision golden-days regression test (`docs/golden-days.md`).
- **Standalone Deploy Hardening & Node 22 Runtime:** Production runs **Node `22.24.0`** (startup warns if `< v22`) via `ops/ecosystem.config.cjs` + `server-starter.js` (`384 MB` heap cap, `650 MB` `max_memory_restart`), loading Next.js's compiled config from `.next/required-server-files.json` (`[config: compiled]`). `ops/deploy_extract.sh` keeps 1 previous release in `releases/` for rollback and archives/flushes PM2 logs **before** `pm2 start` so startup banners (`VERSION: 0.1.0`) are preserved. `.env.example` documents `?schema=public&connection_limit=5`, and `ops/NODE22_UPGRADE.md` documents the Node 22 upgrade/rollback runbook.

---

## 🛠️ Tech Stack

- **Frontend:** Next.js 15 (App Router, Server Components), TypeScript, Tailwind CSS, React Hook Form, Zod, Recharts, Framer Motion, Lucide React.
- **Backend:** Next.js API Routes, Prisma ORM, PostgreSQL, Redis.
- **Testing:** Node.js native test runner (`node:test`, `node:assert`), TSX.
- **DevOps:** Docker, Docker Compose.

---

## 🏛️ Architecture & Execution Model

The platform goes beyond raw signal generation by implementing a realistic, multi-layered execution architecture:

1. **Overnight Signal Discovery**: Scans the `NSE_FNO` universe during **15:10–15:25 IST** under the default `CONTINUOUS` profile (confirm slice aligned with Rule 5). Journal cron finalizes picks at **15:25–15:30 IST**. Scoring uses VDU, narrow CPR, Higher/Lower Value, VWAP, 15m confirmation, and close strength (max 130). Under `MARKET_PROFILE=CLOSING_AUCTION`, discovery/journal windows follow SEBI CAS clocks (continuous ends 15:15; official close ~15:35) for eligible symbols via `MarketSessionResolver`.
2. **Signal Quality Gates (Phase 1)**: Evaluates raw signals against dynamic thresholds, assigning them into `TRADEABLE`, `WATCHLIST`, or `LOW_QUALITY` buckets. It incorporates:
   - **Regime Filtering**: Matches signal direction against the broader market trend (NIFTY 50 Bull/Bear) and volatility context.
   - **Liquidity & History Rules**: Requires minimum daily average volume and robust historical data (minimum 15 days) to ensure reliable ATR calculations.
3. **Execution Realism (Phase 2)**:
   - **Event Risk Profiling**: Uses a bulk-fetching `EventCalendarService` to flag individual stock and macro events (e.g., Earnings, RBI Policy) that could unpredictably override technical signals. *(Note: Macro events currently require manual database insertion).*
   - **Dynamic Slippage**: Slippage is not hardcoded. It dynamically scales based on the stock's liquidity tiers and the market's current volatility regime (`HIGH` / `NORMAL` / `LOW`).
   - **Gap Penalties**: Differentiates between favorable and adverse gaps. Implements a severe penalty multiplier (3x) for adverse stop-loss blow-throughs (auction fills) while applying standard slippage to favorable target gaps.
4. **Observability & Journaling (Phase 3 - Completed)**: End-to-end telemetry (e.g., `eventRiskReason`, `slippageModelVersion`, `regimeSnapshot`) tracks exactly *why* a model generated or downgraded a signal, allowing for direct parity analysis against the executed `TradeJournal`. With the new UI layers, execution outcomes (`EXECUTION_SLIPPAGE`, `GAP_FAILURE`, `MODEL_VALID`) are visually audited inside the native journal tab.

### Scheduler: forceDate
- **What it is**: A query param `?date=YYYY-MM-DD` that pins the WATCH evaluation to a specific trading date instead of today.
- **How it flows**: scheduler → `/api/cron/market-tools-watch?date=YYYY-MM-DD` → `MarketToolsWatchService.runWatch({ date })`.
- **When to use it**: Backfill, QA testing, and post-market replay.
- **Why**: This threading was broken in PR #283 and fixed in PR #284 — adding docs prevents recurrence.

---

## 🔍 Deep Audit (2026-12-03)

Branch `feature/cpr-pro-deep-audit-hardening`. Start with [docs/DEEP_AUDIT_REPORT.md](docs/DEEP_AUDIT_REPORT.md).

- **Not ready for live trading.** The platform is SHADOW-only by construction (no order-routing code; enforced by `src/tests/unit/execution-safety.test.ts`).
- **Historical validation** ([docs/SIGNAL_QUALITY_VALIDATION.md](docs/SIGNAL_QUALITY_VALIDATION.md)): 2016–2026 walk-forward on NSE daily data. BTST shows a modest edge over the overnight drift (next-open exit, NIFTY up-trends); STBT is negative net of costs out of sample. Reproduce with `npx tsx scripts/validation/btst-daily-walkforward.ts <dataDir>`.
- **Safety and backtest env vars:**
  - `ALERTS_KILL_SWITCH=true` suppresses all Telegram alerts.
  - `EXECUTION_MODE`: only `SHADOW` is honoured; any other value is ignored and logged as an error.
  - `BACKTEST_INDEX_BTST_FRICTION_TIER=STATUTORY_FUTURES` gives executable index-BTST costs (the legacy default of 0.2 bps/leg omits STT and brokerage).
  - `BACKTEST_STOCK_BTST_FRICTION_TIER=FUTURES_PROXY|STATUTORY_CASH_DELIVERY`.
- Market tools & options follow-up: [docs/MARKET_TOOLS_OPTIONS_REVIEW.md](docs/MARKET_TOOLS_OPTIONS_REVIEW.md) (split/bonus-adjusted breakouts and breadth, contract-exact lot sizes, `OPTION_MAX_SPREAD_PCT` spread cap, default 10; Black-Scholes option SL/target, `OPTION_MIN_DTE_OVERNIGHT` default 3; evidence-based pattern tiers, see [docs/PATTERN_TIER_VALIDATION.md](docs/PATTERN_TIER_VALIDATION.md)).
- Other reports: [trading logic](docs/TRADING_LOGIC_AUDIT.md) · [data providers](docs/DATA_PROVIDER_AUDIT.md) · [Oracle 1 GB](docs/ORACLE_1GB_OPTIMIZATION.md) · [verification](docs/E2E_VALIDATION_REPORT.md).

## 📜 Releases & Changelog
For a detailed version history and architectural changes, please see the **[CHANGELOG.md](CHANGELOG.md)**.
Release `v2.0.0-production` marks the formal transition from a technical terminal into a fully observability-layered overnight execution engine.

**Recent Updates (November 2026):**
- **20 Nov — Step 2: Pace-Normalised Volume for Category B Scoring (PR #329 / `2c66850f`)**:
  - **Pace Normalization (`#329`)**: Added `sessionProgress()` and `expectedVolumeFraction()` in `src/lib/market-hours.ts` (09:15–15:30 IST; opening spike guard before 09:30). Sourced pace-adjusted `volumeRatio` into `SignalService.getSignals()`, `RankingService.calculateScore()` (Category B max 25), and `ScannerService.calculateConfidence()`, while preserving `rawVolumeRatio` for telemetry. Added 8 unit tests in `market-hours.test.ts`.
- **20 Nov — Hotfix: Fractional Moving-Average Volume BigInt Rounding (PR #328 / `2aad5bd6`)**:
  - **BigInt Rounding Fix (`#328`)**: Applied `Math.round()` on fractional 20/50D volume inputs before `BigInt()` in `VolumeTelemetryService.buildRows()`, fixing production RangeError; isolated CI `security:check` with `--omit=optional`; enhanced `deploy_extract.sh` to sync generated Prisma client to root `node_modules`.
- **19 Nov — Step 1: Volume Telemetry & Range Provenance Foundation (PR #327 / `1673620bb0`)**:
  - **Volume Telemetry Pipeline (`#327`)**: Added `VolumeTelemetry` model (`20261119000000_volume_telemetry`), `rangeProvenance` quote tracking (`FYERS_QUOTE`, `INTRADAY_TODAY_BAR`, `STALE_PREV_DAY`), batched non-blocking sweep ingestion, and automated daily retention cron at 13:45 UTC.
- **14 Nov — NIFTY 50 Universe Alignment with Official NSE Indices List (PR #324)**:
  - **Constituent Alignment & Exact 50 Cap (`#324`)**: Aligned `STOCK_UNIVERSE` and `NIFTY50_SYMBOLS` to official NSE CSV (50 active members); activated confirmed additions (`BEL`, `BSE`, `HINDALCO`, `INDIGO`, `JIOFIN`, `MAXHEALTH`) and deactivated exited members. Exported `filterNifty50Stats` with trimmed matching and removed dead alias exports.
- **14 Nov — Market Tools Heatmap Sector Precedence, As-Of Telemetry, Universe Coverage Guard & Route Cleanup (`df5ef053`, PR #313)**:
  - **Sector Heatmap Precedence & As-Of Date (`#313`)**: Prioritizes `getSymbolSector()` over snapshot `"Other"` bucket, returns `asOfDate` telemetry, and surfaces an amber stale-data warning badge when displaying fallback scans. Moved `heatmap-helpers.ts` under `src/services/market-tools/`.
  - **Active Constituents & Alias Hygiene (`#313`)**: Preserves both `TATASTEEL` and `ETERNAL` (Zomato) as active `isNifty50: true` constituents in `STOCK_UNIVERSE` and `NIFTY50_SYMBOLS`.
  - **Universe Coverage Guard Integration (`#313`)**: Wired `MarketBreadthService.checkUniverseCoverage` into `/api/cron/fno-universe-check` and EOD precompute to proactively alert on bhavcopy symbol dropouts.
  - **Dead Route & Static Badge Pruning (`#313`)**: Cleaned up unroutable stubs (`/market-tools`, `/market-tools/heatmap`) and removed hardcoded `NEW`/`HOT` badges from navigation.

- **13 Nov — Volume Sourcing Alignment, Fyers 429 Protection, ETERNAL Ticker Restoration & UI Polish (PRs #301–#311)**:
  - **Scanner UI Preset Exclusivity & Defaults (`#311`)**: Mutually exclusive filter presets, canonical `NIFTY_FNO` baseline reset for "Clear all" and "Default", generalized empty-state candidate copy, and stable toast reference outside context providers.
  - **Canonical BTST API Default (`#310`)**: Aligned `GET /api/btst` default universe parameter to `NIFTY_FNO`, matching `/api/scanner` and `/api/scanner/refresh`.
  - **Production Deploy Technical Gate & Governance (`#309`)**: Added `$env:CONFIRM_PROD_DEPLOY = 'true'` pre-flight enforcement in `ops/deploy.ps1`, formal decision record for SEBI ₹15L option lot size heuristic, and volume fallback memo updates.
  - **Official NSE Ticker Restoration & Cron Guard (`#308`)**: Restored `ETERNAL` (Eternal Limited, renamed April 2025; lot size 2425) as active NSE/Fyers ticker; guarded 09:00 AM Fyers session check in `market-cron.scheduler.ts` against false-positive Telegram alarms on transient DB errors.
  - **Session OHLCV Fallback Aggregation & Telemetry (`#301`, `#304`, `#305`)**: When Fyers rate-limits, `MarketService` aggregates live session extremes from 15m intraday bars; resolved session volume consistently via `resolveSessionVolume` across eligibility gates, Rule 1 VDU scoring, and VPA; added `sessionAggregated` telemetry and chunked 200 SMA caching.
  - **Fyers History & Quotes Pacing (`#301`, `#302`, `#303`)**: Added inter-batch delays (`FYERS_BATCH_DELAY_MS = 250ms`, `YAHOO_SCAN_BATCH_DELAY_MS = 120ms`) to protect against the 5 req/s ceiling on Fyers Standard plan and prevent secondary Yahoo timeouts.

- **11 Nov — 2-Month Deep Code Review Remediation, Index Underlying Routing & Scanner UX (`3af32595`, `106e2cc5`, PRs #295–#299)**:
  - **Toast Deduplication & Mobile Cap (`#299`)**: Deduplicated identical active messages in `ToastProvider` to eliminate double-toasting from concurrent `Navbar`/`TopBar` status checks, and added a 3-toast queue cap for mobile ergonomics.
  - **Scanner DB Persistence Ops Alert (`#299`)**: Wired ops Telegram alerting for bulk scanner DB persistence failures while safely preserving in-memory/cache fallback.
  - **Daily Fyers Expiry Reminder (`#299`)**: Added automated 09:00 AM IST cron probe in `market-cron.scheduler.ts` dispatching a Telegram reminder if the broker session expired overnight.
  - **Historical Trade Journal Backfill (`#299`)**: Backfilled and closed all 8 historical open/orphaned index/equity legs in PostgreSQL with verified D+1 close prices (0 remaining open orphaned trades in DB).
  - **Multi-Tier Index Underlying Routing (`#298`)**: Resolved index quote lookup in `TradeJournalService.fetchUnderlyingCmp` and `MarketService` using caret index tickers (`^NSEI`, `^NSEBANK`, `^BSESN`) and `-INDEX` Fyers symbols, ensuring automated D+1 snapshots and auto-closes for `UNDERLYING CE`/`UNDERLYING PE` trades.
  - **Scanner Institutional UX Enhancements (`#295`–`#297`)**: P1-1 collapsible filter presets, P1-2 empty state attribution, P1-3 auto-refresh pulse badge, P1-4 non-blocking error toasts, P1-5 ARIA keyboard navigation, P1-6 mobile card view (< 768px), and P1-7 print/PDF layout.

- **02–03 Nov — Observability, Scanner Attrition UI, Runbook & Validation Tools (`ff302ac4`, PRs #290–#293)**:
  - **CPR Width Validation Script (`#293`)**: Historical validation script in `scripts/validate-cpr-width-distribution.ts` evaluating fixed vs ATR-aware CPR width classification distributions across `DailyOhlcv`.
  - **Database Circuit Breaker Observability & MT-01 Runbook (`#292`)**: Added `circuitBreaker: DatabaseCircuitBreaker.getState()` in `/api/health` and created `docs/MT01_FALLBACK_RUNBOOK.md` for symbol-drift and cold-start fallback triage.
  - **Scanner Zero-Signal Gate Attribution & Regime Telemetry (`#291`)**: Added Nifty regime badge (`BULL/HIGH`, etc.) in `ScannerKpiStrip`, zero-signal suppression attribution card explaining rejected candidates, and enhanced `BtstEmptyState`.
  - **Market Breadth Fallback Warning (`#290`)**: Structured warning log when NIFTY50/F&O breadth filters yield 0 matches and fall back to slice, eliminating silent telemetry degradation.

- **24–26 Oct — 2-Month Deep Code Review Remediation & Production CVE Alignment (`7ef8595c`, `0be42e98`, PRs #286–#289)**:
  - **Security & Dependency Audit (`#287`, `#289`)**: Upgraded `next` to `15.5.28` (CVE patches GHSA-4jqv-mc3x, GHSA-2464-fhr4) with confirmed production deploy.
  - **SEBI ₹15L Notional & Friday Gate (`#287`)**: Aligned option lot size strike divisor to ₹15L notional; added Friday weekend-gap risk suppression gate to `IndexDiscoverService`.
  - **F&O Universe Audit & Metrics Staleness (`#286`)**: Added `YESBANK` and `IRCTC` to F&O universe; added `lastScanAt` telemetry to `ScannerKpiStrip` and singleflight candle cache stampede guard.

**Earlier Updates (October 2026):**
- **14–15 Oct — Market Tools EOD WATCH Notifications Phase 1, STT 0.15% & 2026 Calendar (`a0380e66`, PRs #280–#284)**:
  - **Market Tools EOD WATCH Pipeline (`#283`, `#284`)**: Automated evening Telegram watchlist dispatches across Multi-Year Breakout, 52W Patterns, and Momentum Leaders. Bounded retry window (19:30–21:30 IST) following EOD precompute (19:15–19:45 IST). Global candidate cap (<=12), cross-module deduplication, honest reference labeling (no synthetic pivots), `delivery_unknown` duplicate suppression, and safe dry-run route.
  - **Statutory STT Schedule Update (`#281`, `#282`)**: Aligned option sell-side STT rate to 0.15% (`0.0015`) per NSE Circular `NSE/FATAX/73524` while preserving option buy exemption, and tightened journal net P&L fixtures.
  - **2026 NSE Trading Calendar (`#280`)**: Configured official 2026 trading holidays per circular `CMTR/71775` with weekend and holiday regression guards.

- **12–13 Oct — Full CI Hardening, 2025 Calendar & Blocking Integration Suite (`01fe85ea`, PRs #269–#275)**:
  - **Live Blocking Integration CI Gate (`#275`)**: Integrated `npm run test:integration` as a blocking workflow step with live Postgres 15 and Redis 6 containers; 56/56 integration tests pass green in CI.
  - **Integration Drift Remediation (`#274`)**: Repaired 5 root causes of expectation drift in `breakout-watcher`, `overnight`, and `journal` tests with zero production code changes.
  - **2025 NSE Trading Calendar (`#272`)**: Added 14 official weekday holidays, Diwali Muhurat timing, and IST-correct weekend regression guards in `src/lib/market-hours.ts`.
  - **Compiler Gate Hardening (`#271`)**: Removed TypeScript/ESLint build skip flags from `next.config.ts`, making `next build` a real live compiler gate in CI, and scoped Tier 4 coverage to active route handlers.
  - **P0/P1/P2 Security & Resilience (`#269`, `#270`)**: Closed verified security boundaries, protected query statement timeouts, and hardened circuit breaker/friction models.

- **02 Oct — Security-Gated `/unlock` Shell Isolation & Protected Route Gating (`1bff0f42`)**:
  - **Auth Shell Isolation**: Completely isolated `/unlock` from workstation chrome (Sidebar, TopBar, market tickers, Command Palette, and Footer). Anonymous users see only the security-gated login card.
  - **Edge Route Gating**: Removed `/market-tools` from public page exemptions. Anonymous visits to any workstation page (`/`, `/scanner`, `/calculate`, `/journal`, `/backtest`, `/analytics`, `/watchlist`, `/settings`, `/market-tools/*`) are immediately redirected via `HTTP 307` to `/unlock`.
  - **Flash Prevention**: Synchronous `usePathname()` evaluation prevents workstation shell flash during SSR or client hydration.
  - Test suite: **1,373 pass · 0 fail · 2 skip** across 269 suites · tsc → 0 errors · regression lock → `2ef002db…` unchanged · Deployed build: `1bff0f42bfc2` online under PM2 (`PID: 905061`).

- **01 Oct — SSR Theme Hydration Mismatch & Responsive Layout Hardening (`800ce8f5`, `e4e90cbb`)**:
  - **SSR Hydration Fix**: Eliminated React 19 hydration mismatch error #418 by statically defaulting initial theme state and synchronizing with `localStorage` in `useEffect` post-mount.
  - **Dialog Semantics**: Added `role="dialog"`, `aria-modal="true"`, and `aria-label="Mobile Navigation"` to the mobile navigation drawer.
  - **Tablet Layout Hardening**: Adjusted market ticker breakpoint to `xl:` (>=1280px), preventing 52px header collision on 768px portrait tablets.
  - **Edge Overflow Elimination**: Remediated horizontal scrollbars on 320px–430px viewports (140/140 automated layout audit pass).

- **30 Sep – 01 Oct — Enterprise Workstation Transformation (Phases 1–12)**:
  - Complete institutional UI overhaul across all 54 routes: 5-theme engine (Dark Pro, OLED, Light Pro, High Contrast, System), persistent TopBar with real-time market tickers, collapsible navigation, global Command Palette (`Ctrl+K`), virtualized CPR scanner matrix, multi-timeframe CPR matrix, trade journal with cumulative P&L equity curve, performance analytics engine, backtest terminal, market tools suite, and settings/diagnostics desks.

- **26–29 Sep — P2 Trading Friction Engine & Scanner Lifecycle (PRs #247–#254)**:
  - **Statutory Friction Engine**: Added centralized pure statutory fee calculator (STT, turnover charges, GST, SEBI fee, stamp duty) and non-destructive modeled net P&L enrichment in Trade Journal (`#252`, `#254`).
  - **Invariant Safety**: Preserved default backtest friction tiers with dedicated lock test suites (`#251`, `#253`).
  - **Scanner Hardening**: Generation-safe persistence, lifecycle instrumentation, and Redis session-TTL candle caching (`#247`, `#250`).

**Earlier Updates (September 2026):**
- **23 Sep — 1-Month Code Review Remediation & Production Alignment**:
  - **NSE Tuesday Option Expiry**: Aligned monthly expiry calculation in `computeDTE` to the true last Tuesday of the month per NSE Circulars 108/2025 and 111/2025 (effective September 1, 2025, NSE equity/index derivatives expire on Tuesday, BSE on Thursday) with automatic holiday rollbacks.
  - **PM2 Entry Point**: Configured `ops/ecosystem.config.cjs` to target `server-starter.js` (ensuring crash-handlers, static asset checks, and 0.0.0.0 binding execute in production).
  - **Backtest Friction Accounting**: Documented statutory exchange/turnover fee assumptions (`0.002%`) in `backtest.service.ts`.
  - **Crash-Handler Automated Harness**: Added unit tests in `server-starter-crash-handler.test.ts` validating grace period and stderr flushing.
  - Test suite: **1,202 pass · 0 fail · 2 skip** · tsc → 0 errors · regression lock → `2ef002db…` unchanged · Deployed build: `5066a42a7faa` online under PM2.
- **23 Sep — 15-Day Deep Code Review: Residual Concern Remediation (R-1 to R-6)**:
  - **R-1 STBT PnL Guard**: Added structured warning in `isShortUnderlyingLeg` for STBT entries missing the `UNDERLYING` `optionContract` prefix — surfaces data inconsistency in logs rather than silently computing wrong P&L direction.
  - **R-2 Friday Gate Policy Doc**: Created `docs/trading-policy/friday-weekend-gate.md` — formal policy for the asymmetric Friday weekend gate (LONG hard-blocked, SHORT conditionally permitted in BEAR regime).
  - **R-3 Lot-Size CI Test**: Exported `FALLBACK_LOT_SIZES` + `LOT_SIZE_LAST_VERIFIED_CYCLE` and added `option-lot-size-staleness.test.ts` to enforce SEBI lot-size revision tracking at each May/Nov cycle.
  - **R-4 Crash Grace Documented**: Expanded `server-starter.js` crash handler with two-tier shutdown model comment — crash path (500ms stdio flush) vs SIGTERM path (Prisma/Redis teardown via `shutdown-orchestrator.ts`).
  - **R-5 Cooldown Direction Scope**: Tightened `recordSuppressionCooldown` fallback to BREAKOUT-only (was both BREAKOUT + BREAKDOWN) preventing cross-contamination of bearish cooldown keys during BULLISH VIX/price-gate suppressions.
  - **R-6 Bhavcopy Alias CI Test**: Added `market-breadth-alias.test.ts` asserting `AMBUJACEM`, `TATACHEM`, and `GMRP&UI` aliases remain present in `FNO_SYMBOLS` — catches silent NSE renames before breadth calculations are affected.
  - Test suite: **1,199 pass · 0 fail · 2 skip** · tsc → 0 errors · regression lock → `2ef002db…` unchanged.
- **22 Sep — CPR PRO Deep Repository Audit & Screenshot Validation Remediation**:
  - **Market Breadth SQL Optimization**: Replaced 7-window CTE query with single-pass `HashAggregate` (15.9s runtime vs 96.3s timeout), session-window guards (`cnt >= N`), and missing Bhavcopy aliases (`AMBUJACEM`, `TATACHEM`, `GMRP&UI`).
  - **Multi-Year Breakout ATH Depth Guard**: Aligned `minAthHistoryDays` to 250 days for 250–499 day datasets, synchronized counter/row eligibility, and harmonized `ATH*` precision across all UI and export surfaces.
  - **Sector Normalization & Heatmap Reporting**: Canonicalized sector aliases (`BANKING` -> `Financial Services`) and updated heatmap subtitle to report factual stock counts and active scanner setups.
  - **Pattern Breakouts & Momentum Leaders**: Clarified A+ Setups candidate pool (`27 of 106`) and `≥ ₹10 Cr 20D turnover floor`.
  - **Distributed Lock Hardening**: Automated test verification for 3 competing instances, worker crash simulation with 180s TTL expiration, and Lua anti-theft release rejection.
  - Automated unit test suite passing at **1,187 / 1,189** tests (0 failures, 2 intentionally skipped offline guards).
- **17 Sep — 2-Month Deep Dive Code Review Remediation (PR #243)**:
  - Resolved 18 architectural findings across quantitative models, option pricing, overnight discovery, universe sync, and infrastructure.
  - Aligned option DTE and expiry resolution to Thursday expiry with trading-holiday awareness.
  - Packaged custom `server-starter.js` into production standalone container with graceful crash handling.
  - Synchronized authoritative NSE dynamic F&O symbols to `getRawUniverse()` and enabled 2Y+ IPOs for ATH breakouts.
  - Automated unit test suite passing at **1,158 / 1,158** tests; E2E suite at **37 / 37** tests.
- **16 Sep — Second Code Review Remediation (PRs #232–#241)**:
  - **Yahoo Timestamp Validation & Genuine NSE Trading Dates (PR #241 - Finding #10)**: Skipped Yahoo candles with invalid/missing timestamps and aligned mock/paper stock data to genuine NSE trading days via `getRecentNseTradingDays(5)`.
  - **RANGE Setup Target LTP Boundary Enforced (PR #240 - Finding #9)**: Enforced `target > ltp` for RANGE Longs and `target < ltp` for RANGE Shorts, eliminating already-passed targets. Extracted pure `computeTradeSetup`.
  - **Momentum Leaders History Length Guard (PR #239 - Finding #8)**: Aligned minimum required history from 22 to 21 candles for 21-day compounded return calculations.
  - **Runtime F&O Universe Synchronization (PR #238 - Finding #7)**: Added runtime sync against official NSE F&O participant list with verified static fallback.
  - **Fail-Stale Cache Freshness Contract (PR #237 - Finding #6)**: Strictly enforced `reportComputedTime <= 0` triggers `'STALE'` status across all market tools.
  - **Distributed Lock Shutdown Retention (PR #236 - Finding #5)**: Retained active lock tracking until Redis confirmation and bounded default cron lock TTL to 180s.
  - **Telegram Delivery Verification (PR #235 - Finding #3 / #4)**: Deferred earnings populator alert lock until message delivery is verified.
  - **Orphan Journal Date Mismatch Resolution (PR #234 - Finding #2)**: Tracked `signalDate` separately from exit `dateKey` and preferred `overnightSignalId` linkage.
  - **Updated Lot Sizes & Tuesday DTE Expiry (PR #233 - Finding #1)**: Updated fallback lot sizes to current NSE contracts and aligned DTE to Tuesday expiry with holiday rollback.
  - **Earnings Alert Deduplication (PR #232)**: Deduplicated earnings failure alerts per trading day via Redis.
  - Tests: **1,158 total unit tests (1,158 pass, 0 fail)** + **37 E2E tests across 17 suites**.
- **14 Sep — Code Review Follow-Up Hardening & 3-Week Review (PRs #205–#230)**:
  - Resolved 21 findings across overnight engine, market tools caching, scanner alerts, and infrastructure (PRs #205–#225).
  - Added fail-stale on missing cache timestamp (PR #227), bounded lookback for orphaned signals (PR #228), corporate event validation (PR #229), and suppression cooldown direction isolation (PR #230).
- **11 Sep — Redis Fixed-Window Rate Limiting & Auth Gating Exemption (PRs #201, #202)**:
  - **Atomic Fixed-Window Rate Limiting (PR #202 / Issue D)**: Enforced exact fixed-window rate limiting in `src/lib/redis.ts` using an atomic Lua script (`INCR` + conditional `EXPIRE` when `TTL == -1`), preventing sliding-window TTL resets and indefinite IP lockouts across Redis 6 & 7+.
  - **Public Navbar & Smoke Verification Route Exemption (PR #201)**: Exempted `/api/market-status` from middleware auth gating, allowing public navbar market status probes and headless post-deployment smoke verification to succeed cleanly.
- **10 Sep — 10-Day Deep Code Review Remediation & Tiered Coverage Governance (PRs #197, #198, #199)**:
  - **10-Day Deep Code Review Defect Remediation (PR #199)**: Audited 29 findings across all 4 operational domains and resolved 15 confirmed defects with regression tests:
    - Fixed spot price leak into option trade journal on gap-failure exits by skipping journal leg when option CMP is unresolvable (`btst-alert.job.ts`).
    - Closed distributed cron lock TOCTOU race with post-lock `cron_done` check (`cron-run-claim.ts`).
    - Caught and absorbed Prisma `P2002` errors on concurrent index BTST signal upserts (`index-overnight-persist.ts`).
    - Hardened CSV injection regex against leading whitespace payloads (`export-utils.ts`).
    - Expanded ETF exclusion regex for non-word-boundary GSEC/GILT suffixes (`nse-fund-exclusion.ts`).
    - Hoisted unmounted timer reference cleanup in scanner notes (`ScannerClient.tsx`).
    - Increased E2E server startup ready timeout to 60s (`harness.ts`).
    - Added `process.exit(1)` on `unhandledRejection` to prevent corrupted background process hangs (`server-starter.js`).
    - Added HTTP 429 exponential backoff retry using `retry_after` header (`telegram.service.ts`).
    - Enforced uniform constant-time execution path in `timingSafeEqual` (`auth-token.ts`).
    - Aligned application query deadline with Prisma transaction timeout (`db-query-guard.ts`).
    - Added provisional 2027 national market holidays (`market-hours.ts`).
    - Guarded against zero advances and declines with 1.0 neutral parity fallback (`market-breadth.service.ts`).
    - Added fallback to `lastCandle` when live session OHLC is zeroed or invalid (`overnight.service.ts`).
    - Injected HTTP security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) in `next.config.ts`.
  - **Orphaned Coverage Scripts Removed (PR #198)**: Removed outdated `test:coverage:core` and `test:coverage:services` from `package.json`.
  - **Tiered Code Coverage Governance (PR #197 / ISSUE-004)**: Established 4-tier architectural governance model via `scripts/check-coverage-tiers.ts` (Tier 1 Core Lib: 90% lines / 85% branches / 90% functions; Tier 2 Trading Engine: 85% lines / 80% branches / 90% functions; Tier 3A Market Tools: 64% lines / 70% branches; Tier 3B Backtest: 46% lines / 62% branches). Added 27 new unit test suites (+3,105 lines of tests).
  - Tests: **1,105 total unit tests (1,104 pass, 1 skip, 0 fail)** + **37 E2E tests across 17 suites**.
- **08–09 Sep — Production Hardening, E2E Testing & Security Backlog (PRs #181–#196)**:
  - **Fail-Closed Distributed Lock (PR #196)**: Enforced fail-closed behavior in production when Redis is unreachable, preventing concurrent background cron runs.
  - **Production Smoke Script TLS Enforcement (PR #195)**: Enforced strict TLS verification by default in `scripts/smoke_verify.sh` with explicit `--insecure` opt-in.
  - **Security Dependency Upgrades (PR #194)**: Remediated CVEs in `next`, `sharp`, `js-yaml`, and `hono`.
  - **CPR Journal EOD Lookahead Bias Reversal (PR #191 & #193)**: Reverted the EOD target-achieved override to eliminate selection bias and preserve authentic trade win rates.
  - **Market Tools Cache Freshness Wiring (PR #192 / ISSUE C)**: Wired `evaluateReportFreshness` directly into `/api/market-tools/*` read endpoints.
  - **Deterministic 12-Char Build ID (PR #190 / ISSUE-011)**: Implemented bounded 12-char git commit SHA build ID strategy via `scripts/generate-build-id.js` and runtime `/api/build-id`.
  - **E2E Security Hardening (PR #189 / ISSUE-010)**: Expanded E2E test suite to cover CWE-1236 CSV injection, timing attack immunity, path traversal, and auth bypass vectors.
  - **Production Smoke Verification & Deploy Hook (PR #188 / ISSUE-009)**: Established `scripts/smoke-verify.ts` and automated post-deployment smoke verification.
  - **7-Day Safety TTL & Freshness Contract (PR #187 / ISSUE-008)**: Enforced 7-day safety TTL on Redis cache keys and trading-date freshness contracts.
  - **Scoped Database Query Timeouts (PR #186 / ISSUE-007)**: Enforced scoped statement timeouts via `db-query-guard.ts` and optimized composite indexes on `DailyOhlcv`.
  - **Zero-Dependency E2E Test Foundation (PR #185 / ISSUE-005)**: Built native Node.js test harness against ephemeral Next.js server instances (`npm run test:e2e`).
  - **CI Release Gate Parity (PR #184 / ISSUE-004)**: Enforced `npm run release:check` directly inside GitHub Actions CI.
  - **Canonical Candle Geometry Validation (PR #178 & #183 / ISSUE-003)**: Validated OHLCV geometry (`high >= low`, `high >= open`, `high >= close`, `low <= open`, `low <= close`) across calculation boundaries.
  - **Distributed Computation Concurrency Protection (PR #182 / ISSUE-002)**: Protected heavy computation jobs with distributed Redis locks and bounded timeouts.
  - **Cold-Cache Protection (PR #181 / ISSUE-001)**: Prevented unauthenticated anonymous cold-cache compute requests on market tools.
  - **Query Parameter Preservation (PR #180)**: Preserved unencoded `A+` tier parameters in market-tools API routes.
- **04–07 Sep — Resilience, Edge Runtime & Ingestion Integrity (PRs #166–#179)**:
  - Enforced zero trailing turnover contract when historical candle depth < 2 sessions (PR #179).
  - Added bounded 5s per-request timeouts to Yahoo Finance calls in `earnings-populator.service.ts` (PR #177).
  - Enforced runtime query parameter validation with Zod across `/api/market-tools/*` routes (PR #176).
  - Ensured auth unlock rate limiter and distributed cron fail closed during Redis outages (PR #175).
  - Remediated high-severity CVEs and strengthened automated PR check gates (PR #174).
  - Configured graceful shutdown orchestrator to exit with code 1 if critical hooks fail (PR #173).
  - Enforced consecutive trading session validation for Momentum Leaders historical calculation windows (PR #172).
  - Replaced Node-only crypto references with Web Crypto API compatible `timingSafeEqual` for Edge Runtime middleware (PR #170, #171).
  - Consolidated graceful shutdown orchestrator, settled hanging hook promises in Node 22 test runner, and established minimum Bhavcopy ingestion row floors (PRs #166–#169).
- **04 Sep — 2-Month Deep Code Review: 52 Defects Resolved across Tiers 1–4 (PRs #161, #162, #163, #164)**:
  - **Exhaustive Architectural Review**: Audited 822 commits and 596 files (July 4 – September 4, 2026) across Overnight/Journal, Market Tools/Ingestion, Scanner/Alerts, and Infrastructure/Security. Resolved all 52 confirmed defects in strict priority order (**CRITICAL > HIGH > MEDIUM > LOW**):
  - **Tier 1 (11 CRITICAL / PR #161)**: Fixed spot stock price leaking into option trade journal on gap failure exit (`btst-alert.job.ts`); inverted 09:16 AM snapshot and gap-exit execution order to prevent dropped closures (`market-cron.scheduler.ts`); synthesized live Fyers candle in `MarketStockData` to restore live BTST discovery (`overnight.service.ts`); shifted 52W high window from `CURRENT ROW` to `1 PRECEDING` fixing zero breadth breakouts (`market-breadth.service.ts`); protected `EQ` series rows from being overwritten by `BE`/`SM` batches in Bhavcopy deduplication (`bhavcopy-ingest.ts`); fixed truthy object check in Telegram alert retry (`telegram.service.ts`); aligned option target/SL distance to current spot LTP (`option-suggestion.service.ts`); created missing `/api/options/chain` route handler; enforced distributed cron claims across all HTTP cron routes (`api/cron/*`); added explicit `process.exit(0)` to `SIGINT`/`SIGTERM` handlers eliminating PM2 reload hangs; replaced fatal process exits on `unhandledRejection` with structured traces and added PM2 backoff.
  - **Tier 2 (19 HIGH / PR #162)**: Relaxed Rule 5 inequality (`>=` / `<=`) restoring up to 20 points on extreme closes (`btst-ranking.service.ts`); increased discovery timeout to 180s; stripped `:NSE` exchange suffix in morning journal option queries; corrected Category B intraday index max score cap to 25 pts (full 100-pt scale); added null fallback for `stock.sector`; bounded CTE date window to 250 days; guarded recent IPOs from false ATH labels; filtered ETFs from market breadth; synchronized client extension UI gate to 2.5%; expanded option symbol regex for weekly index and BSE Sensex; corrected VPA climax detection on red shooting stars; added 5s timeout to Cloudflare proxy; eliminated redundant empty `DELETE` queries; fixed watchlist triple-fetch; added unique UUID lock tokens and TTL in-memory fallback; suppressed aggressive PM2 restarts during active trading sessions (`IN_SESSION=1`); tuned Node.js heap cap (`--max-old-space-size=384`) and PM2 restart threshold (`480M` in `ecosystem.config.js` / `650M` production headroom via `ops/ecosystem.config.cjs` and `ops/deploy.ps1`) for 1GB VM capacity.
  - **Tier 3 (15 MEDIUM / PR #163)**: Classified winning trades opening weak as `MODEL_VALID` instead of `GAP_FAILURE` when `pnlPct >= 0`; added `direction` to `IndexBtstCompareRow`; guarded intraday index scanner against inverted CPR bands (`risk <= 0`); fixed sector lookup hyphen handling for `BAJAJ-AUTO` and sanitized `NaN` change percentages; verified Bhavcopy numeric sanitization; re-ordered cache resolution to query Redis *before* in-memory cache; calculated monthly option expiry to true last Thursday; escaped and truncated Telegram errors (1,500 char cap); synthesized true `atrPct` in synthetic stock candles; enforced forward target selection strictly ahead of current LTP; removed redundant index on `DailyOhlcv.date`; added composite index on `TradeJournal(tradeDate, signalType)`; added `take: 2000` query safety limit; implemented constant-time SHA-256 token comparison; added bounded retry strategy to secondary Redis client.
  - **Tier 4 (7 LOW / PR #164)**: Deterministic zero-padded IST time string formatting; CSV formula injection defense (CWE-1236) prepending `'` on unsafe prefixes while preserving numbers; shared Prisma singleton from `@/lib/db` and configurable `BACKFILL_MIN_ROWS`; capped stop-loss risk to max 3.0% of entry on opening flash wicks; removed redundant `countdown` state and throttled `useBtstState` timer from 1s to 30s; made deployment connection credentials configurable via environment variables and replaced `StrictHostKeyChecking=no` with `accept-new`; added `npm run typecheck` (`tsc --noEmit`) step prior to building in `deploy.ps1`.
  - Tests: **798 total tests (797 pass, 1 skip, 0 fail)**.
- **03 Sep — Core Quality, Momentum Leaders Hardening & Safety Controls (PRs #155, #156, #158, #159)**:
  - **Circuit Lock Detection & Badging (PR #156)**: Added `detectCircuitLock()` to Momentum Leaders with $\pm 0.20\%$ tolerance around 5%, 10%, 20% NSE circuit limits; surfaced high-visibility `🔒 Limit Up` / `🔒 Limit Down` badges in table rows, audit drawer, and CSV export.
  - **PrevClose Validation & Corruption Immunity (PR #158)**: Hardened `computeCompoundedReturn` to return `null` on invalid `prevClose` ($\le 0$, `null`, `NaN`); enforced single-sourced whole-stock exclusion across 1D/5D/10D/21D return windows with ops logging. Empirically verified on live production DB (77,551 candles across 2,725 symbols): 0 corrupted rows, guaranteeing full mathematical immunity without leaderboard shrinkage.
  - **Deterministic Ranking & Sort (PR #159)**: Implemented standard competition ranking in `rankWindow` (tied returns share rank and percentile) and added secondary symbol tie-breaker (`a.symbol.localeCompare(b.symbol)`) to eliminate sort volatility across refreshes.
  - **Historical Query Bounding (PR #159)**: Added `AND date >= ${oldestDate}` to Market Breadth `RankedHistory` CTE, pruning table scans beyond 250 trading days as `DailyOhlcv` expands.
  - **Overnight Fail-Closed Regime Gate (PR #159)**: Added fail-closed check (`regime.reliable === false`) to suppress overnight candidate signal emission when Nifty market feed is unavailable.
  - **Scanner Direction & Extension Gating (PR #155)**: Attached inferred setup direction (`LONG`/`SHORT`) and rendered `TARGET MET` badge in `ScannerClient.tsx`; refined extension evaluation to active breakout setups with 2.5% threshold.
  - Tests: **769 total tests (768 pass, 1 skip, 0 fail)**.
- **02 Sep — Multi-Window Momentum Leaders Scanner with Universe Toggle (`ALL_NSE` vs `NSE_FNO`)**: Shipped new institutional scanner (`/market-tools/momentum-leaders`) computing corporate-action-safe compounded returns across 1D, 5D, 10D, and 21D trading windows. Features a ₹10 Cr 20-day average turnover base liquidity floor (`MIN_LIQUIDITY_TURNOVER_CR = 10.0`), bounded additive composite scoring formula ($S \in [0, 100]$), independent percentile ranking ($p = \frac{N - rank}{N - 1} \times 100$) per universe, dual universe switcher (`F&O Universe` vs `ALL NSE`), Redis caching, daily 19:15 IST precompute cron, and RFC 4180 CSV export. Tests: **754 total tests (753 pass, 1 skip, 0 fail)**.
- **02 Sep — 10-Day Deep Code Review: Stability & Resilience Fixes**: Addressed high-priority findings from comprehensive code review. **Critical**: Attached silent catch `promise.catch(() => {})` in `withTimeout.ts` preventing unhandled promise rejections and Node worker crashes on late timeouts. **High**: Implemented safe message pagination (3,900 char ceiling) in `sendBtstAlert` (`telegram.service.ts`), preventing message drops when combined setups exceed Telegram's 4,096-character limit; added a 60-second periodic active sweeper (`sweepExpiredMemoryCache`, unreferenced) in `redis.ts` to actively evict expired keys from in-memory cache and fixed glob `?` wildcard matching in `delPattern`. **Medium/Tests**: Added unit test coverage for zero-range (`high === low`) division safety in CLV index ranking. Tests: **753/754 pass**, 0 failures.
- **01 Sep — Bull Flag & Pole (High Tight Flag) Pattern Detection in Market Tools**: Integrated institutional Bull Flag & Pole pattern recognition into the 52W Pattern Breakout Scanner. Detects explosive prior advances ($\ge 15\%$) followed by tight, controlled consolidations ($\le 12\%$ pullback, volume dry-up $\le 0.85\times$). Ranks at the top of the deterministic pattern hierarchy with dedicated cyan badges and quick-filter tabs. Tests: **726/727 pass**, 0 failures.
- **01 Sep — Export to Excel/CSV & Print-Ready PDF across Market Tools**: Added client-side export capability to 52W Pattern Breakouts, Multi-Year Breakouts, and Market Breadth scanners. Exports RFC 4180 CSV with UTF-8 BOM (`\uFEFF`) for zero-formatting-loss Excel compatibility (preserving INR ₹ currency, percentages, and floating-point values). Added dedicated `@media print` layout styles for presentation-ready document printing. Tests: **724/725 pass**, 0 failures.
- **01 Sep — Volume Price Analysis (VPA) in Market Tools**: Integrated Close Location Value (CLV), 20D RVOL, and footprint classification into 52W Pattern Breakout and Multi-Year Breakout scanners. Detects and tags institutional footprints: 🟢 `Volume Confirmed` (+5 pts), 🔵 `Supply Absorption` (+5 pts), 🔴 `Upper Wick Trap / Climax Reject` (-10 pts), and 🟡 `Low Volume` (-3 pts). Surfaces VPA status chips in table views and detailed footprint analytics in pattern drawers. Tests: **721/722 pass**, 0 failures.
- **01 Sep — 1-Month Deep Code Review: 11 Issues Resolved across Domains 1–4**: Exhaustive line-by-line review covering all 303 commits across the 30-day period (Aug 1 – Sep 1, 2026) resolved 11 issues across Overnight/Index Engine, Market Tools & Bhavcopy Ingestion, Realtime Scanner/Alerts, and Infrastructure/Watchdogs. **Critical**: Restored Index BTST/STBT discovery before 15:15 IST by conditionally evaluating Rule 5 liquidity points; fixed scheduler claim lock release on `TimeoutError` to eliminate duplicate hanging background jobs and OOM leaks; added bounded date filtering to CTE window queries across 626K+ rows in `DailyOhlcv`. **High**: Corrected inverted option theta risk buffer math (`1 - thetaBuffer`), ensuring 10% tighter SL on expiry week ($\le 4$ DTE); fixed `resolvePreviousClose` clock bypass in historical backtests; added `inFlightCompute` deduplication to `PatternBreakoutService`; added NaN sanitization to `bhavcopy-ingest.ts`; updated `ops/mem_watchdog.sh` to protect `market_tools:*` and `market_breadth:*` Redis keys from off-hours pruning. **Medium/Low**: Added Telegram breakout alert fallback to `TELEGRAM_CHAT_ID`; added automated pruning for BTST retry count maps; expanded flat base detection window to 45 candles; added unmount `AbortController` cancellation to client-side refresh. Tests: **715/716 pass**, 0 failures.
- **01 Sep — 10-Day Deep Code Review: 7 Bug Fixes (Pass 2)**: Comprehensive review covering all 91 commits across the 10-day period (Aug 22 – Sep 1, 2026) resolved 7 confirmed issues across 4 domains. **Critical**: Fixed undeclared `hostname` variable in `server-starter.js` causing fatal ReferenceError on Node startup. **High**: BullMQ queue connection parses `REDIS_URL` properly; `overflow-x: hidden` replaced with `overflow-x: clip` in `globals.css` restoring `position: sticky` on desktop navbar; added `ltp <= 0` guard in `btst-alert.job.ts` preventing false GAP_FAILURE_EXIT alerts during market open feed delays. **Medium**: Fixed 24h `tradeDate` timestamp mismatch in Gap Failure journal updates and added holiday-aware trading session resolution via `getISTTime()`; added `.finite()` to `CPR_WEIGHT` in Zod schema; updated `sendRawMessage` to default to `TELEGRAM_GROUP_CHAT_ID`. **Low**: Fixed Cup & Handle tightness bonus depth threshold in `pattern-breakout.service.ts`. Tests: **714/715 pass**.
- **31 Aug — 10-Day Deep Code Review: 25 Bug Fixes (PR #151 / Commit `9381c945`)**: Systematic deep review of all ~70 commits in PRs #141–#149 found and fixed 25 bugs. **Critical (5)**: Prisma `$queryRaw` Decimal comparisons silently false (market breadth permanently zero), two unauthenticated refresh-DoS vectors on breadth/breakout routes, INDEX kill switches leaving stale signals in DB, unit tests testing their own local mocks instead of real service. **High (7)**: precompute job OR→AND success logic (masks sub-job failures), Zod `coerce().optional()` NaN bug, Telegram 4096-char truncation (chunking), dangling setTimeout in scanner, backtest `evaluateExtension` using live clock, Next.js `0.0.0.0` hostname poisoning canonical URLs, CI tests crash before running (missing env vars). **Medium (9)**: 20-day return off-by-one candle, BE/SM stocks excluded from bhavcopy before dedup, AbortController cleanup on breadth/breakout pages, PM2 missing log file paths, missing `[date, symbol]` DailyOhlcv cross-sectional index, Friday gate test coverage, iOS PWA landscape void. **Low (4)**: themeColor in Next.js viewport, edge-case tests for NaN/null candle prices. Tests: **709/710 pass**. **Action required on deploy:** `npx prisma migrate dev --name add_date_symbol_idx` (B19 index).
- **31 Aug — Production Validation: ETF Exclusion Gaps & Database Migration Fixes (PR #150 / Commit `441d5123`)**: Closed ETF scanner leaks (HDFCMOMENT, MONQ50, LICNMID100, MULTICAP) and resolved a regex MID-prefix regression. Dropped redundant DailyOhlcv index via database migration. Resolved PostgreSQL date comparison type mismatch crash (`text >= timestamp without time zone`) and corrected unit test baselines to align with the tightened 1.5% extension limits.
- **PR #147 — Deep Code Review: 18 Production Bug Fixes (Aug 26)**: Systematic security, reliability and correctness fixes across all market-tools modules added this week. **Critical**: Auth gate on unauthenticated `?refresh=true` DDoS vector, null-dereference crash in scanner route (`signalSummary?.includes`), and CPR journal 60s retry storm when signals suppressed. **High**: `BigInt(NaN)` crash on malformed bhavcopy volume, OHLC NaN SQL injection, non-transactional batch upserts leaving partial-day data, backfill skip threshold raised from 500→2000 rows, fail-fast on missing `.next/BUILD_ID`, middleware `startsWith` auth bypass, Redis TTL pipeline race condition, and precompute job single-catch-all killing all 3 caches. **Medium**: `memInterval` scope fix + removal of `prisma.$disconnect` from library fn, Cup & Handle off-by-one in handle depth loop, missing `force-dynamic` on breadth route, `useEffect` AbortController cleanup. **Low**: redundant `@@index` in Prisma schema, `server.on('error')` handler, edge-case unit tests for empty/single-candle inputs. `tsc --noEmit` verified 0 errors.
- **PR #145 — Market Tools Phase 3: 52W High Pattern Breakout Scanner (Aug 26)**: Institutional chart pattern scanner detecting William O'Neil & Mark Minervini patterns (Cup & Handle, Flat Base, Double Bottom, VCP) across 2,600+ NSE `EQ` symbols. Features 250-day history depth guards, prior-day baseline 52W highs (`1 PRECEDING`), 20D RVOL volume confirmation, 0–100 composite Total Score with quality tiers (A+, A, B, C), deterministic pattern hierarchy tie-break, `/api/market-tools/pattern-breakout` endpoint, and responsive dark-theme dashboard with interactive pattern filter pills, search, and expandable structural detail cards.
- **PR #144 — Market Tools Phase 2: Multi-Year Breakout Scanner (Aug 25)**: Scans 2,600+ NSE `EQ` symbols from `DailyOhlcv` history. Computes trailing max highs across 1Y (250d), 2Y (500d), 3Y (750d), 5Y (1250d), 10Y (2500d), and ATH windows using SQL window functions (`ROWS BETWEEN N PRECEDING AND 1 PRECEDING`, excluding current day). Features strict history-depth guards (`historyDays >= windowDays`) returning `null` for windows lacking depth on current 261-day dataset (self-activating as daily Bhavcopy data grows), strongest BO hierarchy ranking, `/api/market-tools/breakout` endpoint, and responsive dark-theme UI with window tabs and sector filters.
- **PR #140 — CPR Journal Robustness Hardening / FORTIS Post-Mortem (Aug 20)**: Five layered fixes applied after forensic analysis of the FORTIS Aug 19 PE trade loss (−32% option P&L on +0.78% adverse spot gap). (1) **Regime gate**: CPR journal now fetches market regime and suppresses SHORT/PE in BULL regimes, LONG/CE in BEAR regimes — fail-closed when Nifty data is unreliable (`cpr-journal.job.ts`, `regime.service.ts`). (2) **Signal confluence filter**: New `validateCprSignalConfluence()` in `cpr-direction.ts` blocks `GAP_UP + SHORT`, `HP_CAM_BULL_BIAS + SHORT`, `HP_DIRECT_UP + SHORT`, and their LONG-side mirrors — the exact FORTIS tagging combination. (3) **Dynamic delta**: `option-suggestion.service.ts` replaces flat `delta=0.7` with depth-calibrated values (0.52/0.65/0.80) plus a DTE≤4 theta buffer (10% SL tighten) via the new `computeDTE()` helper. (4) **CPR GAP_FAILURE fix**: Removed erroneous `signalType !== 'CPR'` exclusion from `classifyExecutionOutcome` so CPR gap losses classify correctly as `GAP_FAILURE` not `EXECUTION_SLIPPAGE`. (5) **Dead tick guard**: `captureSnapshot` skips CMP < ₹0.25 at 9:16 AM; retries at 9:30/9:45. 11 new unit tests added; total 660/661 pass, 0 failures.
- **PR #139 — CPR Journal PCR Veto Gate (Aug 18)**: Wired `optionPcrContradictsDirection` into `cpr-journal.job.ts` so trades with PCR-contradicted option chains (e.g. CE on chain PCR < 0.8) are skipped from journaling (`symbol:PCR_CONTRADICTS`), ensuring 100% parity between Telegram alerts and trade journal entries.
- **PR #138 — Cross-Engine Breakout/Breakdown Conflict Gate (Aug 17)**: Symmetrical cross-engine filter (`evaluateBtstScannerConflict` / `EntryManagerService.evaluateBreakoutConflict`) suppressing BTST (LONG) on active intraday `BREAKDOWN` and STBT (SHORT) on active intraday `BREAKOUT` across alert crons, journal logging, and backtest helpers, preventing contradictory overnight picks.
- **PR #137 — Score-first overnight picks + breakout suppression UI (Aug 17)**: Overnight journal/alert top-N ranks by score (freshness tie-break); rescans dedupe to latest `signalTime` per symbol. Breakout Telegram gate suppressions (EXTENDED, VIX, PCR, etc.) persist on `ScannerResult` and render as **No alert: …** badges in the scanner setup column.
- **PR #136 — useCache trade levels (Aug 17)**: `GET /api/scanner?useCache=true` preserves stored entry/SL/target instead of overwriting with TC/BC/R1 on cached auto-scan responses.
- **PR #135 — Overnight empty calendar + in-window cache (Aug 16)**: Empty earnings calendar → `noKnownEventRisk()` / HIGH confidence; `/api/overnight` serves in-window cache during 15:10–15:25 IST like BTST.
- **PR #134 — NSE F&O drift fetch timeout (Aug 14)**: Added 10s `AbortSignal.timeout(10_000)` to `FnoUniverseCheckService.checkDrift()` when fetching `fo_mktlots.csv` from NSE archives, preventing indefinite request stalls.
- **PR #133 — Scanner persistence retry & failure visibility (Aug 14)**: Wrapped `ScannerController.persistScanResults()` in `DatabaseCircuitBreaker.execute()` with single 3s retry and 24h Redis failure marker logging (`scan_persist_failed:{universe}:{date}:{timestamp}`) on persistence timeouts.
- **PR #132 — C2 documentation & method alignment (Aug 13)**: Corrected C2 documentation and aligned `cpr-journal` with `suggestOption` and `btst-journal` with `suggestOptionForBtst`.
- **PR #130 & #131 — LICI bull-trap suppression & PCR gate cooldown (Aug 13)**: Suppressed LONG breakouts below prior close and SHORT breakdowns above prior close; standardized `MarketRegime.reliable === false` handling in `btst-journal.job.ts`.
- **PR #122 — Fyers quote batching + India VIX breakout gate (Aug 12)**: Prefetch Fyers LTP quotes in ≤50-symbol batches before scanner/overnight runs to cut REST churn and 429 rate limits; per-symbol history unchanged. Cron-only breakout Telegram alerts gated on India VIX — pause at ≥25, tighten score/chase in 18–24 band. Env: `FYERS_QUOTES_BATCH_SIZE`, `FYERS_QUOTE_CACHE_TTL_MS`.
- **PRs #114–#119 — Price-actionability + direction-aware UI (Aug 12)**: Telegram breakout alerts, CPR journal, and scanner setup column share gap/extension gates (no chase alerts). Gap checks are direction-aware so pending entries are not false-invalidated. Rating badges show Buy/Sell by direction; STBT rows tint red. Heatmap strong tier labeled `Strong`. Test-breakout uses the live gate; stale delivered claims clear `hadBreakout` while keeping the 4h cooldown. Deploy PM2 memory verify hardened against SSH quote-stripping. Selective Redis pruning in `mem_watchdog.sh` preserves cron claims/locks. Expanded lot-size fallbacks (30+ mid-caps) protect OptionSuggestion. Fixed test environment pollution from `.env` during direct test runs.
- **PR #108 — Secondary Breakout Target (target2 & rr2)**: Added secondary target levels (`target2`) and associated risk-reward ratios (`rr2`) to Trade Setup V3 calculations. Threaded them through the database schema (`ScannerResult` table migration), API routes, and Telegram breakout alerts template.
- **PR #98 — tradable scanner hardening (deployed)**: Today's-CPR entry/SL/target/RR (owner-approved option a), breakout hold/reclaim/15m confirmation, `DirectionSetupState` in Postgres, shared auto-scan cron claim, Fyers 15m VWAP enrichment, degenerate-history gating, PM2 650M headroom. Entry-basis decision: [`docs/decisions/cpr-entry-basis-2026-08-10.md`](docs/decisions/cpr-entry-basis-2026-08-10.md).
- **VPA Shadow Breakdown Persistence**: Persisted `vpaBreakdown` JSON metrics directly into `ScannerResult` in PostgreSQL to accumulate historical shadow analysis for false breakout evaluation.
- **Stock BTST Signal Quality Gate Fix**: Resolved the bug where all F&O stock signals were classified as `LOW_QUALITY` due to history quality scoring contradictions on truncated 22-day histories. Gated the `LOW_QUALITY` bucket on raw `historyLength < 15` minimum threshold while preserving the diagnostic `historyQuality` percentage calculations.
- **Market Session Profile (CAS)**: Added `MARKET_PROFILE=CONTINUOUS|CLOSING_AUCTION` with `MarketSessionResolver` so SEBI Closing Auction Session can be enabled without rewriting scoring. Default remains current production clocks. Full analysis: [`docs/CAS_ANALYSIS.md`](docs/CAS_ANALYSIS.md).
- **Aug-4 reliability fixes**: Scanner confidence accepts `HP_*` (post-rename); Redis cron retainClaim survives across workers; BTST journal skips option-miss instead of fake `STOCK`/strike-0 rows.

**Recent Updates (July 2026):**
- **Shadow VPA Confirmation Layer**: Added modular Wyckoff/Volume Price Analysis (VPA) scoring to signal metadata, viewable in the scanner/journal UI without affecting core BTST logic.
- **Performance & Logic Hardening**: Optimized Trade Journal summary queries to prevent OOM errors, corrected directional score logic for Long/Short setups, and improved Top Option mapping efficiency.
- **CPR Scanner Real Auto-Refresh**: Fixed scanner client timer to trigger real `POST /api/scanner/refresh` calculations and display honest server `scannedAt` timestamps.
- **Overnight Signal Availability & Bypass**: Enhanced `/api/overnight` with database fallback between **3:10 PM and 12:00 AM Midnight IST** and on-demand calculation when `?bypass=true` is enabled.
- **Option Contract Expiry Formatting**: Reformatted monthly stock option contract names to `JUL 2026 1960 CE` (full 4-digit year) and weekly index options to `30 JUL 2026 24500 CE`, eliminating month-vs-date ambiguity.
- **Telegram Breakout Option Suggestions**: Integrated option contract lookup (`🎯 Option: ...`) directly into Telegram breakout alert messages.
- **Fyers Primary Data Provider**: Upgraded the live data pipeline to use the Fyers API as the primary data provider, eliminating the 1-2 minute price delay experienced with Yahoo Finance. Yahoo Finance is now maintained strictly as a reliable outage fallback.
- **Telegram Alert Cron Isolation**: Re-architected the Telegram breakout alert pipeline to strictly bind to background cron jobs, ensuring that manual UI refreshes (`/api/scanner/refresh`) no longer unintentionally trigger broadcast messages to the channel.
- **Event Risk Lookahead via Trading Sessions**: Transitioned the corporate event risk scanner (Earnings, Dividends) to evaluate lookahead windows and decay models using true NSE trading sessions (`addTradingDays`) rather than static calendar days, properly bridging weekends and market holidays.
- **Unified Index Scanner**: Shipped new index scanner (`/api/index-scan`) aggregating intraday and overnight BTST signals for index instruments (`^NSEI`, `^NSEBANK`, `^BSESN`). Features regime-aligned modifiers and elevated-VIX ignore gates.
- **Security & Rate Limiting**: Added Redis-backed rate limiting (`/api/auth/unlock`), middleware access token validation, and constant-time comparisons.
- Shipped interactive Trade Journal UI (with analytics charts, CSV export, and signal breakdowns).
- Implemented T+1 morning automated option price snapshots via cron (9:16 AM, 9:30 AM, 9:45 AM, 10:00 AM) to build realistic outcome data.
- Standardized security deployment for API cron endpoints via strict token validation (`CRON_SECRET`).
- Added an `ops/package-repo.ps1` Git-archive script to securely export the codebase for deployment without inadvertently leaking local `.env` files.

---

## 🚀 Getting Started

### Prerequisites
- Node.js v18.17.0 or higher (Node v24+ recommended)
- NPM v9+

### 1. Installation
Clone or navigate to the directory and install dependencies:
```bash
npm install
```

### 2. Database Auto-Setup (SQLite / Postgres)
Run the custom setup script in the project root. This script checks for PostgreSQL connection settings. If none are found, it automatically converts the Prisma provider to SQLite and configures a local `dev.db` out of the box:
```bash
node prisma-setup.js
```

### 3. Running Locally
Launch the Next.js development server:
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000) in your browser.

#### ⚠️ Windows Next.js Build Workaround
On Windows environments using newer Node versions (e.g., Node v24+), running `npm run build` or `next build` may crash with a segmentation fault (`exit code 3221226505` / `0xC0000005`) during static page generation.

If this occurs, you can bypass the issue by temporarily appending the following configuration to `next.config.ts` during your build:
```typescript
const nextConfig: NextConfig = {
  // ... other configs
  experimental: {
    workerThreads: false,
    cpus: 1,
  },
};
```
Once the build completes, you can safely revert `next.config.ts` so as not to commit environment-specific performance limiters.

---

## 🧪 Testing

The platform enforces a multi-tiered testing and governance verification model using Node's native test runner (`node:test`, `node:assert`) and TypeScript execution (`tsx`):

### 1. Unit Test Suite
Execute the fast unit and schema validation test suite (1,105 tests across 216 suites):
```bash
npm test
```

### 2. Tiered Code Coverage Governance
Run the full coverage suite and verify that all 4 architectural coverage tiers meet or exceed their governance floors:
```bash
npm run test:coverage
```
- **Tier 1: Core Lib (`src/lib/**`)**: $\ge 90\%$ lines, $\ge 85\%$ branches, $\ge 90\%$ functions
- **Tier 2: Trading Engine & Alerts (`src/services/{overnight,vpa,alert}/**`)**: $\ge 85\%$ lines, $\ge 80\%$ branches, $\ge 90\%$ functions
- **Tier 3A: Market Tools (`src/services/market-tools/**`)**: $\ge 64\%$ lines, $\ge 70\%$ branches, $\ge 84\%$ functions
- **Tier 3B: Backtest Engine (`src/services/backtest/**`)**: $\ge 46\%$ lines, $\ge 62\%$ branches, $\ge 79\%$ functions

### 3. Zero-Dependency End-to-End (E2E) Suite
Spin up an ephemeral Next.js server instance and execute the 37 E2E workflow and security test scenarios:
```bash
npm run test:e2e
```

### 4. Production Smoke Verification
Verify server runtime health, build ID, security headers, and authenticated routes against a live deployment:
```bash
npm run smoke
```

### 5. Full Pre-Release Gate
Execute the identical verification pipeline enforced by GitHub Actions CI:
```bash
npm run release:check
```

*Note: For testing BTST endpoints locally outside the strict 15:10–15:25 IST execution window, you can use the `BTST_BYPASS_WINDOW=true` environment variable.*

---

## 🐳 Docker Deployment (Shadow Validation)

The platform is fully containerized and production-ready for controlled shadow trading.

1. **Configure Environment:** Ensure your `.env` is explicitly gated:
   ```env
   EXECUTION_MODE="SHADOW"
   APP_VERSION="v2.0.0-production"
   APP_ACCESS_TOKEN="your_secure_app_access_token"
   CRON_SECRET="your_secure_cron_secret"
   # Default = current production clocks. Set CLOSING_AUCTION only after CAS validation.
   MARKET_PROFILE="CONTINUOUS"
   ```
   Production will refuse to start without `APP_ACCESS_TOKEN`. Schedule `btst-journal` crontab inside **15:25–15:30 IST** (CONTINUOUS profile).

### 🔒 Gated Access Control
To protect browser APIs and dashboard pages, the platform utilizes a session-based access gate:
- **Explicit Unlock Required:** Access to dashboard pages (like `/scanner`, `/settings`, etc.) requires visiting `/unlock` and entering the configured `APP_ACCESS_TOKEN` passcode.
- **Secure Sessions:** On successful validation, a secure `app_access_token` HttpOnly cookie is set (SameSite=Strict, Path=/, MaxAge=7 days, Secure matching request/base URL protocol).
- **API Security:** All standard `/api/*` endpoints require the valid HttpOnly cookie or an `Authorization: Bearer <TOKEN>` header.
- **Exemptions:** Public routes (`/unlock`, `/about`, `/faq`, `/share/*`), Fyers API callback handlers, and cron triggers (which authenticate via `x-cron-secret`) are exempt.

2. **Pre-flight Check:** Run the deployment verification script on your host to catch config or schema mismatches before boot:
   ```bash
   bash scripts/deploy-check.sh
   ```
3. **Deploy:**
   ```bash
   docker compose up -d --build
   ```

### Server Smoke Test
Immediately after deploying, verify the engine's baseline health to ensure data freshness:
- [ ] Container startup logs successfully report `APP_VERSION`, `EXECUTION_MODE=SHADOW`, and DB connectivity.
- [ ] The `/api/health` endpoint payload returns `status: "healthy"`.
- [ ] Regime Snapshot Freshness and Event Data Freshness are marked healthy. *(Note: Stale event data >72h will universally block trades due to the engine's hard fallback policy).*
- [ ] Verify Docker container **cron** timing matches IST.

### Example Health Route Payload
You can poll `http://localhost:3000/api/health` to receive this validation payload:
```json
{
  "status": "healthy",
  "version": "v2.0.0-production",
  "executionMode": "SHADOW",
  "checks": {
    "database": "healthy",
    "redis": "connected",
    "signals": "healthy",
    "events": "healthy",
    "regime": "healthy"
  },
  "timestamps": {
    "latestSignal": "2026-07-08T09:45:00.000Z",
    "latestEvent": "2026-07-08T06:30:00.000Z",
    "latestRegime": "2026-07-08T04:15:00.000Z"
  }
}
```

For daily operational guidelines, refer to the **[Operational Runbook (ops/RUNBOOK.md)](ops/RUNBOOK.md)**.
