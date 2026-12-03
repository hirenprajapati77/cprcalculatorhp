# Oracle Cloud Free Tier (≈ 956 MB RAM) — Resource Audit & Budget

Audit date: 2026-12-03. **No production server access was used** (AGENTS.md allows read-only SSH
diagnostics, but this audit ran from a sandbox without the deploy key). Everything below comes from the
repository's configs, scripts and code, plus the figures already recorded in AGENTS.md. Live RSS, swap,
OOM and disk measurements were **not** taken; §5 lists the commands to take them.

## 1. Current safeguards (verified in repo)

| Control | Where | Assessment |
|---|---|---|
| Node heap cap 384 MB, PM2 restart at 650 MB RSS | `ops/ecosystem.config.cjs` (the file deploy actually uses) | Appropriate. AGENTS.md records restart loops at 450/550 MB |
| Single fork process (no cluster) | PM2 config | Correct: in-process claim Maps and scheduler require it |
| Memory watchdog every 5 min (flush Redis at 75%, restart at 85%; no FLUSHDB in market hours; protected key prefixes) | `ops/mem_watchdog.sh` | Sound design; protects `cron_lock:*`, `cron_done:*`, `rate_limit:*`, stock/option caches |
| Redis-only cache when connected (no L1 duplicate) | `cache.service.ts` | Deliberate RAM trade-off, documented |
| In-process caches purged after heavy crons | `purgeInProcessCaches()` | ✓ |
| Cron de-duplication | `scheduler/cron-run-claim.ts` (Redis claims, in-process fallback) + host crontab | ✓ host cron and the in-process scheduler share claims |
| Graceful shutdown | `lib/shutdown-orchestrator.ts` | ✓ present |
| Build off-box | `ops/deploy.ps1` builds locally; no `prisma generate` on the VM | ✓ avoids OOM during deploy |
| Request timeouts | `FYERS_REQUEST_TIMEOUT_MS`, `AbortSignal.timeout`, `withTimeout` | **Gap fixed:** body reads were unbounded on the main Fyers path (see DATA_PROVIDER_AUDIT) |

## 2. Findings

| ID | Sev | Finding | Action |
|---|---|---|---|
| O-1 | P2 | Response bodies could hang without a deadline (Fyers quotes/history, Yahoo backtest history, Telegram). On a 1 GB box a stuck scan holds memory and scheduler slots | **Fixed** (`fetchWithDeadline`) |
| O-2 | P2 | Root `ecosystem.config.js` is stale: 480 MB restart threshold (known to cause restart loops), non-standalone cwd. Deploy never uses it, but a manual `pm2 start ecosystem.config.js` would bring the loop back | Documented. Recommend deleting it or making it re-export `ops/ecosystem.config.cjs` (owner decision; deploy scripts untouched) |
| O-3 | P2 | Redis `maxmemory` / eviction policy and Postgres memory settings are not in the repo, so the server's actual values are unknown | Budget and settings below |
| O-4 | P3 | `mem_watchdog.sh` uses `pm2 restart --update-env`, which AGENTS.md lists under DO NOT (stale env cache; prefer delete + start) | Documented. Low risk because the app reads `.env` itself |
| O-5 | P3 | Prisma uses its default pool (num_cpus × 2 + 1). With Postgres `max_connections` at its default of 100, each idle backend costs ~5–10 MB | Set `connection_limit` explicitly (below) |
| O-6 | P3 | Production build fetches Google Fonts at build time (`next/font/google`). If fonts.googleapis.com is unreachable from the build machine, the deploy build fails | Recommend `next/font/local` with the `geist` package fonts (verified: build passes with local fonts) |

## 3. Recommended memory budget (956 MB VM)

| Component | Budget | How to enforce |
|---|---|---|
| Kernel, sshd, nginx, cron, PM2 daemon | ~130 MB | — |
| Next.js standalone (steady 330–470 MB, spikes ≤ 620 MB) | ≤ 650 MB (PM2 restart) | existing `max_memory_restart: 650M`, `--max-old-space-size=384` |
| PostgreSQL 16 | ~120–160 MB | `shared_buffers = 64MB`, `work_mem = 2MB`, `maintenance_work_mem = 32MB`, `max_connections = 20`, `effective_cache_size = 256MB` |
| Redis | ≤ 80 MB | `maxmemory 64mb`, `maxmemory-policy volatile-lru` (evicts only keys with a TTL; claim/lock keys must keep a TTL), `save ""` if persistence is not needed |
| **Worst case total** | ≈ 1.0 GB | **exceeds RAM, so a swapfile is required:** 1–2 GB, `vm.swappiness=10` |

Prisma: append `?connection_limit=5&pool_timeout=15` to `DATABASE_URL`. That is enough for one Node
process with bounded concurrency and keeps Postgres backends ≤ 5 for the app.

Use `volatile-lru`, not `allkeys-lru`: under `allkeys-lru`, Redis could evict `cron_lock:*` / `cron_done:*`
and allow duplicate cron runs or duplicate Telegram alerts.

## 4. Concurrency

- Scans: Fyers batch pacing (`FYERS_BATCH_DELAY_MS`) and a global cooldown on 429. The per-symbol path is
  bounded by the scanner's own batching (`scanner-controller.ts`).
- Scheduler: in-process `market-cron.scheduler.ts` plus host crontab, de-duplicated through claims.
  Durable alert state lives in Postgres (`BtstAlertState`, `BreakoutAlertState`), which correctly avoids Redis-only state.

## 5. Measurements to take on the server (read-only, authorised by AGENTS.md)

```bash
free -m; swapon --show; cat /proc/sys/vm/swappiness
pm2 describe cpr-platform | grep -E "restarts|memory|uptime"
dmesg -T | grep -i -E "killed process|out of memory" | tail
redis-cli INFO memory | grep -E "used_memory_human|maxmemory_human|maxmemory_policy"
sudo -u postgres psql -c "show shared_buffers; show max_connections; select count(*) from pg_stat_activity;"
df -h /; du -sh /home/ubuntu/cpr-calculator-platform/logs ~/.pm2/logs
```

Record the results here before applying the settings in §3.
