import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { MomentumLeadersService } from '@/services/market-tools/momentum-leaders.service';
import { isAuthorizedForRefresh } from '@/lib/market-tools-refresh-auth';
import { runWithMarketToolsGuard } from '@/lib/market-tools-guard';

export const dynamic = 'force-dynamic';

const momentumLeadersQuerySchema = z.object({
  refresh: z
    .enum(['true', 'false'])
    .optional()
    .default('false')
    .transform((val) => val === 'true'),
  universe: z
    .enum(['NSE_FNO', 'ALL_NSE'])
    .optional()
    .default('NSE_FNO'),
  tier: z
    .preprocess(
      (val) => {
        if (typeof val === 'string') {
          const upper = val.toUpperCase();
          if (upper === 'A ' || upper === 'A+') return 'A+';
          return upper.trim();
        }
        return val;
      },
      z.enum(['ALL', 'A+', 'A', 'B', 'C'])
    )
    .optional()
    .default('ALL'),
  windows: z
    .enum(['ALL', '4', '3', '2', '1'])
    .optional()
    .default('ALL'),
  sector: z
    .string()
    .trim()
    .max(100)
    .optional()
    .default('ALL'),
  limit: z
    .string()
    .optional()
    .default('200')
    .transform((val) => {
      const n = parseInt(val, 10);
      if (Number.isNaN(n) || n <= 0) return 200;
      return Math.min(n, 500);
    }),
});

export async function GET(request: NextRequest) {
  try {
    const getParam = (key: string) => {
      const v = request.nextUrl.searchParams.get(key);
      if (v === null) return undefined;
      // In URL query strings, unencoded '+' decodes to a space ('A+' -> 'A ').
      // Preserve trailing space for tier so the Zod preprocessor can identify 'A+'.
      if (key === 'tier') {
        return v.trim() === '' ? undefined : v;
      }
      return v.trim() === '' ? undefined : v.trim();
    };

    const parsed = momentumLeadersQuerySchema.safeParse({
      refresh: getParam('refresh'),
      universe: getParam('universe'),
      tier: getParam('tier'),
      windows: getParam('windows'),
      sector: getParam('sector'),
      limit: getParam('limit'),
    });

    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          error: 'Invalid query parameters',
          details: parsed.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        },
        { status: 400 }
      );
    }

    const {
      refresh: forceRefresh,
      universe,
      tier: tierFilter,
      windows: windowLeaderFilter,
      sector: sectorFilter,
      limit,
    } = parsed.data;

    // Gate heavy refresh behind auth — prevents unauthenticated DDoS of the DB scan
    if (forceRefresh && !(await isAuthorizedForRefresh(request))) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    return await runWithMarketToolsGuard(
      request,
      'momentum-leaders',
      async () => {
        const report = await MomentumLeadersService.getMomentumLeadersReport(forceRefresh, universe);

        let filteredStocks = report.allStocks;

        if (tierFilter !== 'ALL') {
          filteredStocks = filteredStocks.filter((s) => s.tier === tierFilter);
        }

        if (windowLeaderFilter !== 'ALL') {
          const minWindows = parseInt(windowLeaderFilter, 10);
          filteredStocks = filteredStocks.filter((s) => s.leaderWindowCount >= minWindows);
        }

        if (sectorFilter !== 'ALL') {
          filteredStocks = filteredStocks.filter((s) => s.sector === sectorFilter);
        }

        return {
          success: true,
          data: {
            ...report,
            allStocks: filteredStocks.slice(0, limit),
          },
        };
      },
      { skipCache: forceRefresh, cacheParams: { universe, tier: tierFilter, windows: windowLeaderFilter, sector: sectorFilter, limit } }
    );
  } catch (err) {
    console.error('[API:MarketTools:MomentumLeaders] Error:', err);
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : 'Internal Server Error',
      },
      { status: 500 }
    );
  }
}