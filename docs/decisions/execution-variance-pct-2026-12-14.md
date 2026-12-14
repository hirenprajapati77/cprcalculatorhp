# Decision Memo: `TradeJournal.executionVariancePct` Unused Column

**Date:** 2026-12-14
**Status:** Proposed (Owner decision pending — no schema or code change made)
**Scope:** `prisma/schema.prisma`, `prisma/schema.postgresql.prisma`, `src/services/journal/trade-journal.service.ts`, `src/services/reporting/journal-report.service.ts`

## 1. Context & Evidence
An independent audit (`B#3`) flagged that `TradeJournal.executionVariancePct` is never written anywhere in `src/` and remains `NULL` on all stored trades.

Verified against current `main` (`ffefa33a`) and production PostgreSQL (read-only on 2026-12-14):
- **Schema:** `executionVariancePct Float?` is defined on `TradeJournal` in `prisma/schema.prisma:375` and `prisma/schema.postgresql.prisma:371` (present since `prisma/migrations/20260713101919_initial_postgres_baseline/migration.sql:290`).
- **Codebase usage:** `git grep -n "executionVariancePct"` returns zero matches in `src/` and `docs/`. Nothing writes or reads the column.
- **Production DB:** `TradeJournal` has `178` rows and `0` rows with non-null `executionVariancePct`.
- **Related fields & existing report logic:**
  - `TradeJournalService.logSignal()` (`src/services/journal/trade-journal.service.ts:132-133`) populates `modelEntryPrice` and `modelExitPrice` from `overnightSignal?.entry` and `overnightSignal?.target` (**underlying spot levels**).
  - `entryCmp`, `exitCmp`, and `pnlPct` on `TradeJournal` record **option-premium** prices/returns (except fallback cases without an option contract).
  - `JournalReportService.getExecutionVarianceReport()` (`src/services/reporting/journal-report.service.ts:78-118`) computes variance on read as `t.pnlPct - modelPnlPct`, where `modelPnlPct` is calculated from `modelEntryPrice` / `modelExitPrice` (with an inline note warning that this measures an option-vs-spot leverage delta rather than fill slippage).

## 2. Options for Owner Decision (Pending)

### Option A — Remove `executionVariancePct` from schema (cleanup)
Drop `executionVariancePct` from `prisma/schema.prisma` and `prisma/schema.postgresql.prisma` via a forward Prisma migration.
- **Pros:** Eliminates a dead `NULL` column; preserves `modelEntryPrice`, `modelExitPrice`, `executionOutcome`, and `JournalReportService.getExecutionVarianceReport()` untouched; zero risk of persisting a misleading option-vs-spot figure under a slippage-sounding column name.
- **Cons:** If historical per-trade variance persistence is wanted later, a column would need to be re-added.

### Option B — Define formula and populate `executionVariancePct` on trade exit
Keep the column and write it in `TradeJournalService` when a trade is closed (plus optionally backfill closed historical rows in a separate approved script):
- **Sub-option B1 (Mirror `getExecutionVarianceReport()`):** Store `pnlPct - modelPnlPct` where `modelPnlPct = ((modelExitPrice - modelEntryPrice) / modelEntryPrice) * 100` (sign-inverted for `STBT`). Simple, but explicitly documented as option-vs-underlying heuristic variance rather than fill slippage.
- **Sub-option B2 (True option execution slippage):** Snapshot the signal-time option quote (or expected option price) at entry/exit and store `(actualPnlPct - modelOptionPnlPct)` (or entry slippage vs signal quote). Requires storing/deriving option-level model prices.

## 3. Next Step
Owner to select **Option A** (drop column) or **Option B** (specify B1 vs B2 formula) before any Prisma migration or `TradeJournalService` code change is opened.
