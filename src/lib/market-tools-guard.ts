import { NextRequest, NextResponse } from 'next/server';
import { env } from '@/config/env';
import { cache, isRedisAvailable } from '@/lib/redis';
import { resolveClientIp } from '@/lib/client-ip';

const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_SEC = 60;
const RESPONSE_CACHE_TTL_SEC = 60;
const LRU_MAX_ENTRIES = 100;

interface LruEntry {
  payload: string;
  expiresAt: number;
}

const lruCache = new Map<string, LruEntry>();
let warnedTrustProxy = false;

export function _resetMarketToolsGuardForTesting(): void {
  lruCache.clear();
  warnedTrustProxy = false;
}

function getLru(key: string): string | null {
  const entry = lruCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    lruCache.delete(key);
    return null;
  }
  // Refresh LRU order
  lruCache.delete(key);
  lruCache.set(key, entry);
  return entry.payload;
}

function setLru(key: string, payload: string, ttlSec: number): void {
  if (lruCache.size >= LRU_MAX_ENTRIES) {
    const oldest = lruCache.keys().next().value;
    if (oldest) lruCache.delete(oldest);
  }
  lruCache.set(key, { payload, expiresAt: Date.now() + ttlSec * 1000 });
}

export async function checkMarketToolsRateLimit(
  request: NextRequest,
  options?: { limit?: number; windowSeconds?: number; isRedisUp?: boolean }
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const limit = options?.limit ?? RATE_LIMIT_MAX;
  const windowSeconds = options?.windowSeconds ?? RATE_LIMIT_WINDOW_SEC;
  const redisUp = options?.isRedisUp ?? isRedisAvailable();

  if (!redisUp) {
    console.warn('[MarketToolsRateLimit] Redis unavailable — failing open');
    return { allowed: true, retryAfterSeconds: windowSeconds };
  }

  const trustProxy = process.env.TRUST_PROXY === 'true' || env.TRUST_PROXY === 'true';
  const isProduction = process.env.NODE_ENV === 'production' || env.NODE_ENV === 'production';
  if (isProduction && !trustProxy && !warnedTrustProxy) {
    warnedTrustProxy = true;
    console.warn('[MarketToolsRateLimit] rate limit keyed on 127.0.0.1 — all clients share one bucket');
  }
  const ip = resolveClientIp(request.headers, trustProxy) || '127.0.0.1';
  const key = `rate_limit:market_tools:${ip}`;

  try {
    const count = await cache.incr(key, windowSeconds, false);
    return { allowed: count <= limit, retryAfterSeconds: windowSeconds };
  } catch (err) {
    console.warn('[MarketToolsRateLimit] Redis error — failing open:', err);
    return { allowed: true, retryAfterSeconds: windowSeconds };
  }
}

export async function runWithMarketToolsGuard<T>(
  request: NextRequest,
  routeName: string,
  computeFn: () => Promise<T>,
  options?: { skipCache?: boolean; cacheParams?: Record<string, string | number | boolean> }
): Promise<NextResponse> {
  const rl = await checkMarketToolsRateLimit(request);
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, error: 'Too many requests. Please retry later.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
    );
  }

  const paramsObj = options?.cacheParams ?? {};
  const sortedParams = Object.keys(paramsObj)
    .sort()
    .map((k) => `${k}=${String(paramsObj[k])}`)
    .join('&');
  const cacheKey = `market_tools:resp:${routeName}:${sortedParams}`;

  if (!options?.skipCache) {
    try {
      if (isRedisAvailable()) {
        const cached = await cache.get(cacheKey);
        if (cached) {
          return NextResponse.json(JSON.parse(cached));
        }
      }
    } catch {
      // Fall through to LRU / compute
    }

    const lruHit = getLru(cacheKey);
    if (lruHit) {
      return NextResponse.json(JSON.parse(lruHit));
    }
  }

  const payload = await computeFn();
  const serialized = JSON.stringify(payload);

  if (!options?.skipCache) {
    setLru(cacheKey, serialized, RESPONSE_CACHE_TTL_SEC);
    try {
      if (isRedisAvailable()) {
        await cache.set(cacheKey, serialized, RESPONSE_CACHE_TTL_SEC);
      }
    } catch {
      // Non-fatal
    }
  }

  return NextResponse.json(payload);
}
