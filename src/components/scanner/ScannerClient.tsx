// P1-1: Collapsible advanced filters + filter presets
// P1-2: Zero-signal / empty state card for scanner table
// P1-3: Auto-refresh status badge with live activity pulse
// P1-5: Keyboard navigation & ARIA labels on filter controls
// P1-6: Mobile-responsive card view (< 768px)
// P1-7: Print / PDF export toolbar button with print layout
'use client';

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useRouter } from 'next/navigation';

import { 
  Radar, 
  RefreshCw, 
  Search, 
  Star, 
  ChevronLeft, 
  ChevronRight, 
  ArrowUpDown, 
  TrendingUp, 
  AlertTriangle,
  Layers,
  Activity,
  Pin,
  Bell,
  X,
  Clock,
  LayoutGrid,
  Info,
  SearchX,
  Printer,
  SlidersHorizontal
} from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { useToast } from '@/components/ui/Toast';

import { fmt, formatIST, lastRefreshLabel } from '@/utils/format';
import { IndexSignalRow } from './IndexSignalRow';
import { ScannerKpiStrip } from './ScannerKpiStrip';
import { ScannerQuickPresets } from './ScannerQuickPresets';
import { StockDetailDrawer } from '@/components/enterprise/StockDetailDrawer';
import { BTST_CLOCK, BTST_HHMM, BTST_WINDOW_MINUTES, isBtstDiscoveryOpen, isMarketOpen } from '@/lib/market-hours';
import { filterIndexRowsForDisplay } from '@/lib/index-display';
import { ADVANCED_SCORE, SIMPLE_SCORE } from '@/config/trading-constants';
import { VpaStatusChip, type VpaBreakdownView } from '@/components/vpa/VpaBreakdownPanel';
import {
  btstRowHighlightClass,
  cprRatingLabel,
  inferScannerBadgeDirection,
  isUnscoredSignal,
} from '@/lib/scanner-rating';
import {
  evaluateCprSetupPriceStalenessBasic,
  evaluateSetupTradeability,
  CPR_ENTRY_EXTENSION_PCT,
} from '@/lib/cpr-setup-staleness';
import { inferCprJournalDirection } from '@/lib/cpr-direction';
import { canonicalizeSector } from '@/services/market-tools/nse-sector-map';

import { registerCacheClearHandler } from '@/lib/navigation-cache';
import { fetchDeduped, clearDedupedFetchCache } from '@/lib/deduped-fetch';
import type { OvernightScanMetrics } from '@/services/overnight/overnight-scan-metrics';

type ScannerMode = 'CPR' | 'BTST' | 'STBT' | 'OVERNIGHT' | 'INDEX';

// Cache to prevent loading spinner when navigating back from other menus
let _cachedResults: ScannedStock[] | null = null;
let _cachedTotal: number = 0;
let _cachedScannedAt: string = '';
let _cachedInsights: { strongBuy: number; breakoutReady: number; avoid: number } | null = null;

registerCacheClearHandler(() => {
  _cachedResults = null;
  _cachedTotal = 0;
  _cachedScannedAt = '';
  _cachedInsights = null;
});
const REFRESH_INTERVAL_MS: Record<string, number> = {
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
};

function refreshIntervalSeconds(interval: string): number {
  const ms = REFRESH_INTERVAL_MS[interval];
  return ms ? ms / 1000 : 0;
}

function isOvernightMode(mode: ScannerMode): boolean {
  return mode === 'BTST' || mode === 'STBT' || mode === 'OVERNIGHT';
}

function scoreScaleMax(mode: ScannerMode): number {
  return isOvernightMode(mode) ? ADVANCED_SCORE.MAX : SIMPLE_SCORE.MAX;
}

function scoreThresholds(mode: ScannerMode) {
  return isOvernightMode(mode)
    ? { strong: ADVANCED_SCORE.STRONG, ready: ADVANCED_SCORE.READY, watch: ADVANCED_SCORE.WATCH }
    : { strong: SIMPLE_SCORE.STRONG, ready: SIMPLE_SCORE.READY, watch: SIMPLE_SCORE.WATCH };
}

function getISTTimeParts(date: Date): { hour: number; minute: number; totalMinutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  }).formatToParts(date);
  const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
  return { hour, minute, totalMinutes: hour * 60 + minute };
}

function _getStockDirection(stock: {
  direction?: 'LONG' | 'SHORT' | undefined;
  target?: number | null | undefined;
  entry?: number | null | undefined;
  sl?: number | null | undefined;
  signals?: string[] | undefined;
  signalSummary?: string | null | undefined;
}): 'LONG' | 'SHORT' {
  if (stock.direction) return stock.direction;
  
  if (stock.target && stock.entry && stock.target !== stock.entry) {
    return stock.target > stock.entry ? 'LONG' : 'SHORT';
  }

  if (stock.sl && stock.entry && stock.sl !== stock.entry) {
    return stock.sl < stock.entry ? 'LONG' : 'SHORT';
  }

  const sigs = stock.signals || (stock.signalSummary ? stock.signalSummary.split(',') : []);
  const hasDirectDown = sigs.some(s => s === 'HP_DIRECT_DOWN' || s === 'KGS_DIRECT_DOWN' || s === 'HP_REVERSAL_DOWN' || s === 'KGS_REVERSAL_DOWN' || s.includes('BEARISH_BREAKOUT'));
  const hasDirectUp = sigs.some(s => s === 'HP_DIRECT_UP' || s === 'KGS_DIRECT_UP' || s === 'HP_REVERSAL_UP' || s === 'KGS_REVERSAL_UP' || s.includes('BULLISH_BREAKOUT'));

  if (hasDirectDown && !hasDirectUp) return 'SHORT';
  if (hasDirectUp && !hasDirectDown) return 'LONG';

  return 'LONG';
}

function useBtstState(mode: ScannerMode = 'BTST') {
  const [now, setNow] = useState(new Date());

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const { hour: hours, minute: minutes } = getISTTimeParts(now);
  const time = hours * 100 + minutes;

  let state = 'MARKET_CLOSED';
  let message = `${mode} discovery activates at ${BTST_CLOCK.discoveryStart} IST`;
  let emptyMessage = `${mode} discovery has not started.`;
  let nextRefresh = '';

  const istDateStr = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long'
  }).format(now);
  const isWeekend = istDateStr === 'Saturday' || istDateStr === 'Sunday';

  if (isWeekend) {
    state = 'MARKET_CLOSED';
    message = 'Market is closed';
    emptyMessage = `No qualified ${mode} setups today.`;
    nextRefresh = 'Locked';
  } else if (time < BTST_HHMM.preOpen) {
    state = 'MARKET_CLOSED';
    message = `Pre-session starts at ${BTST_CLOCK.preOpen} IST`;
    emptyMessage = `Market opens at ${BTST_CLOCK.marketOpen} IST.`;
    nextRefresh = 'Locked';
  } else if (time >= BTST_HHMM.preOpen && time < BTST_HHMM.marketOpen) {
    state = 'PRESESSION';
    message = `Pre-session ${BTST_CLOCK.preOpen}–${BTST_CLOCK.marketOpen} IST · live at ${BTST_CLOCK.marketOpen}`;
    emptyMessage = `${mode} discovery has not started.`;
    const diffMinutes = BTST_WINDOW_MINUTES.MARKET_OPEN - (hours * 60 + minutes);
    nextRefresh = `${Math.floor(diffMinutes / 60)}h ${diffMinutes % 60}m`;
  } else if (time >= BTST_HHMM.marketOpen && time < BTST_HHMM.discoveryStart) {
    state = 'INTRADAY';
    message = `Live session ${BTST_CLOCK.marketOpen}–${BTST_CLOCK.marketClose} IST · ${mode} discovery at ${BTST_CLOCK.discoveryStart}`;
    emptyMessage = `${mode} discovery has not started.`;
    const diffMinutes = BTST_WINDOW_MINUTES.DISCOVERY_START - (hours * 60 + minutes);
    nextRefresh = `Opens in ${diffMinutes}m`;
  } else if (time >= BTST_HHMM.discoveryStart && time < BTST_HHMM.discoveryEnd) {
    state = 'ACTIVE';
    message = `Generating ${mode} candidates`;
    emptyMessage = 'Scanning live candidates…';
    nextRefresh = `Live until ${BTST_CLOCK.discoveryEnd}`;
  } else if (time >= BTST_HHMM.discoveryEnd && time < BTST_HHMM.marketClose) {
    state = 'FROZEN';
    message = 'Scan results frozen · cash session still live until close';
    emptyMessage = `No qualified ${mode} setups today.`;
    nextRefresh = 'Locked';
  } else {
    state = 'MARKET_CLOSED';
    message = `Cash session closed at ${BTST_CLOCK.marketClose} IST`;
    emptyMessage = `No qualified ${mode} setups today.`;
    nextRefresh = 'Locked';
  }

  const timeStr = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }).format(now);
  return { state, message, emptyMessage, nextRefresh, timeStr };
}

const BtstEmptyState = ({
  mode,
  overnightMetrics,
  onResetFilters,
  onViewLogs,
}: {
  mode?: ScannerMode;
  overnightMetrics?: OvernightScanMetrics | null;
  onResetFilters?: () => void;
  onViewLogs?: () => void;
}) => {
  const hasZeroSignalsAttribution = !!(overnightMetrics && overnightMetrics.processed > 0 && overnightMetrics.saved === 0);
  const { emptyMessage, nextRefresh } = useBtstState(mode);
  return (
    <div className="flex flex-col items-center justify-center py-20 px-4 text-center font-mono select-none animate-fade-in bg-surface-panel/40 rounded-xl border border-border-default/60 my-6 max-w-md mx-auto">
      <SearchX size={44} className="text-accent-blue/50 mb-3" />
      <h3 className="text-sm text-text-primary font-bold uppercase tracking-wider">
        {hasZeroSignalsAttribution ? "No Qualifying Setups Today" : "Scanner Empty"}
      </h3>
      <p className="text-[10px] text-accent-blue mt-1.5 max-w-[340px]">
        {hasZeroSignalsAttribution
          ? `All ${overnightMetrics.universeSize} candidates were filtered out by eligibility, regime, or risk/timing criteria.`
          : emptyMessage}
      </p>
      {hasZeroSignalsAttribution && (
        <p className="text-[9px] text-text-secondary mt-1.5 max-w-[360px] leading-relaxed">
          The overnight pipeline operates in <span className="text-emerald-400 font-semibold">fail-closed</span> mode: capital preservation avoids forcing low-probability setups.
        </p>
      )}
      {nextRefresh !== "Locked" && nextRefresh !== "" && !hasZeroSignalsAttribution && (
        <p className="text-[9px] text-text-secondary mt-2">Next Event: {nextRefresh}</p>
      )}
      {(onResetFilters || onViewLogs) && (
        <div className="flex items-center gap-2.5 mt-4">
          {onResetFilters && (
            <Button variant="secondary" size="sm" onClick={onResetFilters} className="text-xs h-8 px-3">
              Reset filters
            </Button>
          )}
          {onViewLogs && (
            <Button variant="ghost" size="sm" onClick={onViewLogs} className="text-xs h-8 px-3">
              View scan log
            </Button>
          )}
        </div>
      )}
    </div>
  );
};

const BtstStateBanner = () => {
  const { state, message, nextRefresh, timeStr } = useBtstState();
  
  const getColors = () => {
    switch (state) {
      case 'PRESESSION': return 'bg-bg-secondary text-text-secondary border-border-primary';
      case 'PREMARKET': return 'bg-bg-secondary text-text-secondary border-border-primary';
      case 'INTRADAY': return 'bg-bg-secondary text-text-secondary border-border-primary/50';
      case 'DISCOVERING': return 'bg-accent-amber/10 text-accent-amber border-accent-amber/30';
      case 'ACTIVE': return 'bg-accent-blue/10 text-accent-blue border-accent-blue/30';
      case 'FROZEN': return 'bg-accent-purple/10 text-accent-purple border-accent-purple/30';
      case 'MARKET_CLOSED': return 'bg-bg-tertiary text-text-tertiary border-border-secondary';
      default: return 'bg-bg-tertiary text-text-tertiary border-border-secondary';
    }
  };

  return (
    <div className={`flex items-center justify-between p-3 rounded-lg border font-mono text-[11px] mb-4 ${getColors()}`}>
      <div className="flex items-center gap-4">
        <div className="flex items-center gap-2">
          {(state === 'ACTIVE' || state === 'INTRADAY' || state === 'PRESESSION') && (
            <span className={`h-2 w-2 rounded-full ${
              state === 'ACTIVE' ? 'bg-accent-green animate-pulse' :
              state === 'PRESESSION' ? 'bg-accent-amber' : 'bg-accent-blue'
            } `} />
          )}
          <span className="font-bold tracking-wider">{state}</span>
        </div>
        <span className="hidden sm:inline">{message}</span>
      </div>
      <div className="flex items-center gap-4 text-right">
        <div>
          <span className="block text-[9px] uppercase opacity-70">Current Time</span>
          <span className="font-bold">{timeStr}</span>
        </div>
        <div>
          <span className="block text-[9px] uppercase opacity-70">Next Event</span>
          <span className="font-bold">{nextRefresh}</span>
        </div>
      </div>
    </div>
  );
};

function alertSuppressionShortLabel(reason: string): string {
  switch (reason) {
    case 'GAP_INVALIDATED':
      return 'GAP';
    case 'AGAINST_PRIOR_CLOSE':
      return 'VS CLOSE';
    case 'VIX_ELEVATED':
      return 'VIX';
    case 'VIX_TIGHTEN_SCORE':
      return 'VIX SCORE';
    case 'PCR_CONTRADICTS':
      return 'PCR';
    default:
      return reason;
  }
}

interface ScannedStock {
  distPivot?: number;
  id: string;
  direction?: 'LONG' | 'SHORT' | undefined;
  symbol: string;
  date: string;
  market: 'NSE' | 'BSE';
  sector: string;
  price: number; // Open price
  open: number;
  volume: number;
  avgVolume: number;
  marketCap: number;
  ltp: number;
  score: number;
  confidence: number;
  signalSummary?: string;
  pivot: number;
  bc: number;
  tc: number;
  r1: number;
  r2: number;
  r3: number;
  r4: number;
  s1: number;
  s2: number;
  s3: number;
  s4: number;
  width: number;
  classification: 'NARROW' | 'NORMAL' | 'WIDE';
  createdAt: string;
  signals: string[];
  volumeRatio: number;
  entry: number;
  sl: number;
  target: number;
  target2?: number | null;
  rr: string;
  rr2?: string | null;
  eventRiskScore?: number;
  eventRiskReason?: string | null;
  alertSuppressedReason?: string | null;
  alertSuppressedDetail?: string | null;
  signalTime?: string;
  expectedGap?: number | null;
  expectedMove?: number | null;
  exitStrategy?: string | null;
  state?: string;
  rejectionReason?: string | null;
  btstStatus?: string;
  btstClassification?: string;
  scoreBreakdown?: {
    vdu?: number;
    cprNarrow?: number;
    higherValue?: number;
    vwap?: number;
    liquidity?: number;
    closeStrength?: number;
    clvScore?: number;
    trendConfluence?: number;
  };
  optionSuggestion?: {
    symbol?: string;
    strike?: number;
    type?: 'CE' | 'PE';
    ltp?: number;
    itmDepth?: number;
    momentumScore?: number;
    scoreBreakdown?: {
      oiScore: number;
      pcrContextScore: number;
      volumeScore: number;
      spreadScore: number;
      itmDepthScore: number;
    };
    pcr?: number;
    underlyingLtp?: number;
    formattedName?: string;
    lotSize?: number;
    cost?: number;
    oi?: number;
    volume?: number;
    sl?: number;
    target?: number;
    error?: string;
  } | null;
  vpaBreakdown?: VpaBreakdownView;
}

interface WatchlistItemState {
  starred: boolean;
  pinned: boolean;
  notify: boolean;
}

interface HistoryLog {
  id: string;
  filters: { universe?: string; market?: string };
  resultCount: number;
  durationMs: number;
  topSymbols: string;
  createdAt: string;
}

const SECTORS_LIST = [
  'IT',
  'Financial Services',
  'Energy',
  'Telecom',
  'Construction',
  'Consumer Goods',
  'Automotive',
  'Power',
  'Healthcare',
  'Materials',
  'Metals',
  'Services',
  'Capital Goods',
  'Other',
];

const _SECTOR_ALIASES: Record<string, string[]> = {
  'IT': ['tech', 'technology', 'software', 'computers', 'digital'],
  'Financial Services': ['bank', 'banking', 'finance', 'nbfc', 'loan', 'insurance', 'wealth'],
  'Energy': ['oil', 'gas', 'refinery', 'petro', 'power', 'utility'],
  'Telecom': ['mobile', 'internet', 'communication', 'network'],
  'Construction': ['real estate', 'builder', 'infra', 'infrastructure', 'cement'],
  'Consumer Goods': ['fmcg', 'retail', 'food', 'beverage', 'soap', 'shampoo'],
  'Automotive': ['auto', 'car', 'vehicle', 'bike', 'tyre', 'truck'],
  'Power': ['electricity', 'green energy', 'solar', 'wind', 'hydro'],
  'Healthcare': ['pharma', 'hospital', 'medicine', 'drug', 'clinic'],
};

const getConfidenceStyle = (confidence: number) => {
  if (confidence > 80) return 'text-accent-green';
  if (confidence >= 60) return 'text-accent-amber';
  return 'text-accent-red';
};

const StockRow = React.memo(({
  row,
  densityMode,
  cellPadding,
  visibleColumns,
  isSelected,
  isKeyboardSelected,
  isStarred,
  isPinned,
  isNotified,
  scoreThresholds: thresholds,
  overnightMode,
  onToggleCompare,
  onToggleWatchlist,
  onOpenDrawer,
  onChartRedirect
}: {
  row: ScannedStock;
  densityMode: 'compact' | 'detailed';
  cellPadding: string;
  visibleColumns: string[];
  isSelected: boolean;
  isKeyboardSelected?: boolean;
  isStarred: boolean;
  isPinned: boolean;
  isNotified: boolean;
  scoreThresholds: { strong: number; ready: number; watch: number };
  overnightMode: boolean;
  onToggleCompare: (symbol: string) => void;
  onToggleWatchlist: (symbol: string, key: keyof WatchlistItemState) => void;
  onOpenDrawer: (stock: ScannedStock) => void;
  onChartRedirect: (stock: ScannedStock) => void;
}) => {
  const openPrice =
    (row as { previousClose?: number }).previousClose ||
    row.price ||
    row.open ||
    row.ltp;
  const priceDiff = row.ltp - openPrice;
  const pctDiff = openPrice > 0 ? (priceDiff / openPrice) * 100 : 0;
  const distTC = ((row.ltp - row.tc) / row.tc) * 100;
  const distBC = ((row.ltp - row.bc) / row.bc) * 100;

  let rowClass = isPinned ? 'bg-accent-blue/5 border-l-2 border-accent-blue' : '';
  if (isKeyboardSelected) {
    rowClass += ' bg-surface-selected ring-1 ring-inset ring-accent-primary';
  }
  if (row.btstClassification) {
    rowClass += btstRowHighlightClass(row.btstClassification);
  }
  if (row.alertSuppressedReason) {
    rowClass += ' opacity-60 bg-accent-red/5 border-l-2 border-accent-red/50';
  }

  // Flag gap/chase setups (same thresholds as breakout Telegram + CPR journal).
  // Without day high/low on the API row, entry-chase still catches GODREJCP/NATIONALUM.
  const setupDirection: 'LONG' | 'SHORT' =
    row.direction ||
    inferScannerBadgeDirection(row) ||
    inferCprJournalDirection({
      entry: row.entry,
      bc: row.bc,
      tc: row.tc,
      sl: row.sl,
      target: row.target,
    });

  // Check if target was already achieved:
  const isTargetAchieved =
    row.target > 0 &&
    row.entry > 0 &&
    ((setupDirection === 'LONG' && row.ltp >= row.target) ||
     (setupDirection === 'SHORT' && row.ltp <= row.target));

  // Only evaluate breakout extension for directional breakout/breakdown setups that haven't hit target!
  const isBreakoutOrBreakdown =
    (row.entry > 0 && (row.entry === row.tc || row.entry === row.bc)) ||
    row.signals?.includes('BREAKOUT') ||
    row.signals?.includes('BREAKDOWN') ||
    row.signalSummary?.includes('BREAKOUT') ||
    row.signalSummary?.includes('BREAKDOWN');

  const setupStale = isBreakoutOrBreakdown && !isTargetAchieved
    ? evaluateCprSetupPriceStalenessBasic({
        entry: row.entry,
        ltp: row.ltp,
        direction: setupDirection,
        maxExtensionPct: CPR_ENTRY_EXTENSION_PCT,
        ...(((row as { previousClose?: number }).previousClose || row.price)
          ? { previousClose: (row as { previousClose?: number }).previousClose || row.price }
          : {}),
      })
    : { stale: false as const };

  const tradeability = evaluateSetupTradeability({
    entry: row.entry,
    ltp: row.ltp,
    target: row.target,
    direction: setupDirection,
    modelRr: row.rr,
    previousClose: (row as { previousClose?: number }).previousClose || row.price,
    maxExtensionPct: CPR_ENTRY_EXTENSION_PCT,
    isBreakoutOrBreakdown,
    alertSuppressedReason: row.alertSuppressedReason,
    alertSuppressedDetail: row.alertSuppressedDetail,
  });

  const persistedSuppression = row.alertSuppressedReason
    ? {
        label: `⛔ DO NOT TRADE (${alertSuppressionShortLabel(row.alertSuppressedReason)})`,
        detail: `Alert suppressed — ${row.alertSuppressedDetail ?? row.alertSuppressedReason}. Signal contradicted by market internals.`,
      }
    : null;

  const staleLabel = persistedSuppression
    ? persistedSuppression.label
    : isTargetAchieved
      ? 'TARGET MET'
      : !setupStale.stale
        ? null
        : setupStale.reason === 'GAP_INVALIDATED'
          ? 'GAP'
          : setupStale.reason === 'AGAINST_PRIOR_CLOSE'
            ? 'VS CLOSE'
            : 'EXTENDED';

  const staleVariant = persistedSuppression ? 'red' : isTargetAchieved ? 'green' : 'amber';
  const staleDetail = isTargetAchieved
    ? `LTP ₹${fmt(row.ltp)} has reached Target 1 (₹${fmt(row.target)})`
    : (persistedSuppression?.detail ?? (setupStale.stale ? setupStale.detail : undefined));
  const staleSuffix = (persistedSuppression || isTargetAchieved) ? '' : ' — do not chase';

  return (
    <tr 
      className={`hover:bg-bg-tertiary/30 transition-colors group border-b border-border-primary/30 ${rowClass}`}
    >
      {visibleColumns.includes('checkbox') && (
        <td className={`${cellPadding} text-center`}>
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() => onToggleCompare(row.symbol)}
            className="cursor-pointer accent-accent-blue rounded h-3.5 w-3.5 border-border-secondary"
          />
        </td>
      )}
      
      {visibleColumns.includes('watchlist') && (
        <td className={`${cellPadding} text-center`}>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => onToggleWatchlist(row.symbol, 'starred')}
              className={`hover:scale-110 transition-transform ${isStarred ? 'text-accent-amber' : 'text-text-tertiary group-hover:text-text-secondary'}`}
              title="Star Watchlist"
            >
              <Star size={12} fill={isStarred ? 'currentColor' : 'none'} className={isStarred ? 'text-accent-amber' : ''} />
            </button>
            <button
              onClick={() => onToggleWatchlist(row.symbol, 'pinned')}
              className={`hover:scale-110 transition-transform ${isPinned ? 'text-accent-blue' : 'text-text-tertiary group-hover:text-text-secondary'}`}
              title="Pin to Top"
            >
              <Pin size={12} fill={isPinned ? 'currentColor' : 'none'} className={isPinned ? 'rotate-45' : ''} />
            </button>
            <button
              onClick={() => onToggleWatchlist(row.symbol, 'notify')}
              className={`hover:scale-110 transition-transform ${isNotified ? 'text-accent-purple' : 'text-text-tertiary group-hover:text-text-secondary'}`}
              title="Notify Breakouts"
            >
              <Bell size={12} fill={isNotified ? 'currentColor' : 'none'} />
            </button>
          </div>
        </td>
      )}

      {visibleColumns.includes('symbol') && (
        <td className={`${cellPadding} sticky left-0 z-10 bg-surface-panel group-hover:bg-surface-hover shadow-[1px_0_0_0_var(--color-border-subtle)] transition-colors`}>
          <div className="flex flex-wrap items-center gap-1">
            <span 
              onClick={() => onOpenDrawer(row)}
              className="font-bold text-text-primary group-hover:text-accent-primary transition-colors cursor-pointer hover:underline"
            >
              {row.symbol}
            </span>
            <VpaStatusChip vpa={row.vpaBreakdown} />
            {(row.eventRiskScore ?? 0) >= 70 && (
              <span 
                className={`text-[8px] font-bold px-1 rounded flex items-center gap-0.5 ${(row.eventRiskScore ?? 0) >= 80 ? 'bg-accent-red/20 text-accent-red' : 'bg-accent-amber/20 text-accent-amber'}`}
                title={row.eventRiskReason || 'Upcoming Event'}
              >
                ⚠️ EVENT
              </span>
            )}
          </div>
          {densityMode === 'detailed' && (
            <span className="block text-[9px] text-text-tertiary mt-0.5">
              {row.sector} | {row.marketCap >= 20000 ? 'Large' : row.marketCap >= 5000 ? 'Mid' : 'Small'}
            </span>
          )}
        </td>
      )}

      {visibleColumns.includes('ltp') && (
        <td className={`${cellPadding} font-semibold`}>
          <span className="text-text-primary">₹{fmt(row.ltp)}</span>
          <span className={`block text-[9px] font-bold ${priceDiff >= 0 ? 'text-accent-green' : 'text-accent-red'} mt-0.5`}>
            {priceDiff >= 0 ? '+' : ''}{pctDiff.toFixed(2)}%
          </span>
        </td>
      )}

      {visibleColumns.includes('distance') && (
        <td className={`${cellPadding} font-medium max-md:hidden`}>
          <div className="flex gap-2">
            <div>
              <span className={distTC >= 0 ? 'text-accent-green' : 'text-text-secondary'}>
                TC: {distTC >= 0 ? '+' : ''}{distTC.toFixed(2)}%
              </span>
              <span className={`block text-[9px] mt-0.5 ${distBC >= 0 ? 'text-accent-green' : 'text-accent-red'}`}>
                BC: {distBC >= 0 ? '+' : ''}{distBC.toFixed(2)}%
              </span>
            </div>
            {row.distPivot !== undefined && (
              <div className="border-l border-border-primary/50 pl-2">
                <span className={`text-[9px] ${row.distPivot >= 0 ? 'text-accent-green' : 'text-accent-red'}`}>
                  P: {row.distPivot >= 0 ? '+' : ''}{row.distPivot}%
                </span>
              </div>
            )}
          </div>
        </td>
      )}

      {visibleColumns.includes('width') && (
        <td className={`${cellPadding} max-md:hidden`}>
          <Badge variant={row.classification === 'NARROW' ? 'amber' : row.classification === 'WIDE' ? 'red' : 'blue'}>
            {row.classification}
          </Badge>
          <span className="block text-[9px] text-text-secondary mt-0.5">
            {row.width.toFixed(3)}%
          </span>
        </td>
      )}

      {visibleColumns.includes('setup') && (
        <td className={cellPadding}>
          {row.entry > 0 ? (
            <div className={`flex flex-col gap-1 font-mono text-[10px] leading-tight text-left ${staleLabel ? 'opacity-70' : ''}`}>
              {staleLabel && (
                <span
                  className={`inline-flex w-fit px-1 py-0.5 rounded text-[8px] font-bold uppercase tracking-wide border ${
                    staleVariant === 'green'
                      ? 'bg-accent-green/15 text-accent-green border-accent-green/40'
                      : staleVariant === 'red'
                        ? 'bg-accent-red/20 text-accent-red border-accent-red/50 animate-pulse'
                        : 'bg-accent-amber/15 text-accent-amber border-accent-amber/40'
                  }`}
                  title={staleDetail}
                >
                  {staleLabel}{staleSuffix}
                </span>
              )}
              <div className="flex items-center gap-2">
                <span className="text-text-tertiary">Entry</span>
                <span className="font-bold text-text-primary">₹{fmt(row.entry)}</span>
              </div>
              {densityMode === 'detailed' ? (
                <>
                  <div className="flex items-center gap-2">
                    <span className="text-text-tertiary">SL</span>
                    <span className="font-bold text-accent-red">₹{fmt(row.sl)}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-text-tertiary">Target 1</span>
                    <span className="font-bold text-accent-green">₹{fmt(row.target)}</span>
                  </div>
                  {row.target2 != null && row.target2 > 0 && (
                    <div className="flex items-center gap-2">
                      <span className="text-text-tertiary">Target 2</span>
                      <span className="font-bold text-accent-green">₹{fmt(row.target2)}</span>
                    </div>
                  )}
                  <div className="flex items-center gap-2 pt-0.5 mt-0.5">
                    <span className="text-text-tertiary">Model RR</span>
                    <span className="font-bold text-accent-blue">{row.rr}</span>
                    {row.rr2 && <span className="font-bold text-accent-blue ml-1 opacity-80">(T2: {row.rr2})</span>}
                    {tradeability.status === 'EXTENDED' && (
                      <span className="text-[8px] font-semibold text-accent-amber ml-1 border border-accent-amber/40 px-1 py-0.2 rounded" title="Price extended >1.5% from entry — not executable at current price">
                        Exec: —
                      </span>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex items-center gap-2 text-[9px] text-text-secondary">
                  <span>T1: ₹{fmt(row.target)}</span>
                  {row.target2 != null && row.target2 > 0 && (
                    <>
                      <span className="opacity-50">|</span>
                      <span>T2: ₹{fmt(row.target2)}</span>
                    </>
                  )}
                  <span className="opacity-50">|</span>
                  <span>Model RR: {row.rr}</span>
                  {row.rr2 && (
                    <>
                      <span className="opacity-50">|</span>
                      <span>{row.rr2}</span>
                    </>
                  )}
                  {tradeability.status === 'EXTENDED' && (
                    <>
                      <span className="opacity-50">|</span>
                      <span className="text-accent-amber font-semibold" title="Price extended >1.5% from entry — not executable at current price">Exec: —</span>
                    </>
                  )}
                </div>
              )}
              {row.optionSuggestion && (
                <div className="mt-1.5 pt-1.5 border-t border-border-primary/30 flex flex-col gap-0.5">
                  {row.optionSuggestion.error ? (
                    <div className="text-rose-400 text-[8.5px] font-semibold leading-tight flex items-center gap-1">
                      <span>⚠️</span>
                      <span className="truncate max-w-[120px]" title={row.optionSuggestion.error}>
                        {row.optionSuggestion.error === 'TOKEN_EXPIRED' ? 'Fyers Disconnected' : 
                         row.optionSuggestion.error === 'PROXY_NOT_CONFIGURED' ? 'No Proxy URL' :
                         row.optionSuggestion.error === 'EMPTY_CHAIN' ? 'No Option Chain' :
                         row.optionSuggestion.error === 'NO_ITM_STRIKES_AVAILABLE' ? 'No Budget Match' :
                         row.optionSuggestion.error === 'LOT_SIZE_UNAVAILABLE' ? 'No Lot Size' :
                         row.optionSuggestion.error === 'EVENT_RISK_GATE' ? 'Event Risk Gate' :
                         row.optionSuggestion.error === 'ILLIQUID_STRIKE' ? 'Spread Too Wide' :
                         row.optionSuggestion.error === 'THETA_EXCEEDS_TARGET' ? 'Decay > Target' :
                         row.optionSuggestion.error === 'NO_EXPIRY_WITH_MIN_DTE' ? 'Expiry Too Near' :
                         `Err: ${row.optionSuggestion.error}`}
                      </span>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center gap-2 text-[9px]">
                        <span className="font-bold text-accent-blue truncate max-w-[90px]" title={row.optionSuggestion.formattedName}>
                          {row.optionSuggestion.strike != null && row.optionSuggestion.type
                            ? `${row.optionSuggestion.strike} ${row.optionSuggestion.type}`
                            : row.optionSuggestion.formattedName
                              ? row.optionSuggestion.formattedName.split(' ').slice(1).join(' ')
                              : '—'}
                        </span>
                        <span className="font-extrabold text-text-primary">₹{fmt(row.optionSuggestion.ltp || 0)}</span>
                      </div>
                      <div className={`text-[7.5px] font-bold leading-none ${
                        (row.optionSuggestion.momentumScore ?? 0) >= 70 ? 'text-accent-green' :
                        (row.optionSuggestion.momentumScore ?? 0) >= 40 ? 'text-accent-amber' : 'text-accent-red'
                      }`}>
                        Score: {row.optionSuggestion.momentumScore ?? 0}/100
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          ) : (
            <span className="text-text-tertiary">—</span>
          )}
        </td>
      )}

      {visibleColumns.includes('rr') && (
        <td className={`${cellPadding} font-semibold text-text-primary max-md:hidden`}>
          <div className="flex flex-col text-left">
            <span className="font-bold text-text-primary" title="Model R:R calculated from CPR entry level">
              {row.rr !== '1:1.0' ? row.rr : '—'}
            </span>
            {tradeability.status === 'EXTENDED' ? (
              <span className="text-[8.5px] text-accent-amber font-semibold leading-none mt-0.5" title="Price extended >1.5% from entry — not executable at current price">
                Exec: —
              </span>
            ) : tradeability.isExecutable && row.rr !== '1:1.0' ? (
              <span className="text-[8.5px] text-accent-green font-medium leading-none mt-0.5" title="Setup currently actionable near entry">
                Exec: {row.rr}
              </span>
            ) : null}
          </div>
        </td>
      )}

      {visibleColumns.includes('signals') && (
        <td className={cellPadding}>
          <div className="flex flex-wrap gap-1 max-w-[180px]">
            {row.signals.slice(0, densityMode === 'compact' ? 2 : 5).map((rawSig) => {
              // Normalize legacy KGS_ prefix to HP_ for display
              const sig = rawSig.replace(/^KGS_/, 'HP_');
              const unscored = isUnscoredSignal(rawSig);

              return (
              <span
                key={rawSig}
                title={unscored ? `${sig} (Context only — unscored)` : undefined}
                className={`text-[8px] px-1 rounded-sm ${
                  unscored
                    ? 'font-medium border border-dashed border-border-secondary/60 bg-bg-secondary/40 text-text-tertiary opacity-75 cursor-help'
                    : `font-bold ${
                        sig === 'BREAKOUT' ? 'bg-accent-green/15 text-accent-green' :
                        sig === 'BULLISH' || sig === 'HIGHER_VALUE' ? 'bg-accent-blue/15 text-accent-blue' :
                        sig === 'BEARISH' || sig === 'LOWER_VALUE' ? 'bg-accent-red/15 text-accent-red' :
                        sig === 'NARROW' || sig === 'VIRGIN' ? 'bg-accent-amber/15 text-accent-amber' :
                        'bg-bg-tertiary text-text-secondary border border-border-primary/50'
                      }`
                }`}
              >
                {sig === 'VIRGIN' ? '🔥 VIRGIN' : sig}
              </span>
            )})}
          </div>
        </td>
      )}

            {visibleColumns.includes('direction') && (
        <td className={cellPadding}>
          {setupDirection ? (
            <span className={`font-bold text-[10px] px-2 py-0.5 rounded ${setupDirection === 'LONG' ? 'bg-accent-green/20 text-accent-green' : 'bg-accent-red/20 text-accent-red'}`}>
              {setupDirection}
            </span>
          ) : (
            <span className="text-text-tertiary">—</span>
          )}
        </td>
      )}

      {visibleColumns.includes('score') && (
        <td className={cellPadding}>
          <div className="space-y-0.5 font-mono text-left">
            <div className="font-bold text-text-primary text-[13px] leading-none">{row.score}</div>
            <div className={`text-[10px] font-bold leading-none ${getConfidenceStyle(row.confidence)}`}>{row.confidence}/100</div>
            {densityMode === 'detailed' && <div className="mt-1">{(() => {
              const direction = inferScannerBadgeDirection(row);
              if (row.score >= thresholds.strong) {
                return (
                  <Badge variant="purple" className="shadow-[0_0_10px_rgba(139,92,246,0.15)]">
                    {cprRatingLabel('strong', direction, overnightMode)}
                  </Badge>
                );
              }
              if (row.score >= thresholds.ready) {
                return (
                  <Badge variant="green" className="shadow-[0_0_10px_rgba(16,185,129,0.15)]">
                    {cprRatingLabel('ready', direction, overnightMode)}
                  </Badge>
                );
              }
              if (row.score >= thresholds.watch) {
                return (
                  <Badge variant="amber" className="shadow-[0_0_10px_rgba(245,158,11,0.15)]">
                    Watch
                  </Badge>
                );
              }
              return <Badge variant="gray">Ignore</Badge>;
            })()}</div>}
          </div>
        </td>
      )}

      {visibleColumns.includes('signalTime') && (
        <td className={cellPadding}>
          <span className="font-mono text-text-secondary">{row.signalTime || '—'}</span>
        </td>
      )}

      {visibleColumns.includes('gap') && (
        <td className={cellPadding}>
          {row.expectedGap !== null && row.expectedGap !== undefined ? (
            <span className={`font-semibold ${row.expectedGap >= 0 ? 'text-accent-green' : 'text-accent-red'}`}>
              {row.expectedGap > 0 ? '+' : ''}{row.expectedGap}%
            </span>
          ) : (
            <span className="text-text-tertiary">Rejected</span>
          )}
        </td>
      )}

      {visibleColumns.includes('move') && (
        <td className={cellPadding}>
          {row.expectedMove !== null && row.expectedMove !== undefined ? (
            <span className={`font-semibold ${row.expectedMove >= 0 ? 'text-accent-blue' : 'text-accent-red'}`}>
              {row.expectedMove > 0 ? '+' : ''}{row.expectedMove}%
            </span>
          ) : (
            <span className="text-text-tertiary">—</span>
          )}
        </td>
      )}

      {visibleColumns.includes('confidence') && (
        <td className={cellPadding}>
          {row.confidence !== null && row.confidence !== undefined ? (
            <div className="flex items-center gap-1">
              <div className="w-12 bg-bg-primary rounded-full h-1.5 overflow-hidden">
                <div 
                  className={`h-full ${row.confidence >= 80 ? 'bg-accent-green' : row.confidence >= 60 ? 'bg-accent-blue' : 'bg-accent-amber'}`} 
                  style={{ width: `${row.confidence}%` }}
                />
              </div>
              <span className="text-[10px] font-bold text-text-secondary">{row.confidence}/100</span>
            </div>
          ) : (
            <span className="text-text-tertiary">—</span>
          )}
        </td>
      )}

      {visibleColumns.includes('exit') && (
        <td className={cellPadding}>
          {row.exitStrategy ? (
            <span className="px-2 py-0.5 rounded text-[10px] bg-accent-blue/20 text-accent-blue font-bold border border-accent-blue/30">{row.exitStrategy}</span>
          ) : (
            <span className="text-text-tertiary text-[10px] italic">{row.rejectionReason || '—'}</span>
          )}
        </td>
      )}

      <td className={`${cellPadding} text-right`}>
        <div className="flex items-center justify-end gap-1">
          {densityMode === 'detailed' ? (
            <>
              <Button
                onClick={() => onOpenDrawer(row)}
                size="sm"
                variant="ghost"
                className="px-1.5 py-0.5 h-6 text-[10px] text-accent-blue hover:bg-accent-blue/10 rounded font-bold"
                title="Analyze stock in details drawer"
              >
                Analyze
              </Button>
              
              <Button
                onClick={() => onToggleCompare(row.symbol)}
                size="sm"
                variant="ghost"
                className={`px-1.5 py-0.5 h-6 text-[10px] rounded font-bold ${
                  isSelected ? 'text-accent-purple bg-accent-purple/10' : 'text-text-secondary hover:text-text-primary'
                }`}
                title="Toggle selection for compare basket"
              >
                {isSelected ? 'Selected' : 'Compare'}
              </Button>
              
              <Button
                onClick={() => onToggleWatchlist(row.symbol, 'starred')}
                size="sm"
                variant="ghost"
                className={`px-1.5 py-0.5 h-6 text-[10px] rounded font-bold ${
                  isStarred ? 'text-accent-amber bg-accent-amber/10' : 'text-text-secondary hover:text-text-primary'
                }`}
                title="Watch / Star"
              >
                {isStarred ? 'Watching' : 'Watch'}
              </Button>

              <Button
                onClick={() => onChartRedirect(row)}
                size="sm"
                variant="ghost"
                className="px-1.5 py-0.5 h-6 text-[10px] text-accent-green hover:bg-accent-green/10 rounded font-bold"
                title="Open Level Chart in manual calculator"
              >
                Chart
              </Button>
            </>
          ) : (
            <div className="flex items-center gap-1">
              <button
                onClick={() => onOpenDrawer(row)}
                className="p-1 hover:bg-bg-tertiary rounded text-accent-blue"
                title="Analyze Stock"
              >
                <Search size={12} />
              </button>
              <button
                onClick={() => onToggleCompare(row.symbol)}
                className={`p-1 hover:bg-bg-tertiary rounded ${isSelected ? 'text-accent-purple' : 'text-text-secondary'}`}
                title="Compare"
              >
                <Layers size={12} />
              </button>
              <button
                onClick={() => onToggleWatchlist(row.symbol, 'starred')}
                className={`p-1 hover:bg-bg-tertiary rounded ${isStarred ? 'text-accent-amber' : 'text-text-secondary'}`}
                title="Star Watchlist"
              >
                <Star size={12} fill={isStarred ? 'currentColor' : 'none'} className={isStarred ? 'text-accent-amber' : ''} />
              </button>
              <button
                onClick={() => onChartRedirect(row)}
                className="p-1 hover:bg-bg-tertiary rounded text-accent-green"
                title="Open Chart"
              >
                <TrendingUp size={12} />
              </button>
            </div>
          )}
        </div>
      </td>
    </tr>
  );
});
StockRow.displayName = 'StockRow';

/** Isolated countdown tick — keeps the 1s interval out of the God parent so StockRow memo stays intact. */
function AutoRefreshCountdownLabel({
  refreshInterval,
  lastRefreshedAt,
}: {
  refreshInterval: string;
  lastRefreshedAt?: number;
}) {
  const [seconds, setSeconds] = useState(() => refreshIntervalSeconds(refreshInterval));

  useEffect(() => {
    setSeconds(refreshIntervalSeconds(refreshInterval));
  }, [refreshInterval, lastRefreshedAt]);

  useEffect(() => {
    if (refreshInterval === 'Off') return;
    const tick = setInterval(() => {
      setSeconds((c) => (c > 0 ? c - 1 : c));
    }, 1000);
    return () => clearInterval(tick);
  }, [refreshInterval, lastRefreshedAt]);

  if (refreshInterval === 'Off') return <>Off</>;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return <>{`${m}:${s.toString().padStart(2, '0')}`}</>;
}

// P1-6: Mobile-responsive card representation of a scanned stock (< 768px)
const StockCard: React.FC<{
  row: ScannedStock;
  isStarred?: boolean;
  scoreThresholds: { strong: number; ready: number; watch: number };
  onToggleWatchlist: (symbol: string, key: keyof WatchlistItemState) => void;
  onOpenDrawer: (stock: ScannedStock) => void;
}> = ({ row, isStarred, scoreThresholds, onToggleWatchlist, onOpenDrawer }) => {
  const [expanded, setExpanded] = useState(false);
  const scoreColor =
    row.score >= scoreThresholds.strong
      ? 'text-accent-green bg-accent-green/10 border-accent-green/30'
      : row.score >= scoreThresholds.ready
      ? 'text-accent-blue bg-accent-blue/10 border-accent-blue/30'
      : 'text-text-secondary bg-surface-base border-border-default';

  return (
    <div className="p-3 bg-surface-panel rounded-lg border border-border-default space-y-2 font-mono text-xs">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onToggleWatchlist(row.symbol, 'starred')}
            className="text-text-tertiary hover:text-accent-amber transition-colors"
            title="Star symbol"
            aria-label="Star symbol"
          >
            <Star size={14} fill={isStarred ? 'currentColor' : 'none'} className={isStarred ? 'text-accent-amber' : ''} />
          </button>
          <span className="font-bold text-text-primary text-sm">{row.symbol}</span>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-bg-secondary text-text-secondary border border-border-secondary">
            {row.sector || 'EQ'}
          </span>
          {row.direction && (
            <span
              className={`text-[9px] px-1 rounded font-bold ${
                row.direction === 'LONG'
                  ? 'text-accent-green bg-accent-green/10'
                  : 'text-accent-red bg-accent-red/10'
              }`}
            >
              {row.direction}
            </span>
          )}
        </div>
        <div className="text-right">
          <div className="font-bold text-text-primary">₹{row.ltp.toFixed(2)}</div>
        </div>
      </div>

      <div className="flex items-center justify-between pt-0.5">
        <div className="flex items-center gap-1.5">
          <span className={`text-[10px] px-2 py-0.5 rounded border font-bold ${scoreColor}`}>
            Score: {row.score}
          </span>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-surface-base text-text-secondary border border-border-default">
            {row.classification} ({row.width?.toFixed(2)}%)
          </span>
        </div>
        <Button
          onClick={() => onOpenDrawer(row)}
          size="sm"
          variant="secondary"
          className="text-[11px] h-7 px-2.5 py-0"
        >
          Inspect
        </Button>
      </div>

      {/* Compact Entry/SL/Target row */}
      <div className="grid grid-cols-3 gap-2 p-2 bg-surface-base/60 rounded border border-border-subtle text-[11px] text-center">
        <div>
          <span className="text-[9px] text-text-tertiary uppercase block">Entry</span>
          <span className="font-semibold text-text-primary">
            {row.entry ? `₹${row.entry.toFixed(2)}` : '—'}
          </span>
        </div>
        <div>
          <span className="text-[9px] text-text-tertiary uppercase block">Stop Loss</span>
          <span className="font-semibold text-accent-red">
            {row.sl ? `₹${row.sl.toFixed(2)}` : '—'}
          </span>
        </div>
        <div>
          <span className="text-[9px] text-text-tertiary uppercase block">Target</span>
          <span className="font-semibold text-accent-green">
            {row.target ? `₹${row.target.toFixed(2)}` : '—'}
          </span>
        </div>
      </div>

      {/* Secondary details expansion */}
      <div>
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="text-[10px] text-text-tertiary hover:text-text-primary flex items-center gap-1 pt-1"
        >
          <span>{expanded ? 'Hide Details' : 'More Details (R:R, Signals)'}</span>
          <ChevronRight size={11} className={`transition-transform ${expanded ? 'rotate-90' : ''}`} />
        </button>
        {expanded && (
          <div className="pt-2 text-[10px] text-text-secondary space-y-1 border-t border-border-subtle mt-1.5">
            <div>Model R:R: <span className="font-bold text-text-primary">{row.rr || '—'}</span></div>
            <div>Pivot: ₹{row.pivot?.toFixed(2)} | TC: ₹{row.tc?.toFixed(2)} | BC: ₹{row.bc?.toFixed(2)}</div>
            {row.signals && row.signals.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-1">
                {row.signals.map((sig, i) => (
                  <span key={i} className="px-1.5 py-0.5 rounded bg-bg-secondary text-text-secondary text-[8px] border border-border-secondary">
                    {sig}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default function ScannerClient() {
  const router = useRouter();
  const { showToast } = useToast();

  // Window enforcement & cache states
  const [executionWindowOpen, setExecutionWindowOpen] = useState<boolean>(true);
  const [cachedResult, setCachedResult] = useState<boolean>(false);
  const [scannedAt, setScannedAt] = useState<string>(() => _cachedScannedAt || '');
  const [isDegraded, setIsDegraded] = useState<boolean>(false);

  const isWeekend = useMemo(() => {
    return ['Saturday', 'Sunday'].includes(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        weekday: 'long'
      }).format(new Date())
    );
  }, []);

  useEffect(() => {
    if (isWeekend) {
      setScannerMode('CPR');
    }
  }, [isWeekend]);

  // Filters & Pagination State
  const [universe, setUniverse] = useState<'NIFTY50' | 'NIFTY200' | 'NIFTY_FNO' | 'ALL'>('NIFTY_FNO');

  // Initial mount data load
  useEffect(() => {
    // 1. Default Universe
    const savedUniv = localStorage.getItem('cpr_settings_default_universe') || 'NSE_FNO';
    if (savedUniv === 'NSE_FNO') setUniverse('NIFTY_FNO');
    else if (savedUniv === 'NIFTY50') setUniverse('NIFTY50');
    else if (savedUniv === 'NIFTY200' || savedUniv === 'NIFTY100') setUniverse('NIFTY200');
    else if (savedUniv === 'ALL_NSE') setUniverse('ALL');

    // 2. Auto-Refresh Interval — default Off during cash session (cron owns scans).
    const savedRefresh = localStorage.getItem('cpr_settings_auto_refresh') ||
      (isMarketOpen() ? 'Off' : '15m');
    let interval = savedRefresh;
    if (isMarketOpen() && savedRefresh === '5m') {
      interval = '15m';
    }
    setRefreshInterval(interval);

    // 3. Min Price
    const savedMinPrice = localStorage.getItem('cpr_settings_min_price') || '20';
    setMinPrice(savedMinPrice);

    // Other Default Filters (Max Price, Scores, Width)
    const savedMaxPrice = localStorage.getItem('cpr_settings_max_price');
    if (savedMaxPrice) setMaxPrice(savedMaxPrice);

    const savedMinScore = localStorage.getItem('cpr_settings_min_score');
    if (savedMinScore) setMinScore(savedMinScore);

    const savedMaxScore = localStorage.getItem('cpr_settings_max_score');
    if (savedMaxScore) setMaxScore(savedMaxScore);

    const savedMinWidth = localStorage.getItem('cpr_settings_min_width');
    if (savedMinWidth) setMinWidth(savedMinWidth);

    const savedMaxWidth = localStorage.getItem('cpr_settings_max_width');
    if (savedMaxWidth) setMaxWidth(savedMaxWidth);
  }, []);
  const [market, setMarket] = useState<'NSE' | 'BSE'>('NSE');
  const [mode, setMode] = useState<string>('ALL');
  const [scannerMode, setScannerMode] = useState<ScannerMode>('CPR');
  const overnightMode = isOvernightMode(scannerMode);
  const thresholds = scoreThresholds(scannerMode);
  const scoreMax = scoreScaleMax(scannerMode);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>('');
  const [page, setPage] = useState<number>(1);
  const [limit] = useState<number>(10);
  const [sortField, setSortField] = useState<string>('score');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  // V2/V3 Advanced Filters
  const [selectedSector, setSelectedSector] = useState<string>('ALL');
  const [marketCapCategory, setMarketCapCategory] = useState<string>('ALL');
  const [minPrice, setMinPrice] = useState<string>('20');
  const [maxPrice, setMaxPrice] = useState<string>('');
  const [minScore, setMinScore] = useState<string>('');
  const [maxScore, setMaxScore] = useState<string>('');
  const [minWidth, setMinWidth] = useState<string>('');
  const [maxWidth, setMaxWidth] = useState<string>('');


  // Advanced CPR Filters
  const [advancedCprCollapsed, setAdvancedCprCollapsed] = useState<boolean>(true);
  const [cprRelationshipFilter, setCprRelationshipFilter] = useState<string>('ALL'); // ALL, HIGHER_VALUE, LOWER_VALUE, INSIDE_VALUE, OVERLAPPING
  const [virginCprOnly, setVirginCprOnly] = useState<boolean>(false);
  const [narrowCprOnly, setNarrowCprOnly] = useState<boolean>(false);

  // Table Configs: Density Mode & Column Visibility Show/Hide
  const [densityMode, setDensityMode] = useState<'compact' | 'detailed'>('detailed');
  const [showColumnSettings, setShowColumnSettings] = useState<boolean>(false);
  const [showFilters, setShowFilters] = useState<boolean>(true); // collapsed on mobile by default via CSS
  const [visibleColumns, setVisibleColumns] = useState<string[]>([
    'checkbox',
    'watchlist',
    'symbol',
    'ltp',
    'distance',
    'width',
    'setup',
    'rr',
    'signals',
    'score',
    'action'
  ]);

  // Watchlist & Pins (stored in localStorage)
  const [watchlist, setWatchlist] = useState<Record<string, WatchlistItemState>>({});
  const watchlistRef = useRef(watchlist);
  watchlistRef.current = watchlist;
  const [showWatchlistOnly, setShowWatchlistOnly] = useState<boolean>(false);

  // P1-1: Preset & Active Filter state
  const [activePreset, setActivePreset] = useState<string>('default');
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState<boolean>(false);

  const applyPreset = useCallback((presetKey: string) => {
    setActivePreset(presetKey);
    // Baseline reset so presets are mutually exclusive rather than cumulative
    setMinPrice('20');
    setMaxPrice('');
    setMinWidth('');
    setMaxWidth('');
    setSelectedSector('ALL');
    setMarketCapCategory('ALL');
    setSearchQuery('');
    setPage(1);

    if (presetKey === 'default') {
      setMinScore('');
      setMaxScore('');
      setMode('ALL');
      setShowWatchlistOnly(false);
      setUniverse('NIFTY_FNO');
      setMarket('NSE');
    } else if (presetKey === 'high-conviction') {
      setMinScore('75');
      setMaxScore('');
      setMode('ALL');
      setShowWatchlistOnly(false);
    } else if (presetKey === 'narrow-cpr') {
      setMinScore('');
      setMaxScore('');
      setMode('NARROW');
      setShowWatchlistOnly(false);
    } else if (presetKey === 'watchlist') {
      setMinScore('');
      setMaxScore('');
      setMode('ALL');
      setShowWatchlistOnly(true);
    }
  }, []);

  const clearAllFilters = useCallback(() => {
    setActivePreset('default');
    setMinScore('');
    setMaxScore('');
    setMinPrice('20');
    setMaxPrice('');
    setMinWidth('');
    setMaxWidth('');
    setMode('ALL');
    setShowWatchlistOnly(false);
    setSelectedSector('ALL');
    setMarketCapCategory('ALL');
    setSearchQuery('');
    setUniverse('NIFTY_FNO');
    setMarket('NSE');
    setPage(1);
  }, []);

  const activeFilters = useMemo(() => {
    const list: Array<{ id: string; label: string; value: string; onRemove: () => void }> = [];
    if (universe !== 'NIFTY_FNO') {
      list.push({ id: 'universe', label: 'Universe', value: universe, onRemove: () => setUniverse('NIFTY_FNO') });
    }
    if (market !== 'NSE') {
      list.push({ id: 'market', label: 'Exchange', value: market, onRemove: () => setMarket('NSE') });
    }
    if (selectedSector !== 'ALL') {
      list.push({ id: 'sector', label: 'Sector', value: selectedSector, onRemove: () => setSelectedSector('ALL') });
    }
    if (marketCapCategory !== 'ALL') {
      list.push({ id: 'marketCap', label: 'Cap', value: marketCapCategory, onRemove: () => setMarketCapCategory('ALL') });
    }
    if (minScore) {
      list.push({ id: 'minScore', label: 'Score ≥', value: minScore, onRemove: () => setMinScore('') });
    }
    if (maxScore) {
      list.push({ id: 'maxScore', label: 'Score ≤', value: maxScore, onRemove: () => setMaxScore('') });
    }
    if (minPrice && minPrice !== '20') {
      list.push({ id: 'minPrice', label: 'Price ≥', value: `₹${minPrice}`, onRemove: () => setMinPrice('20') });
    }
    if (maxPrice) {
      list.push({ id: 'maxPrice', label: 'Price ≤', value: `₹${maxPrice}`, onRemove: () => setMaxPrice('') });
    }
    if (minWidth) {
      list.push({ id: 'minWidth', label: 'Width ≥', value: `${minWidth}%`, onRemove: () => setMinWidth('') });
    }
    if (maxWidth) {
      list.push({ id: 'maxWidth', label: 'Width ≤', value: `${maxWidth}%`, onRemove: () => setMaxWidth('') });
    }
    if (mode !== 'ALL') {
      list.push({ id: 'mode', label: 'Signal', value: mode, onRemove: () => setMode('ALL') });
    }
    if (showWatchlistOnly) {
      list.push({ id: 'watchlist', label: 'Filter', value: 'Starred Only', onRemove: () => setShowWatchlistOnly(false) });
    }
    if (searchQuery.trim()) {
      list.push({ id: 'search', label: 'Search', value: searchQuery.trim(), onRemove: () => setSearchQuery('') });
    }
    return list;
  }, [universe, market, selectedSector, marketCapCategory, minScore, maxScore, minPrice, maxPrice, minWidth, maxWidth, mode, showWatchlistOnly, searchQuery]);

  // Auto Refresh Mode
  const [refreshInterval, setRefreshInterval] = useState<string>('Off'); // Off, 5m, 15m, 30m

  // Auto Refresh Logic
  const autoRefreshRef = useRef<NodeJS.Timeout | null>(null);
  const activeRequestRef = useRef<number>(0);
  // Auto Refresh Logic is moved down

  const [lastRefreshedAt, setLastRefreshedAt] = useState<number>(() => Date.now());

  // KPI Bar Stats
  const [latency, setLatency] = useState<number>(0);
  const [overnightMetrics, setOvernightMetrics] = useState<OvernightScanMetrics | null>(null);

  // Comparison Multi-Select
  const [compareSymbols, setCompareSymbols] = useState<string[]>([]);

  // Main Scanned Data
  const [results, setResults] = useState<ScannedStock[]>(() => _cachedResults || []);
  const [indexResults, setIndexResults] = useState<Array<{
    symbol: string;
    direction: 'LONG' | 'SHORT';
    score: number | null;
    confidence?: number | null;
    classification: string;
    signalType?: 'CALL_BUY' | 'PUT_BUY' | 'NO_TRADE';
    entry: number | null;
    stopLoss: number | null;
    target: number | null;
    riskReward?: string | null;
    signalDate: string;
    signalTime: string;
    scanType?: string;
    reasons?: string[];
    regime?: { trend: string; volatility: string; adjustment: number } | null;
    optionSuggestion?: Record<string, unknown> | null;
  }>>([]);
  const [indexMarketRegime, setIndexMarketRegime] = useState<{
    trend: string;
    volatility: string;
    score?: number;
  } | null>(null);
  const [topStocks, setTopStocks] = useState<ScannedStock[]>([]);
  const [total, setTotal] = useState<number>(() => _cachedTotal || 0);
  const [universeCount, setUniverseCount] = useState<number>(0);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [isLoading, setIsLoading] = useState<boolean>(() => !_cachedResults);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [lastRefreshed, setLastRefreshed] = useState<string>('');

  // Custom Filters

  const [insightCounts, setInsightCounts] = useState<{ strongBuy: number; breakoutReady: number; avoid: number }>(() => _cachedInsights || {
    strongBuy: 0,
    breakoutReady: 0,
    avoid: 0,
  });

  // Server-side full-universe heatmap sector breakdown (from insights.heatmapSectors).
  // When populated this replaces the page-limited client-side aggregation in heatmapGridData.
  interface ServerHeatmapCell {
    count: number;
    avgScore: number;
    symbols: string[];
    topStock: string;
    topStockScore: number;
  }
  const [serverHeatmap, setServerHeatmap] = useState<Record<string, {
    strongBuy: ServerHeatmapCell;
    breakout: ServerHeatmapCell;
    bullish: ServerHeatmapCell;
    bearish: ServerHeatmapCell;
    watch: ServerHeatmapCell;
    total: ServerHeatmapCell;
  }> | null>(null);

  // persistent scan runs log
  const [scanHistoryLog, setScanHistoryLog] = useState<HistoryLog[]>([]);
  const [showLogsList, setShowLogsList] = useState<boolean>(false);

  // Quick Analyze Drawer State & Tab Selection
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [showHelp, setShowHelp] = useState<boolean>(false);
  const [drawerStock, setDrawerStock] = useState<ScannedStock | null>(null);

  // Heatmap Mobile/Click Tooltip State
  const [activeHeatmapTooltip, setActiveHeatmapTooltip] = useState<{ sector: string; signal: string } | null>(null);
  const [selectedRowIndex, setSelectedRowIndex] = useState<number>(-1);

  // Click outside to dismiss active heatmap tooltip
  useEffect(() => {
    if (!activeHeatmapTooltip) return;
    const handleOutsideClick = () => {
      setActiveHeatmapTooltip(null);
    };
    window.addEventListener('click', handleOutsideClick);
    return () => window.removeEventListener('click', handleOutsideClick);
  }, [activeHeatmapTooltip]);

  const getTelemetryState = () => {
    const parts = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false
    }).formatToParts(new Date());
    const h = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
    const m = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
    const t = h * 100 + m;

    if (t < BTST_HHMM.preOpen) return { label: 'CLOSED', color: 'bg-bg-secondary' };
    if (t >= BTST_HHMM.preOpen && t < BTST_HHMM.marketOpen) return { label: 'PRESESSION', color: 'bg-accent-amber' };
    if (t >= BTST_HHMM.marketOpen && t < BTST_HHMM.discoveryStart) return { label: 'LIVE', color: 'bg-accent-blue' };
    if (t >= BTST_HHMM.discoveryStart && t < BTST_HHMM.discoveryEnd) return { label: 'ACTIVE', color: 'bg-accent-green animate-pulse' };
    if (t >= BTST_HHMM.discoveryEnd && t < BTST_HHMM.marketClose) return { label: 'FROZEN', color: 'bg-accent-purple' };
    return { label: 'CLOSED', color: 'bg-bg-secondary' };
  };
  const telState = getTelemetryState();

  /** INDEX mode: site-wide cash session — PRESESSION 09:00–09:15, LIVE 09:15–15:30. */
  const getIndexTelemetryState = () => {
    const parts = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    }).formatToParts(new Date());
    const h = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
    const m = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
    const t = h * 100 + m;
    if (t < BTST_HHMM.preOpen) return { label: 'CLOSED', color: 'bg-bg-secondary' };
    if (t >= BTST_HHMM.preOpen && t < BTST_HHMM.marketOpen) {
      return { label: 'PRESESSION', color: 'bg-accent-amber' };
    }
    if (t >= BTST_HHMM.marketOpen && t < BTST_HHMM.marketClose) {
      return { label: 'LIVE', color: 'bg-accent-green animate-pulse' };
    }
    return { label: 'CLOSED', color: 'bg-accent-purple' };
  };
  const indexTelState = getIndexTelemetryState();
  const btstDiscoveryOpen = isBtstDiscoveryOpen();
  const indexVisibleResults = filterIndexRowsForDisplay(indexResults, btstDiscoveryOpen);
  const indexBtstHiddenCount = indexResults.length - indexVisibleResults.length;
  const indexActiveCount = indexVisibleResults.filter((r) => r.classification !== 'IGNORE').length;
  const indexIgnoreCount = indexVisibleResults.filter((r) => r.classification === 'IGNORE').length;

  // List of all column definitions for Show/Hide Checklist
  const COLUMN_DEFS = [
    { key: 'checkbox', label: 'Select Checkbox' },
    { key: 'watchlist', label: 'Watchlist Controls' },
    { key: 'symbol', label: 'Symbol & Sector' },
    { key: 'ltp', label: 'LTP & Change' },
    { key: 'distance', label: 'Distance to TC/BC' },
    { key: 'width', label: 'CPR Width %' },
    { key: 'setup', label: 'Trade setup (Entry/SL/Tgt)' },
    { key: 'rr', label: 'Model Risk Reward Ratio' },
    { key: 'signals', label: 'Active Signals' },
    { key: 'score', label: 'Score & Confluence' },
    { key: 'direction', label: 'Direction' },
    { key: 'action', label: 'Inspection Action' },
    { key: 'signalTime', label: 'Signal Time' },
    { key: 'gap', label: 'Gap %' },
    { key: 'move', label: 'Move %' },
    { key: 'confidence', label: 'Confluence Score' },
    { key: 'exit', label: 'Exit / Status' }
  ];

  // Debounce search query input (300ms)
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
      setPage(1);
    }, 300);
    return () => clearTimeout(handler);
  }, [searchQuery]);

  // Sync state to memory cache
  useEffect(() => {
    if (results.length > 0) {
      _cachedResults = results;
      _cachedTotal = total;
      _cachedScannedAt = scannedAt;
      _cachedInsights = insightCounts;
    }
  }, [results, total, scannedAt, insightCounts]);

  // Load Watchlist, Server Settings, and Column configurations on mount
  useEffect(() => {
    fetchDeduped('/api/watchlist')
      .then(res => res.json())
      .then(data => {
        if (!data.error) setWatchlist(data);
      })
      .catch(err => console.error('Failed to load watchlist:', err));

    fetchDeduped('/api/settings')
      .then(res => res.json())
      .then(data => {
        if (data.success && data.settings) {
          const s = data.settings;
          if (s.bypassBtst !== undefined) {
            localStorage.setItem('cpr_settings_bypass_btst', s.bypassBtst ? 'true' : 'false');
            setBtstBypassActive(!!s.bypassBtst);
          }
          if (s.defaultUniverse) localStorage.setItem('cpr_settings_default_universe', s.defaultUniverse);
          if (s.autoRefresh) localStorage.setItem('cpr_settings_auto_refresh', s.autoRefresh);
          if (s.minPrice !== undefined) localStorage.setItem('cpr_settings_min_price', s.minPrice.toString());
          if (s.minVolume !== undefined) localStorage.setItem('cpr_settings_min_volume', s.minVolume.toString());
        }
      })
      .catch(err => console.error('Failed to sync settings from server:', err));

    const savedColumns = localStorage.getItem('cpr_scanner_columns');
    if (savedColumns) {
      try {
        setVisibleColumns(JSON.parse(savedColumns));
      } catch (err) {
        console.error('Failed to parse visible columns:', err);
      }
    }

    const savedDensity = localStorage.getItem('cpr_scanner_density');
    if (savedDensity) {
      setDensityMode(savedDensity as 'compact' | 'detailed');
    }
  }, []);

  useEffect(() => {
    if (scannerMode !== 'CPR') {
      setVisibleColumns(['checkbox', 'watchlist', 'symbol', 'ltp', 'setup', 'direction', 'signalTime', 'score', 'gap', 'move', 'confidence', 'exit']);
    } else {
      const savedColumns = localStorage.getItem('cpr_scanner_columns');
      if (savedColumns) {
        try {
          const parsed = JSON.parse(savedColumns);
          if (Array.isArray(parsed) && parsed.length > 0) {
            setVisibleColumns(parsed);
          } else {
            setVisibleColumns(['checkbox', 'watchlist', 'symbol', 'ltp', 'distance', 'width', 'setup', 'rr', 'signals', 'score']);
          }
        } catch {
          setVisibleColumns(['checkbox', 'watchlist', 'symbol', 'ltp', 'distance', 'width', 'setup', 'rr', 'signals', 'score']);
        }
      } else {
        setVisibleColumns(['checkbox', 'watchlist', 'symbol', 'ltp', 'distance', 'width', 'setup', 'rr', 'signals', 'score']);
      }
    }
  }, [scannerMode]);

  const saveWatchlistSettings = useCallback((updated: Record<string, WatchlistItemState>) => {
    setWatchlist(updated);
    localStorage.setItem('cpr_watchlist_v2', JSON.stringify(updated));
  }, []);

  const handleToggleColumn = (key: string) => {
    let updated: string[];
    if (visibleColumns.includes(key)) {
      updated = visibleColumns.filter(c => c !== key);
    } else {
      updated = [...visibleColumns, key];
    }
    setVisibleColumns(updated);
    localStorage.setItem('cpr_scanner_columns', JSON.stringify(updated));
  };

  const toggleDensityMode = () => {
    const next = densityMode === 'detailed' ? 'compact' : 'detailed';
    setDensityMode(next);
    localStorage.setItem('cpr_scanner_density', next);
  };

  // Toggle watchlist configurations (Star, Pin, Notify). Uses a ref so rapid
  // clicks always see the latest snapshot without stale-closure races.
  const handleToggleWatchlistState = useCallback(async (symbol: string, key: keyof WatchlistItemState) => {
    const updated = { ...watchlistRef.current };
    const current = updated[symbol]
      ? { ...updated[symbol]! }
      : { starred: false, pinned: false, notify: false };
    current[key] = !current[key];

    if (!current.starred && !current.pinned && !current.notify) {
      delete updated[symbol];
    } else {
      updated[symbol] = current;
    }

    watchlistRef.current = updated;
    saveWatchlistSettings(updated);

    try {
      if (!updated[symbol]) {
        await fetch(`/api/watchlist?symbol=${symbol}`, { method: 'DELETE' });
      } else {
        await fetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbol,
            starred: current.starred,
            pinned: current.pinned,
            notify: current.notify,
          }),
        });
      }
    } catch (err) {
      console.error('Failed to sync watchlist with DB:', err);
    }

    showToast(`${symbol} watchlist settings updated`, 'success');
  }, [saveWatchlistSettings, showToast]);

  // Fetch History Run logs
  const fetchHistoryRuns = useCallback(async () => {
    try {
      const res = await fetchDeduped('/api/scanner/history');
      if (res.ok) {
        const data = await res.json();
        setScanHistoryLog(data.results);
      }
    } catch (err) {
      console.error('Failed to load history runs:', err);
    }
  }, []);

  // Main Fetch Function
  const fetchScannerData = useCallback(async (silent = false) => {
    // INDEX mode has its own fetch effect + API — never fall through to CPR/BTST.
    if (scannerMode === 'INDEX') return;

    // Show spinner on every non-silent fetch.
    // The useState initializer handles the mount case: if cache exists it starts
    // with isLoading=false, so no flicker. On explicit "Scan Market" we always
    // want the full loading indicator.
    if (!silent) setIsLoading(true);
    const requestId = ++activeRequestRef.current;
    const startFetchTime = Date.now();
    try {
      if (scannerMode === 'BTST' || scannerMode === 'STBT' || scannerMode === 'OVERNIGHT') {
        const bypassVal = typeof window !== 'undefined' ? localStorage.getItem('cpr_settings_bypass_btst') === 'true' : false;
        setBtstBypassActive(bypassVal);
        // Advanced Engine via /api/btst adapter (OvernightService → UI DTO)
        const res = await fetchDeduped(`/api/btst?universe=${universe}${bypassVal ? '&bypass=true' : ''}`);
        if (!res.ok) throw new Error('Failed to retrieve live BTST/STBT signals');
        const data = await res.json();

        if (requestId !== activeRequestRef.current) return;

        setExecutionWindowOpen(data.executionWindowOpen ?? true);
        setCachedResult(data.cachedResult ?? false);
        setScannedAt(data.scannedAt || '');
        setIsDegraded(!!data.degraded);
        setOvernightMetrics(data.metrics || null);

        // Filter by direction based on scannerMode
        const allResults: Array<{
          symbol: string;
          ltp: number;
          longScore: number;
          shortScore: number;
          tag: 'LONG' | 'SHORT' | 'NEUTRAL_CONFLICT' | 'WEAK';
          signals: string[];
          entry: number;
          sl: number;
          target: number;
          rr: string;
          sector: string;
          marketCap: number;
          expectedGap: number;
          expectedMove: number;
          gapConfidence: number;
          exitStrategy: string;
          scoreBreakdown?: ScannedStock['scoreBreakdown'];
          optionSuggestion?: ScannedStock['optionSuggestion'];
          vpaBreakdown?: VpaBreakdownView;
          classification?: string;
        }> = data.results || [];

        const filtered = allResults.filter(r => {
          if (scannerMode === 'BTST') return r.tag === 'LONG';
          if (scannerMode === 'STBT') return r.tag === 'SHORT';
          return r.tag === 'LONG' || r.tag === 'SHORT' || r.tag === 'NEUTRAL_CONFLICT';
        });

        const scanTimeLabel = data.scannedAt
          ? new Intl.DateTimeFormat('en-IN', {
              timeZone: 'Asia/Kolkata',
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
              hour12: true,
            }).format(new Date(data.scannedAt))
          : '—';

        const mapped: ScannedStock[] = filtered.map((sig, idx) => {
          const overnightCls =
            sig.classification ||
            sig.signals?.find((s) =>
              /^(STRONG_|BTST_|STBT_|WATCH|IGNORE|NEUTRAL_CONFLICT)/.test(s)
            );
          const base = {
            id: `btst-live-${idx}`,
            symbol: sig.symbol,
            date: new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().split('T')[0],
            market: 'NSE' as const,
            sector: sig.sector || 'NIFTY50',
            // Overnight DTO uses entry as ltp proxy (no live LTP column persisted).
            price: sig.ltp,
            open: sig.ltp,
            volume: 0,
            avgVolume: 0,
            marketCap: sig.marketCap || 0,
            ltp: sig.ltp,
            pivot: 0,
            bc: 0,
            tc: 0,
            r1: 0,
            r2: 0,
            r3: 0,
            r4: 0,
            s1: 0,
            s2: 0,
            s3: 0,
            s4: 0,
            width: 0,
            classification: 'NORMAL' as const,
            signals: sig.signals,
            score: Math.max(sig.longScore, sig.shortScore),
            confidence: sig.gapConfidence ?? Math.max(sig.longScore, sig.shortScore),
            entry: sig.entry,
            sl: sig.sl,
            target: sig.target,
            rr: sig.rr || '1:2.0',
            createdAt: data.scannedAt || new Date().toISOString(),
            signalTime: scanTimeLabel,
            expectedGap: sig.expectedGap ?? null,
            expectedMove: sig.expectedMove ?? null,
            exitStrategy: sig.exitStrategy || 'EOD',
            rejectionReason: null,
            volumeRatio: 1,
            btstStatus: sig.tag,
            ...(overnightCls ? { btstClassification: overnightCls } : {}),
            ...(sig.scoreBreakdown !== undefined && { scoreBreakdown: sig.scoreBreakdown }),
            ...(sig.optionSuggestion !== undefined && { optionSuggestion: sig.optionSuggestion }),
            ...(sig.vpaBreakdown ? { vpaBreakdown: sig.vpaBreakdown } : {}),
          };
          // Dominant score still drives SL/Target side; btstStatus preserves NEUTRAL_CONFLICT.
          const direction = sig.longScore >= sig.shortScore ? 'LONG' : 'SHORT';
          return { ...base, direction: direction as 'LONG' | 'SHORT' };
        });
        // Apply watchlist Pinned priority layout & dynamic column sorting client-side
        const currentWatchlist = watchlistRef.current;
        mapped.sort((a, b) => {
          const pinA = currentWatchlist[a.symbol]?.pinned ? 1 : 0;
          const pinB = currentWatchlist[b.symbol]?.pinned ? 1 : 0;
          if (pinA !== pinB) return pinB - pinA; // pinned first
          
          let comparison = 0;
          if (sortField === 'score') {
            comparison = a.score - b.score;
            if (comparison === 0) {
              comparison = (a.confidence ?? 0) - (b.confidence ?? 0);
            }
          } else if (sortField === 'symbol') {
            comparison = a.symbol.localeCompare(b.symbol);
          } else if (sortField === 'ltp') {
            comparison = a.ltp - b.ltp;
          } else if (sortField === 'gap') {
            // STBT gaps are negative; rank by directional desirability (stronger move first)
            const aGap = a.expectedGap ?? 0;
            const bGap = b.expectedGap ?? 0;
            const aDir = a.direction === 'SHORT' || scannerMode === 'STBT' ? -aGap : aGap;
            const bDir = b.direction === 'SHORT' || scannerMode === 'STBT' ? -bGap : bGap;
            comparison = aDir - bDir;
          } else if (sortField === 'move') {
            const aMove = a.expectedMove ?? 0;
            const bMove = b.expectedMove ?? 0;
            const aDir = a.direction === 'SHORT' || scannerMode === 'STBT' ? -aMove : aMove;
            const bDir = b.direction === 'SHORT' || scannerMode === 'STBT' ? -bMove : bMove;
            comparison = aDir - bDir;
          } else if (sortField === 'confidence') {
            comparison = (a.confidence ?? 0) - (b.confidence ?? 0);
          }
          
          return sortOrder === 'desc' ? -comparison : comparison;
        });

        // Update KPI insights
        if (data.insights) {
          setInsightCounts({
            strongBuy: data.insights.strongBuy || 0,
            breakoutReady: data.insights.breakoutReady || 0,
            avoid: data.insights.avoid || 0,
          });
          if (data.insights.heatmapSectors) {
            setServerHeatmap(data.insights.heatmapSectors);
          }
        }

        setResults(mapped);
        setTotal(mapped.length);
        setTotalPages(1);
        setLatency(Date.now() - startFetchTime);
        setLastRefreshed(lastRefreshLabel(data.scannedAt));
        return;
      }

      const queryParams = new URLSearchParams({
        page: page.toString(),
        limit: limit.toString(),
        market,
        universe,
        mode,
        sortField,
        sortOrder,
        sector: selectedSector,
        marketCapCategory,
        ...(minPrice && { minPrice }),
        ...(maxPrice && { maxPrice }),
        ...(minScore && { minScore }),
        ...(maxScore && { maxScore }),
        ...(minWidth && { minWidth }),
        ...(maxWidth && { maxWidth }),
        ...(cprRelationshipFilter !== 'ALL' && { cprRelationship: cprRelationshipFilter }),
        ...(virginCprOnly && { virginCpr: 'true' }),
        ...(narrowCprOnly && { narrowCpr: 'true' }),
      });
      if (debouncedSearchQuery.trim()) {
        queryParams.set('search', debouncedSearchQuery.trim());
      }

      const res = await fetchDeduped(`/api/scanner?${queryParams.toString()}`);
      if (!res.ok) throw new Error('Failed to retrieve scanning coordinates');

      const data = await res.json();
      if (data.success) {
        if (requestId !== activeRequestRef.current) return;

        setExecutionWindowOpen(true);
        setCachedResult(false);
        setScannedAt(data.scannedAt || '');
        setIsDegraded(!!data.degraded);
        setOvernightMetrics(null);
        if (data.insights) {
          setInsightCounts(data.insights);
          if (data.insights.heatmapSectors) {
            setServerHeatmap(data.insights.heatmapSectors);
          }
        }
        let items = (data.results as ScannedStock[]).map((r) => {
          const dir =
            r.direction ||
            inferScannerBadgeDirection(r) ||
            (r.entry > 0
              ? inferCprJournalDirection({
                  entry: r.entry,
                  bc: r.bc,
                  tc: r.tc,
                  sl: r.sl,
                  target: r.target,
                })
              : undefined);
          return {
            ...r,
            direction: dir as 'LONG' | 'SHORT' | undefined,
          };
        });

        // Client-side watchlist only filter
        // H-14 fix: use watchlistRef.current so toggling stars/pins does not trigger duplicate network fetches
        const currentWatchlist = watchlistRef.current;
        if (showWatchlistOnly) {
          items = items.filter(r => currentWatchlist[r.symbol]?.starred);
        }

        // Apply watchlist Pinned priority layout logic & dynamic column sorting
        items.sort((a, b) => {
          const pinA = currentWatchlist[a.symbol]?.pinned ? 1 : 0;
          const pinB = currentWatchlist[b.symbol]?.pinned ? 1 : 0;
          if (pinA !== pinB) return pinB - pinA; // pinned first
          
          let comparison = 0;
          if (sortField === 'score') {
            comparison = a.score - b.score;
            if (comparison === 0) {
              comparison = (a.confidence ?? 0) - (b.confidence ?? 0);
            }
          } else if (sortField === 'symbol') {
            comparison = a.symbol.localeCompare(b.symbol);
          } else if (sortField === 'ltp') {
            comparison = a.ltp - b.ltp;
          } else if (sortField === 'width') {
            comparison = a.width - b.width;
          }
          
          return sortOrder === 'desc' ? -comparison : comparison;
        });

        setResults(items);
        setTotal(showWatchlistOnly ? items.length : data.total);
        setTotalPages(showWatchlistOnly ? Math.ceil(items.length / limit) : data.totalPages);
        if (data.universeCount) setUniverseCount(data.universeCount);
        setLatency(Date.now() - startFetchTime);
        setLastRefreshed(lastRefreshLabel(data.scannedAt));
      }
    } catch (err) {
      if (requestId !== activeRequestRef.current) return;
      if (scannerMode !== 'CPR') {
        setResults([]);
        setTotal(0);
      }
      
      // On failure, fall back to the local telemetry clock so we don't get stuck in the pre-session state
      if (scannerMode === 'CPR') {
        setExecutionWindowOpen(isMarketOpen());
      } else if (scannerMode === 'BTST' || scannerMode === 'STBT' || scannerMode === 'OVERNIGHT') {
        setExecutionWindowOpen(isBtstDiscoveryOpen());
      }
      
      showToast(err instanceof Error ? err.message : 'Scan query failed', 'error');
    } finally {
      if (requestId === activeRequestRef.current) {
        setIsLoading(false);
      }
    }
  }, [page, limit, market, universe, mode, sortField, sortOrder, selectedSector, marketCapCategory, minPrice, maxPrice, minScore, maxScore, minWidth, maxWidth, cprRelationshipFilter, virginCprOnly, narrowCprOnly, showWatchlistOnly, debouncedSearchQuery, showToast, scannerMode]);

  // Fetch Top opportunities
  const fetchTopOpportunities = useCallback(async () => {
    try {
      const res = await fetchDeduped(`/api/scanner/top?limit=4&market=${market}`);
      if (res.ok) {
        const data = await res.json();
        setTopStocks(data.results);
      }
    } catch (err) {
      console.error('Failed to load top opportunities:', err);
    }
  }, [market]);

  const fetchIndexData = useCallback(async (silent = false) => {
    if (!silent) setIsLoading(true);
    setOvernightMetrics(null); // clear stale BTST funnel strip when switching to INDEX mode
    const startFetchTime = Date.now();
    try {
      const res = await fetchDeduped('/api/index-scan');
      if (!res.ok) throw new Error('Failed to retrieve live INDEX signals');
      const data = await res.json();

      setExecutionWindowOpen(data.executionWindowOpen ?? true);
      setCachedResult(data.cachedResult ?? false);
      setScannedAt(data.scannedAt || '');
      setIsDegraded(!!data.degraded);
      setLatency(Date.now() - startFetchTime);
      setLastRefreshed(lastRefreshLabel(data.scannedAt));

      setIndexResults(data.results || []);
      setIndexMarketRegime(data.marketRegime ?? null);
      if (data.insights) {
        setInsightCounts({
          strongBuy: data.insights.strongBuy || 0,
          breakoutReady: data.insights.breakoutReady || 0,
          avoid: data.insights.avoid || 0,
        });
      }
      setTotal((data.results || []).length);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to retrieve live INDEX signals';
      if (!silent) showToast(message, 'error');
      setIndexResults([]);
    } finally {
      if (!silent) setIsLoading(false);
    }
  }, [showToast]);

  // Recalculate Scan runs
  const handleScanRefresh = useCallback(async () => {
    setIsRefreshing(true);
    showToast('Executing scanner algorithm...', 'info');
    const startFetchTime = Date.now();
    try {
      if (scannerMode === 'INDEX') {
        await fetchIndexData(true);
        setLatency(Date.now() - startFetchTime);
        showToast('Index scan complete.', 'success');
        if (refreshInterval !== 'Off') {
          setLastRefreshedAt(Date.now());
        }
        return;
      }

      if (isOvernightMode(scannerMode)) {
        await fetchScannerData(true);
        setLatency(Date.now() - startFetchTime);
        showToast('BTST/STBT discovery scan complete.', 'success');
        if (refreshInterval !== 'Off') {
          setLastRefreshedAt(Date.now());
        }
        return;
      }

      clearDedupedFetchCache('/api/scanner');
      clearDedupedFetchCache('/api/btst');
      clearDedupedFetchCache('/api/index-scan');

      const res = await fetch('/api/scanner/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ universe, market }),
      });

      if (res.status === 202) {
        const data = await res.json();
        setLatency(Date.now() - startFetchTime);
        showToast(data.message || 'Scan started — showing latest cached rows.', 'info');
        await fetchScannerData(true);
        fetchTopOpportunities();
        fetchHistoryRuns();
        if (refreshInterval !== 'Off') {
          setLastRefreshedAt(Date.now());
        }
        return;
      }

      if (!res.ok) throw new Error('Recalculation failed');
      const data = await res.json();
      if (data.success) {
        setLatency(Date.now() - startFetchTime);
        showToast(`Scan complete! Calculated ${data.count} opportunity targets.`, 'success');
        await fetchScannerData(true); // silent background load
        fetchTopOpportunities();
        fetchHistoryRuns();
        
        // Reset countdown clock
        if (refreshInterval !== 'Off') {
          setLastRefreshedAt(Date.now());
        }
      }
    } catch {
      showToast('Scan refresh error, check network connectivity.', 'error');
    } finally {
      setIsRefreshing(false);
    }
  }, [universe, market, refreshInterval, scannerMode, fetchScannerData, fetchIndexData, fetchTopOpportunities, fetchHistoryRuns, showToast]);

  const refreshActiveData = useCallback(async (silent = true) => {
    // Passive poll only — re-read latest DB/cache rows written by the background
    // cpr-scan cron (~every 5m). Full recompute + Telegram are cron-only;
    // explicit "Scan Market" still calls handleScanRefresh → /api/scanner/refresh.
    if (scannerMode === 'INDEX') {
      await fetchIndexData(silent);
      return;
    }
    await fetchScannerData(silent);
    if (scannerMode === 'CPR') {
      void fetchTopOpportunities();
    }
  }, [scannerMode, fetchIndexData, fetchScannerData, fetchTopOpportunities]);

  const isFirstMountRef = useRef(true);

  useEffect(() => {
    if (refreshInterval === 'Off') {
      if (autoRefreshRef.current) clearInterval(autoRefreshRef.current);
      return;
    }
    const ms = REFRESH_INTERVAL_MS[refreshInterval] ?? REFRESH_INTERVAL_MS['15m'];

    if (autoRefreshRef.current) clearInterval(autoRefreshRef.current);

    // Skip immediate invocation on initial mount since primary fetch effects are already loading.
    if (!isFirstMountRef.current) {
      void refreshActiveData(true).then(() => {
        setLastRefreshedAt(Date.now());
      });
    } else {
      isFirstMountRef.current = false;
    }

    autoRefreshRef.current = setInterval(() => {
      void refreshActiveData(true);
      setLastRefreshedAt(Date.now());
    }, ms);

    return () => {
      if (autoRefreshRef.current) clearInterval(autoRefreshRef.current);
    };
  }, [refreshInterval, refreshActiveData, scannerMode]);

  const hasFetchedRef = useRef(false);
  const [btstBypassActive, setBtstBypassActive] = useState(false);

  useEffect(() => {
    hasFetchedRef.current = false;
    // Drop prior mode's rows/pagination immediately so the spinner isn't
    // paired with stale CPR "207 stocks / page 21" while BTST/INDEX loads.
    setIsLoading(true);
    setResults([]);
    setIndexResults([]);
    setTotal(0);
    setTotalPages(1);
    setPage(1);
    setCachedResult(false);
    setScannedAt('');
    if (isOvernightMode(scannerMode) || scannerMode === 'INDEX') {
      // Avoid flashing "LIVE SCAN ACTIVE (Bypass…)" before the API responds.
      setExecutionWindowOpen(false);
    } else {
      setExecutionWindowOpen(true);
    }
    if (typeof window !== 'undefined') {
      setBtstBypassActive(localStorage.getItem('cpr_settings_bypass_btst') === 'true');
    }
  }, [scannerMode]);

  useEffect(() => {
    const shouldFastPoll = (mode: ScannerMode, totalMinutes: number) => {
      if (mode === 'INDEX') {
        return totalMinutes >= BTST_WINDOW_MINUTES.MARKET_OPEN
          && totalMinutes < BTST_WINDOW_MINUTES.MARKET_CLOSE;
      }
      if (isOvernightMode(mode)) {
        return totalMinutes >= BTST_WINDOW_MINUTES.DISCOVERY_START
          && totalMinutes < BTST_WINDOW_MINUTES.DISCOVERY_END;
      }
      return false;
    };

    const checkAndRefresh = async () => {
      const { totalMinutes } = getISTTimeParts(new Date());
      // INDEX first paint uses a dedicated non-silent fetchIndexData effect.
      if (scannerMode === 'INDEX' && !hasFetchedRef.current) {
        hasFetchedRef.current = true;
        return;
      }
      // On initial mount, primary fetch effects already own loading.
      // Only execute fast-poll on active window after initial mount.
      if (hasFetchedRef.current && shouldFastPoll(scannerMode, totalMinutes)) {
        await refreshActiveData(true);
      }
      hasFetchedRef.current = true;
    };

    void checkAndRefresh();
    const interval = setInterval(() => {
      void checkAndRefresh();
    }, 60_000);
    return () => clearInterval(interval);
  }, [refreshActiveData, scannerMode]);

  useEffect(() => {
    fetchScannerData();
  }, [fetchScannerData, debouncedSearchQuery]);

  useEffect(() => {
    if (scannerMode !== 'INDEX') return;
    // Non-silent so the INDEX spinner shows on first paint / mode switch.
    void fetchIndexData(false);
  }, [scannerMode, fetchIndexData]);

  useEffect(() => {
    fetchTopOpportunities();
    fetchHistoryRuns();
  }, [fetchTopOpportunities, fetchHistoryRuns]);

  const handleFilterChange = (type: 'universe' | 'market' | 'mode', value: string) => {
    setPage(1);
    if (type === 'universe') setUniverse(value as 'NIFTY50' | 'NIFTY200' | 'NIFTY_FNO' | 'ALL');
    if (type === 'market') setMarket(value as 'NSE' | 'BSE');
    if (type === 'mode') setMode(value);
  };

  const handleSort = (field: string) => {
    if (sortField === field) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortOrder('desc');
    }
    setPage(1);
  };

  // Open Quick Analyze Drawer & Load notes/history (history lazy-loaded on tab open)
  const handleOpenDrawer = useCallback(async (stock: ScannedStock) => {
    setDrawerStock(stock);
    setDrawerOpen(true);
  }, []);

  // Keyboard navigation across scanner rows (↑ / ↓ / Enter / Esc)
  useEffect(() => {
    const handleTableKeyDown = (e: KeyboardEvent) => {
      // Don't intercept if user is typing in an input, textarea, or select
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT')
      ) {
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedRowIndex((prev) => {
          const max = results.length - 1;
          if (max < 0) return -1;
          return prev < max ? prev + 1 : 0;
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedRowIndex((prev) => {
          const max = results.length - 1;
          if (max < 0) return -1;
          return prev > 0 ? prev - 1 : max;
        });
      } else if (e.key === 'Enter') {
        if (selectedRowIndex >= 0 && selectedRowIndex < results.length) {
          e.preventDefault();
          handleOpenDrawer(results[selectedRowIndex]);
        }
      } else if (e.key === 'Escape') {
        if (drawerOpen) {
          e.preventDefault();
          setDrawerOpen(false);
        } else if (selectedRowIndex !== -1) {
          setSelectedRowIndex(-1);
        }
      }
    };

    window.addEventListener('keydown', handleTableKeyDown);
    return () => window.removeEventListener('keydown', handleTableKeyDown);
  }, [results, selectedRowIndex, drawerOpen, handleOpenDrawer]);

  // Multi-stock compare selection (capped at 5)
  const handleToggleCompareCheckbox = useCallback((symbol: string) => {
    setCompareSymbols((prev) => {
      if (prev.includes(symbol)) {
        return prev.filter((s) => s !== symbol);
      }
      if (prev.length >= 5) {
        showToast('Maximum comparison basket size is 5 stocks.', 'info');
        return prev;
      }
      return [...prev, symbol];
    });
  }, [showToast]);

  const handleChartRedirect = useCallback((r: ScannedStock) => {
    const cprRecord = {
      id: r.id,
      high: r.price * 1.015,
      low: r.price * 0.985,
      close: r.ltp,
      pivot: r.pivot,
      bc: r.bc,
      tc: r.tc,
      r1: r.r1,
      r2: r.r2,
      r3: r.r3,
      r4: r.r4,
      s1: r.s1,
      s2: r.s2,
      s3: r.s3,
      s4: r.s4,
      width: r.width,
      classification: r.classification,
      trend: r.score >= 50 ? 'Bullish' : 'Bearish',
      createdAt: new Date().toISOString(),
      ltp: r.ltp,
    };
    sessionStorage.setItem('cpr_last_calculation', JSON.stringify(cprRecord));
    sessionStorage.setItem('cpr_last_saved', 'false');
    router.push('/calculate');
  }, [router]);

  const executeCompareRedirect = () => {
    if (compareSymbols.length === 0) return;
    router.push(`/compare?symbols=${compareSymbols.join(',')}`);
  };

  // Load past history run
  const handleLoadPastScan = (log: HistoryLog) => {
    showToast(`Loading scan run from ${formatIST(log.createdAt, { timeOnly: true })}`, 'info');
    if (log.filters.universe) setUniverse(log.filters.universe as 'NIFTY50' | 'NIFTY200' | 'NIFTY_FNO' | 'ALL');
    if (log.filters.market) setMarket(log.filters.market as 'NSE' | 'BSE');
    setShowLogsList(false);
    fetchScannerData();
  };

  // Mode-aware badges: CPR uses 0–100 Simple thresholds; overnight uses Advanced 0–130.
  // CPR strong/ready labels are direction-aware (Buy vs Sell); RANGE stays neutral.
  const _getRatingBadge = (
    score: number,
    stock?: Pick<ScannedStock, 'entry' | 'bc' | 'tc' | 'sl' | 'target' | 'direction' | 'signals'>
  ) => {
    const direction = stock ? inferScannerBadgeDirection(stock) : null;
    if (score >= thresholds.strong) {
      return (
        <Badge variant="purple" className="shadow-[0_0_10px_rgba(139,92,246,0.15)]">
          {cprRatingLabel('strong', direction, overnightMode)}
        </Badge>
      );
    }
    if (score >= thresholds.ready) {
      return (
        <Badge variant="green" className="shadow-[0_0_10px_rgba(16,185,129,0.15)]">
          {cprRatingLabel('ready', direction, overnightMode)}
        </Badge>
      );
    }
    if (score >= thresholds.watch) {
      return <Badge variant="amber" className="shadow-[0_0_10px_rgba(245,158,11,0.15)]">Watch</Badge>;
    }
    return <Badge variant="gray">Ignore</Badge>;
  };

  const _getRatingColorClass = (score: number) => {
    if (score >= thresholds.strong) return 'text-accent-purple border-accent-purple/30 bg-accent-purple/10';
    if (score >= thresholds.ready) return 'text-accent-green border-accent-green/30 bg-accent-green/10';
    if (score >= thresholds.watch) return 'text-accent-amber border-accent-amber/30 bg-accent-amber/10';
    return 'text-text-secondary border-border-tertiary bg-bg-tertiary';
  };

  // Heatmap Aggregator with Row and Column Totals
  //
  // Primary path: if the API returned insights.heatmapSectors (full-universe, server-computed),
  // project that directly into the same grid/colTotals shape the JSX expects — ensuring the
  // heatmap Breakout column total == the KPI tile's breakoutReady count on every page.
  //
  // Fallback path: build from the paginated `results` array (old behaviour, kept for
  // cache-served responses or any code path that does not yet return heatmapSectors).
  const heatmapGridData = useMemo(() => {
    // Column key is direction-neutral "Strong" (score tier), not "Strong Buy" —
    // SHORT setups use Strong Sell badges but share this heatmap bucket.
    const SIGNAL_KEYS = ['Strong', 'Breakout', 'Bullish', 'Bearish', 'Watch'] as const;
    type CellKey = typeof SIGNAL_KEYS[number];
    type Cell = { count: number; avgScore: number; symbols: string[]; topStock: string; topStockScore: number };

    const makeCell = (): Cell => ({ count: 0, avgScore: 0, symbols: [], topStock: '', topStockScore: 0 });
    const makeRow = (): Record<string, Cell> => ({
      'Strong': makeCell(),
      'Breakout': makeCell(),
      'Bullish': makeCell(),
      'Bearish': makeCell(),
      'Watch': makeCell(),
      'Total': makeCell(),
    });

    const grid: Record<string, Record<string, Cell>> = {};
    SECTORS_LIST.forEach(sec => { grid[sec] = makeRow(); });
    const colTotals: Record<string, Cell> = {
      'Strong': makeCell(),
      'Breakout': makeCell(),
      'Bullish': makeCell(),
      'Bearish': makeCell(),
      'Watch': makeCell(),
    };

    // ── Server path (full universe) ───────────────────────────────────────────
    if (serverHeatmap) {
      const serverKeyMap: Record<CellKey, 'strongBuy' | 'breakout' | 'bullish' | 'bearish' | 'watch'> = {
        'Strong': 'strongBuy',
        'Breakout': 'breakout',
        'Bullish': 'bullish',
        'Bearish': 'bearish',
        'Watch': 'watch',
      };

      for (const [sec, sectorData] of Object.entries(serverHeatmap)) {
        const canonicalSec = canonicalizeSector(sec);
        const gridSec = SECTORS_LIST.includes(canonicalSec) ? canonicalSec : 'Other';
        if (!grid[gridSec]) continue;
        const row = grid[gridSec];

        for (const cellKey of SIGNAL_KEYS) {
          const serverKey = serverKeyMap[cellKey];
          const cellData = sectorData[serverKey];
          if (!cellData || cellData.count === 0) continue;

          row[cellKey].count = cellData.count;
          row[cellKey].avgScore = cellData.avgScore;
          row[cellKey].symbols = cellData.symbols || [];
          row[cellKey].topStock = cellData.topStock || '';
          row[cellKey].topStockScore = cellData.topStockScore || 0;

          // Column Totals Accumulation
          const colTotal = colTotals[cellKey];
          colTotal.count += cellData.count;
          colTotal.avgScore = (colTotal.avgScore * (colTotal.count - cellData.count) + cellData.avgScore * cellData.count) / colTotal.count;
          colTotal.symbols = [...colTotal.symbols, ...(cellData.symbols || [])];
          if (cellData.topStockScore > colTotal.topStockScore) {
            colTotal.topStock = cellData.topStock;
            colTotal.topStockScore = cellData.topStockScore;
          }
        }
        
        // Handle Row Total for 'Total'
        const serverTotalCell = sectorData.total;
        if (serverTotalCell) {
          row['Total'].count = serverTotalCell.count;
          row['Total'].avgScore = serverTotalCell.avgScore || 0;
          row['Total'].symbols = serverTotalCell.symbols || [];
          row['Total'].topStock = serverTotalCell.topStock || '';
          row['Total'].topStockScore = serverTotalCell.topStockScore || 0;
        }
      }

      return { grid, colTotals };
    }

    // ── Client fallback path (current page only) ──────────────────────────────
    results.forEach(item => {
      const canonicalSec = canonicalizeSector(item.sector);
      const sec = SECTORS_LIST.includes(canonicalSec) ? canonicalSec : 'Other';
      if (!grid[sec]) return;

      const signals = item.signals;
      const score = item.score;
      let matchedAny = false;

      const checkAndAddCell = (cellKey: string) => {
        const cell = grid[sec][cellKey];
        cell.avgScore = (cell.avgScore * cell.count + score) / (cell.count + 1);
        cell.count += 1;
        cell.symbols.push(item.symbol);
        if (score > cell.topStockScore) {
          cell.topStock = item.symbol;
          cell.topStockScore = score;
        }

        // Column Total Increment
        const colTotal = colTotals[cellKey];
        colTotal.count += 1;
        colTotal.avgScore = (colTotal.avgScore * (colTotal.count - 1) + score) / colTotal.count;
        colTotal.symbols.push(item.symbol);
        if (score > colTotal.topStockScore) {
          colTotal.topStock = item.symbol;
          colTotal.topStockScore = score;
        }
        
        matchedAny = true;
      };

      if (score >= thresholds.strong) checkAndAddCell('Strong');
      if (score >= thresholds.ready && score < thresholds.strong) checkAndAddCell('Breakout');
      if (
        signals.includes('BULLISH') ||
        signals.includes('ABOVE_VWAP') ||
        (scannerMode !== 'CPR' && signals.includes('HIGHER_VALUE'))
      ) checkAndAddCell('Bullish');
      if (
        signals.includes('BEARISH') ||
        signals.includes('BELOW_VWAP') ||
        (scannerMode !== 'CPR' && signals.includes('LOWER_VALUE'))
      ) checkAndAddCell('Bearish');
      if (score >= thresholds.watch && score < thresholds.ready) checkAndAddCell('Watch');

      // Row Total Increment (Once per stock, if it matched at least one classification)
      if (matchedAny) {
        const rowTotal = grid[sec]['Total'];
        rowTotal.count += 1;
        rowTotal.symbols.push(item.symbol);
        rowTotal.avgScore = (rowTotal.avgScore * (rowTotal.count - 1) + score) / rowTotal.count;
        if (score > rowTotal.topStockScore) {
          rowTotal.topStock = item.symbol;
          rowTotal.topStockScore = score;
        }
      }
    });

    return { grid, colTotals };
  }, [serverHeatmap, results, scannerMode, thresholds.strong, thresholds.ready, thresholds.watch]);

  // V2 Scanner Insights
  const strongBuyCount = insightCounts.strongBuy;
  const breakoutReadyCount = insightCounts.breakoutReady;
  const watchlistCount = Object.keys(watchlist).filter(k => watchlist[k]?.starred).length;
  const avoidCount = insightCounts.avoid;

  // KPI calculations
  const totalActiveSignals = useMemo(() => {
    return results.reduce((sum, item) => sum + item.signals.length, 0);
  }, [results]);

  const averageUniverseScore = useMemo(() => {
    if (results.length === 0) return 0;
    return results.reduce((sum, item) => sum + item.score, 0) / results.length;
  }, [results]);

  const btstMetrics = useMemo(() => {
    if (!isOvernightMode(scannerMode) || results.length === 0) return { ready: 0, strong: 0, avgGap: 0, avgConf: 0 };
    let ready = 0, strong = 0, gapSum = 0, confSum = 0;
    results.forEach(r => {
      ready++;
      if (
        r.score >= ADVANCED_SCORE.STRONG ||
        r.btstClassification === 'STRONG_BTST' ||
        r.btstClassification === 'STRONG_STBT'
      ) {
        strong++;
      }
      gapSum += r.expectedGap || 0;
      confSum += r.confidence || 0;
    });
    return {
      ready,
      strong,
      avgGap: gapSum / results.length,
      avgConf: confSum / results.length
    };
  }, [results, scannerMode]);

  const indexMetrics = useMemo(() => {
    if (scannerMode !== 'INDEX' || indexResults.length === 0) {
      return { strong: 0, ready: 0, watch: 0, ignore: 0 };
    }
    let strong = 0, ready = 0, watch = 0, ignore = 0;
    for (const r of indexResults) {
      const cls = String(r.classification || '');
      if (cls === 'INDEX_STRONG') strong++;
      else if (cls === 'INDEX_READY') ready++;
      else if (cls === 'INDEX_WATCH') watch++;
      else ignore++;
    }
    return { strong, ready, watch, ignore };
  }, [indexResults, scannerMode]);

  // Countdown display calculation
  const getCountdownDisplay = () => {
    const partsForCountdown = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    }).formatToParts(new Date());
    const hForCountdown = parseInt(partsForCountdown.find(p => p.type === 'hour')?.value || '0', 10);
    const mForCountdown = parseInt(partsForCountdown.find(p => p.type === 'minute')?.value || '0', 10);

    const istDateStrForCountdown = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      weekday: 'long'
    }).format(new Date());
    const isWeekdayForCountdown = istDateStrForCountdown !== 'Saturday' && istDateStrForCountdown !== 'Sunday';

    const totalMinForCountdown = hForCountdown * 60 + mForCountdown;
    const targetMinForCountdown = BTST_WINDOW_MINUTES.DISCOVERY_START;

    if (isWeekdayForCountdown && totalMinForCountdown < targetMinForCountdown) {
      const minutesUntil = targetMinForCountdown - totalMinForCountdown;
      return minutesUntil >= 60 
        ? `Opens in ${Math.floor(minutesUntil / 60)}h ${minutesUntil % 60}m`
        : `Opens in ${minutesUntil}m`;
    }
    return '';
  };
  const countdownDisplay = getCountdownDisplay();

  return (
    <div className="space-y-6 relative pb-20 terminal-grid">
      
      {isOvernightMode(scannerMode) && <BtstStateBanner />}

      {/* Enterprise KPI & Telemetry Strip */}
      <ScannerKpiStrip
        scannerMode={scannerMode}
        universe={universe}
        totalActiveSignals={totalActiveSignals}
        averageUniverseScore={averageUniverseScore}
        isLoading={isLoading}
        isRefreshing={isRefreshing}
        latency={latency}
        btstMetrics={btstMetrics}
        indexMetrics={indexMetrics}
        strongBuyCount={strongBuyCount}
        breakoutReadyCount={breakoutReadyCount}
        watchlistCount={watchlistCount}
        avoidCount={avoidCount}
        topStocks={topStocks}
        overnightMetrics={overnightMetrics}
      />

      {/* V2 Dashboard Hero */}
      <div className="bg-bg-secondary border border-border-primary rounded-lg p-5 font-mono relative overflow-hidden select-none">
        <div className="absolute top-0 right-0 h-full w-1/3 opacity-[0.03] pointer-events-none select-none">
          <Radar className="h-full w-full stroke-[0.5] animate-pulse" />
        </div>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 relative z-10">
          <div className="space-y-1">
            <span className="text-[10px] text-accent-blue font-bold uppercase tracking-widest flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-accent-blue animate-pulse" />
              Automated Discovery Engine V3
            </span>
            <h1 className="text-xl md:text-2xl font-bold tracking-tight text-text-primary uppercase">
              {scannerMode === 'BTST' ? 'BTST Discovery Engine' : 
               scannerMode === 'STBT' ? 'STBT Discovery Engine' :
               scannerMode === 'OVERNIGHT' ? 'Overnight Meta Scanner' :
               scannerMode === 'INDEX' ? 'Index Signal Scanner' :
               'CPR Opportunity Scanner'}
            </h1>
            <p className="text-xs text-text-secondary max-w-2xl leading-relaxed">
              {isOvernightMode(scannerMode)
                ? 'Auto-scans indices, evaluates 6 critical price-action rules for overnight momentum, and ranks targets dynamically using V3 scoring calibrations.'
                : 'Auto-scans NSE F\u0026O universe, evaluates 11 critical CPR rules, and ranks targets dynamically using dynamic filters, heatmap matrixes, and V3 scoring calibrations.'}
            </p>
          </div>
          {isDegraded && (
            <div className="flex items-center">
              <Badge variant="amber" className="gap-1 animate-pulse border-amber-500/30 text-amber-500 bg-amber-500/10">
                <AlertTriangle className="h-3 w-3" />
                Data Degraded (DB Offline)
              </Badge>
            </div>
          )}
          
          <div className="flex flex-wrap items-center gap-2">
            {/* Auto refresh display countdown info */}
            <div className="bg-bg-primary border border-border-primary/80 rounded-lg px-2.5 py-1.5 text-[10px] flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-3">
                <Clock size={12} className="text-text-tertiary" />
                <div className="space-y-0.5 leading-none">
                  <span className="block text-[8px] text-text-tertiary uppercase">
                    {scannerMode === 'CPR' ? 'Last Scan' : 'Last Refresh'}
                  </span>
                  <span className="font-bold text-text-primary">{lastRefreshed || '—'}</span>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <RefreshCw size={12} className="text-text-tertiary" />
                <div className="space-y-0.5 leading-none">
                  <span className="block text-[8px] text-text-tertiary uppercase">
                    {scannerMode === 'CPR' ? 'Next Scan' : 'Next Refresh'}
                  </span>
                  <span className="font-bold text-text-primary">
                    <AutoRefreshCountdownLabel
                      refreshInterval={refreshInterval}
                      lastRefreshedAt={lastRefreshedAt}
                    />
                  </span>
                </div>
              </div>
              <select
                value={refreshInterval}
                onChange={(e) => {
                  const value = e.target.value;
                  setRefreshInterval(value);
                  localStorage.setItem('cpr_settings_auto_refresh', value);
                }}
                className="bg-bg-secondary border border-border-secondary text-text-secondary font-bold focus:outline-none cursor-pointer p-1 rounded-lg text-[9px]"
              >
                <option value="Off">Interval: Off</option>
                <option value="5m">5m</option>
                <option value="15m">15m</option>
                <option value="30m">30m</option>
              </select>
            </div>
            
            {/* P1-3: Auto-Refresh Status Badge */}
            <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-bg-secondary border border-border-secondary text-[10px] font-mono text-text-secondary select-none">
              {isRefreshing ? (
                <span className="w-1.5 h-1.5 rounded-full bg-accent-blue animate-ping" />
              ) : refreshInterval !== 'Off' ? (
                <span className="w-1.5 h-1.5 rounded-full bg-accent-green animate-pulse" />
              ) : null}
              <span>
                Last scanned: {lastRefreshed ? `${lastRefreshed} IST` : '—'} · Auto-refresh: {refreshInterval}
              </span>
            </div>

            {/* P1-7: Print Toolbar Button */}
            <Button
              onClick={() => window.print()}
              size="sm"
              variant="secondary"
              className="flex items-center gap-1.5 text-[10px] h-9 no-print"
              title="Print or export PDF of current scanner results"
              aria-label="Print or export PDF"
            >
              <Printer size={13} />
              <span className="hidden md:inline">Print</span>
            </Button>

            <Button
              onClick={() => setShowLogsList(!showLogsList)}
              size="sm"
              variant="secondary"
              className="text-[10px] h-9 no-print"
            >
              Scan Run Logs ({scanHistoryLog.length})
            </Button>
            
            <Button
              onClick={handleScanRefresh}
              disabled={isRefreshing}
              size="sm"
              variant="primary"
              className="flex items-center gap-2 h-9"
            >
              <RefreshCw size={13} className={isRefreshing ? 'animate-spin' : ''} />
              {isRefreshing ? 'Scanning...' : 'Scan Market'}
            </Button>
          </div>
        </div>
      </div>

      {/* Quick Filter Presets Bar */}
      <div className="bg-surface-panel border border-border-default rounded-lg p-3">
        <ScannerQuickPresets
          scannerMode={scannerMode}
          onSetScannerMode={setScannerMode}
          minScore={minScore}
          onSetMinScore={setMinScore}
          narrowCprOnly={narrowCprOnly}
          onToggleNarrowCprOnly={setNarrowCprOnly}
          signalMode={mode}
          onSetSignalMode={(m) => handleFilterChange('mode', m)}
          onResetFilters={() => {
            setMinScore('');
            setNarrowCprOnly(false);
            setMode('ALL');
          }}
        />
      </div>

      {/* Persistence history runs panel */}
      {showLogsList && (
        <Card title="Scanner Run History Log" icon={<Clock size={14} className="text-accent-blue" />}>
          {scanHistoryLog.length === 0 ? (
            <p className="text-xs text-text-secondary font-mono">No past logs stored in database.</p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 font-mono text-[11px]">
              {scanHistoryLog.map((log) => (
                <div 
                  key={log.id} 
                  className="bg-bg-secondary/60 border border-border-primary hover:border-border-secondary p-3 rounded-lg cursor-pointer transition-colors"
                  onClick={() => handleLoadPastScan(log)}
                >
                  <div className="flex justify-between font-bold text-text-primary">
                    <span>Scan Run #{log.id.slice(-4)}</span>
                    <span className="text-accent-blue">{log.resultCount} matched</span>
                  </div>
                  <div className="text-text-secondary mt-1.5 space-y-1">
                    <div>Filters: {log.filters.universe || 'ALL'} | {log.filters.market || 'NSE'}</div>
                    <div>Execution time: {log.durationMs}ms</div>
                    <div className="text-[10px] text-text-tertiary truncate">Top tickers: {log.topSymbols}</div>
                    <div className="text-[9px] text-text-tertiary border-t border-border-primary/50 pt-1 mt-1">
                      {formatIST(log.createdAt, { includeTime: true })}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* Sector Signal Heatmap Grid — stock/CPR only; INDEX has no sector universe */}
      {scannerMode !== 'INDEX' && (() => {
        const totalSectorStocks = SECTORS_LIST.reduce((acc, sec) => acc + (heatmapGridData.grid[sec]?.Total?.count || 0), 0);
        const heatmapSubtitle = totalSectorStocks > 0
          ? (results.length > 0 && results.length !== totalSectorStocks
              ? `Displaying ${totalSectorStocks} stocks across ${SECTORS_LIST.length} sectors (${results.length} setups in active scanner view)`
              : `Displaying ${totalSectorStocks} stocks across ${SECTORS_LIST.length} sectors`)
          : undefined;

        return (
        <Card
          title="Market Sector Concentration Heatmap"
          subtitle={heatmapSubtitle}
          icon={<LayoutGrid size={14} className="text-accent-blue" />}
        >
        {results.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center font-mono select-none">
            <LayoutGrid size={32} className="text-accent-blue/30 mb-2 animate-pulse" />
            <p className="text-xs text-text-primary font-bold">Heatmap Empty</p>
            <p className="text-[9px] text-text-secondary mt-1 max-w-[280px]">
              No stocks match the filters to populate sector concentrations.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto lg:overflow-visible">
            <table className="w-full text-left border-collapse font-mono text-[10px] select-none text-center whitespace-nowrap">
              <thead>
                <tr className="border-b border-border-primary bg-bg-secondary text-text-secondary uppercase">
                  <th className="p-2.5 text-left w-36">Sector</th>
                  <th className="p-2.5">Strong (&gt;={thresholds.strong})</th>
                  <th className="p-2.5">Ready ({thresholds.ready}-{thresholds.strong - 1})</th>
                  <th className="p-2.5">Bullish</th>
                  <th className="p-2.5">Bearish</th>
                  <th className="p-2.5">Watch ({thresholds.watch}-{thresholds.ready - 1})</th>
                  <th className="p-2.5 bg-bg-primary text-text-primary">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-primary/50">
                {SECTORS_LIST.map(sectorName => {
                  const row = heatmapGridData.grid[sectorName] || {};
                  return (
                    <tr key={sectorName} className="hover:bg-bg-tertiary/20">
                      <td className="p-2.5 font-bold text-text-primary text-left bg-bg-secondary/10">{sectorName}</td>
                      {Object.keys(row).filter(k => k !== 'Total').map(sig => {
                        const cell = row[sig];
                        const count = cell.count;

                        let bgClass = 'bg-transparent';
                        let textClass = 'text-text-tertiary';
                        let chipColorClass = 'bg-slate-700 text-slate-300';
                        if (count > 0) {
                          textClass = 'text-text-primary font-bold';
                          if (sig === 'Strong' || sig === 'Breakout') {
                            bgClass = count >= 3 ? 'bg-accent-purple/30' : 'bg-accent-purple/10';
                            chipColorClass = 'bg-violet-900/60 text-violet-200 border border-violet-500/30';
                          } else if (sig === 'Bullish') {
                            bgClass = count >= 3 ? 'bg-accent-green/30' : 'bg-accent-green/10';
                            chipColorClass = 'bg-emerald-900/60 text-emerald-200 border border-emerald-500/30';
                          } else if (sig === 'Bearish') {
                            bgClass = count >= 3 ? 'bg-accent-red/30' : 'bg-accent-red/10';
                            chipColorClass = 'bg-red-900/60 text-red-200 border border-red-500/30';
                          } else {
                            bgClass = count >= 3 ? 'bg-accent-amber/30' : 'bg-accent-amber/10';
                            chipColorClass = 'bg-amber-900/60 text-amber-200 border border-amber-500/30';
                          }
                        }

                        return (
                          <td
                            key={sig}
                            className={`border-l border-border-primary/30 transition-all ${bgClass} ${textClass}`}
                            style={{ verticalAlign: 'top', padding: 0, position: 'relative' }}
                          >
                            {count === 0 ? (
                              <div className="p-2.5 text-center text-text-tertiary">0</div>
                            ) : (
                              <div
                                className="group p-2 cursor-pointer"
                                style={{ minWidth: 90 }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setActiveHeatmapTooltip(prev => 
                                    prev?.sector === sectorName && prev?.signal === sig ? null : { sector: sectorName, signal: sig }
                                  );
                                }}
                              >
                                {/* Count badge */}
                                <div className="text-sm font-extrabold mb-1 text-center">{count}</div>
                                {/* Stock chips — show all, wrap */}
                                <div className="flex flex-wrap gap-0.5 justify-center">
                                  {cell.symbols.map((sym: string) => (
                                    <span
                                      key={sym}
                                      className={`inline-block px-1 py-0 rounded text-[7px] font-bold tracking-tight ${chipColorClass}`}
                                    >
                                      {sym}
                                    </span>
                                  ))}
                                </div>
                                {/* Hover tooltip showing avg score */}
                                <div
                                  className={`absolute z-50 bottom-full left-1/2 -translate-x-1/2 mb-1.5 pointer-events-none ${
                                    activeHeatmapTooltip?.sector === sectorName && activeHeatmapTooltip?.signal === sig
                                      ? 'block'
                                      : 'hidden group-hover:block'
                                  }`}
                                  style={{ minWidth: 160 }}
                                >
                                  <div className="bg-slate-900 border border-slate-600 rounded-lg p-2.5 shadow-2xl text-left">
                                    <div className="text-[9px] text-slate-400 font-semibold uppercase mb-1">{sig} — {sectorName}</div>
                                    <div className="text-[9px] text-slate-300 mb-1.5">Avg Score: <span className="font-bold text-white">{cell.avgScore.toFixed(0)}</span> | Top: <span className="font-bold text-yellow-300">{cell.topStock || 'N/A'}</span></div>
                                    <div className="flex flex-wrap gap-0.5">
                                      {cell.symbols.map((sym: string) => (
                                        <span key={sym} className={`inline-block px-1.5 py-0.5 rounded text-[8px] font-bold ${chipColorClass}`}>{sym}</span>
                                      ))}
                                    </div>
                                  </div>
                                  <div className="w-2 h-2 bg-slate-900 border-b border-r border-slate-600 rotate-45 mx-auto -mt-1" />
                                </div>
                              </div>
                            )}
                          </td>
                        );
                      })}
                      {/* Row Total */}
                      <td
                        className="p-2.5 border-l border-border-primary font-bold bg-bg-secondary/35 text-text-primary"
                      >
                        <div className="text-sm font-extrabold">{row.Total?.count || 0}</div>
                        {(row.Total?.count || 0) > 0 && (
                          <div className="text-[8px] text-text-secondary mt-0.5">
                            Avg: {row.Total?.avgScore?.toFixed(0) || 0}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {/* Column Totals Row */}
                <tr className="bg-bg-secondary border-t-2 border-border-primary font-bold text-text-primary text-[10px]">
                  <td className="p-2.5 text-left font-bold bg-bg-primary/20">TOTALS</td>
                  {Object.keys(heatmapGridData.colTotals).map(sig => {
                    const colTotal = heatmapGridData.colTotals[sig];
                    return (
                      <td
                        key={sig}
                        className="p-2.5 border-l border-border-primary/30"
                      >
                        <div className="text-sm font-extrabold">{colTotal.count}</div>
                        {colTotal.count > 0 && (
                          <div className="text-[8px] text-text-secondary mt-0.5">
                            Avg: {colTotal.avgScore.toFixed(0)}
                          </div>
                        )}
                      </td>
                    );
                  })}
                  <td className="p-2.5 border-l border-border-primary text-accent-blue font-extrabold bg-bg-primary/30">
                    <div className="text-sm">
                      {SECTORS_LIST.reduce((sum, sec) => sum + (heatmapGridData.grid[sec]?.Total?.count || 0), 0)}
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
        </Card>
        );
      })()}

      {/* Main Terminal Scanner Controls and Table */}
      <Card 
        title="Active Scanner Board" 
        icon={<Radar size={14} className="text-accent-blue" />}
        headerAction={
          <div className="flex flex-wrap items-center gap-1">
            <Button
                onClick={() => {
                  if (scannerMode === 'CPR') setScannerMode('BTST');
                  else if (scannerMode === 'BTST') setScannerMode('STBT');
                  else if (scannerMode === 'STBT') setScannerMode('OVERNIGHT');
                  else if (scannerMode === 'OVERNIGHT') setScannerMode('INDEX');
                  else setScannerMode('CPR');
                }}
                size="sm"
                variant="secondary"
                className={`text-[10px] h-7 font-bold ${scannerMode !== 'CPR' ? (scannerMode === 'BTST' ? 'bg-accent-green/20 text-accent-green border border-accent-green/50' : scannerMode === 'STBT' ? 'bg-accent-red/20 text-accent-red border border-accent-red/50' : scannerMode === 'OVERNIGHT' ? 'bg-accent-blue/20 text-accent-blue border border-accent-blue/50' : 'bg-accent-purple/20 text-accent-purple border border-accent-purple/50') : ''}`}
              >
                Mode: {scannerMode}
              </Button>
            <Button
              onClick={() => setShowHelp(true)}
              size="sm"
              variant="ghost"
              className="text-[10px] h-7 px-2 text-text-tertiary hover:text-accent-blue"
              title="How this system works"
            >
              <Info size={14} />
            </Button>

            <Button
              onClick={toggleDensityMode}
              size="sm"
              variant="ghost"
              className="text-[10px] h-7"
            >
              Density: {densityMode === 'detailed' ? 'Detailed' : 'Compact'}
            </Button>
            <div className="relative">
              <Button
                onClick={() => setShowColumnSettings(!showColumnSettings)}
                size="sm"
                variant="ghost"
                className="text-[10px] h-7 flex items-center gap-1.5"
              >
                Columns
              </Button>
              {showColumnSettings && (
                <div className="absolute right-0 mt-1.5 w-[200px] bg-bg-secondary border border-border-secondary p-3 rounded shadow-lg z-30 font-mono text-[10px] space-y-2">
                  <div className="font-bold text-text-primary border-b border-border-primary pb-1 flex justify-between items-center">
                    <span>Show/Hide Columns</span>
                    <button onClick={() => setShowColumnSettings(false)} className="text-text-tertiary hover:text-text-primary">
                      <X size={10} />
                    </button>
                  </div>
                  <div className="space-y-1.5 max-h-[180px] overflow-y-auto pr-1">
                    {COLUMN_DEFS.filter(c => c.key !== 'checkbox' && c.key !== 'action').map(col => (
                      <label key={col.key} className="flex items-center gap-2 cursor-pointer text-text-secondary hover:text-text-primary">
                        <input
                          type="checkbox"
                          checked={visibleColumns.includes(col.key)}
                          onChange={() => handleToggleColumn(col.key)}
                          className="rounded text-accent-blue cursor-pointer"
                        />
                        <span>{col.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          
          {/* V2/V3 Advanced Filters board */}
          <div className="bg-bg-primary/50 border border-border-primary rounded font-mono text-xs">
            {/* Filter header — always visible, toggle on mobile */}
            <div
              className="flex items-center justify-between px-4 py-3 cursor-pointer select-none"
              onClick={() => setShowFilters(v => !v)}
            >
              <span className="font-semibold text-text-primary flex items-center gap-1.5 uppercase text-[10px] tracking-wider">
                <Activity size={13} className="text-accent-blue" />
                Filters
                {results.length > 0 && (
                  <span className="ml-2 px-1.5 py-0.5 rounded-full bg-accent-blue/15 text-accent-blue text-[8px] font-bold border border-accent-blue/20">
                    {results.length} stocks
                  </span>
                )}
              </span>
              <div className="flex items-center gap-2">
                {/* Quick active filter pills */}
                {universe !== 'NIFTY_FNO' && <span className="hidden sm:inline px-1.5 py-0.5 rounded bg-accent-amber/10 text-accent-amber text-[8px] border border-accent-amber/20">{universe}</span>}
                {selectedSector !== 'ALL' && <span className="hidden sm:inline px-1.5 py-0.5 rounded bg-accent-purple/10 text-accent-purple text-[8px] border border-accent-purple/20">{selectedSector}</span>}
                <ChevronRight
                  size={13}
                  className={`text-text-tertiary transition-transform duration-200 ${showFilters ? 'rotate-90' : ''}`}
                />
              </div>
            </div>

            {/* Collapsible filter body */}
            {showFilters && (
              <div className="px-4 pb-4 space-y-3 border-t border-border-primary/40">
                {/* P1-1: Presets Bar & Active Filter Chips */}
                <div className="pt-3 pb-2 border-b border-border-primary/30 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-text-tertiary uppercase font-bold">Filter Presets:</span>
                    <select
                      aria-label="Filter presets"
                      value={activePreset}
                      onChange={(e) => applyPreset(e.target.value)}
                      className="bg-bg-secondary border border-border-secondary text-text-primary px-2.5 py-1 rounded text-[11px] font-mono focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none cursor-pointer"
                    >
                      <option value="default">Default</option>
                      <option value="high-conviction">High Conviction (Score ≥ 75)</option>
                      <option value="narrow-cpr">Narrow CPR Only</option>
                      <option value="watchlist">Watchlist Symbols</option>
                    </select>
                  </div>

                  {/* Active filter pills */}
                  {activeFilters.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[9px] text-text-tertiary font-bold uppercase mr-1">Active ({activeFilters.length}):</span>
                      {activeFilters.map((f) => (
                        <span
                          key={f.id}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-accent-blue/10 border border-accent-blue/30 text-accent-blue text-[10px] font-mono font-medium"
                        >
                          <span>{f.label} {f.value}</span>
                          <button
                            type="button"
                            onClick={f.onRemove}
                            className="hover:text-white rounded-full p-0.5 focus:outline-none"
                            title={`Remove ${f.label}`}
                            aria-label={`Remove filter ${f.label}`}
                          >
                            <X size={10} />
                          </button>
                        </span>
                      ))}
                      <button
                        type="button"
                        onClick={clearAllFilters}
                        className="text-[10px] text-accent-red hover:underline ml-1 font-bold uppercase tracking-wider"
                      >
                        Clear all
                      </button>
                    </div>
                  )}
                </div>

                {/* Primary Filters Row (Always Visible) */}
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 pt-1">
                  {/* Universe */}
                  <div className="flex flex-col gap-1">
                    <span className="text-[10px] text-text-tertiary uppercase">Universe</span>
                    <select
                      aria-label="Universe filter"
                      value={universe}
                      onChange={(e) => handleFilterChange('universe', e.target.value)}
                      className="bg-bg-secondary border border-border-secondary text-text-primary px-2.5 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none cursor-pointer text-[11px]"
                    >
                      <option value="NIFTY50">Nifty 50 {universeCount > 0 && universe === 'NIFTY50' ? `(${universeCount})` : '(50)'}</option>
                      <option value="NIFTY200">Nifty 200</option>
                      <option value="NIFTY_FNO">NSE F&amp;O {universeCount > 0 && universe === 'NIFTY_FNO' ? `(${universeCount})` : '(182)'}</option>
                      <option value="ALL">All Stocks</option>
                    </select>
                  </div>

                  {/* Market */}
                  <div className="flex flex-col gap-1">
                    <span className="text-[10px] text-text-tertiary uppercase">Exchange</span>
                    <select
                      aria-label="Exchange filter"
                      value={market}
                      onChange={(e) => handleFilterChange('market', e.target.value)}
                      className="bg-bg-secondary border border-border-secondary text-text-primary px-2.5 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none cursor-pointer text-[11px]"
                    >
                      <option value="NSE">NSE (India)</option>
                      <option value="BSE">BSE (India)</option>
                    </select>
                  </div>

                  {/* Sector */}
                  <div className="flex flex-col gap-1">
                    <span className="text-[10px] text-text-tertiary uppercase">Sector</span>
                    <select
                      aria-label="Sector filter"
                      value={selectedSector}
                      onChange={(e) => setSelectedSector(e.target.value)}
                      className="bg-bg-secondary border border-border-secondary text-text-primary px-2.5 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none cursor-pointer text-[11px]"
                    >
                      <option value="ALL">All Sectors</option>
                      {SECTORS_LIST.map(sec => (
                        <option key={sec} value={sec}>{sec}</option>
                      ))}
                    </select>
                  </div>

                  {/* Market Cap Category */}
                  <div className="flex flex-col gap-1">
                    <span className="text-[10px] text-text-tertiary uppercase">Market Cap</span>
                    <select
                      aria-label="Market cap filter"
                      value={marketCapCategory}
                      onChange={(e) => setMarketCapCategory(e.target.value)}
                      className="bg-bg-secondary border border-border-secondary text-text-primary px-2.5 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none cursor-pointer text-[11px]"
                    >
                      <option value="ALL">All Sizes</option>
                      <option value="LARGE">Large Cap (&gt;20k Cr)</option>
                      <option value="MID">Mid Cap (5k-20k Cr)</option>
                      <option value="SMALL">Small Cap (&lt;5k Cr)</option>
                    </select>
                  </div>

                  {/* Quick Search */}
                  <div className="flex flex-col gap-1 col-span-2 sm:col-span-1">
                    <span className="text-[10px] text-text-tertiary uppercase">Quick Search</span>
                    <div className="relative">
                      <input
                        type="text"
                        aria-label="Quick search symbol or sector"
                        placeholder="Symbol, Sector..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        className="bg-bg-secondary border border-border-secondary text-text-primary pl-8 pr-3 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none w-full text-[11px]"
                      />
                      <Search size={12} className="absolute left-2.5 top-2.5 text-text-tertiary" />
                    </div>
                  </div>
                </div>

                {/* P1-1: Collapsible Advanced Filters */}
                <details
                  open={advancedFiltersOpen}
                  onToggle={(e) => setAdvancedFiltersOpen((e.target as HTMLDetailsElement).open)}
                  className="group pt-2 border-t border-border-primary/20"
                >
                  <summary className="cursor-pointer text-[11px] font-bold text-text-secondary hover:text-text-primary flex items-center justify-between py-1.5 select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-blue rounded">
                    <div className="flex items-center gap-1.5 uppercase tracking-wider">
                      <SlidersHorizontal size={12} className="text-accent-blue" />
                      <span>Advanced Filters</span>
                      <span className="text-[9px] text-text-tertiary font-normal">(Price, Score, Width, Signal)</span>
                    </div>
                    <ChevronRight size={12} className="text-text-tertiary transition-transform group-open:rotate-90" />
                  </summary>

                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 pt-3 mt-1">
                    {/* Price Range */}
                    <div className="flex flex-col gap-1">
                      <span className="text-[10px] text-text-tertiary uppercase">Price Min/Max</span>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          aria-label="Minimum price"
                          placeholder="Min"
                          value={minPrice}
                          onChange={(e) => setMinPrice(e.target.value)}
                          className="bg-bg-secondary border border-border-secondary text-text-primary px-2 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none w-1/2 text-[11px]"
                        />
                        <input
                          type="number"
                          aria-label="Maximum price"
                          placeholder="Max"
                          value={maxPrice}
                          onChange={(e) => setMaxPrice(e.target.value)}
                          className="bg-bg-secondary border border-border-secondary text-text-primary px-2 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none w-1/2 text-[11px]"
                        />
                      </div>
                    </div>

                    {/* Score Range */}
                    <div className="flex flex-col gap-1">
                      <span className="text-[10px] text-text-tertiary uppercase">Score Min/Max</span>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          aria-label="Minimum score"
                          placeholder="Min"
                          value={minScore}
                          onChange={(e) => setMinScore(e.target.value)}
                          className="bg-bg-secondary border border-border-secondary text-text-primary px-2 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none w-1/2 text-[11px]"
                        />
                        <input
                          type="number"
                          aria-label="Maximum score"
                          placeholder="Max"
                          value={maxScore}
                          onChange={(e) => setMaxScore(e.target.value)}
                          className="bg-bg-secondary border border-border-secondary text-text-primary px-2 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none w-1/2 text-[11px]"
                        />
                      </div>
                    </div>

                    {/* Width Range */}
                    <div className="flex flex-col gap-1">
                      <span className="text-[10px] text-text-tertiary uppercase">Width % Min/Max</span>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          aria-label="Minimum CPR width"
                          step="0.01"
                          placeholder="Min"
                          value={minWidth}
                          onChange={(e) => setMinWidth(e.target.value)}
                          className="bg-bg-secondary border border-border-secondary text-text-primary px-2 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none w-1/2 text-[11px]"
                        />
                        <input
                          type="number"
                          aria-label="Maximum CPR width"
                          step="0.01"
                          placeholder="Max"
                          value={maxWidth}
                          onChange={(e) => setMaxWidth(e.target.value)}
                          className="bg-bg-secondary border border-border-secondary text-text-primary px-2 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none w-1/2 text-[11px]"
                        />
                      </div>
                    </div>

                    {/* Active Signal */}
                    <div className="flex flex-col gap-1">
                      <span className="text-[10px] text-text-tertiary uppercase">Active Signal</span>
                      <select
                        aria-label="Active signal mode"
                        value={mode}
                        onChange={(e) => handleFilterChange('mode', e.target.value)}
                        className="bg-bg-secondary border border-border-secondary text-text-primary px-2.5 py-1.5 rounded focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none cursor-pointer text-[11px]"
                      >
                        <option value="ALL">All Signals</option>
                        <option value="NARROW">Narrow CPR</option>
                        <option value="WIDE">Wide CPR</option>
                        <option value="NORMAL">Normal CPR</option>
                        <option value="BULLISH">Bullish Bias</option>
                        <option value="BEARISH">Bearish Bias</option>
                        <option value="INSIDE">Inside CPR</option>
                        <option value="BREAKOUT">Breakout</option>
                        <option value="VIRGIN">Virgin CPR</option>
                        <option value="GAP_UP">Gap Up</option>
                        <option value="GAP_DOWN">Gap Down</option>
                        <option value="VOLUME_SPIKE">Volume Spike</option>
                        <option value="MOMENTUM">Momentum</option>
                        <option value="INSIDE_VALUE">Inside Value</option>
                        <option value="HIGHER_VALUE">Higher Value</option>
                        <option value="LOWER_VALUE">Lower Value</option>
                        <option value="HOT_ZONE">Hot Zone</option>
                        <option value="HP_INSIDE_CPR">HP Inside CPR</option>
                        <option value="HP_OUTSIDE_CPR">HP Outside CPR</option>
                        <option value="HP_ASC_CPR">HP Ascending CPR</option>
                        <option value="HP_DESC_CPR">HP Descending CPR</option>
                        <option value="HP_RTP">HP RTP (Slope Match)</option>
                        <option value="HP_HP_RTP">HP HP-RTP (200 SMA Cross)</option>
                        <option value="HP_DIRECT_UP">HP Direct Up</option>
                        <option value="HP_DIRECT_DOWN">HP Direct Down</option>
                        <option value="HP_REVERSAL_UP">HP Reversal Up</option>
                        <option value="HP_REVERSAL_DOWN">HP Reversal Down</option>
                        <option value="HP_CAM_BULL_BIAS">HP Camarilla Bullish Bias</option>
                        <option value="HP_CAM_BEAR_BIAS">HP Camarilla Bearish Bias</option>
                      </select>
                    </div>

                    {/* Starred Only */}
                    <div className="flex items-end gap-2">
                      <button
                        type="button"
                        aria-label="Show starred only"
                        onClick={() => { setShowWatchlistOnly(!showWatchlistOnly); setPage(1); }}
                        className={`flex items-center justify-center gap-1.5 w-full py-2 rounded border text-[11px] font-bold transition-all focus-visible:ring-2 focus-visible:ring-accent-blue focus-visible:outline-none ${
                          showWatchlistOnly
                            ? 'bg-accent-amber/10 border-accent-amber/30 text-accent-amber'
                            : 'bg-bg-secondary border-border-secondary text-text-secondary hover:text-text-primary'
                        }`}
                      >
                        <Star size={12} fill={showWatchlistOnly ? 'currentColor' : 'none'} />
                        Starred Only
                      </button>
                    </div>
                  </div>
                </details>

                {/* Advanced CPR Filters */}
                <div className="mt-4 border border-border-primary/50 rounded overflow-hidden">
                  <button 
                    className="w-full flex items-center justify-between p-3 bg-bg-secondary/30 hover:bg-bg-secondary/50 text-text-primary text-sm font-semibold transition-colors"
                    onClick={() => setAdvancedCprCollapsed(!advancedCprCollapsed)}
                  >
                    <span>Advanced CPR</span>
                    <span className="text-text-tertiary text-xs">
                      {advancedCprCollapsed ? '▼ Show' : '▲ Hide'}
                    </span>
                  </button>
                  
                  {!advancedCprCollapsed && (
                    <div className="p-3 bg-bg-secondary/10 grid grid-cols-2 md:grid-cols-4 gap-3 border-t border-border-primary/50">
                      <div className="flex flex-col gap-1.5">
                        <label className="text-[10px] text-text-tertiary uppercase font-semibold">Value Relationship</label>
                        <select 
                          className="w-full bg-bg-tertiary border border-border-primary rounded px-2 py-1.5 text-xs text-text-primary focus:outline-none focus:border-brand-primary"
                          value={cprRelationshipFilter}
                          onChange={(e) => setCprRelationshipFilter(e.target.value)}
                        >
                          <option value="ALL">All Relationships</option>
                          <option value="HIGHER_VALUE">Higher Value</option>
                          <option value="LOWER_VALUE">Lower Value</option>
                          <option value="INSIDE_VALUE">Inside Value</option>
                          <option value="OVERLAPPING">Overlapping</option>
                        </select>
                      </div>

                      <div className="flex items-center gap-2 pt-5">
                        <input 
                          type="checkbox" 
                          id="virginCpr"
                          className="rounded border-border-primary bg-bg-tertiary text-brand-primary focus:ring-brand-primary focus:ring-1"
                          checked={virginCprOnly}
                          onChange={(e) => setVirginCprOnly(e.target.checked)}
                        />
                        <label htmlFor="virginCpr" className="text-xs text-text-primary cursor-pointer">Virgin CPR Only</label>
                      </div>

                      <div className="flex items-center gap-2 pt-5">
                        <input 
                          type="checkbox" 
                          id="narrowCpr"
                          className="rounded border-border-primary bg-bg-tertiary text-brand-primary focus:ring-brand-primary focus:ring-1"
                          checked={narrowCprOnly}
                          onChange={(e) => setNarrowCprOnly(e.target.checked)}
                        />
                        <label htmlFor="narrowCpr" className="text-xs text-text-primary cursor-pointer">Narrow CPR Only</label>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* BTST / INDEX Telemetry Panel */}
          {scannerMode !== 'CPR' && (
            <div className="bg-bg-primary/30 border border-border-primary rounded p-4 font-mono text-xs flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-2 text-[10px] uppercase font-bold text-text-secondary">
                <Activity size={13} className="text-accent-blue" />
                Live Telemetry
              </div>
              {scannerMode === 'INDEX' ? (
                <div className="flex flex-wrap items-center gap-4 text-[11px]">
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Session:</span>
                    <div className="flex items-center gap-1">
                      <span className={`h-2 w-2 rounded-full ${indexTelState.color}`} />
                      <span className="font-bold text-text-primary uppercase">
                        {indexTelState.label}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Regime:</span>
                    <span className="font-bold text-text-primary uppercase">
                      {indexMarketRegime
                        ? `${indexMarketRegime.trend} / ${indexMarketRegime.volatility}`
                        : '—'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Active:</span>
                    <span className="font-bold text-accent-blue">{indexActiveCount}</span>
                  </div>
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Ignore:</span>
                    <span className="font-bold text-accent-red">{indexIgnoreCount}</span>
                  </div>
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Rows:</span>
                    <span className="font-bold text-text-primary">{indexVisibleResults.length}</span>
                    {indexBtstHiddenCount > 0 && (
                      <span className="text-[9px] text-text-tertiary normal-case font-normal">
                        ({indexBtstHiddenCount} BTST hidden until {BTST_CLOCK.discoveryStart})
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Session Close:</span>
                    <span className="font-bold text-text-primary">{BTST_CLOCK.marketClose} IST</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-text-tertiary">Latency:</span>
                    <span className="font-bold text-accent-green">{latency}ms</span>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-4 text-[11px]">
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Discovery State:</span>
                    <div className="flex items-center gap-1">
                      <span className={`h-2 w-2 rounded-full ${telState.color}`} />
                      <span className="font-bold text-text-primary uppercase">
                        {telState.label}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Candidates:</span>
                    <span className="font-bold text-accent-blue">{results.length}</span>
                  </div>
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Rejected:</span>
                    <span className="font-bold text-accent-red">{results.filter(r => r.rejectionReason).length}</span>
                  </div>
                  <div className="flex items-center gap-1.5 border-r border-border-primary/50 pr-4">
                    <span className="text-text-tertiary">Freeze Time:</span>
                    <span className="font-bold text-text-primary">{BTST_CLOCK.discoveryEnd} IST</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-text-tertiary">Latency:</span>
                    <span className="font-bold text-accent-green">{latency}ms</span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Weekend Banner */}
          {isWeekend && (
            <div className="rounded-lg px-4 py-3 mb-4 flex items-center gap-3 bg-red-500/10 border border-red-500/30">
              <span className="text-lg">🛑</span>
              <p className="text-sm font-medium text-red-400 font-mono">
                {scannerMode === 'CPR' || scannerMode === 'INDEX'
                  ? `Markets closed. See you Monday at ${BTST_CLOCK.marketOpen} IST.`
                  : `Markets closed. See you Monday at ${BTST_CLOCK.discoveryStart} IST.`}
              </p>
            </div>
          )}

          {/* Window Status Banner */}
          {scannerMode !== 'CPR' && !isWeekend && (
            <>
              {!executionWindowOpen && (
                <div className={`
                  rounded-lg px-4 py-3 mb-4 flex items-center gap-3 font-mono
                  ${cachedResult 
                    ? 'bg-amber-500/10 border border-amber-500/30' 
                    : 'bg-blue-500/10 border border-blue-500/30'}
                `}>
                  <span className="text-lg">
                    {cachedResult ? '🕐' : '⏳'}
                  </span>
                  <div>
                    <p className={`text-sm font-medium ${
                      cachedResult ? 'text-amber-400' : 'text-blue-400'
                    }`}>
                      {cachedResult
                        ? `Showing cached scan from ${scannedAt}`
                        : scannerMode === 'INDEX'
                          ? `Index Scanner — Pre-session ${BTST_CLOCK.preOpen}–${BTST_CLOCK.marketOpen}, live ${BTST_CLOCK.marketOpen}–${BTST_CLOCK.marketClose} IST${countdownDisplay ? ` (${countdownDisplay})` : ''}`
                          : btstBypassActive
                            ? `⚡ BTST/STBT Bypass Mode Active — Scans running outside ${BTST_CLOCK.discoveryStart} IST window`
                            : `BTST/STBT Scanner — Activates at ${BTST_CLOCK.discoveryStart} IST${countdownDisplay ? ` (${countdownDisplay})` : ''}`
                      }
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {cachedResult
                        ? scannerMode === 'INDEX'
                          ? `Next live scan at market open (${BTST_CLOCK.marketOpen} IST)`
                          : `Next live scan today at ${BTST_CLOCK.discoveryStart}–${BTST_CLOCK.discoveryEnd} IST`
                        : 'Results will appear here automatically when window opens'
                      }
                    </p>
                  </div>
                </div>
              )}

              {executionWindowOpen && (
                <div className={`rounded-lg px-4 py-3 mb-4 flex 
                  items-center gap-3 font-mono ${
                    scannerMode === 'INDEX' && indexTelState.label !== 'LIVE'
                      ? 'bg-amber-500/10 border border-amber-500/30'
                      : 'bg-green-500/10 border border-green-500/30'
                  }`}>
                  <span className={`animate-pulse ${
                    scannerMode === 'INDEX' && indexTelState.label !== 'LIVE'
                      ? 'text-amber-400'
                      : 'text-green-400'
                  }`}>●</span>
                  <p className={`text-sm font-medium ${
                    scannerMode === 'INDEX' && indexTelState.label !== 'LIVE'
                      ? 'text-amber-400'
                      : 'text-green-400'
                  }`}>
                    {scannerMode === 'INDEX'
                      ? (indexTelState.label === 'LIVE'
                          ? `LIVE SCAN ACTIVE — cash session ${BTST_CLOCK.marketOpen}–${BTST_CLOCK.marketClose} IST`
                          : indexTelState.label === 'PRESESSION'
                            ? `PRE-SESSION — live opens at ${BTST_CLOCK.marketOpen} IST${btstBypassActive ? ' (bypass may force scan)' : ''}`
                            : `OUTSIDE CASH SESSION — live window is ${BTST_CLOCK.marketOpen}–${BTST_CLOCK.marketClose} IST${btstBypassActive ? ' (bypass/testing)' : ''}`)
                      : `LIVE SCAN ACTIVE — ${BTST_CLOCK.discoveryStart} IST Window Open${btstBypassActive ? ' (Bypass/Testing Mode)' : ''}`}
                  </p>
                </div>
              )}
            </>
          )}

          {/* Results Table & Pagination Container */}
          {(executionWindowOpen || cachedResult) && (
            <>
              {/* Results Table */}
              <div className="overflow-x-auto border border-border-primary rounded bg-bg-secondary/20">
                {isLoading ? (
                  <div className="flex flex-col items-center justify-center py-24 font-mono">
                    <div className="h-8 w-8 rounded-full border-2 border-accent-blue border-t-transparent animate-spin mb-4" />
                    <span className="text-xs text-text-secondary animate-pulse">Running quantitative analysis...</span>
                  </div>
                ) : (scannerMode === 'INDEX' ? indexVisibleResults.length === 0 : results.length === 0) ? (
                  scannerMode === 'INDEX' && indexBtstHiddenCount > 0 ? (
                    <div className="flex flex-col items-center justify-center py-24 text-center font-mono select-none">
                      <Clock size={48} className="text-accent-purple/40 mb-3" />
                      <p className="text-xs text-text-primary font-bold">BTST awaiting discovery window</p>
                      <p className="text-[9px] text-text-secondary mt-1 max-w-[320px]">
                        Null-score BTST rows are hidden until {BTST_CLOCK.discoveryStart} IST (closing liquidity). INTRA signals will appear when CPR bias is present.
                      </p>
                    </div>
                  ) : showWatchlistOnly ? (
                    <div className="flex flex-col items-center justify-center py-24 text-center font-mono select-none">
                      <Star size={48} className="text-accent-amber/40 mb-3 animate-pulse" />
                      <p className="text-xs text-text-primary font-bold">Watchlist Empty</p>
                      <p className="text-[9px] text-text-secondary mt-1 max-w-[280px]">
                        No starred stocks in your selection. Click the ★ icon next to any ticker to monitor it here.
                      </p>
                    </div>
                  ) : scannerMode !== 'CPR' ? (
                    <BtstEmptyState
                      mode={scannerMode}
                      overnightMetrics={overnightMetrics}
                      onResetFilters={clearAllFilters}
                      onViewLogs={() => setShowLogsList(true)}
                    />
                  ) : (
                    <div className="flex flex-col items-center justify-center py-20 px-4 text-center font-mono select-none bg-surface-panel/40 rounded-xl border border-border-default/60 my-6 max-w-md mx-auto">
                      {/* P1-2: Dedicated Empty State Card */}
                      <SearchX size={44} className="text-accent-blue/50 mb-3" />
                      <h3 className="text-sm text-text-primary font-bold uppercase tracking-wider">No qualifying setups today</h3>
                      <p className="text-[11px] text-text-secondary mt-2 leading-relaxed">
                        No stocks currently qualify under the active filter criteria. Possible causes: market is outside session hours, filter thresholds (price, score, width) are too tight, or scan window is inactive (stock BTST window is 15:10–15:25 IST).
                      </p>
                      <div className="flex items-center gap-3 mt-5">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={clearAllFilters}
                          className="text-xs h-8 px-3"
                        >
                          Reset filters
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setShowLogsList(true)}
                          className="text-xs h-8 px-3"
                        >
                          View scan log
                        </Button>
                      </div>
                    </div>
                  )
                ) : (
                  <div>
                    {/* P1-7: Print Report Header */}
                    <div className="hidden print:block mb-4 border-b border-black pb-2 font-mono">
                      <div className="flex items-center justify-between text-sm font-bold">
                        <span>CPR PRO — Market Scanner Report</span>
                        <span>{new Date().toLocaleDateString('en-IN')} {lastRefreshed ? `${lastRefreshed} IST` : ''}</span>
                      </div>
                      <div className="text-xs text-gray-700 mt-1">
                        Universe: {universe} | Mode: {scannerMode} | Active Filters: {activeFilters.length > 0 ? activeFilters.map(f => `${f.label} ${f.value}`).join(', ') : 'Default'}
                      </div>
                    </div>

                    {/* P1-6: Mobile-Responsive Card View (< 768px) */}
                    {scannerMode !== 'INDEX' && (
                      <div className="md:hidden space-y-2.5 p-2.5 no-print">
                        {results.map((row) => (
                          <StockCard
                            key={row.id}
                            row={row}
                            isStarred={watchlist[row.symbol]?.starred}
                            scoreThresholds={thresholds}
                            onToggleWatchlist={handleToggleWatchlistState}
                            onOpenDrawer={handleOpenDrawer}
                          />
                        ))}
                      </div>
                    )}

                    {/* Desktop & Print Table View */}
                    <div className={`${scannerMode === 'INDEX' ? 'block' : 'hidden md:block'} overflow-x-auto print:block`}>
                    {scannerMode === 'INDEX' ? (
                      <table className="w-full text-left border-collapse font-mono text-xs select-none whitespace-nowrap">
                        <thead>
                          <tr className="border-b border-border-default bg-surface-panel text-text-secondary text-[10px] uppercase sticky top-0 z-20 shadow-sm backdrop-blur-md">
                            <th className="p-2.5 sticky left-0 z-30 bg-surface-panel shadow-[1px_0_0_0_var(--color-border-subtle)] font-bold text-text-primary">Symbol</th>
                            <th className="p-2.5">Type</th>
                            <th className="p-2.5">Signal</th>
                            <th className="p-2.5">Confluence</th>
                            <th className="p-2.5">Classification</th>
                            <th className="p-2.5">R:R</th>
                            <th className="p-2.5">Entry</th>
                            <th className="p-2.5">Stop Loss</th>
                            <th className="p-2.5">Target</th>
                            <th className="p-2.5">Options</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-primary/50">
                          {indexVisibleResults.map((row) => (
                            <IndexSignalRow
                              key={`${row.symbol}-${row.scanType ?? 'BTST'}-${row.signalTime}`}
                              signal={row}
                            />
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <table className="w-full text-left border-collapse font-mono text-xs select-none whitespace-nowrap">
                    <thead>
                      <tr className="border-b border-border-default bg-surface-panel text-text-secondary text-[10px] uppercase sticky top-0 z-20 shadow-sm backdrop-blur-md">
                        {visibleColumns.includes('checkbox') && <th className="p-2.5 w-8"></th>}
                        {visibleColumns.includes('watchlist') && <th className="p-2.5 w-10"></th>}
                        {visibleColumns.includes('symbol') && (
                          <th className="p-2.5 cursor-pointer hover:text-text-primary sticky left-0 z-30 bg-surface-panel shadow-[1px_0_0_0_var(--color-border-subtle)] font-bold text-text-primary" onClick={() => handleSort('symbol')}>
                            <div className="flex items-center gap-1">Symbol <ArrowUpDown size={11} /></div>
                          </th>
                        )}
                        {visibleColumns.includes('ltp') && (
                          <th className="p-2.5 cursor-pointer hover:text-text-primary" onClick={() => handleSort('ltp')}>
                            <div className="flex items-center gap-1">LTP & Price <ArrowUpDown size={11} /></div>
                          </th>
                        )}
                        {visibleColumns.includes('distance') && <th className="p-2.5 max-md:hidden">Dist TC/BC %</th>}
                        {visibleColumns.includes('width') && <th className="p-2.5 max-md:hidden">CPR Width %</th>}
                        {visibleColumns.includes('setup') && <th className="p-2.5">Trade Setup (V3)</th>}
                        {visibleColumns.includes('rr') && <th className="p-2.5 max-md:hidden" title="Theoretical CPR Model Risk Reward Ratio from Pivot Entry">Model R:R</th>}
                        {visibleColumns.includes('signals') && <th className="p-2.5">Signals</th>}
                        {visibleColumns.includes('direction') && <th className="p-2.5">Signal</th>}
                        {visibleColumns.includes('score') && (
                          <th className="p-2.5 cursor-pointer hover:text-text-primary w-28" onClick={() => handleSort('score')}>
                            <div className="flex items-center gap-1">Score & Confluence <ArrowUpDown size={11} /></div>
                          </th>
                        )}
                        {visibleColumns.includes('signalTime') && <th className="p-2.5">Signal Time</th>}
                        {visibleColumns.includes('gap') && (
                          <th className="p-2.5 cursor-pointer hover:text-text-primary w-24" onClick={() => handleSort('gap')}>
                            <div className="flex items-center gap-1">Gap % <ArrowUpDown size={11} /></div>
                          </th>
                        )}
                        {visibleColumns.includes('move') && (
                          <th className="p-2.5 cursor-pointer hover:text-text-primary w-24" onClick={() => handleSort('move')}>
                            <div className="flex items-center gap-1">Move % <ArrowUpDown size={11} /></div>
                          </th>
                        )}
                        {visibleColumns.includes('confidence') && (
                          <th className="p-2.5 cursor-pointer hover:text-text-primary w-24" onClick={() => handleSort('confidence')}>
                            <div className="flex items-center gap-1">Confluence (0-100) <ArrowUpDown size={11} /></div>
                          </th>
                        )}
                        {visibleColumns.includes('exit') && <th className="p-2.5">Exit Strategy / Status</th>}
                        <th className="p-2.5 text-right">Inspect</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-primary/50">
                      {results.map((row, idx) => {
                        const isStarred = watchlist[row.symbol]?.starred;
                        const isPinned = watchlist[row.symbol]?.pinned;
                        const isNotified = watchlist[row.symbol]?.notify;
                        const isSelected = compareSymbols.includes(row.symbol);
                        const cellPadding = densityMode === 'compact' ? 'p-1.5' : 'p-3';

                        return (
                          <StockRow
                            key={row.id}
                            row={row}
                            densityMode={densityMode}
                            cellPadding={cellPadding}
                            visibleColumns={visibleColumns}
                            isSelected={isSelected}
                            isKeyboardSelected={selectedRowIndex === idx}
                            isStarred={isStarred}
                            isPinned={isPinned}
                            isNotified={isNotified}
                            scoreThresholds={thresholds}
                            overnightMode={overnightMode}
                            onToggleCompare={handleToggleCompareCheckbox}
                            onToggleWatchlist={handleToggleWatchlistState}
                            onOpenDrawer={handleOpenDrawer}
                            onChartRedirect={handleChartRedirect}
                          />
                        );
                      })}
                    </tbody>
                  </table>
                    )}
                  </div>
                  </div>
                )}
              </div>

              {/* Pagination — CPR only; overnight/INDEX are single-page result sets */}
              {scannerMode === 'CPR' && totalPages > 1 && (
                <div className="flex items-center justify-between font-mono text-[11px] text-text-secondary pt-3 border-t border-border-primary">
                  <div>
                    Showing Page <span className="font-bold text-text-primary">{page}</span> of{' '}
                    <span className="font-bold text-text-primary">{totalPages}</span> ({total} stocks found)
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      onClick={() => setPage(p => Math.max(1, p - 1))}
                      disabled={page === 1}
                      size="sm"
                      variant="secondary"
                      className="px-2 py-1"
                    >
                      <ChevronLeft size={13} /> Prev
                    </Button>
                    <Button
                      onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                      disabled={page === totalPages}
                      size="sm"
                      variant="secondary"
                      className="px-2 py-1"
                    >
                      Next <ChevronRight size={13} />
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </Card>

      {/* P1-7: Print Stylesheet */}
      <style dangerouslySetInnerHTML={{ __html: `
        @media print {
          nav, aside, header, footer, .no-print, [role="navigation"] {
            display: none !important;
          }
          body {
            background: white !important;
            color: black !important;
          }
          table {
            width: 100% !important;
            font-size: 10px !important;
          }
          th, td {
            border: 1px solid #ddd !important;
            padding: 4px !important;
            color: black !important;
          }
        }
      ` }} />

      {/* Checkbox Compare Floating Action Banner */}
      {compareSymbols.length > 0 && (
        <div className="fixed bottom-5 left-1/2 transform -translate-x-1/2 bg-bg-secondary border border-accent-blue rounded-full px-5 py-3 shadow-[0_4px_25px_rgba(59,130,246,0.3)] flex items-center gap-4 z-40 font-mono text-xs animate-fade-in">
          <span className="text-text-primary font-semibold">
            Basket: <span className="text-accent-blue font-bold">{compareSymbols.length}</span> / 5 Stocks
          </span>
          <div className="flex items-center gap-2">
            <Button
              onClick={executeCompareRedirect}
              size="sm"
              variant="primary"
              className="rounded-full px-4 text-xs h-8"
            >
              Compare Basket
            </Button>
            <button
              onClick={() => setCompareSymbols([])}
              className="p-1 hover:bg-bg-tertiary rounded-full text-text-secondary hover:text-text-primary"
              title="Clear Selection"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* ENTERPRISE STOCK DETAIL DRAWER */}
      <StockDetailDrawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        stock={drawerStock}
        isStarred={Boolean(drawerStock && watchlist[drawerStock.symbol]?.starred)}
        isPinned={Boolean(drawerStock && watchlist[drawerStock.symbol]?.pinned)}
        isNotified={Boolean(drawerStock && watchlist[drawerStock.symbol]?.notify)}
        onToggleWatchlist={handleToggleWatchlistState}
        onChartRedirect={(s) => handleChartRedirect(s as unknown as ScannedStock)}
        scoreMax={scoreMax}
        scannerMode={scannerMode}
      />


      {/* Help Modal */}
      {showHelp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-bg-primary/80 backdrop-blur-sm animate-fade-in">
          <div className="bg-bg-secondary border border-border-primary rounded-xl max-w-xl w-full shadow-2xl overflow-hidden flex flex-col">
            <div className="flex items-center justify-between p-4 border-b border-border-primary/50 bg-bg-tertiary/50">
              <div className="flex items-center gap-2 text-accent-blue">
                <Info size={18} />
                <h3 className="font-bold text-sm">Overnight Engine System Guide</h3>
              </div>
              <button onClick={() => setShowHelp(false)} className="text-text-tertiary hover:text-text-primary">
                <X size={18} />
              </button>
            </div>
            <div className="p-5 overflow-y-auto max-h-[70vh] space-y-4 text-[13px] text-text-secondary leading-relaxed">
              <p>
                The Overnight Engine discovers high-probability trade setups designed to be held overnight. It operates on specific schedule rules and computes scores based on price relative to VWAP, Central Pivot Range (CPR) width, liquidity, and value relationship (Higher/Lower Value).
              </p>
              
              <div className="space-y-2">
                <h4 className="font-bold text-accent-blue">When to Take Trades?</h4>
                <ul className="list-disc pl-5 space-y-1">
                  <li><strong>BTST (Buy Today, Sell Tomorrow) / LONG:</strong> Look for stocks that show breakout momentum towards the end of the day. Take entry near {BTST_CLOCK.confirmStart} IST to avoid intraday volatility and capture the next day&apos;s gap-up open.</li>
                  <li><strong>STBT (Sell Today, Buy Tomorrow) / SHORT:</strong> Look for stocks breaking down with heavy selling pressure. Entry should similarly be taken near {BTST_CLOCK.confirmStart} IST aiming for a gap-down open.</li>
                </ul>
              </div>

              <div className="space-y-2">
                <h4 className="font-bold text-accent-blue">Understanding the Engine Modes</h4>
                <ul className="list-disc pl-5 space-y-1">
                  <li><strong>CPR Mode:</strong> Standard Intraday CPR Scanner.</li>
                  <li><strong className="text-accent-green">BTST Mode:</strong> Filters strictly for LONG setups. Shows gap-up predictions.</li>
                  <li><strong className="text-accent-red">STBT Mode:</strong> Filters strictly for SHORT setups. Shows gap-down predictions.</li>
                  <li><strong className="text-accent-purple">OVERNIGHT Mode:</strong> Combined view displaying both BTST and STBT opportunities, with conflict-resolution tagging applied if a stock qualifies for both.</li>
                </ul>
              </div>

              <div className="space-y-2">
                <h4 className="font-bold text-accent-blue">Scores and Confluence</h4>
                <p>
                  BTST / STBT / OVERNIGHT use the Advanced Engine score scale of <strong>0–{ADVANCED_SCORE.MAX}</strong>:
                  Strong ≥ {ADVANCED_SCORE.STRONG}, Ready ≥ {ADVANCED_SCORE.READY}, Watch ≥ {ADVANCED_SCORE.WATCH}.
                  CPR mode remains on the Simple 0–{SIMPLE_SCORE.MAX} scale (Strong ≥ {SIMPLE_SCORE.STRONG}).
                  Confluence (0–100) is a technical setup-quality heuristic combining volume confirmation, CPR width, and multi-factor alignment—it is not a statistically measured win probability.
                </p>
              </div>
            </div>
            <div className="p-4 border-t border-border-primary/50 flex justify-end">
              <Button onClick={() => setShowHelp(false)} variant="primary" size="sm" className="font-bold">Understood</Button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
