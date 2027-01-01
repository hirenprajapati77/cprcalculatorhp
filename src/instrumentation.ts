import { env } from '@/config/env';
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { prisma } = await import('@/lib/db');
    const { default: redis } = await import('@/lib/redis');
    // We only want this to run once on the server startup
    console.log('==================================================');
    console.log('🚀 CPR Calculator Platform - Node Startup Initialized');
    
    // Under PM2 the server runs as plain node (no npm_package_version), so fall back to package.json and the
    // build id next to the server (showed "VERSION: unknown" after the 2027-01-01 deploy).
    const { resolveAppVersion } = await import('@/lib/app-version');
    const appVersion = resolveAppVersion(env.APP_VERSION);
    const { resolveExecutionMode, isAlertsKillSwitchOn } = await import('@/lib/execution-mode');
    const exec = resolveExecutionMode(env.EXECUTION_MODE);
    console.log(`📦 VERSION: ${appVersion}`);
    console.log(`🟢 NODE:    ${process.version}`);
    const { nodeVersionWarning } = await import('@/lib/node-version-check');
    const nodeWarning = nodeVersionWarning();
    if (nodeWarning) console.warn(nodeWarning);
    console.log(`⚙️  MODE:    ${exec.mode}`);
    if (exec.overridden) {
      console.error(
        `[Startup] EXECUTION_MODE=${exec.requested} is not supported and was IGNORED — running in SHADOW. ` +
          'Live execution requires a reviewed code change and explicit owner approval.'
      );
    }
    if (isAlertsKillSwitchOn()) {
      console.warn('[Startup] ALERTS_KILL_SWITCH is ON — all Telegram alerts are suppressed.');
    }

    if (process.env.NODE_ENV === 'production' && !process.env.TRUST_PROXY) {
      console.warn(
        '[Startup] WARNING: TRUST_PROXY is not set. Rate limiting will fall back to 127.0.0.1 for all clients behind a reverse proxy. ' +
        'Set TRUST_PROXY=true in .env if running behind Nginx/Cloudflare.'
      );
    }

    // Test DB
    try {
      await prisma.$queryRaw`SELECT 1`;
      console.log('✅ DB:      Reachable');
    } catch (_e) {
      console.log('❌ DB:      UNREACHABLE');
    }

    // Test Redis
    try {
      if (redis) {
        const ping = await redis.ping();
        if (ping === 'PONG') {
          console.log('✅ REDIS:   Reachable');
        } else {
          console.log('⚠️ REDIS:   Degraded / Not responding to PING');
        }
      } else {
        console.log('⚠️ REDIS:   NOT CONFIGURED (Using Memory Fallback)');
      }
    } catch (_e) {
      console.log('❌ REDIS:   UNREACHABLE');
    }

    try {
      const { MarketService } = await import('@/services/market.service');
      await MarketService.loadDynamicFnoUniverse();
      console.log('[Instrumentation] Dynamic F&O universe restored from Redis cache');
    } catch (err) {
      console.warn('[Instrumentation] Could not restore dynamic F&O universe from Redis — using static baseline:', err instanceof Error ? err.message : err);
    }

    // Event Calendar Freshness Test
    try {
      const latestEvent = await prisma.marketEvent.findFirst({
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true }
      });
      if (latestEvent) {
        const diffHours = (Date.now() - latestEvent.createdAt.getTime()) / (1000 * 60 * 60);
        if (diffHours > 72) {
          console.log(`❌ EVENTS:  STALE (Last sync ${diffHours.toFixed(1)}h ago)`);
        } else {
          console.log(`✅ EVENTS:  Fresh (Last sync ${diffHours.toFixed(1)}h ago)`);
        }
      } else {
        console.log('❌ EVENTS:  EMPTY (No data found)');
      }
    } catch (_e) {
      console.log('❌ EVENTS:  DB Error during check');
    }

    // In-process market crons (journal, CPR, snapshots, BTST Telegram) —
    // fallback when host crontab is missing or misconfigured.
    const { startMarketCronScheduler } = await import('@/services/scheduler/market-cron.scheduler');
    startMarketCronScheduler();
  }
}
