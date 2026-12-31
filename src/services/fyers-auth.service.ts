import { env } from '@/config/env';
import 'dotenv/config';
import crypto from 'crypto';

async function getPrisma() {
  const { prisma } = await import('@/lib/db');
  return prisma;
}

export class FyersAuthService {
  public static getCredentials() {
    const appId = env.FYERS_APP_ID;
    const secretId = env.FYERS_SECRET_ID;
    const redirectUrl = env.FYERS_REDIRECT_URL;
    if (!appId || !secretId || !redirectUrl) {
      throw new Error('Fyers credentials missing from environment variables');
    }
    return { appId, secretId, redirectUrl };
  }

  public static async getAccessToken(): Promise<string | null> {
    try {
      const prisma = await getPrisma();
      const tokenRecord = await prisma.brokerToken.findUnique({
        where: { broker: 'fyers' },
      });
      if (tokenRecord && tokenRecord.expiresAt > new Date()) {
        try {
          const { decrypt } = await import('@/lib/crypto');
          return decrypt(tokenRecord.accessToken);
        } catch (decryptErr) {
          console.error('[FyersAuthService] Failed to decrypt access token (possibly key rotated or missing):', decryptErr);
          return null;
        }
      }
    } catch (err) {
      console.error('[FyersAuthService] Error loading token from database:', err);
    }
    return null;
  }

  public static async getTokenDetails() {
    try {
      const prisma = await getPrisma();
      const tokenRecord = await prisma.brokerToken.findUnique({
        where: { broker: 'fyers' },
      });
      if (tokenRecord && tokenRecord.expiresAt > new Date()) {
        try {
          const { decrypt } = await import('@/lib/crypto');
          return {
            ...tokenRecord,
            accessToken: decrypt(tokenRecord.accessToken)
          };
        } catch (decryptErr) {
          console.error('[FyersAuthService] Failed to decrypt access token details (possibly key rotated or missing):', decryptErr);
          return null;
        }
      }
    } catch (err) {
      console.error('[FyersAuthService] Error loading token details from database:', err);
    }
    return null;
  }

  public static async saveToken(token: string, expiresAt: Date): Promise<void> {
    try {
      const { encrypt } = await import('@/lib/crypto');
      const encryptedToken = encrypt(token);
      const prisma = await getPrisma();
      await prisma.brokerToken.upsert({
        where: { broker: 'fyers' },
        update: {
          accessToken: encryptedToken,
          expiresAt: expiresAt,
          updatedAt: new Date()
        },
        create: {
          broker: 'fyers',
          accessToken: encryptedToken,
          expiresAt: expiresAt
        }
      });
      console.log('[FyersAuthService] Token saved successfully in DB.');
      // New login may include updated app scopes — drop stale Data API cooldown.
      const { MarketService } = await import('@/services/market.service');
      MarketService.clearFyersPermissionBlock();
    } catch (err) {
      console.error('[FyersAuthService] Error saving token to database:', err);
      throw err instanceof Error ? err : new Error('Failed to persist Fyers token');
    }
  }

  public static async clearToken(): Promise<void> {
    try {
      const prisma = await getPrisma();
      const existing = await prisma.brokerToken.findFirst({ where: { broker: 'fyers' } });
      if (existing) {
        await prisma.brokerToken.update({
          where: { id: existing.id },
          data: {
            expiresAt: new Date(0) // Expire immediately
          }
        });
        console.log('[FyersAuthService] Token cleared explicitly (e.g. due to 401 response).');
        const { MarketService } = await import('@/services/market.service');
        MarketService.clearFyersPermissionBlock();
      }
    } catch (err) {
      console.error('[FyersAuthService] Error clearing token from database:', err);
    }
  }

  public static async isLoggedIn(): Promise<boolean> {
    const token = await this.getAccessToken();
    return !!token;
  }

  public static getLoginUrl(customRedirectUrl?: string, state: string = 'fyers_auth'): string {
    const { appId, redirectUrl } = this.getCredentials();
    const finalRedirect = customRedirectUrl || redirectUrl;
    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: finalRedirect,
      response_type: 'code',
      state: state
    });
    return `https://api-t1.fyers.in/api/v3/generate-authcode?${params.toString()}`;
  }

  public static async generateToken(authCode: string, customRedirectUrl?: string): Promise<{ success: boolean; message: string }> {
    if (!authCode) {
      return { success: false, message: 'Missing auth code' };
    }

    const { appId, secretId, redirectUrl } = this.getCredentials();
    const finalRedirect = customRedirectUrl || redirectUrl;

    try {
      const hashInput = `${appId}:${secretId}`;
      const appIdHash = crypto.createHash('sha256').update(hashInput).digest('hex');

      const payload = {
        grant_type: 'authorization_code',
        appIdHash: appIdHash,
        code: authCode,
        redirect_uri: finalRedirect
      };

      // 1. Attempt DIRECT call first.
      // OAuth auth codes are single-use. Only retry via the proxy when the
      // direct attempt never reached Fyers (network/DNS/timeout). An HTTP
      // response — even a failure — means Fyers already saw the code.
      let directReachedFyers = false;
      try {
        console.log('[FyersAuthService] Attempting token generation DIRECTLY...');
        // Fyers counts every API (not just data) toward its per-minute limit: pace the login call too.
        // acquire (not require): login is never refused for budget reasons; it only waits for pacing/pauses.
        const { acquireFyersRateSlot, reportFyersRateLimitHit } = await import('@/lib/fyers-rate-limiter');
        const granted = await acquireFyersRateSlot({ priority: 'reserved' });
        if (!granted) {
          // Intentional: never lock the owner out of login. One uncounted call at 100% of FYERS_MAX_RPD (4,600)
          // still leaves room under Fyers' 5,000/day limit. Logged so it is visible.
          console.warn('[FyersAuthService] Daily Fyers budget exhausted; sending login anyway (one uncounted call).');
        }
        const res = await fetch('https://api-t1.fyers.in/api/v3/validate-authcode', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'X-Fyers-AppId': appId
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10000)
        });

        directReachedFyers = true;
        if (res.status === 429) reportFyersRateLimitHit('auth-validate');

        if (!res.ok) {
          const bodyText = await res.text();
          console.warn(`[FyersAuthService] Direct token exchange HTTP ${res.status}: ${bodyText}`);
          return { success: false, message: `Fyers rejected the auth code (HTTP ${res.status}). Please retry login.` };
        }

        const data = await res.json();
        if (data.s === 'ok') {
          const token = data.access_token || data.data?.access_token;
          if (token) {
            // NOTE: Fyers tokens reportedly expire daily around 6:00 AM IST (00:30 UTC).
            // This is based on community consensus, not explicitly documented API fields.
            // If we are currently past 00:30 UTC, expiry is tomorrow at 00:30 UTC.
            const expiresAt = new Date();
            expiresAt.setUTCHours(0, 30, 0, 0);
            if (new Date() >= expiresAt) {
              expiresAt.setUTCDate(expiresAt.getUTCDate() + 1);
            }
            try {
              await this.saveToken(token, expiresAt);
            } catch (saveErr) {
              console.error('[FyersAuthService] Token received but DB persist failed (direct):', saveErr);
              return { success: false, message: 'Token received but failed to save. Please retry login.' };
            }
            console.log('[FyersAuthService] Direct token exchange succeeded.');
            return { success: true, message: 'Login successful (Direct)' };
          }
          console.warn('[FyersAuthService] Direct token exchange succeeded but no token in response:', JSON.stringify(data));
          return { success: false, message: 'Fyers returned no access token. Please retry login.' };
        }

        console.warn('[FyersAuthService] Direct token exchange returned non-ok status:', JSON.stringify(data));
        return { success: false, message: data.message || 'Fyers rejected the auth code. Please retry login.' };
      } catch (directErr) {
        console.warn('[FyersAuthService] Direct token exchange failed with error:', directErr);
        if (directReachedFyers) {
          return { success: false, message: 'Fyers auth exchange failed. Please retry login.' };
        }
      }

      // 2. Fallback to Cloudflare Worker Proxy — only when the direct call never reached Fyers.
      const authProxyUrl = env.FYERS_AUTH_PROXY_URL;
      if (!authProxyUrl) {
        return { success: false, message: 'Direct Fyers token exchange failed and no trusted proxy is configured.' };
      }

      console.warn('[FyersAuthService] WARNING: Using external proxy for token exchange. Ensure this URL is a trusted, self-controlled endpoint.');
      console.log(`[FyersAuthService] Attempting token generation via PROXY (${authProxyUrl})...`);
      const proxyHeaders: HeadersInit = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Fyers-AppId': appId
      };
      
      const proxySecret = env.PROXY_SHARED_SECRET;
      if (proxySecret) {
        proxyHeaders['X-Proxy-Auth'] = proxySecret;
      }

      const res = await fetch(`${authProxyUrl.replace(/\/$/, '')}/api/v3/validate-authcode`, {
        method: 'POST',
        headers: proxyHeaders,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000)
      });

      if (res.ok) {
        const data = await res.json();
        if (data.s === 'ok') {
          const token = data.access_token || data.data?.access_token;
          if (token) {
            // NOTE: Fyers tokens reportedly expire daily around 6:00 AM IST (00:30 UTC).
            // This is based on community consensus, not explicitly documented API fields.
            // If we are currently past 00:30 UTC, expiry is tomorrow at 00:30 UTC.
            const expiresAt = new Date();
            expiresAt.setUTCHours(0, 30, 0, 0);
            if (new Date() >= expiresAt) {
              expiresAt.setUTCDate(expiresAt.getUTCDate() + 1);
            }
            try {
              await this.saveToken(token, expiresAt);
            } catch (saveErr) {
              console.error('[FyersAuthService] Token received but DB persist failed (proxy):', saveErr);
              return { success: false, message: 'Token received but failed to save. Please retry login.' };
            }
            console.log('[FyersAuthService] Proxy token exchange succeeded.');
            return { success: true, message: 'Login successful (Proxy)' };
          } else {
            console.warn('[FyersAuthService] Proxy token exchange succeeded but no token in response:', JSON.stringify(data));
          }
        } else {
          console.warn('[FyersAuthService] Proxy token exchange returned non-ok status:', JSON.stringify(data));
        }
        return { success: false, message: data.message || 'Proxy call returned non-ok status' };
      } else {
        const text = await res.text();
        console.warn(`[FyersAuthService] Proxy token exchange HTTP ${res.status}: ${text}`);
        return { success: false, message: `Proxy HTTP ${res.status}: ${text.substring(0, 100)}` };
      }
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : 'Exception during token generation' };
    }
  }
}
