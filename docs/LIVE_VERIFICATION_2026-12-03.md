# Live verification — 2026-12-03

**Target:** https://129-159-230-41.nip.io, deployed build `16e08bb` (= main #359; #360 is docs only).
**Method:** signed in with the PIN, loaded every page in a browser, called the APIs and compared against the repo.
**Execution mode:** SHADOW banner on every page; health reports DB healthy and Redis connected.

## Page status

| Page | HTTP | Renders | Notes |
|---|---|---|---|
| `/` | 200 | yes | Hardcoded win rate (fixed) |
| `/scanner` | 200 | yes | |
| `/journal` | 200 | yes | KPI page-vs-total bug (fixed) |
| `/analytics`, `/backtest`, `/compare`, `/heatmap` | 200 | yes | |
| `/settings`, `/about`, `/faq` | 200 | yes | |
| `/settings/debug` | 404 | — | Intentional: gated off in production (`NEXT_PUBLIC_ENABLE_DEBUG_PANEL`) |
| `/market-tools/breakout`, `/market-tools/pattern-breakout` | 200 | yes | Caches computed by pre-#359 code until the 19:15 IST precompute |

## Defects found on the live site and fixed on `fix/live-verification-kpis-labels`

1. **Journal KPI strip mixed page and total.**
   - **Symptom:** the strip showed "44 settled / 130 open"; the API reported 168 closed and 6 open.
   - **Cause:** it summed only the loaded 50-row page and computed open as total − closed-on-page.
   - **Fix:** the API now returns full-set aggregates (open count, gross, modelled charges, net). The strip uses them and falls back to page figures, labelled "(this page)", only when a client-side-only filter is active.
   - **Tests:** `journal-kpis.test.ts`, `journal-stats-aggregates.test.ts`.
2. **Top bar index quotes were hardcoded** (NIFTY 25,180 +0.42%, BANKNIFTY 53,920 +0.28%, VIX 12.45 "LOW") and shown on every page as if live. The live API had NIFTY at 25,648.50 and BANKNIFTY at 63,275.70.
   - **Fix:** live LTP from `/api/stock/<INDEX>`, refreshed every 60 s, with "—" when unavailable.
   - **Removed:** the % change (no previous-close source) and VIX (no endpoint).
3. **The dashboard showed a hardcoded "Strategy Win Rate 68.4% Model Baseline".** Live journal is about 50% settled overall and 33% for STBT.
   - **Fix:** the card now shows the journal's settled win rate and count, marked gross and "not a forecast".
4. **The calculator CPR legend** said NARROW < 0.50% and WIDE > 1.00%, and promised "High odds of 100+ pt trends".
   - **Fix:** the legend now matches `classifyCprWidth`: ATR-relative bands of 0.15× / 0.40× ATR%, with a 0.30% / 0.80% fallback. The claim is removed.
5. **The breakout page subtitle still said "ATH".** It now says "Data High", consistent with the relabel.
6. **Pattern page tier labels still showed the old score bands** (85+ / 70-84 / 50-69).
   - **Fix:** the labels now describe the evidence tiers (3 / 2 / 1 / 0 of: flag & pole, RVOL ≥ 2.5×, trend-aligned).
   - **Added:** a Tier C filter option.

## Not changed (owner action)

- **Four BTST journal entries from 11 and 16 Nov are still open.** Auto-close did not settle them; review them or close them manually.
- **Market-tools caches are stale until tonight's 19:15 IST precompute.** An authorised `?refresh=true` would rebuild them now, but it is heavy on the 1 GB VM.
- **Sandbox-only test failures:** three unit files fail in this sandbox only, because no Prisma engine binary is available here. They fail identically on `main`. The scanner-persist tests are also flaky on `main`.
