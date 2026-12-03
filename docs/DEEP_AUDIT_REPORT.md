# CPR PRO — Deep Audit Report

| | |
|---|---|
| Date | 2026-12-03 |
| Baseline | `main` @ `e53dab100d291b6f3ad44b30a2129babfad12645` |
| Branch | `feature/cpr-pro-deep-audit-hardening` (not merged; `main` untouched) |
| Companion reports | [TRADING_LOGIC_AUDIT](TRADING_LOGIC_AUDIT.md) · [DATA_PROVIDER_AUDIT](DATA_PROVIDER_AUDIT.md) · [SIGNAL_QUALITY_VALIDATION](SIGNAL_QUALITY_VALIDATION.md) · [ORACLE_1GB_OPTIMIZATION](ORACLE_1GB_OPTIMIZATION.md) · [E2E_VALIDATION_REPORT](E2E_VALIDATION_REPORT.md) |

> **Readiness verdict: NOT ready for personal live trading.** The platform is SHADOW-only by
> construction (no order-routing code exists, now guarded by a test). Historical validation shows a
> real but modest, regime-dependent BTST edge at the next open, a losing STBT side, and a negative 2026 YTD
> walk-forward. Intraday-aware validation and a shadow-trading period with recorded fills are still
> required before risking capital.

## 1. Scope and depth (stated honestly)

| Depth | What | Count |
|---|---|---|
| Line-by-line review | `cpr-engine`, `atr`, `rsi`, `ema`, `math`, `pnl`, `friction-calculator`, `friction-constants`, `signal.service`, `btst-ranking`, `stbt-ranking` (rules), `fyers-quotes-batch`, `market.service` (Fyers/Yahoo paths, timeouts, cooldowns, snapshot assembly), `middleware`, `auth-token`, `crypto`, `auth/unlock`, `broker/fyers/callback`, `cron/retention`, `api/journal` (DELETE), `telegram.service` (send path), `instrumentation`, `backtest.service` (friction legs), `historical.provider`, `db.ts`, `prisma/schema.prisma`, PM2 configs, `mem_watchdog.sh`, `deploy_extract.sh` (PM2 usage), CI workflow | 31 files |
| Targeted pattern review across the codebase | every `fetch`/abort timeout, cron-secret checks on all 14 cron-auth routes, order-routing endpoints, delete paths, provider tagging, kill-switch/execution flags, Phase 5 feature presence | 311 source files (65 k lines incl. UI) |
| Not reviewed line by line | UI components (52 files), most of `overnight/*` beyond scoring, `scripts/` one-offs. **Market tools and option logic were reviewed afterwards: see [MARKET_TOOLS_OPTIONS_REVIEW](MARKET_TOOLS_OPTIONS_REVIEW.md)** | — |

Module inventory (non-test source):

| Module | Files | Lines |
|---|---|---|
| `src/app/api` (61 route handlers) | 61 | 4,829 |
| `src/app` pages + API | 89 | 13,805 |
| `src/components` | 52 | 16,016 |
| `src/lib` | 59 | 5,351 |
| `src/config` | 5 | 885 |
| `src/services` (top level: market, signal, scanner, ranking, option-chain/suggestion, cache, fyers-auth, …) | 24 | 7,739 |
| `services/overnight` (BTST/STBT, index discovery, regime, events, risk) | 23 | 5,151 |
| `services/backtest` | 11 | 3,786 |
| `services/market-tools` | 8 | 4,877 |
| `services/alert` | 8 | 2,362 |
| `services/scheduler` | 7 | 2,173 |
| `services/journal` | 3 | 1,194 |
| `services/vpa` | 10 | 723 |
| `services/retention`, `monitor`, `reporting` | 4 | 518 |
| `prisma` (schema + 23 migrations) | 35 | 2,614 |
| `ops` (deploy, PM2, watchdog) | 14 | 1,464 |
| `scripts` | 84 | 7,968 |

Total: **17 modules**, **311 application source files** (plus 198 test files) in scope.

## 2. Baseline (before changes)

Typecheck ✅ · Lint ✅ (8 warnings) · Unit 1678/1706 pass, 25 environment failures · E2E 38/38 ·
Integration 47/56 (9 environment failures) · Coverage 58.01 / 78.45 / 88.88 % (stmt/branch/fn), all tier
gates pass · `npm audit` (prod) 5 moderate · Build blocked only by Google Fonts reachability. Memory/CPU
not measurable without server access. Details: E2E_VALIDATION_REPORT.

## 3. Findings summary

| Severity | Found | Fixed | Mitigated / documented with a recommendation |
|---|---|---|---|
| **P0** critical | 0 | — | — |
| **P1** high | 5 | 3 | 2 |
| **P2** medium | 11 | 4 (+1 partly) | 7 |
| **P3** low | 9 | 0 | 9 |

No P0 was found: no live-order path exists, secrets are encrypted at rest, auth and cron auth are sound,
and no core formula is wrong.

### P1

| ID | Finding | Status |
|---|---|---|
| D-1 | Response-body reads had no deadline on the main Fyers/Yahoo paths and in Telegram (same class as the Aug 2026 two-day cron hang) | **Fixed** `2af0abf`, `22b0599` |
| D-2 | Previous-session Fyers quotes accepted as live during market hours (`tt` ignored) | **Fixed** `90c8668` |
| S-1 | Next.js 15.5.28 advisories incl. cross-client response injection for self-hosted apps; hono / fast-uri / ip-address advisories | **Fixed** `898c486` (0 production vulnerabilities) |
| T-1 | Index-BTST backtest net P&L omits STT, stamp duty, brokerage and GST by default (~15× under-costed): paper profits | **Mitigated** `bb5bcf3`: statutory tier selectable via env and recorded per trade; flip the default after sign-off |
| T-7 | STBT negative net of costs out of sample in all splits and regimes (daily components) | **Recommendation**: WATCHLIST-only pending intraday validation (owner approval required) |

### P2

| ID | Finding | Status |
|---|---|---|
| D-3 | Silent provider mixing (Fyers quote + Yahoo history, or vice versa) | **Fixed** `8be74b6` (`dataProvenance`) |
| L-1 | `EXECUTION_MODE` was a free-form display string; no emergency stop for alerts | **Fixed** `22b0599`: effective mode pinned to SHADOW, `ALERTS_KILL_SWITCH`, order-endpoint guard test |
| T-2 | Stale NSE exchange transaction charges (pre-1 Mar 2026) | **Fixed** `bb5bcf3` |
| O-1 | (same root cause as D-1) memory/slot retention from hung requests | **Fixed** |
| T-3 | ATR silently falls back to 2% of close on thin history | Documented: flag synthetic ATR, block TRADEABLE |
| T-5 | `SignalService` uses today's candle as yesterday's when history has ≤ 1 bar | Documented: min-history guard |
| T-6 | Score structure: R2 (30 pts) no OOS value; R3/R4 duplicate (phi 0.83); VDU harms STBT | Documented with evidence; owner approval required |
| O-2 | Stale root `ecosystem.config.js` (480 MB restart loop) | Documented |
| O-3 | Redis maxmemory/policy and Postgres memory not codified | Budget + settings in ORACLE doc |
| Q-1 | ~25 "unit" tests need a real Prisma engine/DB or live network (Yahoo) | Documented: mock `@/lib/db` and fetch in those tests |
| Q-2 | TRADEABLE/WATCHLIST/LOW_QUALITY exists (`SignalQualityService`) but gave no rejection reasons and ignores data-quality inputs (staleness, synthetic ATR, provider mixing) | **Partly fixed**: explainable `reasons[]` added; data-quality inputs remain the main open item (§8) |

### P3

T-4 RSI tag fabricated on short history · T-8 money-zone proxy labelling · S-2 session cookie is an
unsalted SHA-256 of the access token (no server-side revocation short of rotating the token; mitigated by
HttpOnly, SameSite=Strict and a 7-day maxAge) · S-3 middleware public exemptions use `startsWith` prefixes
(`/api/health*`, `/api/market-tools/breakout*`), so any future route under those prefixes becomes public ·
S-4 journal entries are hard-deleted (authenticated, no audit trail); consider soft delete · O-4 watchdog uses
`pm2 restart --update-env` against AGENTS guidance · O-5 Prisma pool not sized explicitly · O-6 build
depends on Google Fonts · M-1 repository root clutter (`test_output.txt`, `*_results.json`, ad-hoc
`check*.js`, `scanner.html`), which makes audits slower.

## 4. Security review

| Area | Result |
|---|---|
| Authentication | Single shared access token; timing-safe compare; unlock rate-limited via Redis (fails closed with 503 in production when Redis is down) ✓ |
| Authorisation / API access | All `/api/*` gated by middleware except explicit public read endpoints, OAuth callback, share links and cron-secret routes ✓ (see S-3) |
| Cron authentication | All 14 cron-exempt routes verify `x-cron-secret` with `crypto.timingSafeEqual` ✓ |
| Sessions / CSRF | HttpOnly, SameSite=Strict, Secure derived from the request scheme ✓; OAuth `state` validated ✓ |
| Secrets | Broker and Telegram tokens AES-256-GCM encrypted in DB; `.env` git-ignored; no secrets found in the diff ✓ |
| XSS | Telegram HTML escaping helper ✓; no `dangerouslySetInnerHTML` review done in UI (not in scope) |
| SQL injection | Prisma parameterised queries; raw SQL uses tagged templates ✓ |
| Dependencies | Production audit now clean; dev-only eslint chain = accepted risk (AGENTS.md) |
| Logging | Provider errors throttled; tokens not logged in the paths reviewed ✓ |

## 5. Live-trading safety (Phase 12)

| Control | State |
|---|---|
| Explicit execution mode | ✅ SHADOW pinned in code; other values ignored with a startup error |
| Global kill switch | ✅ `ALERTS_KILL_SWITCH` (the only outbound action is Telegram) |
| No order routing | ✅ guarded by `execution-safety.test.ts` |
| Stale-data rejection | ✅ partial: previous-session quotes rejected; score null on missing VWAP/intraday; intra-session tick staleness not detectable from Fyers `tt` |
| Market-hours enforcement | ✅ existing BTST window gates and the F&O cut-off regime |
| Max daily loss / capital / positions / per-trade risk / duplicate orders / price-deviation / reconciliation | ⛔ **Not applicable until execution exists.** Must be implemented **before** any live-execution work, which requires separate owner approval |

## 6. Missing trading logic (Phase 5): what exists vs what is missing

| Feature | Exists? | Where | Assessment |
|---|---|---|---|
| Market regime | Yes | `overnight/regime.service.ts`, `index-regime.service.ts` | Validation shows NIFTY-trend dependence (BTST edge ≈ 0 in down-trends) |
| NIFTY/BANKNIFTY alignment | Yes | index discover/ranking | — |
| India VIX | Yes | `alert/breakout-vix-gate.ts`, index ranking | — |
| Sector strength | Yes | `sector-regime.service.ts`, `market-tools/nse-sector-map` | — |
| Relative strength vs benchmark | Partial | `overnight.service.ts`, `signal-quality.service.ts` | — |
| Multi-timeframe CPR | Yes | `mtf-cpr.service.ts` | — |
| CPR + Camarilla confluence | Partial | `signal.service.ts` (R3/S3 bias tags only) | Untested for value |
| VWAP confirmation | Yes | BTST R4 | Untested here (needs intraday) |
| Volume expansion/contraction (VDU) | Yes | R1 | Direction-blind (harms STBT) |
| Breakout retest / false breakout | Partial | `breakout-confirm.ts`, price/target gates | — |
| Gap risk | Yes | `gap-probability.service.ts`, `overnight-risk.service.ts` | — |
| Event / earnings risk | Yes, **not enforced by default** | `event.service.ts`, `earnings-populator.service.ts` | `EVENT_CALENDAR_ENFORCE_FRESHNESS=false`; the env comment claiming "no writer yet" is out of date now that the earnings populator exists. Recommend enabling once the populator's run history is confirmed |
| Option liquidity, bid-ask, OI | Yes | `option-suggestion.service.ts` (spread, OI, crossed-market guard) | — |
| Theta | Partial | ITM-depth preference, theta buffer in SL | No explicit theta-decay P&L model |
| Slippage & costs | Yes | `trade-engine.service.ts`, friction calculator | Index default too low (T-1) |
| Sizing / capital allocation, daily loss, drawdown | Backtest only | `trade-engine.service.ts` risk models | Not applicable live (§5) |

No duplicate implementations were added. Nothing was implemented without evidence.

## 7. Changes on the branch

| Commit | Type | Summary |
|---|---|---|
| `4be97b1` | test | Walk-forward validation harness + independent math fixtures |
| `2af0abf` | fix | Request deadline covers response body (Fyers/Yahoo) |
| `90c8668` | fix | Reject previous-session Fyers quotes during market hours |
| `22b0599` | feat | SHADOW pinning, alert kill switch, order-routing guard, Telegram deadline |
| `bb5bcf3` | fix | Current NSE exchange fees; selectable statutory backtest friction tiers |
| `898c486` | fix | Next.js 15.5.29 + transitive security patches |
| `8be74b6` | feat | Data provenance on live snapshots |
| `1904f54` | feat | Explainable `reasons[]` in `SignalQualityService` |
| *(docs commit)* | docs | These reports + README section |

**Files added (11):** `scripts/validation/btst-daily-walkforward.ts`, `src/lib/fetch-with-deadline.ts`,
`src/lib/execution-mode.ts`, `src/lib/data-provenance.ts`, six test files, `docs/validation/btst-daily-walkforward-results.json`,
plus six docs in `docs/`.

**Files modified (18):** `package.json`, `package-lock.json`, `src/config/env.ts`,
`src/config/friction-constants.ts`, `src/instrumentation.ts`, `src/lib/friction-calculator.ts`,
`src/services/alert/telegram.service.ts`, `src/services/backtest/backtest.service.ts`,
`src/services/backtest/historical.provider.ts`, `src/services/fyers-quotes-batch.ts`,
`src/services/market.service.ts`, `src/services/overnight/signal-quality.service.ts`, three friction test files,
`fyers-15m-soft-fail.test.ts` and `signal-quality.test.ts` (updated or extended), `README.md`.

**Intentionally left unchanged:** live scoring weights and thresholds (AGENTS.md pitfall #1; evidence
provided instead), the `CPR_WEIGHT`/`BTST_SCORING` divergence, friction **default** tiers (regression-lock
comparability), `prisma/schema.prisma` (no migration needed for these fixes), all `ops/` deploy and PM2
scripts (production deploy is owner-gated), UI.

## 8. Remaining known limitations / next work (priority order)

1. **Data-quality inputs to `SignalQualityService`.** TRADEABLE should also require a fresh same-session
   quote, non-synthetic ATR, and no provider mixing within the CPR/ATR window, with reasons added to the new
   `reasons[]` list. Persist the reasons (UI counter semantics need an owner decision).
2. **Intraday validation** of VWAP/R5, run from production `OvernightSignal` + `TradeJournal` (T+1 snapshots), before any scoring change.
3. **Owner decisions** on STBT, R2 weight, R3/R4 merge, VDU direction, and the index-BTST friction default.
4. **Shadow-trading period** with recorded hypothetical fills (next-open), compared against the validation expectancy.
5. Test isolation: mock Prisma/network in the ~25 tests that need them.
6. Codify Redis/Postgres memory settings and the swapfile on the server; delete the stale root PM2 config.
7. Survivorship-free universe history (point-in-time F&O membership) for future validation.

## 9. Deployment instructions

1. Open a PR from `feature/cpr-pro-deep-audit-hardening` and let CI run (Postgres + Redis + Prisma engine; the 18 sandbox-only failures should pass there).
2. Review, then merge with owner sign-off. **Deploy only via `.\ops\deploy.ps1` after explicit approval from Hiren** (AGENTS.md).
3. Optional env (all default-safe):
   - `ALERTS_KILL_SWITCH=true` silences all Telegram alerts.
   - `BACKTEST_INDEX_BTST_FRICTION_TIER=STATUTORY_FUTURES` gives executable index-BTST backtest costs.
   - `BACKTEST_STOCK_BTST_FRICTION_TIER=FUTURES_PROXY|STATUTORY_CASH_DELIVERY`.
   - Leave `EXECUTION_MODE` unset or `SHADOW`; anything else is ignored and logged as an error.
4. After deploy, check `pm2 logs cpr-platform` for `MODE: SHADOW`, and watch `[LiveFeed] … stamped … rejecting as stale` lines during the first session.
5. Apply the Redis/Postgres/swap settings in ORACLE_1GB_OPTIMIZATION §3 only after recording the §5 measurements.
