import { env } from '@/config/env';
import { MarketSessionResolver, getActiveMarketProfile } from '@/config/market-profile';
import { FyersAuthService } from './fyers-auth.service';
import { CacheService } from './cache.service';
import { getSessionState } from '@/lib/market-hours';
import { toFyersEquitySymbol } from './fyers-quotes-batch';
import { requireFyersRateSlot, reportFyersRateLimitHit } from '@/lib/fyers-rate-limiter';

export interface OptionChainResult {
  optionsChain: Array<{
    symbol: string;
    strikePrice: number;
    optionType: 'CE' | 'PE';
    ltp: number;
    open_interest?: number;
    volume?: number;
    bid?: number;
    ask?: number;
  }>;
  expiryData: Array<{
    expiryDate: string;
  }>;
  method: 'direct' | 'proxy';
  /** Epoch ms when this chain was fetched from Fyers (kept through the cache; absent on pre-2026-12-28 cache entries). */
  fetchedAt?: number;
  resolvedExpiry?: string;
  didRollover?: boolean;
}

type FyersOptionChainOption = {
  symbol: string;
  strikePrice?: number;
  strike_price?: number;
  optionType?: 'CE' | 'PE';
  option_type?: 'CE' | 'PE';
  ltp: number;
  open_interest?: number;
  oi?: number;
  volume?: number;
  vol_traded_today?: number;
  bid?: number;
  ask?: number;
};

type FyersExpiryEntry = string | {
  date?: string;
  expiryDate?: string;
  expiry?: string | number;
};

type ValidOptionChainResponse = {
  s?: string;
  status?: string;
  code?: number;
  message?: string;
  data: {
    optionsChain: FyersOptionChainOption[];
    expiryData?: FyersExpiryEntry[];
  };
};

export class OptionChainService {
  public static getCacheTtlSeconds(symbol: string, date: Date = new Date()): number {
    const ctx = MarketSessionResolver.resolve(symbol, {
      isFnO: true,
      profileId: getActiveMarketProfile().id,
    });
    const state = getSessionState(date, ctx);
    return state === 'CLOSED' ? 600 : 60;
  }

  public static getStrikeIncrement(symbol: string, price: number): number {
    const cleanSym = symbol.toUpperCase().trim();
    if (cleanSym.includes('BANKNIFTY')) return 100;
    if (cleanSym.includes('SENSEX')) return 100;
    if (cleanSym.includes('FINNIFTY')) return 50;
    if (cleanSym.includes('NIFTY')) return 50;

    if (price < 100) return 1;
    if (price < 250) return 2.5;
    if (price < 500) return 5;
    if (price < 1000) return 10;
    if (price < 5000) return 20;
    if (price < 10000) return 50;
    return 100;
  }


  public static async getOptionChain(symbol: string, allowRollover: boolean = true, targetExpiryStr?: string): Promise<OptionChainResult | { error: string }> {
    const cleanSym = symbol.toUpperCase().trim().replace('-EQ', '');
    const cacheKey = targetExpiryStr 
      ? `option_chain_${cleanSym}_${targetExpiryStr}`
      : (allowRollover ? `option_chain_${cleanSym}_rollover` : `option_chain_${cleanSym}_current`);

    try {
      const cached = await CacheService.get<OptionChainResult>(cacheKey);
      if (cached) {
        return cached;
      }
    } catch (err) {
      console.warn('[OptionChain] Cache retrieval failed, proceeding:', err);
    }

    const token = await FyersAuthService.getAccessToken();
    if (!token) {
      console.warn(`[OptionChain] Access token expired or missing for ${cleanSym}`);
      return { error: 'TOKEN_EXPIRED' };
    }

    let appId: string;
    try {
      const creds = FyersAuthService.getCredentials();
      appId = creds.appId;
    } catch (e) {
      console.error('[OptionChain] Failed to load Fyers credentials:', e);
      return { error: 'CREDENTIALS_MISSING' };
    }

    const exchange = cleanSym.includes('SENSEX') ? 'BSE' : 'NSE';
    const fyersInstrument = toFyersEquitySymbol(cleanSym, exchange);
    
    const directUrl = `https://api-t1.fyers.in/data/options-chain-v3?symbol=${encodeURIComponent(fyersInstrument)}&strikecount=30`;

    try {
      // 1. Attempt DIRECT call first
      try {
        console.log(`[OptionChain] Attempting direct fetch for ${cleanSym}...`);
        const res = await OptionChainService.fetchWithRetry(directUrl, {
          headers: {
            'Authorization': `${appId}:${token}`,
            'Accept': 'application/json'
          }
        });

        if (res.status === 401) {
          console.warn(`[OptionChain] 401 Unauthorized for ${cleanSym} on direct fetch. Clearing token.`);
          await FyersAuthService.clearToken();
        }

        if (res.ok) {
          let data = await res.json();

          const isOk = OptionChainService.isValidOptionChainResponse(data);

          if (isOk) {
            const rollRes = await OptionChainService.resolveRolledOverChain(data, {
              allowRollover,
              targetExpiryStr,
              cleanSym,
              requestUrl: directUrl,
              fetchFn: (url) => OptionChainService.fetchWithRetry(url, {
                headers: {
                  'Authorization': `${appId}:${token}`,
                  'Accept': 'application/json'
                }
              })
            });
            data = rollRes.data;

            const resolvedExpiryStr = OptionChainService.getExpiryValue(data.data.expiryData?.[0]);
            const result: OptionChainResult = {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              optionsChain: data.data.optionsChain.map((o: any) => ({
                symbol: o.symbol,
                strikePrice: o.strikePrice !== undefined ? o.strikePrice : (o.strike_price !== undefined ? o.strike_price : 0),
                optionType: o.optionType !== undefined ? o.optionType : (o.option_type !== undefined ? o.option_type : 'CE'),
                ltp: o.ltp,
                open_interest: o.open_interest || o.oi || 0,
                volume: o.volume || o.vol_traded_today || 0,
                bid: o.bid || 0,
                ask: o.ask || 0,
              })),
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              expiryData: (data.data.expiryData || []).map((e: any) => ({
                expiryDate: OptionChainService.getExpiryValue(e) || '',
              })),
              method: 'direct',
              fetchedAt: Date.now(),
              ...(resolvedExpiryStr ? { resolvedExpiry: resolvedExpiryStr } : {}),
              didRollover: rollRes.didRollover,
            };
            console.log(`[OptionChain] Direct fetch succeeded for ${cleanSym}.`);
            const ttl = OptionChainService.getCacheTtlSeconds(cleanSym);

            const targetCacheKey = targetExpiryStr
              ? `option_chain_${cleanSym}_${targetExpiryStr}`
              : (allowRollover
                  ? (rollRes.wasRolloverNeeded && !rollRes.didRollover
                      ? `option_chain_${cleanSym}_current` // Do NOT poison _rollover on rollover failure!
                      : `option_chain_${cleanSym}_rollover`)
                  : `option_chain_${cleanSym}_current`);

            await CacheService.set(targetCacheKey, result, ttl);
            if (allowRollover && !rollRes.wasRolloverNeeded) {
              await CacheService.set(`option_chain_${cleanSym}_current`, result, ttl);
            }
            return result;
          }
        }
        console.warn(`[OptionChain] Direct call failed with status: ${res.status}`);
        if (res.status === 429) {
          // The proxy forwards to the same Fyers API: trying it now would be another request inside the 60 s
          // pause the 429 just started (and risk another per-minute breach). Fail this lookup instead.
          return { error: 'FYERS_RATE_LIMITED' };
        }
      } catch (directErr) {
        console.warn(`[OptionChain] Direct call failed for ${cleanSym}:`, directErr);
      }

      // 2. FALLBACK to Cloudflare proxy worker
      const proxyUrl = env.FYERS_AUTH_PROXY_URL;
      if (!proxyUrl) {
        console.warn(`[OptionChain] Direct call failed and FYERS_AUTH_PROXY_URL is not set. Aborting proxy fallback.`);
        return { error: 'PROXY_NOT_CONFIGURED' };
      }
      console.log(`[OptionChain] Attempting proxy fetch for ${cleanSym} via ${proxyUrl}...`);
      const proxySymbol = encodeURIComponent(fyersInstrument);
      // H-12 fix: add 6000ms AbortSignal timeout to proxy fetch to prevent indefinite hangs
      await requireFyersRateSlot();
      const res = await fetch(`${proxyUrl.replace(/\/$/, '')}/data/options-chain-v3?symbol=${proxySymbol}&strikecount=30`, {
        headers: {
          'Authorization': `${appId}:${token}`,
          'X-Fyers-AppId': appId,
          'x-target-host': 'api-t1.fyers.in'
        },
        signal: AbortSignal.timeout(6000),
      });

      if (res.status === 429) {
        reportFyersRateLimitHit('option-chain-proxy');
        return { error: 'FYERS_RATE_LIMITED' };
      }
      if (res.status === 401) {
        console.warn(`[OptionChain] 401 Unauthorized for ${cleanSym} on proxy fetch. Clearing token.`);
        await FyersAuthService.clearToken();
      }

      if (res.ok) {
        let data = await res.json();

        const isOk = OptionChainService.isValidOptionChainResponse(data);
        if (isOk) {
          const proxyBaseUrl = `${proxyUrl.replace(/\/$/, '')}/data/options-chain-v3?symbol=${proxySymbol}&strikecount=30`;
          const rollRes = await OptionChainService.resolveRolledOverChain(data, {
            allowRollover,
            targetExpiryStr,
            cleanSym,
            requestUrl: proxyBaseUrl,
            fetchFn: async (url) => {
              await requireFyersRateSlot();
              return fetch(url, {
                headers: {
                  'Authorization': `${appId}:${token}`,
                  'X-Fyers-AppId': appId,
                  'x-target-host': 'api-t1.fyers.in'
                },
                signal: AbortSignal.timeout(6000)
              });
            }
          });
          data = rollRes.data;

          const resolvedExpiryStr = OptionChainService.getExpiryValue(data.data.expiryData?.[0]);
          const result: OptionChainResult = {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            optionsChain: data.data.optionsChain.map((o: any) => ({
              symbol: o.symbol,
              strikePrice: o.strikePrice !== undefined ? o.strikePrice : (o.strike_price !== undefined ? o.strike_price : 0),
              optionType: o.optionType !== undefined ? o.optionType : (o.option_type !== undefined ? o.option_type : 'CE'),
              ltp: o.ltp,
              open_interest: o.open_interest || o.oi || 0,
              volume: o.volume || o.vol_traded_today || 0,
              bid: o.bid || 0,
              ask: o.ask || 0,
            })),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            expiryData: (data.data.expiryData || []).map((e: any) => ({
              expiryDate: OptionChainService.getExpiryValue(e) || '',
            })),
            method: 'proxy',
            fetchedAt: Date.now(),
            ...(resolvedExpiryStr ? { resolvedExpiry: resolvedExpiryStr } : {}),
            didRollover: rollRes.didRollover,
          };
          console.log(`[OptionChain] Proxy fetch succeeded for ${cleanSym}.`);
          const ttl = OptionChainService.getCacheTtlSeconds(cleanSym);

          const targetCacheKey = targetExpiryStr
            ? `option_chain_${cleanSym}_${targetExpiryStr}`
            : (allowRollover
                ? (rollRes.wasRolloverNeeded && !rollRes.didRollover
                    ? `option_chain_${cleanSym}_current` // Do NOT poison _rollover on rollover failure!
                    : `option_chain_${cleanSym}_rollover`)
                : `option_chain_${cleanSym}_current`);

          await CacheService.set(targetCacheKey, result, ttl);
          if (allowRollover && !rollRes.wasRolloverNeeded) {
            await CacheService.set(`option_chain_${cleanSym}_current`, result, ttl);
          }
          return result;
        }
      }

      // Both direct and proxy returned empty or non-ok — market closed / no data
      console.warn(`[OptionChain] Both direct and proxy returned no option chain data for ${cleanSym}. Returning EMPTY_CHAIN.`);
      return { error: 'EMPTY_CHAIN' };

    } catch (err) {
      console.error(`[OptionChainService] Unexpected error for ${cleanSym}:`, err);
      return { error: 'FETCH_EXCEPTION' };
    }
  }

  public static async fetchOptionQuote(optionSymbol: string): Promise<number> {
    // H-10 fix: support both NSE and BSE exchanges and weekly index option formats
    const match = optionSymbol.match(/(?:NSE|BSE):([A-Za-z0-9_\-&]+?)(?=\d{2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|\d{2}))/i);
    if (!match) {
      throw new Error(`Invalid option symbol format: ${optionSymbol}`);
    }
    const cleanSym = match[1];
    const chainRes = await this.getOptionChain(cleanSym);
    if ('error' in chainRes) {
      throw new Error(`Failed to fetch option quote: ${chainRes.error}`);
    }
    const option = chainRes.optionsChain.find(o => o.symbol === optionSymbol);
    if (!option) {
      throw new Error(`Option symbol not found in option chain: ${optionSymbol}`);
    }
    return option.ltp;
  }

  private static isFyersRequest(url: string, options?: RequestInit): boolean {
    if (url.includes('api-t1.fyers.in')) return true;
    const h = options?.headers;
    if (!h) return false;
    if (h instanceof Headers) {
      return (h.get('x-target-host') ?? '').includes('api-t1.fyers.in');
    }
    if (Array.isArray(h)) {
      return h.some(([k, v]) => k.toLowerCase() === 'x-target-host' && v.includes('api-t1.fyers.in'));
    }
    return Object.entries(h).some(([k, v]) => k.toLowerCase() === 'x-target-host' && String(v).includes('api-t1.fyers.in'));
  }

  private static async fetchWithRetry(url: string, options?: RequestInit, retries = 2, delay = 150): Promise<Response> {
    for (let i = 0; i < retries; i++) {
      try {
        const combinedOptions: RequestInit = {
          ...options,
          signal: AbortSignal.timeout(4000),
        };
        if (OptionChainService.isFyersRequest(url, options)) {
          await requireFyersRateSlot();
        }
        const res = await fetch(url, combinedOptions);
        if (res.status === 429 && OptionChainService.isFyersRequest(url, options)) {
          // Never retry a Fyers 429: every retry risks another per-minute breach (Fyers blocks the day after 3).
          reportFyersRateLimitHit('option-chain');
          console.warn(`[OptionChain] Fyers 429 for ${url} — not retrying (all Fyers calls paused 60s).`);
          return res;
        }
        if (res.status === 429) {
          console.warn(`[OptionChain] Hit 429 Rate Limit for ${url}. Retrying in ${delay}ms... (Attempt ${i + 1}/${retries})`);
          await new Promise(resolve => setTimeout(resolve, delay));
          delay *= 2;
          continue;
        }
        return res;
      } catch (err) {
        if (i === retries - 1) throw err;
        console.warn(`[OptionChain] Fetch error for ${url}. Retrying in ${delay}ms... (Attempt ${i + 1}/${retries})`, err);
        await new Promise(resolve => setTimeout(resolve, delay));
        delay *= 2;
      }
    }
    if (OptionChainService.isFyersRequest(url, options)) {
      await requireFyersRateSlot();
    }
    return await fetch(url, { ...options, signal: AbortSignal.timeout(4000) });
  }


  private static isValidOptionChainResponse(data: unknown): data is ValidOptionChainResponse {
    if (!data || typeof data !== 'object') return false;
    const response = data as { s?: unknown; status?: unknown; code?: unknown; data?: { optionsChain?: unknown } };
    const statusOk = response.s === 'ok' || response.status === 'ok' || response.code === 200;
    const hasOptions = Array.isArray(response.data?.optionsChain) && response.data.optionsChain.length > 0;
    return Boolean(statusOk && hasOptions);
  }

  private static async resolveRolledOverChain(
    data: ValidOptionChainResponse,
    params: {
      allowRollover: boolean;
      targetExpiryStr?: string | undefined;
      cleanSym: string;
      requestUrl: string;
      fetchFn: (url: string) => Promise<Response>;
    }
  ): Promise<{ data: ValidOptionChainResponse; didRollover: boolean; wasRolloverNeeded: boolean }> {
    const expiryData = data.data.expiryData;
    if (!expiryData || expiryData.length === 0) {
      return { data, didRollover: false, wasRolloverNeeded: false };
    }

    if (params.targetExpiryStr) {
      const parsedTarget = OptionChainService.parseExpiryDate(params.targetExpiryStr);
      
      const targetMatch = expiryData.find(e => {
        const val = OptionChainService.getExpiryValue(e);
        if (!val) return false;
        const parsedVal = OptionChainService.parseExpiryDate(val);
        if (!parsedTarget || !parsedVal) return false;

        // "JUL 2026" (monthly) -> match year and month
        const hasDayComponent = /^\d{1,2}\s/.test(params.targetExpiryStr!);
        
        if (hasDayComponent) {
          return parsedVal.getTime() === parsedTarget.getTime();
        } else {
          return parsedVal.getFullYear() === parsedTarget.getFullYear() && 
                 parsedVal.getMonth() === parsedTarget.getMonth();
        }
      });

      if (targetMatch) {
        const targetTimestamp = typeof targetMatch === 'string' ? null : (targetMatch as { expiry?: string }).expiry;
        if (targetTimestamp) {
          console.log(`[OptionChain] Fetching explicit target expiry: ${params.targetExpiryStr} -> ${targetTimestamp} for ${params.cleanSym}`);
          const resTarget = await params.fetchFn(`${params.requestUrl}&timestamp=${targetTimestamp}`);
          if (resTarget.ok) {
            const dataTarget = await resTarget.json();
            if (OptionChainService.isValidOptionChainResponse(dataTarget)) {
              return { data: dataTarget, didRollover: false, wasRolloverNeeded: false };
            }
          }
        }
      }
    }

    if (!params.allowRollover || expiryData.length <= 1) {
      return { data, didRollover: false, wasRolloverNeeded: false };
    }

    const currentExpiryStr = OptionChainService.getExpiryValue(expiryData[0]);
    if (!currentExpiryStr) {
      return { data, didRollover: false, wasRolloverNeeded: false };
    }

    const { isExpiredOrToday, parsedExpiryDate, todayISTMidnight } =
      await OptionChainService.isExpiryExpiredOrToday(currentExpiryStr);

    console.log(`[OptionChain] Rollover check for ${params.cleanSym} - currentExpiryStr: ${currentExpiryStr}, parsed: ${parsedExpiryDate}, today: ${todayISTMidnight}, isExpiredOrToday: ${isExpiredOrToday}`);

    if (!isExpiredOrToday) {
      return { data, didRollover: false, wasRolloverNeeded: false };
    }

    const nextExpiryObj = expiryData[1];
    const nextExpiryTimestamp = typeof nextExpiryObj === 'string' ? null : nextExpiryObj?.expiry;
    const nextExpiryStr = OptionChainService.getExpiryValue(nextExpiryObj);

    if (!nextExpiryTimestamp) {
      console.warn(`[OptionChain] Could not find next expiry string in expiryData:`, expiryData);
      return { data, didRollover: false, wasRolloverNeeded: true };
    }

    console.log(`[OptionChain] Current expiry ${currentExpiryStr} is expired/today. Fetching NEXT expiry timestamp: ${nextExpiryTimestamp} (${nextExpiryStr}) for ${params.cleanSym}`);
    const resNext = await params.fetchFn(`${params.requestUrl}&timestamp=${nextExpiryTimestamp}`);

    if (!resNext.ok) {
      console.warn(`[OptionChain] Rollover HTTP failed with status ${resNext.status}`);
      return { data, didRollover: false, wasRolloverNeeded: true };
    }

    const dataNext = await resNext.json();
    console.log(`[OptionChain] Next expiry response status: ${dataNext.s}, message: ${dataNext.message}`);
    if (OptionChainService.isValidOptionChainResponse(dataNext)) {
      console.log(`[OptionChain] Successfully rolled over ${params.cleanSym} to ${nextExpiryStr}`);
      return { data: dataNext, didRollover: true, wasRolloverNeeded: true };
    }

    console.warn(`[OptionChain] Rollover failed. Fyers error: ${JSON.stringify(dataNext)}`);
    return { data, didRollover: false, wasRolloverNeeded: true };
  }

  private static getExpiryValue(expiry: FyersExpiryEntry | undefined): string | null {
    if (!expiry) return null;
    const value = typeof expiry === 'string' ? expiry : (expiry.date || expiry.expiryDate || expiry.expiry);
    return value === undefined || value === null ? null : String(value);
  }

  private static parseExpiryDate(expiryStr: string): Date | null {
    if (expiryStr.match(/^\d{4}-\d{2}-\d{2}$/)) {
      const [ey, em, ed] = expiryStr.split('-').map(Number);
      return new Date(Date.UTC(ey, em - 1, ed));
    } else if (expiryStr.match(/^\d{2}-\d{2}-\d{4}$/)) {
      const [ed, em, ey] = expiryStr.split('-').map(Number);
      return new Date(Date.UTC(ey, em - 1, ed));
    } else {
      const d = new Date(expiryStr);
      if (!isNaN(d.getTime())) {
        return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
      }
    }
    return null;
  }

  private static async isExpiryExpiredOrToday(expiryStr: string): Promise<{
    isExpiredOrToday: boolean;
    parsedExpiryDate: Date | null;
    todayISTMidnight: Date;
  }> {
    const parsedExpiryDate: Date | null = OptionChainService.parseExpiryDate(expiryStr);
    const { getISTTime } = await import('@/lib/market-hours');
    const { dateString } = getISTTime();
    const [ty, tm, td] = dateString.split('-').map(Number);
    const todayISTMidnight = new Date(Date.UTC(ty, tm - 1, td));

    if (parsedExpiryDate) {
      const diffTime = parsedExpiryDate.getTime() - todayISTMidnight.getTime();
      const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));
      return { isExpiredOrToday: diffDays <= 0, parsedExpiryDate, todayISTMidnight };
    }

    const optionsGB: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' };
    const todayStr1 = new Date().toLocaleDateString('en-GB', optionsGB).replace(/ /g, '-');
    return {
      isExpiredOrToday: expiryStr.toLowerCase() === todayStr1.toLowerCase(),
      parsedExpiryDate,
      todayISTMidnight
    };
  }
}
