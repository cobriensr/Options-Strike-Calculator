import { IV_MODES } from './constants';
import {
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { buildChevronUrl, chevronColorForTheme } from './utils/ui-utils';
import { handleStaleChunk } from './utils/handle-stale-chunk';
import { useViewMode } from './hooks/useViewMode';
import { useIvInputs } from './hooks/useIvInputs';
import { useSpotInputs } from './hooks/useSpotInputs';
import { useStrategyInputs } from './hooks/useStrategyInputs';
import { useClusterMultiplier } from './hooks/useClusterMultiplier';
import { clusterMultForSave } from './utils/volatility-cluster';
import { resolveYesterday } from './utils/yesterday';
import { currentOpeningRange } from './utils/current-opening-range';
import { currentYesterday } from './utils/current-yesterday';
import { useTheme } from './hooks/useTheme';
import { useTimeInputs } from './hooks/useTimeInputs';
import { useAutoFill } from './hooks/useAutoFill';
import { useVixData } from './hooks/useVixData';
import { useCalculation } from './hooks/useCalculation';
import { useMarketData } from './hooks/useMarketData';
import {
  useHistoryData,
  useHistoryVixOHLCFallback,
} from './hooks/useHistoryData';
import { useVix1dData } from './hooks/useVix1dData';
import { buildSnapshotMeta, useSnapshotSave } from './hooks/useSnapshotSave';
import { useEventsForDate } from './hooks/useEventsForDate';
import { useComputedSignals } from './hooks/useComputedSignals';
import { useChainData } from './hooks/useChainData';
import { useAlertPolling } from './hooks/useAlertPolling';
import { useIntervalBAAlerts } from './hooks/useIntervalBAAlerts';
import { useIntervalBAMute } from './hooks/useIntervalBAMute';
import { usePushSubscription } from './hooks/usePushSubscription';
import { useDarkPoolLevels } from './hooks/useDarkPoolLevels';
import { usePersistedFlag } from './hooks/usePersistedFlag';
import { useGexTarget } from './hooks/useGexTarget';
import {
  usePeriscopeExposure,
  type PeriscopeSelectedSlot,
} from './hooks/usePeriscopeExposure';
import { useAccessSession } from './hooks/useAccessSession';
import { clearLicensedClientCaches } from './lib/licensed-client-caches';
import { usePanelPrefs } from './hooks/usePanelPrefs';
import {
  getPanelRegistry,
  PANEL_GROUP_ORDER,
  type PanelGroup,
} from './constants/panel-registry';
import { resolveGroupOrder, resolvePanelOrder } from './utils/panel-order';
import { LazyPanelPrefsModal } from './components/PanelPrefsModal/LazyPanelPrefsModal';
import { PanelRouter } from './components/PanelRouter';
import AccessKeyButton from './components/AccessKey/AccessKeyButton';
import { useAnalysisContext } from './hooks/useAnalysisContext';
import { getEarlyCloseHourET } from './data/marketHours';
import { toETTime } from './utils/time';
import { getCTTime, isBacktestMode, isPastETDate } from './utils/timezone';
import DateTimeSection from './components/DateTimeSection';
import EventDayWarning from './components/EventDayWarning';
import SpotPriceSection from './components/SpotPriceSection';
import IVInputSection from './components/IVInputSection';
import AdvancedSection from './components/AdvancedSection';
import PreMarketInput from './components/PreMarketInput';
import MarketRegimeSection from './components/MarketRegimeSection';
import ResultsSection from './components/ResultsSection';
import AnalysisHistory from './components/ChartAnalysis/AnalysisHistory';
import BacktestDiag from './components/BacktestDiag';
import ErrorBoundary from './components/ErrorBoundary';
import GatedSection from './components/GatedSection';
import LazySection from './components/LazySection';
import AppHeader from './components/AppHeader';
import { OptionsAlertsView } from './components/OptionsAlerts';
import AlertBanner from './components/AlertBanner';
import IntervalBAAlertBanner from './components/IntervalBAAlertBanner';
import { IntervalBAFeed } from './components/IntervalBAFeed/IntervalBAFeed';
import DarkPoolLevels from './components/DarkPoolLevels';
import { PeriscopePanel } from './components/Periscope/PeriscopePanel';
import PreMarketSignals from './components/PreMarketSignals';
import VegaSpikeFeed from './components/VegaSpikeFeed/VegaSpikeFeed';
import NotificationPermission from './components/NotificationPermission';
import { CollapseAllContext } from './components/collapse-context';
import type { AmPm, IVMode, Timezone } from './types';
import type { CollapseSignal } from './components/collapse-context';
import { useToast } from './hooks/useToast';
import SectionNav from './components/SectionNav';
import type { NavSection } from './components/SectionNav';
import BackToTop from './components/BackToTop';
import SkeletonSection from './components/SkeletonSection';
import UpdateAvailableBanner from './components/UpdateAvailable/UpdateAvailableBanner';
import { Analytics } from '@vercel/analytics/react';
import { SpeedInsights } from '@vercel/speed-insights/react';

const ChartAnalysis = lazy(() =>
  import('./components/ChartAnalysis').catch(handleStaleChunk),
);
const RiskCalculator = lazy(() =>
  import('./components/RiskCalculator').catch(handleStaleChunk),
);
const PositionMonitor = lazy(() =>
  import('./components/PositionMonitor').catch(handleStaleChunk),
);
const MLInsights = lazy(() =>
  import('./components/MLInsights').catch(handleStaleChunk),
);
const PeriscopeChatHistory = lazy(() =>
  import('./components/PeriscopeChat/PeriscopeChatHistory.tsx').catch(
    handleStaleChunk,
  ),
);
const LessonLibrary = lazy(() =>
  import('./components/PeriscopeChat/LessonLibrary.tsx').catch(
    handleStaleChunk,
  ),
);
const FuturesPanel = lazy(() =>
  import('./components/FuturesCalculator/FuturesPanel').catch(handleStaleChunk),
);
const GexTarget = lazy(() =>
  import('./components/GexTarget')
    .then((m) => ({ default: m.GexTarget }))
    .catch(handleStaleChunk),
);
const GexLandscape = lazy(() =>
  import('./components/GexLandscape').catch(handleStaleChunk),
);
const ZeroGammaPanel = lazy(() =>
  import('./components/ZeroGammaPanel')
    .then((m) => ({ default: m.ZeroGammaPanel }))
    .catch(handleStaleChunk),
);
const GreekFlowPanel = lazy(() =>
  import('./components/GreekFlowPanel')
    .then((m) => ({ default: m.GreekFlowPanel }))
    .catch(handleStaleChunk),
);
const StrikeBattleMap = lazy(() =>
  import('./components/StrikeBattleMap')
    .then((m) => ({ default: m.StrikeBattleMap }))
    .catch(handleStaleChunk),
);
const DealerRegimeTile = lazy(() =>
  import('./components/DealerRegimeTile')
    .then((m) => ({ default: m.DealerRegimeTile }))
    .catch(handleStaleChunk),
);
const BWBCalculator = lazy(() =>
  import('./components/BWBCalculator').catch(handleStaleChunk),
);
const Regime0dte = lazy(() =>
  import('./components/Regime0dte').catch(handleStaleChunk),
);
const GreekHeatmapSection = lazy(() =>
  import('./components/GreekHeatmap')
    .then((m) => ({ default: m.GreekHeatmapSection }))
    .catch(handleStaleChunk),
);
const GexbotSection = lazy(() =>
  import('./components/Gexbot')
    .then((m) => ({ default: m.GexbotSection }))
    .catch(handleStaleChunk),
);
const PeriscopeLotteryPanel = lazy(() =>
  import('./components/PeriscopeLottery/PeriscopeLotteryPanel')
    .then((m) => ({ default: m.PeriscopeLotteryPanel }))
    .catch(handleStaleChunk),
);
const GammaNodeDetectorPanel = lazy(() =>
  import('./components/GammaNodeDetector')
    .then((m) => ({ default: m.GammaNodeDetectorPanel }))
    .catch(handleStaleChunk),
);
const TrackerSection = lazy(() =>
  import('./components/Tracker')
    .then((m) => ({ default: m.TrackerSection }))
    .catch(handleStaleChunk),
);

// ============================================================
// ADMIN ENDPOINT RESPONSE SHAPES
// ============================================================
// Inline types for owner-only admin POSTs invoked from this file. Both
// endpoints return either a success-shaped body or `{ error: string }`
// — `error` is the only field that's always meaningful on a !res.ok
// response.

interface BackfillFeaturesResponse {
  dates?: number;
  featuresBuilt?: number;
  errors?: number;
  error?: string;
}

interface RunMigrationsResponse {
  migrated?: string[];
  error?: string;
}

// ============================================================
// MAIN COMPONENT
// ============================================================
export default function StrikeCalculator() {
  // Consolidated UI state (inputs, debounced values, derived ratio)
  const toast = useToast();
  const { mode: accessMode } = useAccessSession();
  // `isOwner` is the strict check — admin buttons (Migrate / Backfill / Re-auth)
  // and the public Sign-in CTA only key off this. `isAuthenticated` is the
  // visibility gate for owner-or-guest sections; a guest in read-only mode
  // sees the gated UI but can't trigger admin actions.
  const isOwner = accessMode === 'owner';
  const isAuthenticated = accessMode !== 'public';
  // Phase 2P-2: the useAppState facade is gone. Call the 5 sub-hooks
  // directly so the data ownership is explicit and downstream readers
  // can grep one hook for the state they care about.
  const { darkMode, setDarkMode } = useTheme();
  const {
    spotPrice,
    setSpotPrice,
    spxDirect,
    setSpxDirect,
    spxRatio,
    setSpxRatio,
    dSpot,
    dSpx,
    spxVal,
    spxDirectActive,
    effectiveRatio,
  } = useSpotInputs();
  const {
    ivMode,
    setIvMode,
    vixInput,
    setVixInput,
    multiplier,
    setMultiplier,
    directIVInput,
    setDirectIVInput,
    dVix,
    dIV,
    dMult,
  } = useIvInputs();
  const {
    timeHour,
    setTimeHour,
    timeMinute,
    setTimeMinute,
    timeAmPm,
    setTimeAmPm,
    timezone,
    setTimezone,
  } = useTimeInputs();
  const {
    wingWidth,
    setWingWidth,
    showIC,
    setShowIC,
    contracts,
    setContracts,
    skewPct,
    setSkewPct,
    breakevenTarget,
    setBreakevenTarget,
    showBWB,
    setShowBWB,
    bwbNarrowWidth,
    setBwbNarrowWidth,
    bwbWideMultiplier,
    setBwbWideMultiplier,
    portfolioRiskThresholdPct,
  } = useStrategyInputs();
  const panelPrefs = usePanelPrefs();
  const [panelPrefsOpen, setPanelPrefsOpen] = useState(false);

  // Apply dark class to <html> so CSS vars resolve correctly everywhere
  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', darkMode ? '#121212' : '#f4f1eb');
  }, [darkMode]);

  // A visitor with no owner or guest session keeps no Unusual Whales or
  // GEXBot data in this browser. Nothing else removes the last-good caches
  // when access drops, and this one effect on the mode covers all three ways
  // a visitor ends up public: a page that loads public (the cookie lapsed
  // between visits), the auth interceptor dropping the session mid-visit, and
  // a guest signing out. A write still on its way when the mode drops (a reply
  // in flight, a feed's debounced save) cannot land after this runs: the panel
  // hosting it unmounts in the same commit (the registry and the alerts view
  // list those for owner or guest only), and the unmount aborts the request or
  // flushes the save first. licensed-client-caches.late-write.test.tsx pins
  // that. DEV builds always resolve to owner, so this never runs there.
  useEffect(() => {
    if (!isAuthenticated) clearLicensedClientCaches();
  }, [isAuthenticated]);

  // Data hooks
  const market = useMarketData();
  // The gate for every poll and `marketOpen` panel prop: the client clock
  // (RTH, holiday and half-day aware) AND an owner or guest viewer, whose
  // endpoints these are. Not `data.quotes?.marketOpen`: that is the server's
  // flag from the last successful /api/quotes call, so it stays true after the
  // close once quotes starts failing (a lapsed Schwab login) and is false all
  // session when the tab loaded while logged out, though these feeds come from
  // UW and GEXBot, not Schwab.
  const liveMarketOpen = isAuthenticated && market.marketOpen;
  const {
    fileInputRef: vixFileInputRef,
    handleFileUpload: vixRawUpload,
    ...vix
  } = useVixData(ivMode, timeHour, timeAmPm, timezone, setVixInput);

  const vixHandleFileUpload = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      await vixRawUpload(e);
      if (e.target.files?.[0]) {
        toast.show('VIX CSV loaded', 'success');
      }
    },
    [vixRawUpload, toast],
  );
  const historyData = useHistoryData(vix.selectedDate);
  const vix1dStatic = useVix1dData();
  const alertState = useAlertPolling(liveMarketOpen);
  const intervalBAMute = useIntervalBAMute();
  const intervalBAAlertState = useIntervalBAAlerts(
    liveMarketOpen,
    intervalBAMute.muted,
  );
  // Web Push v2 (interval-ba-push-v2-2026-05-12.md): subscribe() runs
  // the full grant + register + POST /api/push/subscribe flow. No-op
  // when VITE_VAPID_PUBLIC_KEY is unset, so the existing in-tab
  // Notification permission CTA stays functional in v2-dormant mode.
  const pushSub = usePushSubscription();

  const darkPool = useDarkPoolLevels(liveMarketOpen);
  // Periscope panel time-travel: null = follow live (latest slot,
  // polling on); set = view a historical slot, polling paused.
  const [periscopeSlot, setPeriscopeSlot] =
    useState<PeriscopeSelectedSlot | null>(null);
  const periscope = usePeriscopeExposure({
    marketOpen: liveMarketOpen,
    spotHint: market.data.quotes?.spx?.price ?? null,
    selectedSlot: periscopeSlot,
  });
  // Periscope auto-playbook (Claude) is retired in favor of the
  // deterministic GEXBot-fed map at /api/periscope-map. The panel renders
  // the deterministic MMExposureMap only — the prose layer and the
  // usePeriscopePlaybook hook have been removed.
  // GEX Landscape owns its own date / scrub state internally and pulls
  // GEXBot per-strike data (GEXBot's taker-side sign, never negated) via
  // `useGexLandscapeData` →
  // `/api/gex-landscape`. SPX-only since Phase 3 of the MM swap, so
  // App.tsx no longer threads ticker or per-strike props through.
  const gexTarget = useGexTarget(liveMarketOpen);
  const { results, errors } = useCalculation(
    dSpot,
    dSpx,
    dVix,
    dIV,
    dMult,
    ivMode,
    timeHour,
    timeMinute,
    timeAmPm,
    timezone,
    spxRatio,
    skewPct,
    getEarlyCloseHourET(vix.selectedDate),
  );

  // Derive VIX OHLC from history candles, from the selected date's own
  // history only (never the last date's, kept while the new one loads). The
  // static table's entry stands; otherwise the candles win over
  // /api/vix-ohlc's snapshot-derived OHLC, which fills only when the date has
  // neither.
  useHistoryVixOHLCFallback(
    historyData.history,
    vix.selectedDate,
    vix.vixOHLC,
    vix.setVixOHLC,
    vix.vixData,
  );

  // Track user edits so auto-fill overwrites defaults but not manual input
  const spotEdited = useRef(false);
  const spxEdited = useRef(false);
  const vixEdited = useRef(false);
  // timeEdited freezes the live time-sync until the user changes the date
  // or clicks "Resume live". Mirrored as state so the Resume-live chip
  // re-renders when the flag flips (refs alone don't trigger renders).
  const timeEdited = useRef(false);
  const [timeEditedForDisplay, setTimeEditedForDisplay] = useState(false);
  const markTimeEdited = useCallback(() => {
    if (!timeEdited.current) {
      timeEdited.current = true;
      setTimeEditedForDisplay(true);
    }
  }, []);
  const clearTimeEdited = useCallback(() => {
    if (timeEdited.current) {
      timeEdited.current = false;
      setTimeEditedForDisplay(false);
    }
  }, []);
  const handleSpotChange = useCallback(
    (v: string) => {
      spotEdited.current = true;
      setSpotPrice(v);
    },
    [setSpotPrice],
  );
  const handleSpxChange = useCallback(
    (v: string) => {
      spxEdited.current = true;
      setSpxDirect(v);
    },
    [setSpxDirect],
  );
  const handleVixChange = useCallback(
    (v: string) => {
      vixEdited.current = true;
      setVixInput(v);
    },
    [setVixInput],
  );
  // ivModeEdited keeps the user's IV-mode pick when the static VIX1D table
  // arrives late for a past date; useAutoFill clears it on a new date. Every
  // user path into setIvMode sets it: this toggle handler and
  // handleUseVix1dAsSigma.
  const ivModeEdited = useRef(false);
  const handleIvModeChange = useCallback(
    (v: IVMode) => {
      ivModeEdited.current = true;
      setIvMode(v);
    },
    [setIvMode],
  );
  const handleTimeHourChange = useCallback(
    (v: string) => {
      markTimeEdited();
      setTimeHour(v);
    },
    [markTimeEdited, setTimeHour],
  );
  const handleTimeMinuteChange = useCallback(
    (v: string) => {
      markTimeEdited();
      setTimeMinute(v);
    },
    [markTimeEdited, setTimeMinute],
  );
  const handleTimeAmPmChange = useCallback(
    (v: AmPm) => {
      markTimeEdited();
      setTimeAmPm(v);
    },
    [markTimeEdited, setTimeAmPm],
  );
  const handleTimezoneChange = useCallback(
    (v: Timezone) => {
      markTimeEdited();
      setTimezone(v);
    },
    [markTimeEdited, setTimezone],
  );
  const { setSelectedDate: setVixSelectedDate } = vix;
  const handleDateChange = useCallback(
    (date: string) => {
      // Changing the date implies a fresh intent — release the time lock
      // so the new date inherits live-sync behavior.
      clearTimeEdited();
      setVixSelectedDate(date);
    },
    [clearTimeEdited, setVixSelectedDate],
  );
  // The date can also move under the owner: a date that follows today rolls
  // at ET midnight. That is a new date like any other, so the time lock ends
  // the same way (it froze the live sync for the date the owner set it on).
  // A manual pick has cleared it already, so this is a no-op then. Declared
  // before useAutoFill so its live-sync effect sees the cleared lock in the
  // same commit.
  const { selectedDate: vixSelectedDate } = vix;
  useEffect(() => {
    clearTimeEdited();
  }, [vixSelectedDate, clearTimeEdited]);
  const handleResumeLive = useCallback(() => {
    clearTimeEdited();
    const now = new Date();
    const ct = getCTTime(now);
    let h = ct.hour;
    const snappedMin = Math.floor(ct.minute / 5) * 5;
    const ampm: AmPm = h >= 12 ? 'PM' : 'AM';
    if (h > 12) h -= 12;
    if (h === 0) h = 12;
    setTimeHour(String(h));
    setTimeMinute(String(snappedMin).padStart(2, '0'));
    setTimeAmPm(ampm);
    setTimezone('CT');
  }, [clearTimeEdited, setTimeHour, setTimeMinute, setTimeAmPm, setTimezone]);

  // Auto-fill inputs from live/historical data + compute history snapshot
  const historySnapshot = useAutoFill({
    spotEdited,
    spxEdited,
    vixEdited,
    timeEdited,
    ivModeEdited,
    timeHour,
    timeMinute,
    timeAmPm,
    timezone,
    setSpotPrice,
    setSpxDirect,
    setVixInput,
    setIvMode,
    setDirectIVInput,
    setTimeHour,
    setTimeMinute,
    setTimeAmPm,
    setTimezone,
    market,
    vix,
    historyData,
    vix1dStatic,
  });

  // BacktestDiag dismissal is permanent (guest feedback 2026-06-12):
  // dismiss once and the overlay never returns, across dates and
  // sessions. Reset path: localStorage.removeItem('backtestDiag.dismissed').
  const [backtestDiagDismissed, setBacktestDiagDismissed] = usePersistedFlag(
    'backtestDiag.dismissed',
  );

  // True whenever the selected date+time is in the past — drives BACKTEST
  // badge independently of whether candle data is available. This decouples
  // "are we viewing a historical moment?" (UI state) from "do we have price
  // data for it?" (data state). Today counts once its time is more than 5
  // minutes behind the clock: the rule the snapshot save uses too. "Past" is
  // judged against vix.etToday, the clock the selected date follows, so the
  // badge cannot turn on in the moment after ET midnight before it ticks.
  const backtestMode = useMemo(() => {
    const { etHour, etMinute } = toETTime(
      timeHour,
      timeMinute,
      timeAmPm,
      timezone,
    );
    return isBacktestMode(
      vix.selectedDate,
      etHour * 60 + etMinute,
      new Date(),
      vix.etToday,
    );
  }, [vix.selectedDate, vix.etToday, timeHour, timeMinute, timeAmPm, timezone]);

  // The analysis's one backtest flag: the selected date is past (ET). The
  // data note (useComputedSignals) and the context's isBacktest
  // (useAnalysisContext) both take it, so they can't disagree. It is read
  // outside their memos, against the ET clock useVixData's selected date
  // follows: at ET midnight a date that follows today moves with it in the
  // same render, so a tab open across midnight stays on today, never "past".
  const analysisIsBacktest = isPastETDate(vix.selectedDate, vix.etToday);

  // /api/chain is today's live chain, so its fetch follows the selected date,
  // not whether history has loaded: useHistoryData also fetches today's
  // candles, so `hasHistory` is true on today once the first candle exists,
  // and gating on it left the chain unfetched or frozen at one pre-history
  // fetch for the rest of the session. Today scrubbed back keeps fetching;
  // `liveChain` below keeps that chain off the scrubbed-back view.
  const chainData = useChainData(
    market.hasData && !analysisIsBacktest,
    liveMarketOpen,
  );

  // The selected date's market events, resolved once for everything that
  // reads them: the snapshot save's event-day flag and names, the analyze
  // context and the event-day banner. The forward list from useMarketData
  // covers the range its response reports (today and 30 days ahead when it was
  // fetched), so a date outside it gets its own fetch once the picked date has
  // settled; undefined until that lands, as before. A forward list that failed
  // to load (`market.loading` is over and `events` is still null) covers
  // nothing, so today does the same. `failed` is true when that fetch did not
  // work, and the banner says so with a Retry.
  const {
    events: selectedDateEvents,
    failed: selectedDateEventsFailed,
    retry: retrySelectedDateEvents,
  } = useEventsForDate(
    vix.selectedDate,
    vix.etToday,
    market.data.events,
    !market.loading,
  );

  // Yesterday's SPX OHLC, resolved once for everything that reads it: the
  // cluster multiplier below, its put/call tilt (useRegimeClassification), the
  // range analysis and the pre-market gap preview's prior close, so they
  // cannot disagree. The history snapshot's own previous day; without one,
  // the live feed's only on today. A past date whose history is loading, has
  // no candle for the slot, or has no previousDay gets null, never today's
  // yesterday (the signals hooks' `liveYesterday*` inputs below carry this
  // resolved value).
  const yesterday = resolveYesterday(
    historySnapshot?.yesterday,
    // The live feed's day counts only when it is the last trading day before
    // today's ET date: a held tab, or a body from a day-old edge cache, holds
    // another day, and every reader below would be a session off.
    currentYesterday(market.data.yesterday?.yesterday, vix.etToday),
    analysisIsBacktest,
  );

  // Today's volatility-clustering multiplier, owned here and not by the
  // Volatility Clustering panel: that panel sits in the Market Regime card,
  // collapsed on every page load, and a multiplier it reported only while
  // mounted left the snapshot save, the regime ceilings and the analyze
  // context on 1 (F24). It is derived during render from the VIX, spot and
  // yesterday's open/high/low, so it is right on the first render that has
  // them, card open or closed. An edit of yesterday's range typed in the card
  // overrides it for that date until reset (the card header marks it).
  const cluster = useClusterMultiplier({
    vix: dVix ? Number.parseFloat(dVix) : null,
    spot: results?.spot,
    yesterday,
    scope: vix.selectedDate,
  });
  const clusterMult = cluster.signal.mult;

  // Auto-save market snapshot for authenticated owner (fire-and-forget)
  const signals = useComputedSignals({
    vix: Number.parseFloat(dVix) || undefined,
    spot: results?.spot,
    T: results?.T,
    skewPct,
    clusterMult,
    selectedDate: vix.selectedDate,
    timeHour,
    timeMinute,
    timeAmPm,
    timezone,
    ivMode,
    ivModeVix: IV_MODES.VIX,
    // None on a past date, where today's quote is not that date's. Its history
    // snapshot supplies the VIX family, and is null before the open and while
    // the history loads: the signals would then fall back to these.
    liveVix1d: analysisIsBacktest
      ? undefined
      : (market.data.quotes?.vix1d?.price ?? undefined),
    liveVix9d: analysisIsBacktest
      ? undefined
      : (market.data.quotes?.vix9d?.price ?? undefined),
    liveVvix: analysisIsBacktest
      ? undefined
      : (market.data.quotes?.vvix?.price ?? undefined),
    // Only the current session's range: the held body can be a previous
    // session's, read against the same ET clock the selected date follows.
    // And none on a past date, where today's range is not that date's: its
    // history snapshot supplies the range, and has none yet at the open.
    liveOpeningRange: analysisIsBacktest
      ? undefined
      : (currentOpeningRange(market.data.intraday, vix.etToday) ?? undefined),
    liveSpx: market.data.quotes?.spx ?? undefined,
    quotesMarketOpen: market.data.quotes?.marketOpen ?? false,
    liveYesterdayHigh: yesterday?.high,
    liveYesterdayLow: yesterday?.low,
    liveYesterdayOpen: yesterday?.open,
    liveYesterdayClose: yesterday?.close,
    liveEvents: selectedDateEvents,
    historySnapshot,
    isBacktest: analysisIsBacktest,
  });

  // useSnapshotSave picks the row (live, backtest or none) from the selected
  // date, and saves only once the inputs carry that date's data: it checks
  // them against the history (labelled with its own date) and today's live
  // quotes, and waits out every debounced input still in flight.
  useSnapshotSave(
    results,
    signals,
    buildSnapshotMeta({
      selectedDate: vix.selectedDate,
      etToday: vix.etToday,
      entryTime: `${timeHour}:${timeMinute} ${timeAmPm} ${timezone}`,
      historyDate: historyData.history?.date,
      historySnapshot,
      quotes: market.data.quotes,
      dSpot,
      dVix,
      debounced: [
        [spotPrice, dSpot],
        [spxDirect, dSpx],
        [vixInput, dVix],
        [directIVInput, dIV],
        [multiplier, dMult],
      ],
      skewPct,
      // Null when there is no current yesterday: the working value 1 keeps the
      // screen going, but a stored 1 would read like a real "no clustering".
      clusterMult: clusterMultForSave(cluster.signal),
    }),
    // The owner only: a guest or public visitor's post draws a 401.
    isOwner && (market.hasData || !!historySnapshot),
  );

  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const [csvPositionSummary, setCsvPositionSummary] = useState<string | null>(
    null,
  );
  const [gexBiasContext, setGexBiasContext] = useState<string | null>(null);
  const [gexBiasClosedAsOf, setGexBiasClosedAsOf] = useState<string | null>(
    null,
  );
  // One stable handler sets the pair, so a changed bias and its closed capture
  // time land in the same render and the panel map's deps hold one callback.
  const handleGexBiasChange = useCallback(
    (summary: string | null, closedAsOf: string | null) => {
      setGexBiasContext(summary);
      setGexBiasClosedAsOf(closedAsOf);
    },
    [],
  );
  const handleAnalysisSaved = useCallback(() => {
    setHistoryRefreshKey((k) => k + 1);
    toast.show('Analysis saved', 'success');
  }, [toast]);

  const handleVixCsvClick = useCallback(
    () => vixFileInputRef.current?.click(),
    [vixFileInputRef],
  );

  const [collapseSignal, setCollapseSignal] = useState<CollapseSignal>({
    version: 0,
    collapsed: false,
  });
  const handleCollapseAll = useCallback(() => {
    setCollapseSignal((s) => ({
      version: s.version + 1,
      collapsed: !s.collapsed,
    }));
  }, []);

  const [migrateRunning, setMigrateRunning] = useState(false);
  const [backfillRunning, setBackfillRunning] = useState(false);
  const handleBackfillFeatures = useCallback(async () => {
    if (backfillRunning) return;
    setBackfillRunning(true);
    try {
      const res = await fetch('/api/journal/backfill-features', {
        method: 'POST',
      });
      const body: BackfillFeaturesResponse = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      toast.show(
        `Built features for ${body.featuresBuilt ?? 0} of ${body.dates ?? 0} dates` +
          (body.errors ? ` (${body.errors} errors)` : ''),
        body.errors && body.errors > 0 ? 'info' : 'success',
      );
    } catch (err) {
      toast.show(
        `Backfill failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setBackfillRunning(false);
    }
  }, [backfillRunning, toast]);
  const handleRunMigrations = useCallback(async () => {
    if (migrateRunning) return;
    setMigrateRunning(true);
    try {
      const res = await fetch('/api/journal/init', { method: 'POST' });
      const body: RunMigrationsResponse = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      const count = body.migrated?.length ?? 0;
      toast.show(
        count === 0 ? 'DB up to date' : `${count} migration(s) applied`,
        'success',
      );
    } catch (err) {
      toast.show(
        err instanceof Error ? err.message : 'Migration failed',
        'error',
      );
    } finally {
      setMigrateRunning(false);
    }
  }, [migrateRunning, toast]);

  const handleDarkModeToggle = useCallback(
    () => setDarkMode(!darkMode),
    [darkMode, setDarkMode],
  );

  const handleToggleIC = useCallback(() => setShowIC((v) => !v), [setShowIC]);
  const handleToggleBWB = useCallback(
    () => setShowBWB((v) => !v),
    [setShowBWB],
  );

  const handleUseVix1dAsSigma = useCallback(
    (sigma: number) => {
      ivModeEdited.current = true;
      setIvMode(IV_MODES.DIRECT);
      setDirectIVInput(sigma.toFixed(4));
    },
    [setIvMode, setDirectIVInput],
  );

  // Derive the chevron color from the known `darkMode` flag — the same state
  // that drives the `.dark` class — rather than from getComputedStyle. The
  // class toggle happens in an effect AFTER render, so a computed-style read
  // would always lag one theme toggle behind (AUD-M21).
  const chevronUrl = useMemo(
    () => buildChevronUrl(chevronColorForTheme(darkMode)),
    [darkMode],
  );

  // Owner/guest data sections need EITHER live market context OR a backtest
  // snapshot to render meaningfully. Hoisted so the JSX gate is a single
  // boolean and `<GatedSection gate={...}>` can read it directly.
  const hasMarketOrSnapshot = market.hasData || !!historySnapshot;
  const hasMarketContext = isAuthenticated && hasMarketOrSnapshot;
  const { view, setView } = useViewMode();

  // Single source of truth: getPanelRegistry. The same registry feeds
  // the section-nav menu, the panel-prefs modal, AND the home-page
  // render loop below. Adding a new panel is a one-line edit in
  // src/constants/panel-registry.ts.
  const panelRegistry = useMemo(
    () => getPanelRegistry({ isAuthenticated, hasMarketOrSnapshot, isOwner }),
    [isAuthenticated, hasMarketOrSnapshot, isOwner],
  );

  // Canonical group order is PANEL_GROUP_ORDER + Results (which the
  // registry pins to the bottom and the constant omits). resolvers
  // need the full list so unknown-but-registered groups fall back
  // correctly. See docs/superpowers/specs/panel-reordering-2026-05-17.md.
  const registryGroups = useMemo<PanelGroup[]>(
    () => [...PANEL_GROUP_ORDER, 'Results'],
    [],
  );

  // Narrowed to PanelGroup[] because resolveGroupOrder receives the
  // PanelGroup[]-typed registryGroups (plus any stored group ids that
  // match the registry set) — its widened `string[]` return is safe
  // to cast back. Required for the <PanelRouter> prop contract.
  const resolvedGroups = useMemo(
    () =>
      resolveGroupOrder(panelPrefs.groupOrder, registryGroups) as PanelGroup[],
    [panelPrefs.groupOrder, registryGroups],
  );

  // Pre-compute per-group panel order so both the nav and the home
  // page iterate from the same resolved Map without re-running the
  // resolver per render-loop pass.
  const resolvedPanelsByGroup = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const group of resolvedGroups) {
      out.set(group, resolvePanelOrder(panelPrefs.order, panelRegistry, group));
    }
    return out;
  }, [resolvedGroups, panelPrefs.order, panelRegistry]);

  // Filter out hidden panels so the nav menu doesn't list jump targets
  // for sections the user has chosen to hide. Depending on the `hidden`
  // Set (not the whole `panelPrefs` object, which is fresh every render)
  // keeps the memo from invalidating on unrelated re-renders. `results`
  // always lists (calculator output is structurally pinned).
  const hiddenPanels = panelPrefs.hidden;
  const navSections = useMemo<NavSection[]>(() => {
    const labelById = new Map(panelRegistry.map((p) => [p.id, p.label]));
    const list: NavSection[] = [];
    for (const group of resolvedGroups) {
      for (const id of resolvedPanelsByGroup.get(group) ?? []) {
        if (hiddenPanels.has(id)) continue;
        const label = labelById.get(id);
        if (label) list.push({ id, label });
      }
    }
    return list;
  }, [panelRegistry, resolvedGroups, resolvedPanelsByGroup, hiddenPanels]);

  // Today's option chain, resolved once for everything that reads it: the
  // Settlement Pin Risk card and the analyze context's top-OI strikes and skew.
  // /api/chain is today's, and the hook's raw value is not always the shown
  // view's, for two reasons. It keeps its last chain in state when `enabled`
  // turns off, so moving from today to a past date leaves today's chain in
  // `chainData.chain`. And today scrubbed back to a slot the candles cover has
  // a history snapshot, and the live chain must not show beside it, though the
  // hook is still fetching. A history snapshot or a past date gets none.
  const liveChain =
    historySnapshot || analysisIsBacktest ? null : chainData.chain;

  const analysisContext = useAnalysisContext({
    selectedDate: vix.selectedDate,
    timeHour,
    timeMinute,
    timeAmPm,
    timezone,
    results,
    dSpot,
    dVix,
    signals,
    clusterMult,
    isBacktest: analysisIsBacktest,
    events: selectedDateEvents,
    chain: liveChain,
    gexLandscapeBias: gexBiasContext,
    gexLandscapeBiasClosedAsOf: gexBiasClosedAsOf,
  });

  // The slot a history snapshot is read at, as the time picker shows it. The
  // cards that reset an edit at the next slot (the term structure, the
  // opening range) key on it: the candle can't tell slots apart where no new
  // bar has ended.
  const entryTimeLabel = historySnapshot
    ? `${timeHour}:${timeMinute} ${timeAmPm} ${timezone}`
    : undefined;

  // Two-level panel renderer map — outer iterates resolved groups,
  // inner iterates panel ids within each group. Each closure captures
  // ~15 hooks from this component by lexical scope; extracting to
  // separate files would require a giant prop bag. Lookup is O(1)
  // per panel.
  //
  // Auth/market context gating is delegated to getPanelRegistry() —
  // if a panel id isn't in the resolved order, the renderer never
  // runs, so the inline `isAuthenticated && ...` checks the
  // pre-refactor code had are redundant here.
  //
  // Spec: docs/superpowers/specs/panel-reordering-2026-05-17.md
  const panelMap = useMemo<Map<string, () => ReactNode>>(
    () =>
      new Map<string, () => ReactNode>([
        [
          'sec-datetime',
          () => (
            <>
              <span
                id="sec-datetime"
                className="block scroll-mt-(--anchor-offset)"
              />
              <DateTimeSection
                chevronUrl={chevronUrl}
                selectedDate={vix.selectedDate}
                onDateChange={handleDateChange}
                vixDataLoaded={vix.vixDataLoaded}
                timeHour={timeHour}
                onHourChange={handleTimeHourChange}
                timeMinute={timeMinute}
                onMinuteChange={handleTimeMinuteChange}
                timeAmPm={timeAmPm}
                onAmPmChange={handleTimeAmPmChange}
                timezone={timezone}
                onTimezoneChange={handleTimezoneChange}
                timeEdited={timeEditedForDisplay}
                onResumeLive={handleResumeLive}
                errors={errors}
              />
            </>
          ),
        ],
        [
          'sec-spot-price',
          () => (
            <>
              <span
                id="sec-spot-price"
                className="block scroll-mt-(--anchor-offset)"
              />
              <SpotPriceSection
                spotPrice={spotPrice}
                onSpotChange={handleSpotChange}
                spxDirect={spxDirect}
                onSpxDirectChange={handleSpxChange}
                spxRatio={spxRatio}
                onSpxRatioChange={setSpxRatio}
                dSpot={dSpot}
                effectiveRatio={effectiveRatio}
                spxDirectActive={spxDirectActive}
                derivedRatio={effectiveRatio}
                errors={errors}
              />
            </>
          ),
        ],
        [
          'sec-premarket',
          () => (
            <>
              <span
                id="sec-premarket"
                className="block scroll-mt-(--anchor-offset)"
              />
              <PreMarketSignals marketOpen={liveMarketOpen} />
            </>
          ),
        ],
        [
          'sec-premarket-futures',
          () => (
            <>
              <span
                id="sec-premarket-futures"
                className="block scroll-mt-(--anchor-offset)"
              />
              {market.hasData && (
                <PreMarketInput
                  date={vix.selectedDate}
                  spxPrice={results?.spot}
                  prevClose={yesterday?.close}
                />
              )}
            </>
          ),
        ],
        [
          'sec-advanced',
          () => (
            <>
              <span
                id="sec-advanced"
                className="block scroll-mt-(--anchor-offset)"
              />
              <AdvancedSection
                skewPct={skewPct}
                onSkewChange={setSkewPct}
                showIC={showIC}
                onToggleIC={handleToggleIC}
                wingWidth={wingWidth}
                onWingWidthChange={setWingWidth}
                contracts={contracts}
                onContractsChange={setContracts}
                showBWB={showBWB}
                onToggleBWB={handleToggleBWB}
                bwbNarrowWidth={bwbNarrowWidth}
                onBwbNarrowWidthChange={setBwbNarrowWidth}
                bwbWideMultiplier={bwbWideMultiplier}
                onBwbWideMultiplierChange={setBwbWideMultiplier}
                results={results}
                vixOHLC={vix.vixOHLC}
                vixOHLCField={vix.vixOHLCField}
                onOHLCFieldChange={vix.setVixOHLCField}
                vixDataLoaded={vix.vixDataLoaded}
                selectedDate={vix.selectedDate}
                etToday={vix.etToday}
                defaultCollapsed
              />
            </>
          ),
        ],
        [
          'sec-iv',
          () => (
            <>
              <span id="sec-iv" className="block scroll-mt-(--anchor-offset)" />
              <IVInputSection
                ivMode={ivMode}
                onIvModeChange={handleIvModeChange}
                vixInput={vixInput}
                onVixChange={handleVixChange}
                multiplier={multiplier}
                onMultiplierChange={setMultiplier}
                directIVInput={directIVInput}
                onDirectIVChange={setDirectIVInput}
                dVix={dVix}
                results={results}
                errors={errors}
                market={market}
                marketOpen={liveMarketOpen}
                selectedDate={vix.selectedDate}
                etToday={vix.etToday}
                historySnapshot={historySnapshot}
                entryTimeLabel={entryTimeLabel}
                onUseVix1dAsSigma={handleUseVix1dAsSigma}
                termShape={signals.vixTermShape}
                termShapeAdvice={signals.vixTermShapeAdvice}
                defaultCollapsed
              />
            </>
          ),
        ],
        [
          'sec-risk',
          () => (
            <LazySection
              id="sec-risk"
              label="Risk Calculator"
              fallback={<SkeletonSection lines={5} />}
            >
              <RiskCalculator defaultCollapsed />
            </LazySection>
          ),
        ],
        [
          'sec-regime',
          () => (
            <LazySection id="sec-regime" label="Market Regime">
              <MarketRegimeSection
                dVix={dVix}
                results={results}
                errors={errors}
                skewPct={skewPct}
                selectedDate={vix.selectedDate}
                etToday={vix.etToday}
                market={market}
                marketOpen={liveMarketOpen}
                showFlowRegime={isAuthenticated}
                cluster={cluster}
                historySnapshot={historySnapshot}
                historyCandles={historyData.history?.spx.candles}
                entryTimeLabel={entryTimeLabel}
                signals={signals}
                chain={liveChain}
                defaultCollapsed
              />
            </LazySection>
          ),
        ],
        [
          'sec-regime-0dte',
          () => (
            <LazySection
              id="sec-regime-0dte"
              label="0DTE Gamma Regime"
              fallback={<SkeletonSection lines={5} />}
            >
              <Regime0dte />
            </LazySection>
          ),
        ],
        [
          'sec-darkpool',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-darkpool"
              label="Dark Pool Levels"
            >
              <DarkPoolLevels
                levels={darkPool.levels}
                loading={darkPool.loading}
                error={darkPool.error}
                fetchedAt={darkPool.fetchedAt}
                spxPrice={
                  // SPX selector is the only one with a wired
                  // reference price; pass null for NDX/SPY/QQQ
                  // so the distance column hides cleanly until
                  // those price sources are added in a
                  // follow-up.
                  darkPool.selectedSymbol !== 'SPX'
                    ? null
                    : darkPool.isLive
                      ? (market.data.quotes?.spx?.price ??
                        results?.spot ??
                        spxVal ??
                        null)
                      : (results?.spot ?? spxVal ?? null)
                }
                onRefresh={darkPool.refresh}
                selectedSymbol={darkPool.selectedSymbol}
                onSymbolChange={darkPool.setSelectedSymbol}
                selectedDate={darkPool.selectedDate}
                onDateChange={darkPool.setSelectedDate}
                scrubTime={darkPool.scrubTime}
                isLive={darkPool.isLive}
                isScrubbed={darkPool.isScrubbed}
                canScrubPrev={darkPool.canScrubPrev}
                canScrubNext={darkPool.canScrubNext}
                onScrubPrev={darkPool.scrubPrev}
                onScrubNext={darkPool.scrubNext}
                onScrubTo={darkPool.scrubTo}
                timeGrid={darkPool.timeGrid}
                onScrubLive={darkPool.scrubLive}
              />
            </GatedSection>
          ),
        ],
        [
          'sec-gex-target',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-gex-target"
              label="GEX Target"
              fallback={<SkeletonSection lines={6} tall />}
            >
              <GexTarget marketOpen={liveMarketOpen} gexTarget={gexTarget} />
            </GatedSection>
          ),
        ],
        [
          'sec-gex-landscape',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-gex-landscape"
              label="GEX Landscape"
              fallback={<SkeletonSection lines={6} tall />}
            >
              <GexLandscape
                marketOpen={liveMarketOpen}
                onBiasChange={handleGexBiasChange}
              />
            </GatedSection>
          ),
        ],
        [
          'sec-zero-gamma',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-zero-gamma"
              label="Zero Gamma"
              fallback={<SkeletonSection lines={4} />}
            >
              <ZeroGammaPanel marketOpen={liveMarketOpen} />
            </GatedSection>
          ),
        ],
        [
          'sec-vega-spikes',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-vega-spikes"
              label="Dir Vega Spikes"
            >
              <VegaSpikeFeed marketOpen={liveMarketOpen} />
            </GatedSection>
          ),
        ],
        [
          'sec-interval-ba-history',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-interval-ba-history"
              label="Interval B/A History"
            >
              <IntervalBAFeed marketOpen={liveMarketOpen} />
            </GatedSection>
          ),
        ],
        [
          'sec-greek-flow',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-greek-flow"
              label="Greek Flow"
              fallback={<SkeletonSection lines={5} />}
            >
              <GreekFlowPanel marketOpen={liveMarketOpen} />
            </GatedSection>
          ),
        ],
        [
          'sec-dealer-regime',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-dealer-regime"
              label="Dealer Regime"
              fallback={<SkeletonSection lines={2} />}
            >
              <DealerRegimeTile marketOpen={liveMarketOpen} />
            </GatedSection>
          ),
        ],
        [
          'sec-strike-battle-map',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-strike-battle-map"
              label="Strike Battle Map"
              fallback={<SkeletonSection lines={5} />}
            >
              <StrikeBattleMap marketOpen={liveMarketOpen} />
            </GatedSection>
          ),
        ],
        [
          'sec-greek-heatmap',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-greek-heatmap"
              label="0DTE Greek Heatmap"
              fallback={<SkeletonSection lines={5} />}
            >
              <GreekHeatmapSection marketOpen={liveMarketOpen} />
            </GatedSection>
          ),
        ],
        [
          'sec-periscope-lottery',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-periscope-lottery"
              label="Periscope Lottery"
              fallback={<SkeletonSection lines={4} />}
            >
              <PeriscopeLotteryPanel
                defaultCollapsed
                marketOpen={liveMarketOpen}
              />
            </GatedSection>
          ),
        ],
        [
          'sec-gexbot',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-gexbot"
              label="GEXBot Taker Flow"
              fallback={<SkeletonSection lines={3} />}
            >
              <GexbotSection
                marketOpen={liveMarketOpen}
                isOwner={isOwner}
                spxSpot={market.data.quotes?.spx?.price ?? null}
                allDeltas={backtestMode ? null : (results?.allDeltas ?? null)}
                quotesFetchedAt={market.quotesFetchedAt}
                session={market.session}
              />
            </GatedSection>
          ),
        ],
        [
          'sec-gamma-node-detector',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-gamma-node-detector"
              label="Gamma-Node Composite Detector"
              fallback={<SkeletonSection lines={4} />}
            >
              <GammaNodeDetectorPanel marketOpen={liveMarketOpen} />
            </GatedSection>
          ),
        ],
        [
          'sec-periscope-exposure',
          () => (
            <GatedSection
              gate={hasMarketContext}
              id="sec-periscope-exposure"
              label="Periscope Exposure"
              fallback={<SkeletonSection lines={6} tall />}
            >
              <PeriscopePanel
                marketOpen={liveMarketOpen}
                view={periscope.view}
                emptyReason={periscope.emptyReason}
                asOf={periscope.asOf}
                loading={periscope.loading}
                error={periscope.error}
                onRefresh={periscope.refresh}
                availableSlots={periscope.availableSlots}
                selectedSlot={periscopeSlot}
                onSelectSlot={setPeriscopeSlot}
              />
            </GatedSection>
          ),
        ],
        [
          'sec-futures',
          () => (
            <LazySection
              id="sec-futures"
              label="Futures"
              fallback={<SkeletonSection lines={5} />}
            >
              <FuturesPanel defaultCollapsed marketOpen={liveMarketOpen} />
            </LazySection>
          ),
        ],
        [
          'sec-charts',
          () => (
            <LazySection
              id="sec-charts"
              label="Chart Analysis"
              fallback={<SkeletonSection lines={6} tall />}
            >
              <ChartAnalysis
                results={results}
                onAnalysisSaved={handleAnalysisSaved}
                context={analysisContext}
                csvPositionSummary={csvPositionSummary}
                defaultCollapsed
              />
            </LazySection>
          ),
        ],
        [
          'sec-history',
          () => (
            <LazySection id="sec-history" label="Analysis History">
              <AnalysisHistory
                refreshKey={historyRefreshKey}
                defaultCollapsed
              />
            </LazySection>
          ),
        ],
        [
          'sec-ml-insights',
          () => (
            <LazySection
              id="sec-ml-insights"
              label="ML Insights"
              fallback={<SkeletonSection lines={6} tall />}
            >
              <MLInsights defaultCollapsed />
            </LazySection>
          ),
        ],
        [
          'sec-periscope-history',
          () => (
            <LazySection
              id="sec-periscope-history"
              label="Periscope History"
              fallback={<SkeletonSection lines={4} tall />}
            >
              <PeriscopeChatHistory />
            </LazySection>
          ),
        ],
        [
          'sec-periscope-lessons',
          () => (
            <LazySection
              id="sec-periscope-lessons"
              label="Periscope Lesson Library"
              fallback={<SkeletonSection lines={4} tall />}
            >
              <LessonLibrary />
            </LazySection>
          ),
        ],
        [
          'sec-positions',
          () => (
            <LazySection
              id="sec-positions"
              label="Paper Dashboard"
              fallback={<SkeletonSection lines={5} tall />}
            >
              <PositionMonitor
                spotPrice={results?.spot ?? spxVal ?? 0}
                onPositionSummaryChange={setCsvPositionSummary}
                portfolioRiskThresholdPct={portfolioRiskThresholdPct}
                defaultCollapsed
              />
            </LazySection>
          ),
        ],
        [
          'sec-tracker',
          () => (
            <LazySection
              id="sec-tracker"
              label="Contract Tracker"
              fallback={<SkeletonSection lines={5} tall />}
            >
              <TrackerSection marketOpen={liveMarketOpen} />
            </LazySection>
          ),
        ],
        [
          'sec-bwb',
          () => (
            <LazySection
              id="sec-bwb"
              label="BWB Calculator"
              fallback={<SkeletonSection lines={5} tall />}
            >
              <BWBCalculator
                selectedDate={vix.selectedDate}
                vix={vixInput}
                defaultCollapsed
              />
            </LazySection>
          ),
        ],
        [
          'results',
          () => (
            <ErrorBoundary label="Results">
              <ResultsSection
                results={results}
                effectiveRatio={effectiveRatio}
                spxDirectActive={spxDirectActive}
                showIC={showIC}
                wingWidth={wingWidth}
                contracts={contracts}
                skewPct={skewPct}
                breakevenTarget={breakevenTarget}
                setBreakevenTarget={setBreakevenTarget}
                showBWB={showBWB}
                bwbNarrowWidth={bwbNarrowWidth}
                bwbWideMultiplier={bwbWideMultiplier}
              />
            </ErrorBoundary>
          ),
        ],
      ]),
    [
      analysisContext,
      backtestMode,
      breakevenTarget,
      bwbNarrowWidth,
      bwbWideMultiplier,
      chevronUrl,
      cluster,
      contracts,
      csvPositionSummary,
      dSpot,
      dVix,
      darkPool,
      directIVInput,
      effectiveRatio,
      entryTimeLabel,
      errors,
      gexTarget,
      handleAnalysisSaved,
      handleDateChange,
      handleGexBiasChange,
      handleIvModeChange,
      handleResumeLive,
      handleSpotChange,
      handleSpxChange,
      handleTimeAmPmChange,
      handleTimeHourChange,
      handleTimeMinuteChange,
      handleTimezoneChange,
      handleToggleBWB,
      handleToggleIC,
      handleUseVix1dAsSigma,
      handleVixChange,
      hasMarketContext,
      historyData.history?.spx,
      historyRefreshKey,
      historySnapshot,
      isAuthenticated,
      isOwner,
      ivMode,
      liveChain,
      liveMarketOpen,
      market,
      multiplier,
      periscope,
      periscopeSlot,
      portfolioRiskThresholdPct,
      results,
      setBreakevenTarget,
      setBwbNarrowWidth,
      setBwbWideMultiplier,
      setContracts,
      setCsvPositionSummary,
      setDirectIVInput,
      setMultiplier,
      setPeriscopeSlot,
      setSkewPct,
      setSpxRatio,
      setWingWidth,
      showBWB,
      showIC,
      signals,
      skewPct,
      spotPrice,
      spxDirect,
      spxDirectActive,
      spxRatio,
      spxVal,
      timeAmPm,
      timeEditedForDisplay,
      timeHour,
      timeMinute,
      timezone,
      vix.etToday,
      vix.selectedDate,
      vix.setVixOHLCField,
      vix.vixDataLoaded,
      vix.vixOHLC,
      vix.vixOHLCField,
      vixInput,
      wingWidth,
      yesterday,
    ],
  );

  const topBars = (
    <>
      <AlertBanner
        alerts={alertState.alerts}
        onAcknowledge={alertState.acknowledge}
      />
      <IntervalBAAlertBanner
        alerts={intervalBAAlertState.alerts}
        onAcknowledge={intervalBAAlertState.acknowledge}
        muted={intervalBAMute.muted}
        onToggleMute={intervalBAMute.toggle}
      />
    </>
  );

  const appHeader = (
    <AppHeader
      accessMode={accessMode}
      isOwner={isOwner}
      isBacktestMode={backtestMode}
      market={market}
      historyData={historyData}
      vix={vix}
      vixFileInputRef={vixFileInputRef}
      vixHandleFileUpload={vixHandleFileUpload}
      onVixCsvClick={handleVixCsvClick}
      collapseSignal={collapseSignal}
      onCollapseAll={handleCollapseAll}
      onRunMigrations={handleRunMigrations}
      migrateRunning={migrateRunning}
      onBackfillFeatures={handleBackfillFeatures}
      backfillRunning={backfillRunning}
      darkMode={darkMode}
      onDarkModeToggle={handleDarkModeToggle}
      onOpenPanelPrefs={() => setPanelPrefsOpen(true)}
      view={view}
      onViewChange={setView}
    />
  );

  const prefsModal = (
    <LazyPanelPrefsModal
      isOpen={panelPrefsOpen}
      onClose={() => setPanelPrefsOpen(false)}
      panelPrefs={panelPrefs}
      isAuthenticated={isAuthenticated}
      isOwner={isOwner}
      hasMarketOrSnapshot={hasMarketOrSnapshot}
    />
  );

  const notificationPrompt = market.hasData ? (
    <NotificationPermission
      permission={alertState.notificationPermission}
      onRequest={async () => {
        // Phase 3 path: bump Notification.permission so the
        // in-tab notifications fire from the polling hooks.
        await alertState.requestPermission();
        // v2 path: also register a Web Push subscription so
        // alerts can fire with the tab closed / minimized /
        // mobile PWA backgrounded. Silent no-op when
        // VITE_VAPID_PUBLIC_KEY is unset (v2 dormant).
        await pushSub.subscribe();
      }}
    />
  ) : null;

  const isAlerts = view === 'alerts';

  return (
    <CollapseAllContext.Provider value={collapseSignal}>
      <div
        id="app-shell"
        className={
          isAlerts
            ? 'text-primary flex h-dvh flex-col overflow-hidden font-serif transition-[background-color,color] duration-[250ms]'
            : 'text-primary min-h-dvh font-serif transition-[background-color,color] duration-[250ms]'
        }
      >
        {isAlerts ? (
          <a
            href="#options-alerts-main"
            className="bg-accent absolute top-0 -left-[9999px] z-[100] p-[8px_16px] font-sans text-sm text-white"
            onFocus={(e) => {
              (e.target as HTMLElement).style.left = '0';
            }}
            onBlur={(e) => {
              (e.target as HTMLElement).style.left = '-9999px';
            }}
          >
            Skip to options alerts
          </a>
        ) : (
          <a
            href="#results"
            className="bg-accent absolute top-0 -left-[9999px] z-[100] p-[8px_16px] font-sans text-sm text-white"
            onFocus={(e) => {
              (e.target as HTMLElement).style.left = '0';
            }}
            onBlur={(e) => {
              (e.target as HTMLElement).style.left = '-9999px';
            }}
          >
            Skip to results
          </a>
        )}

        {topBars}

        {appHeader}

        {prefsModal}

        {isAlerts ? (
          <>
            {notificationPrompt}
            <OptionsAlertsView
              marketOpen={liveMarketOpen}
              hasMarketContext={hasMarketContext}
            />
          </>
        ) : (
          <div className="lg:flex lg:items-start">
            <SectionNav
              sections={navSections}
              orientation="vertical"
              bottomSlot={<AccessKeyButton />}
            />

            <div className="lg:min-w-0 lg:flex-1">
              <SectionNav sections={navSections} orientation="horizontal" />

              {notificationPrompt}

              <div className="mx-auto max-w-[660px] px-5 pt-6 pb-12 lg:max-w-6xl">
                {/* Subtitle — below sticky header */}
                <p className="text-secondary mb-1 text-[15px] leading-normal">
                  Black-Scholes approximation for delta-based strike placement
                </p>
                <p className="text-tertiary mb-8 text-xs italic">
                  Per Unusual Whales data policy, no market data, raw or
                  derived, is publicly available on this site.
                </p>

                <main>
                  <EventDayWarning
                    selectedDate={vix.selectedDate}
                    liveEvents={selectedDateEvents}
                    failed={selectedDateEventsFailed}
                    onRetry={retrySelectedDateEvents}
                  />

                  {/*
                  Two-level panel render — outer iterates resolved
                  groups (registry order, possibly user-reordered);
                  inner iterates panels within each group (registry
                  order, possibly user-reordered). The `panelMap`
                  useMemo above owns the renderer closures (each
                  closes over ~15 hooks); <PanelRouter> owns the
                  iteration / hidden-skip / group-header logic.

                  Auth/market context gating is delegated to
                  getPanelRegistry() — if a panel id isn't in the
                  resolved order, the renderer never runs, so the
                  inline `isAuthenticated && ...` checks the
                  pre-refactor code had are redundant here.

                  Spec: docs/superpowers/specs/panel-reordering-2026-05-17.md
                */}
                  <PanelRouter
                    panelMap={panelMap}
                    resolvedGroups={resolvedGroups}
                    resolvedPanelsByGroup={resolvedPanelsByGroup}
                    isHidden={panelPrefs.isHidden}
                  />
                </main>
              </div>
            </div>
          </div>
        )}
      </div>
      {!isAlerts && <BackToTop />}
      <UpdateAvailableBanner
        pushedUp={historySnapshot != null && !backtestDiagDismissed}
      />
      {historySnapshot != null && !backtestDiagDismissed && (
        <BacktestDiag
          snapshot={historySnapshot}
          history={historyData}
          timeHour={timeHour}
          timeMinute={timeMinute}
          timeAmPm={timeAmPm}
          timezone={timezone}
          onDismiss={() => setBacktestDiagDismissed(true)}
        />
      )}
      <Analytics />
      <SpeedInsights />
    </CollapseAllContext.Provider>
  );
}
