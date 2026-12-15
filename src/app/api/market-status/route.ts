import { NextResponse } from 'next/server';
import { getCashSessionState, getSessionState, isMarketOpen } from '@/lib/market-hours';
import { getActiveMarketProfile } from '@/config/market-profile';

export const dynamic = 'force-dynamic';

function fmtClock(c: { hour: number; minute: number }): string {
  return `${String(c.hour).padStart(2, '0')}:${String(c.minute).padStart(2, '0')}`;
}

export async function GET() {
  const cashSessionState = getCashSessionState();
  const profile = getActiveMarketProfile();
  return NextResponse.json({
    cashSessionState,
    isMarketOpen: isMarketOpen(),
    marketProfile: profile.id,
    sessionState: getSessionState(),
    btstDiscoveryWindow: {
      start: fmtClock(profile.discoveryStart),
      end: fmtClock(profile.discoveryEndExclusive),
    },
  });
}
