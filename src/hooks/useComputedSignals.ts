/**
 * useComputedSignals — Lifts all derived trading signals to App.tsx.
 *
 * Extracts computation logic that was previously inside child components
 * (DeltaRegimeGuide, OpeningRangeCheck, VIXTermStructure, EventDayWarning)
 * so App.tsx can feed the same values to:
 *   1. Display components (MarketRegimeSection, ChartAnalysis)
 *   2. Snapshot database writer (useSnapshotSave)
 *   3. Analysis context (ChartAnalysis → /api/analyze)
 *
 * Composes three sub-hooks:
 *   - useRegimeClassification (regime zone, DOW, ranges, deltas, clusters)
 *   - useTermStructure (VIX term structure shape & signal)
 *   - useRangeAnalysis (opening range, RV/IV, price context, events)
 *
 * Pure computation — no side effects, no API calls.
 */

import { useMemo } from 'react';
import { useRegimeClassification } from './useRegimeClassification';
import { useTermStructure } from './useTermStructure';
import { useRangeAnalysis } from './useRangeAnalysis';
import type { LiveSpxContext } from './useRangeAnalysis';
import type { EventItem } from '../types/api';
import type { HistorySnapshot } from './useHistoryData';

// ============================================================
// TYPES
// ============================================================

export interface ComputedSignals {
  // Resolved volatility values (backtest-safe: snapshot first, live fallback)
  vix1d: number | undefined;
  vix9d: number | undefined;
  vvix: number | undefined;
  sigmaSource: string;

  // ET time (computed once, used everywhere)
  etHour: number;
  etMinute: number;

  // Regime
  regimeZone: string | null;

  // Day of week
  dowLabel: string | null;
  dowMultHL: number | null;
  dowMultOC: number | null;

  // Delta guide ceilings
  icCeiling: number | null;
  putSpreadCeiling: number | null;
  callSpreadCeiling: number | null;
  moderateDelta: number | null;
  conservativeDelta: number | null;

  // Range thresholds
  medianOcPct: number | null;
  medianHlPct: number | null;
  p90OcPct: number | null;
  p90HlPct: number | null;
  p90OcPts: number | null;
  p90HlPts: number | null;

  // Opening range
  openingRangeAvailable: boolean;
  openingRangeHigh: number | null;
  openingRangeLow: number | null;
  openingRangePctConsumed: number | null;
  openingRangeSignal: string | null;

  // VIX term structure
  vixTermSignal: string | null;
  /** Shape of the VIX term structure curve */
  vixTermShape: string | null; // 'contango' | 'fear-spike' | 'flat' | 'backwardation' | 'front-calm'
  /** Actionable advice based on term structure shape */
  vixTermShapeAdvice: string | null;

  // Directional cluster multipliers (asymmetric put/call)
  clusterPutMult: number | null;
  clusterCallMult: number | null;

  // Realized vol vs implied vol
  rvIvRatio: number | null;
  rvIvLabel: string | null; // 'IV Rich' | 'Fair Value' | 'IV Cheap'
  rvAnnualized: number | null; // yesterday's Parkinson RV (annualized decimal)

  // Price context
  spxOpen: number | null;
  spxHigh: number | null;
  spxLow: number | null;
  prevClose: number | null;
  overnightGap: number | null;

  // Events
  isEarlyClose: boolean;
  isEventDay: boolean;
  eventNames: string[];

  // Data availability note for Claude
  dataNote: string | undefined;
}

// ============================================================
// HELPERS
// ============================================================

function buildDataNote(
  vix1d: number | undefined,
  vix: number | undefined,
  openingRangeAvailable: boolean,
  isBacktest: boolean,
): string | undefined {
  const notes: string[] = [];
  if (!vix1d && vix)
    notes.push(
      'VIX1D unavailable — σ derived from VIX × 1.15. Actual per-strike IV may differ.',
    );
  if (!openingRangeAvailable)
    notes.push(
      'Entry is before 10:00 AM ET — 30-min opening range not yet complete.',
    );
  if (isBacktest)
    notes.push(
      "Backtesting: past date — data is from that date's history, not live quotes.",
    );
  return notes.length > 0 ? notes.join(' | ') : undefined;
}

// ============================================================
// HOOK
// ============================================================

interface HookInputs {
  // Raw prices & vol
  vix: number | undefined;
  spot: number | undefined;
  T: number | undefined;
  skewPct: number;
  clusterMult: number;
  selectedDate: string | undefined;

  // Time (12-hour format from UI)
  timeHour: string;
  timeMinute: string;
  timeAmPm: string;
  timezone: string;

  // IV mode for sigma source determination
  ivMode: string;
  ivModeVix: string; // constant for VIX mode

  // Live quotes (undefined when not authenticated)
  liveVix1d: number | undefined;
  liveVix9d: number | undefined;
  liveVvix: number | undefined;
  liveOpeningRange: { high: number; low: number } | undefined;

  // The live SPX quote's open, high, low and prior close, for today's rows.
  // Used only when `isBacktest` is false (the quote is today's, so a past
  // date, even while its history loads, never takes it) and
  // `quotesMarketOpen` is true.
  liveSpx?: LiveSpxContext;

  /**
   * `marketOpen` of the /api/quotes payload that `liveSpx` came from: the
   * server's cash-session flag at the time it fetched the quote, so the flag
   * and the values always belong together. Before the open the quote may
   * still hold yesterday's open, high and low, and after the close its
   * `prevClose` may roll to today's close, either of which gives a wrong
   * overnight gap; `useAnalysisContext` also sends prevClose and the gap to
   * /api/analyze. App passes `market.data.quotes?.marketOpen ?? false`.
   */
  quotesMarketOpen: boolean;

  // Yesterday's SPX OHLC for RV/IV and the cluster tilt. The names say "live"
  // but App passes the one resolved value (resolveYesterday): the history
  // snapshot's previous day, else the live feed's on today only, else absent
  // (a past date never gets today's). The hooks below still prefer the
  // snapshot's own when it has one.
  liveYesterdayHigh?: number;
  liveYesterdayLow?: number;
  liveYesterdayOpen?: number;
  liveYesterdayClose?: number;

  // Prior trading days (up to 5) for the rolling Parkinson RV, passed through
  // to useRangeAnalysis, which runs the rolling path only when this holds two
  // or more days. The useComputedSignals call in App.tsx omits it, so
  // production uses the single-day fallback.
  livePriorDays?: ReadonlyArray<{ high: number; low: number }>;

  // Live events from /api/events
  liveEvents?: readonly EventItem[];

  // History (null when viewing today)
  historySnapshot: HistorySnapshot | null;

  /**
   * True when the selected date is past (ET). App computes it once, for
   * this hook's data note and useAnalysisContext's isBacktest, so the two
   * can't disagree; it follows the ET date App re-renders on at midnight.
   */
  isBacktest: boolean;
}

export function useComputedSignals(inputs: HookInputs): ComputedSignals {
  const {
    vix,
    spot,
    T,
    skewPct,
    clusterMult,
    selectedDate,
    timeHour,
    timeMinute,
    timeAmPm,
    timezone,
    ivMode,
    ivModeVix,
    liveVix1d,
    liveVix9d,
    liveVvix,
    liveOpeningRange,
    liveSpx,
    quotesMarketOpen,
    liveYesterdayHigh,
    liveYesterdayLow,
    liveYesterdayOpen,
    liveYesterdayClose,
    livePriorDays,
    liveEvents,
    historySnapshot,
    isBacktest,
  } = inputs;

  // ── Resolve volatility (backtest vs live) ────────────────
  const vix1d = historySnapshot
    ? (historySnapshot.vix1d ?? undefined)
    : liveVix1d;
  const vix9d = historySnapshot
    ? (historySnapshot.vix9d ?? undefined)
    : liveVix9d;
  const vvix = historySnapshot ? (historySnapshot.vvix ?? undefined) : liveVvix;

  const sigmaSource = vix1d
    ? 'VIX1D'
    : ivMode === ivModeVix
      ? 'VIX × 1.15'
      : 'manual';

  // ── Sub-hooks ──────────────────────────────────────────────
  const regime = useRegimeClassification({
    vix,
    spot,
    T,
    skewPct,
    clusterMult,
    selectedDate,
    liveYesterdayOpen,
    liveYesterdayClose,
    historySnapshot,
  });

  const termStructure = useTermStructure({ vix, vix1d, vix9d, vvix });

  const rangeAnalysis = useRangeAnalysis({
    vix,
    spot,
    timeHour,
    timeMinute,
    timeAmPm,
    timezone,
    selectedDate,
    vix1d,
    medianHlPct: regime.medianHlPct,
    liveOpeningRange,
    liveSpx: !isBacktest && quotesMarketOpen ? liveSpx : undefined,
    liveYesterdayHigh,
    liveYesterdayLow,
    livePriorDays,
    liveEvents,
    historySnapshot,
  });

  // ── Merge into ComputedSignals ─────────────────────────────
  return useMemo(
    () => ({
      // Resolved volatility
      vix1d,
      vix9d,
      vvix,
      sigmaSource,

      // ET time
      etHour: rangeAnalysis.etHour,
      etMinute: rangeAnalysis.etMinute,

      // Regime classification
      ...regime,

      // Term structure
      ...termStructure,

      // Range analysis (opening range, RV/IV, price context, events)
      openingRangeAvailable: rangeAnalysis.openingRangeAvailable,
      openingRangeHigh: rangeAnalysis.openingRangeHigh,
      openingRangeLow: rangeAnalysis.openingRangeLow,
      openingRangePctConsumed: rangeAnalysis.openingRangePctConsumed,
      openingRangeSignal: rangeAnalysis.openingRangeSignal,
      rvIvRatio: rangeAnalysis.rvIvRatio,
      rvIvLabel: rangeAnalysis.rvIvLabel,
      rvAnnualized: rangeAnalysis.rvAnnualized,
      spxOpen: rangeAnalysis.spxOpen,
      spxHigh: rangeAnalysis.spxHigh,
      spxLow: rangeAnalysis.spxLow,
      prevClose: rangeAnalysis.prevClose,
      overnightGap: rangeAnalysis.overnightGap,
      isEarlyClose: rangeAnalysis.isEarlyClose,
      isEventDay: rangeAnalysis.isEventDay,
      eventNames: rangeAnalysis.eventNames,

      // Data note. Its backtest line takes the analysis context's own
      // isBacktest flag (App's, by date): today has intraday history from
      // its first candle and is still live.
      dataNote: buildDataNote(
        vix1d,
        vix,
        rangeAnalysis.openingRangeAvailable,
        isBacktest,
      ),
    }),
    [
      vix1d,
      vix9d,
      vvix,
      sigmaSource,
      vix,
      isBacktest,
      regime,
      termStructure,
      rangeAnalysis,
    ],
  );
}
