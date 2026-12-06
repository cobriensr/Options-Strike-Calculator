/**
 * TickerNetFlowChart — UW-style two-pane chart for one ticker's
 * intraday net flow. Top pane overlays the underlying stock price
 * (yellow, left axis) on cumulative NCP / NPP (green / red, right
 * axis). Bottom pane renders a single signed area for cumulative
 * net volume (cumNcv − cumNpv) — green above zero, red below.
 *
 * Built on lightweight-charts v5 to match the existing GexTarget
 * PriceChart pattern in this codebase. Imperative chart, created
 * once, updated by data effects. Time axis is shared across panes
 * so the crosshair stays in lockstep between the price/flow pane
 * and the volume pane.
 *
 * Why three series in the top pane: the user trades 0DTE options
 * but the entry signal is the underlying's drift relative to the
 * net call vs put flow regime. Reading "price climbing while NCP
 * climbs" is a different setup than "price climbing while NPP
 * also climbs" — the cumulative flow lines disambiguate.
 *
 * Fire-time marker: lightweight-charts has no native vertical
 * line, so we paint a thin overlay div positioned via the
 * timeScale's `timeToCoordinate` helper. Re-pinned on every chart
 * resize and data update.
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  createChart,
  CrosshairMode,
  LineSeries,
  BaselineSeries,
  LineStyle,
} from 'lightweight-charts';
import type {
  IChartApi,
  ISeriesApi,
  MouseEventParams,
  Time,
  UTCTimestamp,
} from 'lightweight-charts';
import * as Sentry from '@sentry/react';
import type { NetFlowTick, TickerCandle } from '../LotteryFinder/types.js';
import {
  isoToUtcSec,
  sessionBoundsSec,
  sessionMinuteGrid,
  dedupAscending,
  isDroppedTickTs,
} from './netflow-time-grid.js';
import type { Point } from './netflow-time-grid.js';
import { SrHint } from '../ui/SrHint.js';

// Hover text of the inline header's metric spans. Each is also that span's
// hidden text (see SrHint), so a screen reader hears what a hover shows, and
// one string each keeps the two from drifting apart.
const NCP_TOOLTIP = 'Cumulative Net Call Premium $ (call buys − call sells)';
const NPP_TOOLTIP = 'Cumulative Net Put Premium $ (put buys − put sells)';
const PREMIUM_DIVERGENCE_TOOLTIP =
  'Premium divergence: NCP − NPP. Positive = bull $-flow; negative = bear $-flow.';
const NCV_TOOLTIP = 'Cumulative net call volume (contracts)';
const NPV_TOOLTIP = 'Cumulative net put volume (contracts)';
const NET_VOLUME_TOOLTIP =
  'Net volume (contracts): NCV − NPV. Bottom-pane series.';

/** Live crosshair readout state — populated on hover, cleared on leave. */
interface CrosshairReadout {
  time: UTCTimestamp;
  price: number | null;
  ncp: number | null;
  npp: number | null;
  netVol: number | null;
}

/**
 * Magnitude text for the three compact formatters below: bare under 1K,
 * `K` with `kDecimals` decimals, `M` with `mDecimals`. The unit is picked
 * from the ROUNDED value, so a figure that rounds up to 1,000 of its unit
 * moves up one: 999.6 reads "1K" (not "1000"), 999,600 reads "1.00M" (not
 * "1000K"). Choosing the unit first and rounding after left both gaps.
 */
const compactMagnitude = (
  abs: number,
  kDecimals: number,
  mDecimals: number,
): string => {
  if (Number((abs / 1_000).toFixed(kDecimals)) >= 1_000) {
    return `${(abs / 1_000_000).toFixed(mDecimals)}M`;
  }
  if (Math.round(abs) >= 1_000) return `${(abs / 1_000).toFixed(kDecimals)}K`;
  return abs.toFixed(0);
};

/**
 * The magnitude text of a negative figure that rounded to nothing is "0".
 * Such a figure takes no minus sign (−0.3 reads "0", not "−0"), the same
 * rule headerVol applies by signing the rounded value.
 */
const ROUNDED_TO_ZERO = '0';

/**
 * A signed figure (crosshair strip or header): its text and whether that text
 * carries a minus. The minus is decided once, from the rounded value, so a
 * caller that colors the figure reads `negative` and can never disagree with
 * the text (a Δ of −0.3 prints "+$0", so it must not be colored as a loss).
 */
interface SignedFigure {
  text: string;
  negative: boolean;
}

const signedFigure = (
  n: number,
  prefix: string,
  kDecimals: number,
  mDecimals: number,
): SignedFigure => {
  const magnitude = compactMagnitude(Math.abs(n), kDecimals, mDecimals);
  const negative = !(n >= 0 || magnitude === ROUNDED_TO_ZERO);
  return { text: `${negative ? '−' : '+'}${prefix}${magnitude}`, negative };
};

/** Compact signed $-figure for the crosshair tooltip. */
const signedDollar = (n: number): SignedFigure => signedFigure(n, '$', 0, 2);

/** Compact signed vol-figure for the crosshair tooltip. */
const signedVol = (n: number): SignedFigure => signedFigure(n, '', 1, 2);

/** Text color for a signed crosshair figure: rose for a minus, else emerald. */
const figureColor = ({ negative }: SignedFigure): string =>
  negative ? 'text-rose-300' : 'text-emerald-300';

/**
 * Compact premium figure for the inline header — matches the UW chart's
 * top strip ("656K", "-76.1M"): negatives carry a "-", positives are bare,
 * no "$" prefix (the colored dot already labels the series). `negative` is
 * the printed minus, so the signed Δ$ colors itself from it.
 */
const headerPremium = (n: number): SignedFigure => {
  // U+2212 minus (not ASCII hyphen) to match the crosshair-tooltip
  // figures (signedDollar/signedVol) in this same component.
  const magnitude = compactMagnitude(Math.abs(n), 0, 1);
  const negative = n < 0 && magnitude !== ROUNDED_TO_ZERO;
  return { text: `${negative ? '−' : ''}${magnitude}`, negative };
};

/** Net-volume figure for the header — raw integer with thousands commas
 *  ("−55,440"), matching UW's "Vol:" readout. Builds the sign explicitly
 *  with a U+2212 minus so the glyph matches the rest of the component and
 *  a rounded −0 never renders as "-0". `negative` is the printed minus. */
const headerVol = (n: number): SignedFigure => {
  const rounded = Math.round(n);
  const abs = Math.abs(rounded).toLocaleString('en-US');
  const negative = rounded < 0;
  return { text: negative ? `−${abs}` : abs, negative };
};

/** Text color for a signed header figure: red for a minus, else green. */
const headerFigureColor = ({ negative }: SignedFigure): string =>
  negative ? 'text-red-300' : 'text-green-300';

/** Freshness label for the header — "M/D h:mm AM" in CT, from the last tick. */
const fmtHeaderTime = (iso: string): string => {
  const d = new Date(iso);
  const md = d.toLocaleDateString('en-US', {
    month: 'numeric',
    day: 'numeric',
    timeZone: 'America/Chicago',
  });
  const tm = d.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'America/Chicago',
  });
  return `${md} ${tm}`;
};

interface TickerNetFlowChartProps {
  /** Per-tick rows with cumNcp / cumNpp / cumNcv / cumNpv populated. */
  series: NetFlowTick[];
  /** Per-minute underlying candles. May be empty while loading. */
  candles: TickerCandle[];
  /** Previous trading session's close — drawn as a dashed reference line on the price axis. */
  previousClose?: number | null;
  /** Optional fire-time marker (UTC ISO). Renders a vertical purple line. */
  markerTs?: string;
  /**
   * YYYY-MM-DD trading day. Used to pin the visible window to the full
   * regular session (08:30–15:00 CT) regardless of how much data has
   * arrived. Without this, lightweight-charts auto-fits to the data,
   * which collapses the axis to a tiny window when the daemon has only
   * indexed the last few minutes. Optional only to keep existing tests
   * green — production callers (LotteryRow) always pass it.
   */
  date?: string;
  /**
   * UTC-second cursor time pushed down from the sibling CONTRACT chart
   * via the parent LotteryRow. When set, this chart paints a synced
   * crosshair (via lightweight-charts' setCrosshairPosition) at the
   * matching time on the price series. `null` clears the synced
   * cursor.
   */
  syncHoverTime?: number | null;
  /**
   * Fired when the chart's crosshair moves over real data. Bubbles up
   * the UTC-second timestamp so the CONTRACT chart can mirror the
   * cursor. Receives `null` when the cursor leaves the chart.
   */
  onHoverTime?: (t: number | null) => void;
  /** Total chart height in pixels. Default 220. */
  height?: number;
  /**
   * Underlying ticker symbol. When provided (and ≥1 tick is present), the
   * chart renders the UW-style inline metric header (symbol/spot · Vol ·
   * NPP · NCP) above the canvas. Omitted callers get the bare chart — the
   * header is opt-in for back-compat with tests and older consumers.
   */
  symbol?: string;
  ariaLabel: string;
}

/** Format a UTCTimestamp (seconds) as a CT HH:MM string. */
const formatCt = (t: UTCTimestamp): string =>
  new Date((t as number) * 1000).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'America/Chicago',
  });

function TickerNetFlowChartInner({
  series,
  candles,
  previousClose,
  markerTs,
  date,
  syncHoverTime,
  onHoverTime,
  height = 220,
  symbol,
  ariaLabel,
}: TickerNetFlowChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const priceSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ncpSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const nppSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const netVolSeriesRef = useRef<ISeriesApi<'Baseline'> | null>(null);
  const prevCloseLineRef = useRef<ReturnType<
    NonNullable<typeof priceSeriesRef.current>['createPriceLine']
  > | null>(null);

  /** Pixel x-coordinate of the fire-time marker, recomputed on every
   *  data update + resize. `null` when off-chart or unmeasurable. */
  const [markerX, setMarkerX] = useState<number | null>(null);
  /** Pixel y-coordinate of the volume pane's top edge, used to pin the
   *  "Net Volume" pane-title overlay. Recomputed on data/resize. `null`
   *  until the chart reports pane geometry. */
  const [volPaneTop, setVolPaneTop] = useState<number | null>(null);
  /**
   * Crosshair-driven readout for the floating tooltip strip. lightweight-
   * charts already paints a per-series legend, but it's spread across the
   * left/right gutters; users want a single compact strip that reads
   * "@ 11:32 CT  price 124.50  NCP +1.4M  NPP +14.3M  Δ −12.9M". */
  const [readout, setReadout] = useState<CrosshairReadout | null>(null);

  /**
   * Latest `onHoverTime` callback, accessed via ref so the
   * create-chart effect (which runs once) can call the current
   * callback without re-binding on every prop change. */
  const onHoverTimeRef = useRef<typeof onHoverTime>(onHoverTime);
  onHoverTimeRef.current = onHoverTime;

  /**
   * Flag set while we're imperatively driving the crosshair via
   * `setCrosshairPosition` (sync from sibling). Without this, the
   * sibling-driven move would re-trigger our own `crosshairMove`
   * callback, which would call `onHoverTime` and create a feedback
   * loop with the parent's lifted state. */
  const isSyncingRef = useRef(false);

  // ── Build series data (memoized per props) ──────────────────────
  const flowData = useMemo(() => {
    if (series.length < 2) return null;
    // A malformed `ts` becomes a NaN-timed point here; sessionMinuteGrid
    // drops (and counts) those so one bad tick can't poison the grid and
    // wipe the whole chart (the production blank-chart bug).
    const toTime = (ts: string): UTCTimestamp =>
      isoToUtcSec(ts) ?? (Number.NaN as UTCTimestamp);
    const ncpRaw: Point[] = series.map((r) => ({
      time: toTime(r.ts),
      value: r.cumNcp,
    }));
    const nppRaw: Point[] = series.map((r) => ({
      time: toTime(r.ts),
      value: r.cumNpp,
    }));
    const netVolRaw: Point[] = series.map((r) => ({
      time: toTime(r.ts),
      value: r.cumNcv - r.cumNpv,
    }));
    // Lay each series on a uniform full-session minute grid so the time
    // scale spans 08:30→close and the fire marker stays pinned regardless
    // of live tick density (see sessionMinuteGrid).
    const ncp = sessionMinuteGrid(ncpRaw, date);
    const npp = sessionMinuteGrid(nppRaw, date);
    const netVol = sessionMinuteGrid(netVolRaw, date);
    // All three series share the same `ts` column, so one dropped count
    // (and one sample raw string) describes them all.
    return {
      ncp: ncp.points,
      npp: npp.points,
      netVol: netVol.points,
      dropped: ncp.dropped,
      // isDroppedTickTs covers BOTH drop classes (unparsable AND
      // finite-but-outside-the-session-clamp), so the Sentry sample
      // surfaces the raw string for whichever tick the grid rejected. It
      // applies the grid's own parse and clamp, so whenever the grid
      // dropped something the search finds a tick.
      sampleDroppedTs:
        ncp.dropped > 0
          ? series.find((r) => isDroppedTickTs(r.ts, date))?.ts
          : undefined,
    };
  }, [series, date]);

  /** One Sentry breadcrumb per MOUNT (not per poll — the same poisoned
   *  tick re-arrives on every refetch) when malformed timestamps were
   *  dropped. Converts the next field occurrence into a one-look
   *  diagnosis: which ticker, how many ticks, and a sample raw `ts`. */
  const droppedReportedRef = useRef(false);
  useEffect(() => {
    if (!flowData || flowData.dropped === 0 || droppedReportedRef.current) {
      return;
    }
    droppedReportedRef.current = true;
    Sentry.captureMessage('TickerNetFlowChart.droppedMalformedTicks', {
      level: 'warning',
      extra: {
        symbol: symbol ?? null,
        dropped: flowData.dropped,
        sampleTs: flowData.sampleDroppedTs,
      },
    });
  }, [flowData, symbol]);

  /** One Sentry warning per `date` value that sessionBoundsSec can't read
   *  (e.g. "2026-13-01"). sessionBoundsSec is silent on purpose, since it
   *  runs on every poll, so this effect is the only signal that the chart
   *  went unpinned. Keyed on `date` alone: a poll or any other prop change
   *  re-renders with the same date and sends nothing. */
  useEffect(() => {
    if (date == null || sessionBoundsSec(date) != null) return;
    Sentry.captureMessage('TickerNetFlowChart.malformedDate', {
      level: 'warning',
      extra: { date },
    });
  }, [date]);

  const priceData = useMemo<Point[] | null>(() => {
    if (candles.length === 0) return null;
    // Candles with a malformed `ts` are dropped for the same NaN-poisoning
    // reason as flow ticks (lightweight-charts rejects NaN times).
    const raw: Point[] = [];
    for (const c of candles) {
      const t = isoToUtcSec(c.ts);
      if (t != null) raw.push({ time: t, value: c.close });
    }
    return dedupAscending(raw);
  }, [candles]);

  // ── Latest values for the UW-style inline header ────────────────
  // Derived from the same series/candles the chart already renders, so
  // the header can't drift from the lines. `spot` is null until the
  // first candle arrives; the premium/volume values come from the last
  // cumulative tick.
  const headerStats = useMemo(() => {
    const last = series.at(-1);
    if (!last) return null;
    return {
      time: last.ts,
      spot: candles.at(-1)?.close ?? null,
      ncp: last.cumNcp, // cumulative net call premium $
      npp: last.cumNpp, // cumulative net put premium $
      // Premium divergence (Δ$), formatted once: the header prints its text
      // and takes its color from the same figure.
      diff: headerPremium(last.cumNcp - last.cumNpp),
      ncv: last.cumNcv, // cumulative net call volume (contracts)
      npv: last.cumNpv, // cumulative net put volume (contracts)
      // Volume divergence (Δv) = bottom pane, formatted once the same way.
      diffVol: headerVol(last.cumNcv - last.cumNpv),
    };
  }, [series, candles]);

  // ── Create chart once ──────────────────────────────────────────
  // Deps are intentionally empty — the container is always mounted
  // (see render-time JSX) so this fires on initial mount and stays
  // alive for the life of the row. Height changes apply via a
  // separate effect below.
  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      width: containerRef.current.clientWidth,
      height,
      layout: {
        background: { color: 'transparent' },
        textColor: '#a3a3a3',
        fontSize: 10,
      },
      grid: {
        vertLines: { color: 'rgba(64,64,64,0.25)' },
        horzLines: { color: 'rgba(64,64,64,0.25)' },
      },
      crosshair: { mode: CrosshairMode.Magnet },
      rightPriceScale: { borderColor: '#262626' },
      leftPriceScale: { visible: true, borderColor: '#262626' },
      timeScale: {
        borderColor: '#262626',
        timeVisible: true,
        secondsVisible: false,
        // `localization.timeFormatter` only formats the crosshair tooltip;
        // axis tick labels need their own formatter or they default to UTC.
        // Without this the axis renders 13:30–20:00 (UTC) instead of
        // 08:30–15:00 (CT) for the regular session. Verified bug pre-fix.
        tickMarkFormatter: (t: UTCTimestamp) => formatCt(t),
      },
      localization: {
        // Crosshair-tooltip time formatter (separate from axis labels).
        timeFormatter: (t: UTCTimestamp) => formatCt(t),
      },
    });
    chartRef.current = chart;

    // Top pane (index 0): price (left axis) + NCP/NPP (right axis). The
    // series are held in locals too: the crosshair callback below closes
    // over them (always set), while the refs serve the other effects and are
    // nulled on cleanup.
    const priceSeries = chart.addSeries(LineSeries, {
      color: '#fbbf24', // amber-400 — yellow, matches UW
      lineWidth: 2,
      priceScaleId: 'left',
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const ncpSeries = chart.addSeries(LineSeries, {
      color: '#34d399', // emerald-400
      lineWidth: 1,
      priceScaleId: 'right',
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const nppSeries = chart.addSeries(LineSeries, {
      color: '#f87171', // red-400
      lineWidth: 1,
      priceScaleId: 'right',
      priceLineVisible: false,
      lastValueVisible: false,
    });

    // Bottom pane (index 1): cumulative net volume signed area.
    const netVolSeries = chart.addSeries(
      BaselineSeries,
      {
        baseValue: { type: 'price', price: 0 },
        topLineColor: '#34d399',
        topFillColor1: 'rgba(52,211,153,0.45)',
        topFillColor2: 'rgba(52,211,153,0.05)',
        bottomLineColor: '#f87171',
        bottomFillColor1: 'rgba(248,113,113,0.05)',
        bottomFillColor2: 'rgba(248,113,113,0.45)',
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
      },
      1, // pane index — second pane below the main pane
    );
    priceSeriesRef.current = priceSeries;
    ncpSeriesRef.current = ncpSeries;
    nppSeriesRef.current = nppSeries;
    netVolSeriesRef.current = netVolSeries;
    // Zero reference on the volume pane.
    netVolSeries.createPriceLine({
      price: 0,
      color: 'rgba(255,255,255,0.25)',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: false,
      title: '',
    });

    // Premium-dominant pane split (3:1), matching the UW reference where
    // Net Premiums gets the bulk of the height and Net Volume is a thin
    // strip below. Feature-checked rather than try/caught so a library
    // shape change surfaces instead of silently swallowing.
    if (typeof chart.panes === 'function') {
      const panes = chart.panes();
      panes[0]?.setStretchFactor(3);
      panes[1]?.setStretchFactor(1);
    }

    // ── Crosshair subscription drives the floating readout strip ──
    // Called on every mouse move within the chart canvas. When the
    // cursor leaves the chart, `param.time` is undefined — we use that
    // to clear the readout. lightweight-charts internally rAF-batches
    // these callbacks so no extra debouncing is needed.
    const onCrosshair = (param: MouseEventParams<Time>) => {
      if (param.time == null) {
        setReadout(null);
        // Don't emit when the move came from our own setCrosshairPosition.
        if (!isSyncingRef.current) onHoverTimeRef.current?.(null);
        return;
      }
      const t = param.time as UTCTimestamp;
      const readSeries = (
        s: ISeriesApi<'Line'> | ISeriesApi<'Baseline'>,
      ): number | null => {
        const v = param.seriesData.get(s);
        if (v == null) return null;
        // Both Line and Baseline series carry a `value` field.
        if (
          typeof v === 'object' &&
          'value' in v &&
          typeof v.value === 'number'
        ) {
          return v.value;
        }
        return null;
      };
      setReadout({
        time: t,
        price: readSeries(priceSeries),
        ncp: readSeries(ncpSeries),
        npp: readSeries(nppSeries),
        netVol: readSeries(netVolSeries),
      });
      // Emit the cursor's UTC second upward — but only when this move
      // came from a real user gesture, not our own sync-from-sibling.
      if (!isSyncingRef.current) onHoverTimeRef.current?.(t as number);
    };
    chart.subscribeCrosshairMove(onCrosshair);

    return () => {
      chart.unsubscribeCrosshairMove(onCrosshair);
      chart.remove();
      chartRef.current = null;
      priceSeriesRef.current = null;
      ncpSeriesRef.current = null;
      nppSeriesRef.current = null;
      netVolSeriesRef.current = null;
      prevCloseLineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply height changes without recreating the chart.
  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  // ── Update data ────────────────────────────────────────────────
  useEffect(() => {
    if (!flowData || !ncpSeriesRef.current || !nppSeriesRef.current) return;
    ncpSeriesRef.current.setData(flowData.ncp);
    nppSeriesRef.current.setData(flowData.npp);
    // The create effect assigns all four series refs together, so the NCP
    // and NPP guard above implies net volume is set too.
    netVolSeriesRef.current?.setData(flowData.netVol);
  }, [flowData]);

  // ── Pin visible window to the full regular session ─────────────
  // Previously a one-shot `fitContent()` ran on first non-empty data
  // load. That collapsed the axis to a 14-minute window whenever the
  // first poll only had the tail of the session indexed. Pin to the
  // explicit 08:30–15:00 CT range on every data/date change so the
  // axis always reads as a full trading day. Falls back to fitContent
  // when `date` isn't supplied (tests) or can't be read as a session date.
  useEffect(() => {
    if (!chartRef.current) return;
    if (!flowData && !priceData) return;
    const ts = chartRef.current.timeScale();
    // `setVisibleRange(open→close)` pins the axis to the full 08:30→close
    // session, but lightweight-charts can only map those bounds to logical
    // indices against a series that SPANS them. Only the FLOW series is laid
    // on a uniform full-session minute grid (sessionMinuteGrid); the price
    // series is not gridded and may not reach the bounds. So when there's no
    // flow data (a ticker with <2 net-flow ticks — e.g. a net-flow data gap),
    // pinning would throw "Value is null" and the ErrorBoundary would nuke the
    // entire alert panel. Pin only when the flow grid exists; else fitContent
    // (null-safe) to whatever data is present.
    // An empty flow grid (all ticks dropped as malformed) can't span the
    // session bounds either — treat it like "no flow data" and fit. So does
    // a `date` with no usable bounds (sessionBoundsSec → null): the flow
    // series then went unpinned onto the chart as plain points, and fitting
    // to them is the whole fallback — no warning, nothing to report.
    const bounds = date == null ? null : sessionBoundsSec(date);
    if (bounds == null || !flowData || flowData.ncp.length === 0) {
      ts.fitContent();
      return;
    }
    // Only the explicit pin can still throw (setVisibleRange → "Value is
    // null" if no series spans the bounds). Scope the catch to just that,
    // and breadcrumb it rather than swallow silently — never rethrow (would
    // blank the panel).
    try {
      ts.setVisibleRange({
        from: bounds.openSec as UTCTimestamp,
        to: bounds.closeSec as UTCTimestamp,
      });
    } catch (err) {
      Sentry.captureMessage('TickerNetFlowChart.setVisibleRange skipped', {
        level: 'warning',
        extra: {
          date,
          error: err instanceof Error ? err.message : String(err),
        },
      });
      // Degrade to "all data visible" instead of the library's default
      // right-aligned ~1h tail view, which reads as a blank/clipped chart.
      ts.fitContent();
    }
  }, [flowData, priceData, date]);

  useEffect(() => {
    if (!priceData || !priceSeriesRef.current) {
      // No candles yet (or cleared) — clear the series so a stale
      // line doesn't linger after a refetch.
      priceSeriesRef.current?.setData([]);
      return;
    }
    priceSeriesRef.current.setData(priceData);
  }, [priceData]);

  // Previous-close horizontal reference on the price axis. Cheap UW
  // parity touch — gives the user "is today's spot above or below
  // yesterday's close?" without arithmetic.
  useEffect(() => {
    const ps = priceSeriesRef.current;
    if (!ps) return;
    if (prevCloseLineRef.current) {
      ps.removePriceLine(prevCloseLineRef.current);
      prevCloseLineRef.current = null;
    }
    if (previousClose != null && Number.isFinite(previousClose)) {
      prevCloseLineRef.current = ps.createPriceLine({
        price: previousClose,
        color: 'rgba(251, 191, 36, 0.45)',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: 'prev close',
      });
    }
  }, [previousClose]);

  // ── Sibling-driven crosshair sync ───────────────────────────────
  // When the CONTRACT panel reports its cursor time, push it onto our
  // own crosshair via setCrosshairPosition. The `isSyncingRef` flag
  // suppresses the resulting crosshairMove from re-emitting upward.
  // lightweight-charts dispatches crosshairMove SYNCHRONOUSLY inside
  // setCrosshairPosition / clearCrosshairPosition, so we can flip the
  // flag, run the imperative call, and clear it again in the same tick
  // — no microtask gymnastics, no risk of swallowing a legitimate
  // user move that lands in the same animation frame.
  useEffect(() => {
    const chart = chartRef.current;
    const priceSeries = priceSeriesRef.current;
    if (!chart || !priceSeries) return;
    isSyncingRef.current = true;
    try {
      if (syncHoverTime == null) {
        chart.clearCrosshairPosition();
      } else {
        chart.setCrosshairPosition(
          // Price arg is meaningless when we only want the time crosshair
          // — lightweight-charts requires it but uses it only for vertical
          // pinning on the price scale. NaN tells the chart "no price
          // pin" and just draws the vertical line at the requested time.
          Number.NaN,
          syncHoverTime as UTCTimestamp,
          priceSeries,
        );
      }
    } catch (err) {
      // setCrosshairPosition throws "Value is null" when the requested time
      // can't be mapped to a logical coordinate — i.e. the target series is
      // empty/degenerate (no net-flow ticks AND candles not yet loaded). The
      // cross-pane crosshair sync is purely cosmetic, so never let it bubble
      // to the ErrorBoundary and blank the whole alert panel. Same class as
      // the setVisibleRange guard above.
      Sentry.captureMessage('TickerNetFlowChart.setCrosshairPosition skipped', {
        level: 'warning',
        extra: {
          syncHoverTime,
          error: err instanceof Error ? err.message : String(err),
        },
      });
    } finally {
      isSyncingRef.current = false;
    }
  }, [syncHoverTime]);

  // ── Marker x-coordinate, recomputed on data + visible-range +
  //     width changes ─────────────────────────────────────────────
  // Visible-range subscriptions cover scroll/zoom; size subscriptions
  // cover container width changes that don't shift the visible range.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || markerTs == null) {
      setMarkerX(null);
      return;
    }
    const ts = isoToUtcSec(markerTs);
    if (ts == null) {
      // Malformed marker timestamp — no coordinate to pin to.
      setMarkerX(null);
      return;
    }
    const recompute = () => {
      const x = chart.timeScale().timeToCoordinate(ts);
      setMarkerX(typeof x === 'number' ? x : null);
    };
    recompute();
    chart.timeScale().subscribeVisibleTimeRangeChange(recompute);
    chart.timeScale().subscribeSizeChange(recompute);
    return () => {
      chart.timeScale().unsubscribeVisibleTimeRangeChange(recompute);
      chart.timeScale().unsubscribeSizeChange(recompute);
    };
  }, [markerTs, flowData, priceData]);

  // ── Volume-pane top edge, for the "Net Volume" title overlay ─────
  // The price pane (index 0) height equals the y-offset of the volume
  // pane's top. Getting this right is fiddly: getHeight() read
  // synchronously during commit returns the PRE-stretch geometry, before
  // lightweight-charts applies the 3:1 split in its next layout pass — so
  // the synchronous read alone leaves the label at ~50%. And
  // subscribeSizeChange is a *time-scale* (width) signal that does not
  // fire on a purely vertical pane reflow. So we: (1) read synchronously
  // for an immediate value, (2) re-read after layout via rAF for the
  // correct post-stretch position, and (3) observe the price pane's own
  // DOM element so any later vertical reflow re-pins the label.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || typeof chart.panes !== 'function') {
      setVolPaneTop(null);
      return;
    }
    const recompute = () => {
      const pricePane = chart.panes()[0];
      const h = pricePane?.getHeight();
      setVolPaneTop(typeof h === 'number' && h > 0 ? h : null);
    };
    recompute();
    // Double-rAF: the stretch factor is applied in a layout pass, so one
    // frame isn't always enough for getHeight() to report the split.
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(recompute);
    });

    let ro: ResizeObserver | undefined;
    const paneEl = chart.panes()[0]?.getHTMLElement?.();
    if (paneEl) {
      ro = new ResizeObserver(() => recompute());
      ro.observe(paneEl);
    }
    chart.timeScale().subscribeSizeChange(recompute);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      ro?.disconnect();
      chart.timeScale().unsubscribeSizeChange(recompute);
    };
  }, [flowData, priceData, height]);

  // ── Width-only responsive resize ───────────────────────────────
  useEffect(() => {
    if (!containerRef.current || !chartRef.current) return;
    // One observed element, so one entry per callback.
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        chartRef.current?.applyOptions({ width: entry.contentRect.width });
      }
    });
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  // The container is always mounted so the create-effect can attach
  // on first render. Until both series have ≥2 ticks, we paint a
  // small "waiting" label as an overlay.
  const showPlaceholder = series.length < 2;

  /** Δ between live NCP and NPP values at the cursor, when both are read.
   *  Formatted once: the strip prints its text and takes its color from it. */
  const diffFigure =
    readout != null && readout.ncp != null && readout.npp != null
      ? signedDollar(readout.ncp - readout.npp)
      : null;
  /** Net volume at the cursor, formatted once for the same reason. */
  const netVolFigure =
    readout?.netVol != null ? signedVol(readout.netVol) : null;

  /** UW-style inline metric header — opt-in via a non-empty `symbol`,
   *  hidden while the chart is still waiting for its first two ticks. */
  const showHeader =
    symbol != null && symbol !== '' && !showPlaceholder && headerStats != null;

  return (
    <div className="w-full">
      {showHeader && (
        <div
          className="mb-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[11px] leading-tight"
          role="group"
          aria-label={`Net-flow summary for ${symbol}`}
        >
          <span className="text-neutral-500">
            {fmtHeaderTime(headerStats.time)}
          </span>
          {/* Ticker + spot. The symbol always renders (it identifies the
              chart); the spot price is appended only once candles arrive —
              candles and net-flow come from separate fetches, so the symbol
              must not hide while spot is still loading. Amber dot maps to
              the price line. */}
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden
              className="inline-block h-1.5 w-1.5 rounded-full bg-amber-400"
            />
            <span className="text-neutral-400">{symbol}</span>
            {headerStats.spot != null && (
              <span className="text-neutral-100">
                {headerStats.spot.toFixed(2)}
              </span>
            )}
          </span>
          <span
            className="inline-flex items-center gap-1.5"
            title={NCP_TOOLTIP}
          >
            <span
              aria-hidden
              className="inline-block h-1.5 w-1.5 rounded-full bg-green-400"
            />
            <span className="text-neutral-400">NCP</span>
            <span className="text-neutral-100">
              {headerPremium(headerStats.ncp).text}
            </span>
            <SrHint>{NCP_TOOLTIP}</SrHint>
          </span>
          <span
            className="inline-flex items-center gap-1.5"
            title={NPP_TOOLTIP}
          >
            <span
              aria-hidden
              className="inline-block h-1.5 w-1.5 rounded-full bg-red-400"
            />
            <span className="text-neutral-400">NPP</span>
            <span className="text-neutral-100">
              {headerPremium(headerStats.npp).text}
            </span>
            <SrHint>{NPP_TOOLTIP}</SrHint>
          </span>
          {/* Premium divergence — derived, signed color, no dot. */}
          <span title={PREMIUM_DIVERGENCE_TOOLTIP}>
            <span className="text-neutral-400">Δ$</span>{' '}
            <span className={headerFigureColor(headerStats.diff)}>
              {headerStats.diff.text}
            </span>
            <SrHint>{PREMIUM_DIVERGENCE_TOOLTIP}</SrHint>
          </span>
          {/* Contract-volume split — distinguishes big-money $ flow from
              retail-contract flow that the dollar Δ alone can hide. */}
          <span title={NCV_TOOLTIP}>
            <span className="text-neutral-400">NCV</span>{' '}
            <span className="text-neutral-100">
              {headerVol(headerStats.ncv).text}
            </span>
            <SrHint>{NCV_TOOLTIP}</SrHint>
          </span>
          <span title={NPV_TOOLTIP}>
            <span className="text-neutral-400">NPV</span>{' '}
            <span className="text-neutral-100">
              {headerVol(headerStats.npv).text}
            </span>
            <SrHint>{NPV_TOOLTIP}</SrHint>
          </span>
          {/* Net volume (Δv = NCV − NPV) — the bottom pane's series; slate
              dot maps it to that pane. Signed color. */}
          <span
            className="inline-flex items-center gap-1.5"
            title={NET_VOLUME_TOOLTIP}
          >
            <span
              aria-hidden
              className="inline-block h-1.5 w-1.5 rounded-full bg-slate-400"
            />
            <span className="text-neutral-400">Δv</span>
            <span className={headerFigureColor(headerStats.diffVol)}>
              {headerStats.diffVol.text}
            </span>
            <SrHint>{NET_VOLUME_TOOLTIP}</SrHint>
          </span>
        </div>
      )}
      <div
        className="relative w-full"
        style={{ height }}
        role="img"
        aria-label={ariaLabel}
      >
        <div ref={containerRef} className="absolute inset-0" />
        {/* Pane-title overlays — "Net Premiums" pinned to the top pane,
            "Net Volume" pinned to the volume pane's top edge. Mirrors the
            UW reference's in-pane labels. */}
        {!showPlaceholder && (
          <>
            <div className="pointer-events-none absolute top-1 left-1 z-[5] text-[10px] font-medium text-neutral-400">
              Net Premiums
            </div>
            {volPaneTop != null && (
              <div
                className="pointer-events-none absolute left-1 z-[5] text-[10px] font-medium text-neutral-400"
                style={{ top: volPaneTop + 4 }}
              >
                Net Volume
              </div>
            )}
          </>
        )}
        {showPlaceholder && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center font-mono text-[10px] text-neutral-500">
            waiting for ≥2 net-flow ticks…
          </div>
        )}
        {/* Crosshair readout strip — pinned top-right so it doesn't
          collide with the fire-time marker label on the left. Only
          shown while the cursor is over the chart. The unified value
          row is denser than lightweight-charts' built-in per-series
          gutter labels. */}
        {!showPlaceholder && readout != null && (
          <div
            className="pointer-events-none absolute top-1 right-1 z-10 flex flex-wrap items-center gap-x-2 rounded border border-neutral-700/80 bg-neutral-950/85 px-1.5 py-0.5 font-mono text-[9px] whitespace-nowrap text-neutral-300 shadow-md backdrop-blur-sm"
            role="status"
            aria-live="polite"
          >
            <span className="text-neutral-500">@</span>
            <span className="text-neutral-100">{formatCt(readout.time)}</span>
            {readout.price != null && (
              <span>
                <span className="text-amber-300">$</span>
                <span className="text-neutral-100">
                  {readout.price.toFixed(2)}
                </span>
              </span>
            )}
            {readout.ncp != null && (
              <span>
                <span className="text-emerald-300">N</span>
                <span className="text-neutral-100">
                  {signedDollar(readout.ncp).text}
                </span>
              </span>
            )}
            {readout.npp != null && (
              <span>
                <span className="text-rose-300">P</span>
                <span className="text-neutral-100">
                  {signedDollar(readout.npp).text}
                </span>
              </span>
            )}
            {diffFigure != null && (
              <span>
                <span className="text-neutral-500">Δ</span>
                <span className={figureColor(diffFigure)}>
                  {diffFigure.text}
                </span>
              </span>
            )}
            {netVolFigure != null && (
              <span>
                <span className="text-neutral-500">v</span>
                <span className={figureColor(netVolFigure)}>
                  {netVolFigure.text}
                </span>
              </span>
            )}
          </div>
        )}
        {/* Fire-time vertical marker — purple, dashed. Painted as an
          overlay so it can sit above the chart without fighting the
          imperative chart canvas. Now carries a small CT-time label
          near the top so the reader knows what the line represents. */}
        {!showPlaceholder && markerX != null && markerTs != null && (
          <>
            <div
              className="pointer-events-none absolute top-0 bottom-6 w-px"
              style={{
                left: markerX,
                background:
                  'repeating-linear-gradient(to bottom, rgb(196,181,253) 0 3px, transparent 3px 6px)',
              }}
              aria-hidden
            />
            <div
              className="pointer-events-none absolute top-0.5 rounded border border-violet-500/40 bg-violet-950/80 px-1 py-px font-mono text-[9px] leading-none text-violet-200"
              style={{
                left: markerX,
                transform: 'translateX(-50%)',
                whiteSpace: 'nowrap',
              }}
              aria-hidden
            >
              ⚡{' '}
              {new Date(markerTs).toLocaleTimeString('en-US', {
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
                timeZone: 'America/Chicago',
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export const TickerNetFlowChart = memo(TickerNetFlowChartInner);
