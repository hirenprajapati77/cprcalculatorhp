#!/bin/bash
set -e

APP=/home/ubuntu/cpr-calculator-platform
TIMESTAMP=$(date +%Y%m%d-%H%M%S)
RELEASES_DIR=$APP/releases
BACKUP_DIR=$RELEASES_DIR/$TIMESTAMP

echo "=== Versioned Backup ==="
mkdir -p $RELEASES_DIR
if [ -d "$APP/.next/standalone" ]; then
    echo "Backing up current release to $BACKUP_DIR"
    mv $APP/.next/standalone $BACKUP_DIR
fi

echo "=== Extracting new release ==="
mkdir -p $APP/.next/standalone
tar -xzf /home/ubuntu/deploy_standalone.tar.gz -C $APP/.next/standalone

echo "=== Placing static assets ==="
mkdir -p $APP/.next/standalone/.next/static
tar -xzf /home/ubuntu/deploy_static.tar.gz -C $APP/.next/standalone/.next/static

echo "=== Placing public assets ==="
mkdir -p $APP/.next/standalone
tar -xzf /home/ubuntu/deploy_public.tar.gz -C $APP/.next/standalone

echo "=== Extracting Prisma bundle ==="
tar -xzf /home/ubuntu/deploy_prisma.tar.gz -C $APP/

echo "=== Copying .env into standalone ==="
# Sanitize CRLF before copying into standalone
sed -i 's/\r$//' $APP/.env 2>/dev/null || true
cp $APP/.env $APP/.next/standalone/.env

# Source DATABASE_URL, FEATURE_PACE_VOLUME, BREAKOUT_TARGET_GATE_MODE, MARKET_PROFILE, FEATURE_ORB_RVOL and STBT_TRADEABLE if not present
if [ -z "$DATABASE_URL" ] && [ -f "$APP/.env" ]; then
    export DATABASE_URL=$(grep '^DATABASE_URL=' $APP/.env | tr -d '\r' | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//')
fi
if [ -f "$APP/.env" ]; then
    export FEATURE_PACE_VOLUME=$(grep '^FEATURE_PACE_VOLUME=' $APP/.env | tr -d '\r' | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//')
    export BREAKOUT_TARGET_GATE_MODE=$(grep '^BREAKOUT_TARGET_GATE_MODE=' $APP/.env | tr -d '\r' | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//')
    export MARKET_PROFILE=$(grep '^MARKET_PROFILE=' $APP/.env | tr -d '\r' | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//')
    export FEATURE_ORB_RVOL=$(grep '^FEATURE_ORB_RVOL=' $APP/.env | tr -d '\r' | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//')
    export STBT_TRADEABLE=$(grep '^STBT_TRADEABLE=' $APP/.env | tr -d '\r' | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//')
fi

echo "=== Recording pre-deploy migration state ==="
PRE_DEPLOY_MIGRATIONS=$(psql "$DATABASE_URL" -t -c "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY finished_at;" 2>/dev/null | sed '/^\s*$/d')

echo "=== Running Database Migrations ==="
# Keep migrate on the server: Postgres listens on 127.0.0.1 only (not reachable from
# the deploy laptop without an SSH tunnel). Do NOT run `prisma generate` here —
# the Windows build already embeds debian-openssl-3.0.x engines via binaryTargets,
# and generate on this 1GB VM risks OOM during deploy.
cd $APP
npx prisma migrate deploy

# Keep root node_modules/@prisma/client in sync with standalone bundle (prevents stale CLI/scripts)
if [ -d "$APP/.next/standalone/node_modules/.prisma/client" ] && [ -d "$APP/node_modules/.prisma/client" ]; then
    echo "=== Syncing Prisma client to root node_modules ==="
    cp -r $APP/.next/standalone/node_modules/.prisma/client/* $APP/node_modules/.prisma/client/ 2>/dev/null || true
    cp -r $APP/.next/standalone/node_modules/@prisma/client/* $APP/node_modules/@prisma/client/ 2>/dev/null || true
fi

echo "=== Recording post-deploy migration state ==="
POST_DEPLOY_MIGRATIONS=$(psql "$DATABASE_URL" -t -c "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY finished_at;" 2>/dev/null | sed '/^\s*$/d')
NEW_MIGRATIONS=$(comm -13 <(echo "$PRE_DEPLOY_MIGRATIONS" | sort) <(echo "$POST_DEPLOY_MIGRATIONS" | sort))

echo "=== Restarting PM2 fresh (delete + archive/flush + start; never restart --update-env) ==="
# Rulebook: PM2 caches env at process creation — delete then start so .env is reloaded.
pm2 delete cpr-platform || true

# Telemetry lines ([OrbEvent], [PaceShadow], [IntradaySetupShadow], [TargetGateShadow], [OvernightScoreV2Shadow]) live only in the PM2 out log until the 16:00-16:20 IST archive crons run.
# Flushing first destroys them (a post-close deploy on 2026-11-27 emptied that day's ORB archive), so archive first.
# Run archive + flush BEFORE pm2 start so the new release's startup banner is preserved.
# Same idempotent merge as ops/crontab.example.txt; never fails the deploy.
echo "=== Archiving telemetry lines before flushing PM2 logs ==="
ARCHIVE_OK=1
ARCH_HOME="${ARCH_HOME:-/home/ubuntu}"
for spec in "OrbEvent:orb-events" "PaceShadow:pace-shadow" "IntradaySetupShadow:intraday-setup-shadow" "TargetGateShadow:target-gate-shadow" "OvernightScoreV2Shadow:overnight-v2-shadow"; do
  tag="${spec%%:*}"
  name="${spec#*:}"
  if ( { cat "$ARCH_HOME/$name.log" 2>/dev/null; zgrep -h "\[$tag\]" "$ARCH_HOME"/.pm2/logs/cpr-platform-out*.log* 2>/dev/null; } \
      | sort -u > "$ARCH_HOME/$name.tmp" && mv "$ARCH_HOME/$name.tmp" "$ARCH_HOME/$name.log" ); then
    echo "  archived [$tag] -> $ARCH_HOME/$name.log ($(wc -l < "$ARCH_HOME/$name.log") lines)"
  else
    echo "  [WARN] archive of [$tag] failed; continuing"
    ARCHIVE_OK=0
  fi
done

echo "=== Archiving raw PM2 logs before flush (14-day retention) ==="
# Only the active out/error logs are archived here; rotated .gz files stay on disk until pm2-logrotate expires them.
# Run in an owner-only umask (077) subshell since raw logs can include error URLs or tokens.
RAW_ARCH_DIR="$ARCH_HOME/pm2-raw-archive"
RAW_TS="$(date -u +%Y%m%d-%H%M%S)"
if ! (
  umask 077
  mkdir -p "$RAW_ARCH_DIR" || exit 1
  for stream in out error; do
    src_log="$ARCH_HOME/.pm2/logs/cpr-platform-${stream}.log"
    dest_gz="$RAW_ARCH_DIR/cpr-platform-${stream}-${RAW_TS}.log.gz"
    if [ -s "$src_log" ]; then
      if gzip -c "$src_log" > "$dest_gz" && [ -s "$dest_gz" ]; then
        echo "  archived raw $stream log -> $dest_gz"
      else
        echo "  [WARN] raw $stream log archive failed; continuing"
        exit 1
      fi
    fi
  done
); then
  echo "  [WARN] raw PM2 log archive failed; continuing"
  ARCHIVE_OK=0
fi
FYERS_CNT=$(zgrep -ch 'bundleSource=fyers' "$ARCH_HOME"/.pm2/logs/cpr-platform-out*.log* 2>/dev/null | awk '{s+=$1} END{print s+0}')
YAHOO_CNT=$(zgrep -ch 'bundleSource=yahoo' "$ARCH_HOME"/.pm2/logs/cpr-platform-out*.log* 2>/dev/null | awk '{s+=$1} END{print s+0}')
R429_CNT=$(zgrep -ch 'HTTP 429' "$ARCH_HOME"/.pm2/logs/cpr-platform-error*.log* 2>/dev/null | awk '{s+=$1} END{print s+0}')
echo "  provider summary before flush: bundleSource=fyers=$FYERS_CNT bundleSource=yahoo=$YAHOO_CNT http429=$R429_CNT"
find "$RAW_ARCH_DIR" -type f -name '*.log.gz' -mtime +14 -delete 2>/dev/null || true

echo "=== Flushing PM2 logs to clear historical spam ==="
if [ "$ARCHIVE_OK" -eq 1 ]; then
  pm2 flush cpr-platform
else
  echo "  [WARN] archive failed; skipping pm2 flush to preserve logs"
fi

if [ -f /home/ubuntu/ecosystem.config.cjs ]; then
  pm2 start /home/ubuntu/ecosystem.config.cjs
else
  cd $APP/.next/standalone
  NODE_OPTIONS='--max-old-space-size=384' pm2 start server.js --name cpr-platform --max-memory-restart 650M
fi
pm2 save

echo "=== Verifying PM2 memory limit (650M) ==="
PM2_MAX=$(pm2 show cpr-platform 2>/dev/null | grep 'max memory restart' | sed -E 's/[^0-9]//g')
if [ "$PM2_MAX" != "681574400" ]; then
  echo "[ERROR] PM2 max_memory_restart is ${PM2_MAX:-unset}, expected 681574400 (650M)"
  echo "[ERROR] Start with /home/ubuntu/ecosystem.config.cjs — never ops/ecosystem.config.cjs at 450M"
  exit 1
fi
if [ -f /home/ubuntu/ecosystem.config.cjs ]; then
  cp /home/ubuntu/ecosystem.config.cjs "$APP/ops/ecosystem.config.cjs"
fi

echo "=== PM2 status ==="
pm2 list

echo "=== Health check (waiting up to 30s for startup) ==="
set +e
HEALTH_PASS=0
for i in {1..10}; do
    sleep 3
    # H-13 hardening: unauthenticated /api/health returns { status } only.
    # status is 'healthy' iff the DB check passed, so it is an equivalent signal.
    HEALTH_OUTPUT=$(curl -s http://localhost:3000/api/health | python3 -c "import sys,json; d=json.load(sys.stdin); print('DB:', 'healthy' if d.get('status')=='healthy' else 'unhealthy')" 2>/dev/null)
    if [[ "$HEALTH_OUTPUT" == *"DB: healthy"* ]]; then
        HEALTH_PASS=1
        break
    fi
    echo "Waiting for server to become healthy... (Attempt $i/10)"
done
set -e

if [ "$HEALTH_PASS" -eq 1 ]; then
    echo "[OK] Health check passed! Database is up."
    echo "=== Cleanup ==="
    rm -f /home/ubuntu/deploy_standalone.tar.gz /home/ubuntu/deploy_static.tar.gz /home/ubuntu/deploy_public.tar.gz /home/ubuntu/deploy_prisma.tar.gz
    # Keep the release just replaced (for a manual rollback); remove older ones to save space.
    if [ -d "$RELEASES_DIR" ]; then
        for old in $(ls -1d "$RELEASES_DIR"/*/ 2>/dev/null | sort | head -n -1); do
            echo "Removing older release $old"
            rm -rf "$old"
        done
        if [ -d "$BACKUP_DIR" ]; then echo "Kept previous release for manual rollback: $BACKUP_DIR"; fi
    fi
    echo "================================================"
    echo "  DEPLOY COMPLETE"
    echo "================================================"
else
    echo "[ERROR] Health check failed or DB is not up!"
    echo "Output was: $HEALTH_OUTPUT"
    echo "=== Initiating Automatic Rollback ==="
    
    if [ -n "$NEW_MIGRATIONS" ]; then
        echo "[CRITICAL] The following migration(s) were applied this deploy and CANNOT be automatically reverted:"
        echo "$NEW_MIGRATIONS"
        echo "[CRITICAL] Rolling back app code only. If the old code is incompatible with the new schema, this rollback may not restore a working state. Manual review required."
    fi
    
    if [ -d "$BACKUP_DIR" ]; then
        echo "Restoring from $BACKUP_DIR"
        rm -rf $APP/.next/standalone
        mv $BACKUP_DIR $APP/.next/standalone
        
        echo "Restarting PM2 with rolled-back release (delete + start)..."
        pm2 delete cpr-platform || true
        # The ecosystem file starts server-starter.js; an older release may only have Next's server.js
        # (2027-01-01: the previous release had neither, and the rollback failed without saying why).
        if [ -f /home/ubuntu/ecosystem.config.cjs ] && [ -f "$APP/.next/standalone/server-starter.js" ]; then
          pm2 start /home/ubuntu/ecosystem.config.cjs
        elif [ -f "$APP/.next/standalone/server.js" ]; then
          echo "[WARN] Previous release has no server-starter.js; starting Next's server.js with the same memory caps."
          cd $APP/.next/standalone
          NODE_OPTIONS='--max-old-space-size=384' pm2 start server.js --name cpr-platform --max-memory-restart 650M
        else
          echo "[CRITICAL] Previous release has neither server-starter.js nor server.js; nothing to start."
          echo "[CRITICAL] The site is DOWN. Redeploy a known-good commit with ops/deploy.ps1."
          exit 1
        fi
        pm2 save
        
        echo "Waiting 5s for rollback to stabilize..."
        sleep 5
        set +e
        ROLLBACK_HEALTH=$(curl -s http://localhost:3000/api/health | python3 -c "import sys,json; d=json.load(sys.stdin); print('DB:', 'healthy' if d.get('status')=='healthy' else 'unhealthy')" 2>/dev/null)
        set -e
        if [[ "$ROLLBACK_HEALTH" == *"DB: healthy"* ]]; then
            echo "[OK] Rollback stabilized."
        else
            echo "[CRITICAL] Rollback also failed health check!"
        fi
    else
        echo "[CRITICAL] No backup found to restore!"
    fi
    exit 1
fi
