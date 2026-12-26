# Intraday breakout alerts: owner-only (watch) by default — 2026-12-26

**Owner approval:** Hiren, 2026-12-26 ("do whatever better solution"). Reversible with `BREAKOUT_ALERTS=live`.

## Evidence
Pre-registered test (`src/lib/intraday-candidates.ts`, run `scripts/validation/intraday-candidates-server.ts`
on production 5m bars). 212 F&O stocks, 65 sessions 2026-09-22 → 2026-12-24, cost 0.12% round trip.
Pass rule fixed before the run: mean net > 0 in DESIGN, HOLDOUT and FRESH (from 2026-12-08), n ≥ 30 each,
150 overall, PF ≥ 1.10.

| Rule | Design (to 29 Oct) | Holdout (30 Oct–5 Dec) | Fresh (8–24 Dec) | Pass |
|---|---|---|---|---|
| CPR breakout | −0.096% (3,115) | −0.023% (3,129) | −0.216% (1,476) | no |
| CPR + NIFTY aligned (+VWAP / early / narrow) | n/a* | n/a* | −0.095% to −0.110% (331–672) | no |
| ORB (OR RVOL ≥ 1.5) | −0.012% (899) | +0.047% (1,073) | −0.215% (423) | no |
| ORB + NIFTY (± VWAP) | n/a* | n/a* | −0.142% (206) | no |

*NIFTY 5m bars on the server start 2026-12-08; the fresh period alone already fails.

Agrees with the 2026-12-07 60-session study and the 8–24 Dec replay (`replay-since-1208.json`).

## Decision
`BREAKOUT_ALERTS` (default `watch`): intraday CPR breakout/breakdown alerts go only to the owner's personal
chat, labelled "WATCH ONLY — no tested edge". `off` logs `[BreakoutAlertWithheld]` instead; `live` restores
group alerts. Gates, claims, cooldowns, CPR journal and the scanner are unchanged.

Unaffected: BTST/STBT (10-year evidence), Market Tools watchlist and next-day BUY triggers (10-year swing evidence).

## Re-enabling
Only for a new rule that passes a new, dated pre-registration on data after 2026-12-26, with owner sign-off.
