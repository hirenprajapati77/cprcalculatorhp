# Verification Report — Baseline vs Branch

Audit date: 2026-12-03 · Baseline `e53dab1` (main HEAD) · Branch `feature/cpr-pro-deep-audit-hardening`

Every result below was produced by actually running the command, in a Linux sandbox (Node 22.23.5,
npm 10.9.9). Environment limits apply:

- **No Prisma query engine:** binaries.prisma.sh is blocked by the sandbox network allowlist. Types were
  generated (`prisma generate` with placeholder engine paths), so typecheck is real, but any test that
  opens a DB connection fails with `PrismaClientInitializationError`.
- **No PostgreSQL/Redis, no Yahoo/Fyers network.**
- **Google Fonts unreachable:** `next build` fails at `next/font/google` in this sandbox.

Baseline and branch were run in the same environment (baseline in a `git worktree`), so the comparison holds.

## 1. Results

| Check | Baseline (`e53dab1`) | Branch | Notes |
|---|---|---|---|
| `tsc --noEmit` | ✅ 0 errors | ✅ 0 errors | Without a generated client there are 134 errors in both (environment) |
| `npm run lint` | ✅ 0 errors, 8 warnings | ✅ 0 errors, 8 warnings | Warnings are pre-existing |
| `npm test` (unit) | 1706 tests · 1678 pass · **25 fail** · 2 skip | 1747–1754 tests · 1726–1733 pass · **18 fail** · 2 skip (two runs) | All failures in both are environment-caused (Prisma engine / network). Totals vary between runs because Prisma unhandled rejections abort a variable number of subtests. No test that passes on baseline fails on the branch (see §2) |
| Coverage (c8, statements / branches / functions) | 58.01% / 78.45% / 88.88% | 58.17% / 78.57% / 89.00% | Coverage up; thresholds unchanged |
| Coverage tier gate (`check-coverage-tiers.ts`) | ✅ all tiers pass | ✅ all tiers pass | Tier 1 core lib: 95.22% lines / 87.44% branches / 95.63% functions on branch |
| `npm run test:e2e` | ✅ 38/38 | ✅ 38/38 | |
| `npm run test:integration` | 47/56 (9 fail) | 47/56 (9 fail) | Identical failure set; all `PrismaClientInitializationError` |
| `npm run regression-lock` | ✅ | ✅ | Constants hash unchanged: `af04917532de…` |
| `npm run security:check` (prod, high) | ✅ exit 0 (5 moderate) | ✅ **0 vulnerabilities** | Next.js 15.5.29 + transitive patches |
| `next build` | ❌ Google Fonts fetch (environment) | ❌ same as-is; ✅ **passes** with fonts swapped to `next/font/local` in a throwaway copy | Build includes typecheck and lint. Font swap not committed (see ORACLE O-6) |
| `npm run release:check` | not runnable end to end | not runnable end to end | Composite of the rows above; every component except the unit-test exit code (environment failures) and the online font fetch passed |
| `npm run smoke` | not run | not run | Needs a running deployment with DB and Redis; run it in staging |
| Baseline memory / CPU | not measured | not measured | No server access; see ORACLE_1GB_OPTIMIZATION §5 |

## 2. Unit failure-set comparison

Failures were compared by test name. **No test passing on baseline fails on the branch.**
`scanner-heatmap-parity` failed once in a full branch run; it passes in isolation on both baseline
and branch (2/2 runs each), so it is order/timing-flaky, not a regression. Several Prisma-dependent tests
in `scanner-controller-persist` flip between runs on **both** baseline and branch (unhandled engine errors
raised after a test ends); in isolation the file gives 10 pass / 1 fail on both.

## 3. Tests added (48 new tests, 7 files)

| File | Covers |
|---|---|
| `audit-math-fixtures.test.ts` | Hand-computed CPR, pivots, Camarilla, ATR, RSI, EMA, P&L, statutory friction; narrow-CPR vs close-strength proof; friction tier selection |
| `validation-walkforward.test.ts` | Validation harness: CSV data-quality gate, **look-ahead invariance**, label correctness, split embargo, metric arithmetic |
| `fetch-with-deadline.test.ts` | Stalled-body regression against a real HTTP server; status/headers preservation; 204; caller abort; mock pass-through |
| `fyers-quote-staleness.test.ts` | Fyers `tt` decoding with real samples; session-window staleness rule |
| `execution-safety.test.ts` | **Guard: no broker order endpoints in src/ or scripts/**; SHADOW pinning; kill switch blocks Telegram before network I/O |
| `data-provenance.test.ts` | Provider-mixing flags |
| `fyers-15m-soft-fail.test.ts` (extended) | Provenance attached end to end through `tryFyersPrimary` |

## 4. Coverage of the requested E2E areas

| Area | Covered by existing / new tests | Gap |
|---|---|---|
| Startup, auth, security scenarios | e2e `security-scenarios`, middleware tests | — |
| CPR / Camarilla / VPA / regime / scoring / gates / options | unit (incl. new fixtures) | — |
| Fyers connectivity, Yahoo fallback, provider failure and recovery | unit with mocked fetch (pacing, cooldowns, 15m soft-fail, staleness) | No live-provider test (by design) |
| Telegram | unit + integration (DB-dependent part blocked here) | — |
| Journal / T+1 snapshots / DB persistence / Redis failure | integration + unit | Need Postgres + Prisma engine (CI has both) |
| Cron execution, concurrency | unit (`cron-run-claim`, scheduler) | — |
| Performance | regression-lock micro-benchmark | No load test |

**Action:** CI (`.github/workflows`) provisions Postgres 15 and Redis 6 and downloads the Prisma engine,
so the 18 environment failures should pass there. Confirm on the PR run before merging.
