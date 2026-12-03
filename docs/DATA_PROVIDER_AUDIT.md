# Data Provider Audit — Fyers (primary) / Yahoo Finance (fallback)

Audit date: 2026-12-03 · Base commit `e53dab1`

## 1. Paths reviewed

| Path | File | Provider |
|---|---|---|
| Batch quote prefetch (≤ 50 symbols/request) | `market.service.ts#prefetchFyersQuotes`, `fyers-quotes-batch.ts` | Fyers `/data/quotes` |
| Per-symbol live snapshot | `market.service.ts#tryFyersPrimary` | Fyers quotes + history (D, 15m) |
| Daily history bundle | `market.service.ts#fetchDailyHistoryBundle` | Fyers `/data/history`, falls back to Yahoo chart |
| Yahoo live fallback | `market.service.ts` (Yahoo branch) | Yahoo chart 1d/15m |
| Overnight 5m intraday | `overnight/overnight.service.ts`, `index-discover.service.ts` | Yahoo 5m, then Fyers 5m |
| Option chain | `option-chain.service.ts` | Fyers `options-chain-v3` / proxy |
| Backtest history | `backtest/historical.provider.ts` | Yahoo chart |
| Auth | `fyers-auth.service.ts`, `api/broker/fyers/*` | Fyers OAuth v3 |

## 2. Fyers checklist

| Item | Finding |
|---|---|
| Token storage | AES-256-GCM in DB (`lib/crypto.ts`); key from `TOKEN_ENCRYPTION_KEY`; rotation is guarded |
| Expiry / 401 | Every path clears the token on 401 and falls back. Re-auth is manual OAuth (by design; Fyers tokens expire daily) |
| OAuth CSRF | `state` cookie checked in the callback ✓; login route requires an authenticated session ✓ |
| Rate limits / 429 | Global cooldown (`markFyersRateLimited`), batch pacing `FYERS_BATCH_DELAY_MS` ✓ |
| 403 / permission | 10-minute permission cooldown, falls back to Yahoo ✓ |
| 5xx | Logged (throttled) and the chunk skipped; no retry/backoff on the per-symbol path (Yahoo fallback covers it) |
| Timeouts | **Defect (fixed):** `fetchWithTimeout` cleared its abort timer when headers arrived, so a stalled body left `res.json()` unbounded, the same failure class as the 27–28 Aug 2026 hung-cron incident. Now `fetchWithDeadline` bounds headers **and** body (`2af0abf`). The same fix was applied to `historical.provider.ts` and the Telegram sender. Overnight paths already kept their timers through `json()` (verified) |
| Quote freshness | **Defect (fixed):** the Fyers `tt` session stamp was ignored, so a quote from an earlier session (suspended scrip, stale snapshot) could be cached and scored as live. It is now rejected during 09:15–15:30 on trading days, and the caller falls back to Yahoo (`90c8668`). `tt` is a session-date stamp (epoch at 00:00 UTC of the trading day), not a tick time, so intra-session tick staleness is still undetected |
| Symbol / index mapping | NIFTY50, NIFTYBANK, FINNIFTY, MIDCPNIFTY, SENSEX and the ICICIPRULI→ICICILIFE alias are mapped both ways ✓ |
| Candles | 15m soft-fail does not trip global breakers ✓. History is validated for OHLC geometry (`isValidOhlcvGeometry`) on the Yahoo path |
| Corporate actions | Not handled explicitly. Fyers/Yahoo daily history adjustment differs per provider, which is a reason provenance matters (below) |
| Holidays / sessions | `market-hours.ts` NSE calendar and IST handling; regime-aware F&O cut-off (Dec 7 framework) ✓ |

## 3. Yahoo checklist

| Item | Finding |
|---|---|
| Fallback activation | On Fyers null result: 401, cooldown, invalid LTP, stale-session quote (new), exception |
| Recovery to Fyers | Cooldowns expire (rate-limit and permission timers); `fyersPermissionBlockedUntilMs` resets on the next Fyers success ✓ |
| Delay detection | Yahoo NSE data can be delayed. `rangeProvenance` marks STALE_PREV_DAY and session aggregation, but there is no explicit Yahoo-delay flag. Partly addressed by `dataProvenance.fallbackActive` |
| Adjusted vs unadjusted | Yahoo chart OHLC is split-adjusted; Fyers history may not be. Mixing them within one CPR/ATR window is possible (see §4) |
| Timestamps | IST conversion via `toLocaleDateString('en-CA', {timeZone: 'Asia/Kolkata'})` ✓ |

## 4. Provider integrity

**Defect (fixed, `8be74b6`): silent provider mixing.** `tryFyersPrimary` combines a Fyers quote with a
daily-history bundle that may come from Yahoo; the Yahoo branch may use Fyers history. The history
source was only logged. Every live `MarketStockData` now carries:

```ts
dataProvenance: { quoteProvider, historyProvider, mixedProviders, fallbackActive, assembledAt }
```

Combined with the existing `rangeProvenance` and `sessionAggregated` fields, this covers provider
name, fallback status and assembly time. **Not yet done:** symbol/exchange/interval and the
received-vs-exchange timestamp on every response, plus a single data-quality status that the quality gate
enforces (fail closed: no TRADEABLE when `mixedProviders` happens inside a split window, the quote is
stale, or ATR is synthetic). That gate changes alert behaviour, so it is left for owner approval.

## 5. Health monitoring

Present: throttled provider error logs, `VolumeShadowMonitorService` (Fyers cooldown counts,
aggregation failures), `/api/health` (memory, Redis/DB), `daily-health` cron. Recommended next: count
`mixedProviders` and `fallbackActive` snapshots per scan and include the counts in `daily-health`.

## 6. Tests added

- `fetch-with-deadline.test.ts`: a real local HTTP server stalls the body; the old pattern is shown to hang and the new one to abort.
- `fyers-quote-staleness.test.ts`: `tt` decoding with real Fyers samples (1709769600 → 2024-03-07); session-window behaviour.
- `data-provenance.test.ts`, plus a provenance assertion in `fyers-15m-soft-fail.test.ts` (end-to-end through `tryFyersPrimary`).
