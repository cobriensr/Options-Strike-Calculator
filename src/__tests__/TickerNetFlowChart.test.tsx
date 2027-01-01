/**
 * TickerNetFlowChart unit tests.
 *
 * lightweight-charts is mocked so the imperative chart API can be exercised
 * in JSDOM. The mock mirrors the established pattern in PriceChart.test.tsx
 * — a hoisted spy bag injected via vi.hoisted() so the vi.mock factory can
 * close over the spies.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { createChart } from 'lightweight-charts';
import { TickerNetFlowChart } from '../components/charts/TickerNetFlowChart';
import {
  srHintText,
  titledElementsNeedingHint,
  titledElementsWithoutHint,
} from './helpers/aria';
import type {
  NetFlowTick,
  TickerCandle,
} from '../components/LotteryFinder/types';

// ── lightweight-charts mock ───────────────────────────────────────────

const {
  mockRemove,
  mockApplyOptions,
  mockSetData,
  mockCreatePriceLine,
  mockRemovePriceLine,
  mockTimeToCoordinate,
  mockSetCrosshairPosition,
  mockClearCrosshairPosition,
  mockSubscribeCrosshairMove,
  mockResetQueued,
  mockChart,
} = vi.hoisted(() => {
  // Each mock a test queues once-values on (or re-points with
  // mockReturnValue) takes its default as the vi.fn(impl) argument: a bare
  // mockReset() then restores that default, so the reset list below needs no
  // second copy of it.
  const setData = vi.fn();
  const priceLine = {};
  const createPriceLine = vi.fn<(options?: unknown) => object>(() => priceLine);
  const removePriceLine = vi.fn();
  const timeToCoordinate = vi.fn<() => number | null>(() => 50);

  const series = {
    setData,
    createPriceLine,
    removePriceLine,
  };

  const timeScale = {
    fitContent: vi.fn(),
    setVisibleRange: vi.fn(),
    timeToCoordinate,
    subscribeVisibleTimeRangeChange: vi.fn(),
    unsubscribeVisibleTimeRangeChange: vi.fn(),
    subscribeSizeChange: vi.fn(),
    unsubscribeSizeChange: vi.fn(),
  };

  const subscribeCrosshairMove = vi.fn();
  const setCrosshairPosition = vi.fn();
  const clearCrosshairPosition = vi.fn();
  // Two-pane geometry: price pane (index 0) reports 150px tall so the
  // "Net Volume" label can be positioned at its bottom edge.
  const pane0 = {
    setStretchFactor: vi.fn(),
    getStretchFactor: vi.fn().mockReturnValue(3),
    getHeight: vi.fn(() => 150),
    // No DOM element by default; a test that wants the pane observed queues
    // one with mockReturnValueOnce.
    getHTMLElement: vi.fn<() => HTMLElement | undefined>(() => undefined),
    paneIndex: vi.fn().mockReturnValue(0),
  };
  const pane1 = {
    setStretchFactor: vi.fn(),
    getStretchFactor: vi.fn().mockReturnValue(1),
    getHeight: vi.fn().mockReturnValue(50),
    paneIndex: vi.fn().mockReturnValue(1),
  };
  const chart = {
    addSeries: vi.fn(() => series),
    applyOptions: vi.fn(),
    remove: vi.fn(),
    timeScale: vi.fn().mockReturnValue(timeScale),
    panes: vi.fn().mockReturnValue([pane0, pane1]),
    subscribeCrosshairMove,
    unsubscribeCrosshairMove: vi.fn(),
    setCrosshairPosition,
    clearCrosshairPosition,
  };

  return {
    mockRemove: chart.remove,
    mockApplyOptions: chart.applyOptions,
    mockSetData: setData,
    mockCreatePriceLine: createPriceLine,
    mockRemovePriceLine: removePriceLine,
    mockTimeToCoordinate: timeToCoordinate,
    mockSetCrosshairPosition: setCrosshairPosition,
    mockClearCrosshairPosition: clearCrosshairPosition,
    mockSubscribeCrosshairMove: subscribeCrosshairMove,
    // Every mock a test queues a once-value on, or re-points. mockReset
    // drops the queue and restores the default, where vi.clearAllMocks keeps
    // both: a test that fails before consuming its queue would otherwise
    // push the leftover values into the next test, turning one failure into
    // a cascade.
    mockResetQueued: () => {
      for (const queued of [
        chart.addSeries,
        createPriceLine,
        timeToCoordinate,
        timeScale.setVisibleRange,
        subscribeCrosshairMove,
        setCrosshairPosition,
        clearCrosshairPosition,
        pane0.getHeight,
        pane0.getHTMLElement,
      ]) {
        queued.mockReset();
      }
    },
    mockChart: chart,
  };
});

vi.mock('lightweight-charts', () => ({
  createChart: vi.fn().mockReturnValue(mockChart),
  CrosshairMode: { Magnet: 1, Normal: 0 },
  LineStyle: { Solid: 0, Dotted: 1, Dashed: 2 },
  LineSeries: class LineSeries {},
  BaselineSeries: class BaselineSeries {},
}));

// Spy on Sentry so the malformed-tick diagnostic breadcrumb can be asserted.
const { mockCaptureMessage } = vi.hoisted(() => ({
  mockCaptureMessage: vi.fn(),
}));

vi.mock('@sentry/react', () => ({
  captureMessage: mockCaptureMessage,
}));

// ── Fixtures ──────────────────────────────────────────────────────────

function makeTick(overrides: Partial<NetFlowTick> = {}): NetFlowTick {
  return {
    ts: '2026-05-08T14:30:00Z',
    ncp: 100,
    ncv: 50,
    npp: 60,
    npv: 30,
    cumNcp: 100,
    cumNcv: 50,
    cumNpp: 60,
    cumNpv: 30,
    ...overrides,
  };
}

function makeCandle(overrides: Partial<TickerCandle> = {}): TickerCandle {
  return {
    ts: '2026-05-08T14:30:00Z',
    open: 200,
    high: 200.5,
    low: 199.8,
    close: 200.2,
    volume: 1_000_000,
    ...overrides,
  };
}

// ── Setup ─────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps queued once-values and re-pointed return values, so
  // reset the mocks the tests queue on. queueSeries() alone queues four
  // addSeries values per test, the marker tests re-point timeToCoordinate,
  // and the pane, crosshair and price-line tests queue the rest.
  mockResetQueued();
});

// ── Shared assertion helper ───────────────────────────────────────────
// Flow-series setData payloads (≥2 items) captured by the shared series
// mock — used by the scaffold and malformed-timestamp suites.
type Item = { time: number; value?: number };
const flowArrays = (): Item[][] =>
  mockSetData.mock.calls
    .map((c) => c[0] as Item[])
    .filter((arr) => Array.isArray(arr) && arr.length >= 2);

// ── Crosshair, series and frame helpers (readout, pane and resize suites) ──

type CrosshairCb = (p: {
  time?: number;
  seriesData: Map<unknown, unknown>;
}) => void;

const sec = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

const TWO_TICKS = [
  makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 100, cumNpp: 50 }),
  makeTick({ ts: '2026-05-08T14:31:00Z', cumNcp: 200, cumNpp: 80 }),
];

const makeSeriesDouble = () => ({
  setData: vi.fn(),
  createPriceLine: vi.fn().mockReturnValue({}),
  removePriceLine: vi.fn(),
});

/**
 * The shared mock hands the same object back for all four series, so a
 * crosshair `seriesData` Map could not tell price, NCP, NPP and net volume
 * apart. Queue four distinct ones, in the order the chart creates them.
 */
function queueSeries() {
  const s = {
    price: makeSeriesDouble(),
    ncp: makeSeriesDouble(),
    npp: makeSeriesDouble(),
    netVol: makeSeriesDouble(),
  };
  mockChart.addSeries
    .mockReturnValueOnce(s.price)
    .mockReturnValueOnce(s.ncp)
    .mockReturnValueOnce(s.npp)
    .mockReturnValueOnce(s.netVol);
  return s;
}

/** The callback the chart handed to subscribeCrosshairMove on mount. */
const crosshairCallback = (): CrosshairCb =>
  mockSubscribeCrosshairMove.mock.calls[0]![0] as CrosshairCb;

/** Move the (mock) crosshair inside act(), as a real chart event would. */
function hover(
  cb: CrosshairCb,
  time: number | undefined,
  values: [unknown, unknown][],
) {
  act(() => {
    cb({ time, seriesData: new Map(values) });
  });
}

/**
 * Read the crosshair strip: the CT time, then each field's text and value
 * classes keyed by its label ($ price, N NCP, P NPP, Δ, v net volume).
 */
function readStrip() {
  const strip = screen.getByRole('status');
  const [, time, ...fields] = Array.from(strip.children);
  const text: Record<string, string> = {};
  const valueClass: Record<string, string> = {};
  for (const field of fields) {
    const [label, value] = Array.from(field.children);
    text[label!.textContent!] = value!.textContent!;
    valueClass[label!.textContent!] = value!.className;
  }
  return { time: time!.textContent, text, valueClass };
}

/** requestAnimationFrame as a queue the test flushes by hand. */
function stubAnimationFrames() {
  const pending: FrameRequestCallback[] = [];
  const cancelFrame = vi.fn();
  let nextId = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    pending.push(cb);
    nextId += 1;
    return nextId;
  });
  vi.stubGlobal('cancelAnimationFrame', cancelFrame);
  const flush = () =>
    act(() => {
      for (const cb of pending.splice(0)) cb(0);
    });
  return { flush, cancelFrame };
}

// ============================================================
// EMPTY STATE
// ============================================================

describe('TickerNetFlowChart: empty / waiting state', () => {
  it('renders the waiting placeholder when series has fewer than 2 ticks', () => {
    render(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        ariaLabel="AAPL net flow (waiting)"
      />,
    );
    expect(
      screen.getByText(/waiting for ≥2 net-flow ticks…/i),
    ).toBeInTheDocument();
  });

  it('exposes the aria-label on the chart container', () => {
    render(
      <TickerNetFlowChart series={[]} candles={[]} ariaLabel="AAPL waiting" />,
    );
    expect(screen.getByLabelText('AAPL waiting')).toBeInTheDocument();
  });

  it('does not render the marker overlay when in waiting state', () => {
    const { container } = render(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        markerTs="2026-05-08T14:31:00Z"
        ariaLabel="t"
      />,
    );
    // Marker overlay is a 1px-wide div with repeating-linear-gradient.
    const overlays = container.querySelectorAll(
      'div[style*="repeating-linear-gradient"]',
    );
    expect(overlays).toHaveLength(0);
  });
});

// ============================================================
// POPULATED — SMOKE
// ============================================================

describe('TickerNetFlowChart: populated rendering', () => {
  const ticks = [
    makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 100, cumNpp: 50 }),
    makeTick({ ts: '2026-05-08T14:31:00Z', cumNcp: 200, cumNpp: 80 }),
  ];

  it('hides the waiting placeholder once ≥2 ticks are present', () => {
    render(<TickerNetFlowChart series={ticks} candles={[]} ariaLabel="t" />);
    expect(
      screen.queryByText(/waiting for ≥2 net-flow ticks/i),
    ).not.toBeInTheDocument();
  });

  it('calls setData on the flow series after data effect runs', () => {
    render(<TickerNetFlowChart series={ticks} candles={[]} ariaLabel="t" />);
    // 4 series total are created (price, NCP, NPP, netVol) — only the 3
    // flow ones are populated when there are no candles.
    expect(mockSetData).toHaveBeenCalled();
  });

  it('creates a previousClose price line when previousClose is finite', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[makeCandle()]}
        previousClose={199.5}
        ariaLabel="t"
      />,
    );
    expect(mockCreatePriceLine).toHaveBeenCalledWith(
      expect.objectContaining({ price: 199.5, title: 'prev close' }),
    );
  });

  it('skips the previousClose price line when previousClose is null', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[makeCandle()]}
        previousClose={null}
        ariaLabel="t"
      />,
    );
    // The only createPriceLine call would be the zero-line on netVol.
    const prevCloseCalls = mockCreatePriceLine.mock.calls.filter(
      (call) =>
        (call[0] as { title?: string } | undefined)?.title === 'prev close',
    );
    expect(prevCloseCalls).toHaveLength(0);
  });
});

// ============================================================
// MARKER + CLEANUP
// ============================================================

describe('TickerNetFlowChart: fire-time marker', () => {
  it('renders the marker overlay div when markerTs resolves to a coordinate', () => {
    const ticks = [
      makeTick({ ts: '2026-05-08T14:30:00Z' }),
      makeTick({ ts: '2026-05-08T14:31:00Z' }),
    ];
    mockTimeToCoordinate.mockReturnValue(75);
    const { container } = render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        markerTs="2026-05-08T14:31:00Z"
        ariaLabel="t"
      />,
    );
    const overlay = container.querySelector(
      'div[style*="repeating-linear-gradient"]',
    );
    expect(overlay).not.toBeNull();
  });

  it('omits the marker overlay when timeToCoordinate returns null (off-chart)', () => {
    const ticks = [
      makeTick({ ts: '2026-05-08T14:30:00Z' }),
      makeTick({ ts: '2026-05-08T14:31:00Z' }),
    ];
    mockTimeToCoordinate.mockReturnValue(null);
    const { container } = render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        markerTs="2026-05-08T14:31:00Z"
        ariaLabel="t"
      />,
    );
    const overlay = container.querySelector(
      'div[style*="repeating-linear-gradient"]',
    );
    expect(overlay).toBeNull();
  });
});

describe('TickerNetFlowChart: cleanup', () => {
  it('calls chart.remove() on unmount', () => {
    const { unmount } = render(
      <TickerNetFlowChart series={[]} candles={[]} ariaLabel="t" />,
    );
    act(() => {
      unmount();
    });
    expect(mockRemove).toHaveBeenCalled();
  });

  it('applies new height options when the height prop changes', () => {
    const { rerender } = render(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        height={220}
        ariaLabel="t"
      />,
    );
    rerender(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        height={300}
        ariaLabel="t"
      />,
    );
    expect(mockApplyOptions).toHaveBeenCalledWith(
      expect.objectContaining({ height: 300 }),
    );
  });
});

// ============================================================
// SESSION-SPAN WHITESPACE SCAFFOLD
// ============================================================
// When `date` is provided, the flow series must be bracketed with
// minute-cadence whitespace points spanning 08:30–15:00 CT so
// lightweight-charts' (index-based) time scale spans the full session.
// Without this, setVisibleRange() clamps to the data extent — it cannot
// extrapolate time — so a ticker the daemon only indexed for the last
// few minutes collapses the axis to a sliding window and the fixed-time
// fire marker appears to drift between polls.

describe('TickerNetFlowChart: session-span whitespace scaffold', () => {
  const ticks = [
    makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 100 }),
    makeTick({ ts: '2026-05-08T14:31:00Z', cumNcp: 200 }),
  ];
  // 2026-05-08 is CDT (UTC-5): 08:30 CT = 13:30Z, 15:00 CT = 20:00Z.
  const openSec = Math.floor(Date.parse('2026-05-08T13:30:00Z') / 1000);
  const closeSec = Math.floor(Date.parse('2026-05-08T20:00:00Z') / 1000);
  const firstTickSec = Math.floor(Date.parse('2026-05-08T14:30:00Z') / 1000);

  it('brackets flow data with session-bound whitespace when date is provided', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        date="2026-05-08"
        ariaLabel="t"
      />,
    );
    const arrays = flowArrays();
    const scaffolded = arrays.find(
      (arr) => arr[0]!.time === openSec && arr.at(-1)!.time === closeSec,
    );
    expect(scaffolded).toBeDefined();
    // Endpoints are whitespace (no value); the real ticks survive inside.
    expect(scaffolded![0]!.value).toBeUndefined();
    expect(scaffolded!.at(-1)!.value).toBeUndefined();
    expect(
      scaffolded!.some((p) => p.value === 100 && p.time === firstTickSec),
    ).toBe(true);
    // Minute-cadence fill — no gap between consecutive points exceeds 60s,
    // so the axis is time-proportional rather than collapsing the empty
    // region into a single bar-width.
    const maxGap = scaffolded!.reduce(
      (m, p, i) =>
        i === 0 ? m : Math.max(m, p.time - scaffolded![i - 1]!.time),
      0,
    );
    expect(maxGap).toBeLessThanOrEqual(60);
    // The scaffold exists so this pin actually holds (vs. clamping to the
    // data extent) — assert it fires with the full-session bounds.
    expect(mockChart.timeScale().setVisibleRange).toHaveBeenCalledWith({
      from: openSec,
      to: closeSec,
    });
  });

  it('falls back to fitContent (never setVisibleRange) when there is no flow grid — guards the "Value is null" crash', () => {
    // Regression: a ticker with <2 net-flow ticks → flowData is null → no
    // uniform full-session grid spans 08:30→close. With candles present the
    // old code still called setVisibleRange(open→close), which lightweight-
    // charts rejects with "Value is null" (no series reaches the bounds),
    // and the ErrorBoundary blanked the entire Lottery/SilentBoom panel.
    // Now we fitContent to whatever data exists instead.
    render(
      <TickerNetFlowChart
        series={[makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 100 })]}
        candles={[makeCandle({ ts: '2026-05-08T14:30:00Z', close: 145 })]}
        date="2026-05-08"
        ariaLabel="sparse"
      />,
    );
    expect(mockChart.timeScale().setVisibleRange).not.toHaveBeenCalled();
    expect(mockChart.timeScale().fitContent).toHaveBeenCalled();
  });

  it('does not scaffold flow data when date is absent (back-compat)', () => {
    render(<TickerNetFlowChart series={ticks} candles={[]} ariaLabel="t" />);
    const arrays = flowArrays();
    // No array starts at the session-open whitespace point; flow arrays
    // start at the first real tick, unchanged from pre-fix behavior.
    expect(arrays.every((arr) => arr[0]!.time !== openSec)).toBe(true);
    expect(arrays.some((arr) => arr[0]!.time === firstTickSec)).toBe(true);
  });

  it('lays a uniform 1-point-per-minute grid (sub-minute ticks collapse, gaps fill)', () => {
    // Sub-minute ticks (the live WS feed is per-tick) plus an interior
    // 2-minute gap. The grid must collapse the two 14:30:xx ticks into one
    // 14:30 slot (last value wins) and fill 14:31/14:32 with whitespace —
    // so EVERY consecutive gap is exactly 60s. That uniform spacing is what
    // makes the time→logical-index map a pure function of wall-clock time,
    // which is what perfectly pins the fire marker.
    const m1430 = Math.floor(Date.parse('2026-05-08T14:30:00Z') / 1000);
    const m1431 = Math.floor(Date.parse('2026-05-08T14:31:00Z') / 1000);
    const subMinuteTicks = [
      makeTick({ ts: '2026-05-08T14:30:05Z', cumNcp: 10 }),
      makeTick({ ts: '2026-05-08T14:30:55Z', cumNcp: 30 }), // same minute, later
      makeTick({ ts: '2026-05-08T14:33:10Z', cumNcp: 40 }), // 14:31/14:32 empty
    ];
    render(
      <TickerNetFlowChart
        series={subMinuteTicks}
        candles={[]}
        date="2026-05-08"
        ariaLabel="t"
      />,
    );
    const grid = flowArrays().find(
      (arr) => arr[0]!.time === openSec && arr.at(-1)!.time === closeSec,
    );
    expect(grid).toBeDefined();
    // Every consecutive gap is exactly one minute — no sub-minute doubling,
    // no compressed interior gap.
    for (let i = 1; i < grid!.length; i++) {
      expect(grid![i]!.time - grid![i - 1]!.time).toBe(60);
    }
    // The 14:30 slot carries the LAST in-minute cumulative value (30, not 10).
    expect(grid!.find((p) => p.time === m1430)?.value).toBe(30);
    // The empty 14:31 minute is whitespace (no value → line breaks there).
    const slot1431 = grid!.find((p) => p.time === m1431);
    expect(slot1431).toBeDefined();
    expect(slot1431!.value).toBeUndefined();
  });
});

// ============================================================
// CROSS-PANEL HOVER SYNC (Phase 5)
// ============================================================

describe('TickerNetFlowChart: cross-panel hover sync', () => {
  it('calls setCrosshairPosition when syncHoverTime is provided', () => {
    const t = Math.floor(Date.parse('2026-05-08T14:32:00Z') / 1000);
    render(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        syncHoverTime={t}
        ariaLabel="t"
      />,
    );
    expect(mockSetCrosshairPosition).toHaveBeenCalled();
    const lastCall = mockSetCrosshairPosition.mock.calls.at(-1);
    expect(lastCall?.[1]).toBe(t);
  });

  it('survives a setCrosshairPosition throw without crashing the panel', () => {
    // lightweight-charts throws "Value is null" from setCrosshairPosition when
    // the synced time can't be mapped to a logical coordinate (no net-flow
    // ticks AND candles not yet loaded — an empty/degenerate series). The
    // cross-pane crosshair sync is cosmetic, so the throw must be caught, not
    // bubble to the ErrorBoundary. Regression for the 2026-06-05 expand crash.
    mockSetCrosshairPosition.mockImplementationOnce(() => {
      throw new Error('Value is null');
    });
    const t = Math.floor(Date.parse('2026-05-08T14:32:00Z') / 1000);
    expect(() =>
      render(
        <TickerNetFlowChart
          series={[]}
          candles={[]}
          syncHoverTime={t}
          ariaLabel="t"
        />,
      ),
    ).not.toThrow();
  });

  it('calls clearCrosshairPosition when syncHoverTime is null', () => {
    render(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        syncHoverTime={null}
        ariaLabel="t"
      />,
    );
    expect(mockClearCrosshairPosition).toHaveBeenCalled();
  });

  it('emits onHoverTime via the subscribed crosshair callback', () => {
    const onHoverTime = vi.fn();
    // Capture the callback that the component passes to subscribeCrosshairMove.
    let capturedCallback:
      | ((p: { time?: number; seriesData: Map<unknown, unknown> }) => void)
      | null = null;
    mockSubscribeCrosshairMove.mockImplementationOnce(
      (
        cb: (p: { time?: number; seriesData: Map<unknown, unknown> }) => void,
      ) => {
        capturedCallback = cb;
      },
    );
    render(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        onHoverTime={onHoverTime}
        ariaLabel="t"
      />,
    );
    expect(capturedCallback).not.toBeNull();
    // Simulate a real cursor move. The sync-guard now clears
    // synchronously after the imperative call so a genuine move
    // arriving on the next frame is emitted normally.
    capturedCallback!({
      time: 1715179920,
      seriesData: new Map(),
    });
    expect(onHoverTime).toHaveBeenCalledWith(1715179920);

    // Simulate a leave — `time` undefined — should emit null.
    capturedCallback!({
      seriesData: new Map(),
    });
    expect(onHoverTime).toHaveBeenLastCalledWith(null);
  });

  it('suppresses onHoverTime when a crosshairMove fires inside setCrosshairPosition', () => {
    const onHoverTime = vi.fn();
    let capturedCallback:
      | ((p: { time?: number; seriesData: Map<unknown, unknown> }) => void)
      | null = null;
    mockSubscribeCrosshairMove.mockImplementationOnce(
      (
        cb: (p: { time?: number; seriesData: Map<unknown, unknown> }) => void,
      ) => {
        capturedCallback = cb;
      },
    );
    // Simulate lightweight-charts' real behavior: setCrosshairPosition
    // dispatches a crosshairMove synchronously. If our sync-guard works,
    // that nested move must NOT re-emit onHoverTime, otherwise we'd
    // ping-pong with the parent's lifted state.
    mockSetCrosshairPosition.mockImplementationOnce(
      (_price: number, time: number) => {
        capturedCallback?.({ time, seriesData: new Map() });
      },
    );
    render(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        syncHoverTime={1715179920}
        onHoverTime={onHoverTime}
        ariaLabel="t"
      />,
    );
    expect(mockSetCrosshairPosition).toHaveBeenCalled();
    expect(onHoverTime).not.toHaveBeenCalled();
  });
});

// ============================================================
// UW-STYLE HEADER + PANE TITLES
// ============================================================

describe('TickerNetFlowChart: UW-style inline header', () => {
  const ticks = [
    makeTick({
      ts: '2026-05-29T14:30:00Z',
      cumNcp: -76_100_000,
      cumNpp: 656_000,
      cumNcv: -10_000,
      cumNpv: 45_440,
    }),
    makeTick({
      ts: '2026-05-29T16:37:00Z',
      cumNcp: -76_100_000,
      cumNpp: 656_000,
      cumNcv: -10_000,
      cumNpv: 45_440,
    }),
  ];

  it('renders the symbol and latest spot when symbol + candles are provided', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[makeCandle({ ts: '2026-05-29T16:37:00Z', close: 757.44 })]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(screen.getByText('SPY')).toBeInTheDocument();
    expect(screen.getByText('757.44')).toBeInTheDocument();
  });

  it('renders premium ($) and contract-volume metrics in the header', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[makeCandle({ ts: '2026-05-29T16:37:00Z', close: 757.44 })]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    // Premium $ (compact): NCP = −76.1M, NPP = 656K,
    // Δ$ = −76.1M − 656K = −76,756,000 → −76.8M. Negatives use the
    // U+2212 minus glyph (matching the crosshair tooltip), not ASCII '-'.
    expect(screen.getByText('−76.1M')).toBeInTheDocument();
    expect(screen.getByText('656K')).toBeInTheDocument();
    expect(screen.getByText('−76.8M')).toBeInTheDocument();
    // Contract volume (comma int): NCV = −10,000, NPV = 45,440,
    // Δv = NCV − NPV = −55,440.
    expect(screen.getByText('−10,000')).toBeInTheDocument();
    expect(screen.getByText('45,440')).toBeInTheDocument();
    expect(screen.getByText('−55,440')).toBeInTheDocument();
  });

  it('shows the NCV / NPV / Δv volume labels alongside premiums', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[makeCandle({ ts: '2026-05-29T16:37:00Z', close: 757.44 })]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(screen.getByText('NCV')).toBeInTheDocument();
    expect(screen.getByText('NPV')).toBeInTheDocument();
    expect(screen.getByText('Δv')).toBeInTheDocument();
    expect(screen.getByText('Δ$')).toBeInTheDocument();
  });

  it('renders the Net Premiums and Net Volume pane titles when populated', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(screen.getByText('Net Premiums')).toBeInTheDocument();
    expect(screen.getByText('Net Volume')).toBeInTheDocument();
  });

  it('sets pane stretch factors 3:1 (premiums:volume) on the two panes', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    const [pane0, pane1] = mockChart.panes();
    expect(pane0.setStretchFactor).toHaveBeenCalledWith(3);
    expect(pane1.setStretchFactor).toHaveBeenCalledWith(1);
  });

  it('omits the inline metric header when no symbol is provided (back-compat)', () => {
    render(<TickerNetFlowChart series={ticks} candles={[]} ariaLabel="t" />);
    // The freshness label / metric chips key off `symbol`; without it the
    // header row is absent. `−76.1M` (cumNcp) only appears in that header,
    // so its absence proves the header didn't render.
    expect(screen.queryByText('−76.1M')).not.toBeInTheDocument();
  });

  it('omits the header when symbol is an empty string', () => {
    // `'' != null` is true, so a naive guard would render an orphan dot.
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        symbol=""
        ariaLabel="t"
      />,
    );
    expect(screen.queryByText('−76.1M')).not.toBeInTheDocument();
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
  });

  it('still renders the ticker symbol when candles are absent (spot lagging)', () => {
    // Candles and net-flow come from separate fetches. When flow has data
    // but candles have not arrived, the symbol must still identify the
    // chart even though the spot price is not yet available.
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(screen.getByText('SPY')).toBeInTheDocument();
    // Premium/volume metrics still render…
    expect(screen.getByText('−76.1M')).toBeInTheDocument();
    // …but no spot price (no candle close to show).
    expect(screen.queryByText('757.44')).not.toBeInTheDocument();
  });

  it('exposes the header as a labelled group for assistive tech', () => {
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(
      screen.getByRole('group', { name: /net-flow summary for SPY/i }),
    ).toBeInTheDocument();
  });

  // The six metric spans are bare spans with a `title` (mouse-only) inside
  // the role="group" wrapper; only the wrapper has a role. Rule: an element
  // with a non-empty title needs an SrHint child, unless it has a role, is
  // natively interactive or already shows its title text.
  it('every titled header element has an SrHint child unless it has a role, is natively interactive or already shows its title', () => {
    const { container } = render(
      <TickerNetFlowChart
        series={ticks}
        candles={[makeCandle({ ts: '2026-05-29T16:37:00Z', close: 757.44 })]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(titledElementsNeedingHint(container)).toHaveLength(6);
    expect(titledElementsWithoutHint(container)).toEqual([]);
  });

  it.each([
    ['NCP', 'Cumulative Net Call Premium $ (call buys − call sells)'],
    ['NPP', 'Cumulative Net Put Premium $ (put buys − put sells)'],
    [
      'Δ$',
      'Premium divergence: NCP − NPP. Positive = bull $-flow; negative = bear $-flow.',
    ],
    ['NCV', 'Cumulative net call volume (contracts)'],
    ['NPV', 'Cumulative net put volume (contracts)'],
    ['Δv', 'Net volume (contracts): NCV − NPV. Bottom-pane series.'],
  ])(
    'repeats the %s hover text as hidden text after its value',
    (label, text) => {
      render(
        <TickerNetFlowChart
          series={ticks}
          candles={[]}
          symbol="SPY"
          ariaLabel="t"
        />,
      );
      const metric = screen.getByText(label).closest('[title]')!;
      expect(metric).toHaveAttribute('title', text);
      expect(srHintText(metric)).toBe(text);
    },
  );

  it('does not render the header in the waiting state', () => {
    render(
      <TickerNetFlowChart
        series={[]}
        candles={[]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(screen.queryByText('SPY')).not.toBeInTheDocument();
    expect(screen.queryByText('Net Premiums')).not.toBeInTheDocument();
  });
});

// ============================================================
// MALFORMED-TIMESTAMP RESILIENCE
// ============================================================
// Regression for the production blank-chart bug: ONE tick whose `ts`
// failed Date.parse poisoned the minute grid (NaN map key → NaN grid
// bounds → empty grid) and the data effect setData([])'d every flow
// series — silently wiping a previously-full chart on every poll. The
// resulting empty time scale then made the session pin throw, leaving
// the axis in the default ~1h tail view.

describe('TickerNetFlowChart: malformed-timestamp resilience', () => {
  // 2026-05-08 is CDT (UTC-5): 08:30 CT = 13:30Z, 15:00 CT = 20:00Z.
  const openSec = Math.floor(Date.parse('2026-05-08T13:30:00Z') / 1000);
  const closeSec = Math.floor(Date.parse('2026-05-08T20:00:00Z') / 1000);
  const m1431 = Math.floor(Date.parse('2026-05-08T14:31:00Z') / 1000);

  it('drops a poisoned tick instead of wiping the chart (setData stays non-empty)', () => {
    const ticks = [
      makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 100 }),
      makeTick({ ts: 'not-a-date', cumNcp: 999 }),
      makeTick({ ts: '2026-05-08T14:31:00Z', cumNcp: 200 }),
    ];
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        date="2026-05-08"
        ariaLabel="t"
      />,
    );
    // The full-session grid still reaches setData — NOT an empty wipe.
    const grid = flowArrays().find(
      (arr) => arr[0]!.time === openSec && arr.at(-1)!.time === closeSec,
    );
    expect(grid).toBeDefined();
    // The valid ticks survive; the poisoned tick's value never appears.
    expect(grid!.find((p) => p.time === m1431)?.value).toBe(200);
    expect(grid!.some((p) => p.value === 999)).toBe(false);
    // No NaN time ever reaches the chart in any setData call.
    for (const call of mockSetData.mock.calls) {
      for (const p of call[0] as Item[]) {
        expect(Number.isFinite(p.time)).toBe(true);
      }
    }
    // The session pin still holds (grid spans the bounds).
    expect(mockChart.timeScale().setVisibleRange).toHaveBeenCalledWith({
      from: openSec,
      to: closeSec,
    });
  });

  it('reports dropped ticks to Sentry once per mount (not per poll)', () => {
    const ticks = [
      makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 100 }),
      makeTick({ ts: 'not-a-date', cumNcp: 999 }),
      makeTick({ ts: '2026-05-08T14:31:00Z', cumNcp: 200 }),
    ];
    const { rerender } = render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        date="2026-05-08"
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    const droppedCalls = () =>
      mockCaptureMessage.mock.calls.filter(
        (c) => c[0] === 'TickerNetFlowChart.droppedMalformedTicks',
      );
    expect(droppedCalls()).toHaveLength(1);
    expect(droppedCalls()[0]![1]).toMatchObject({
      level: 'warning',
      extra: { symbol: 'SPY', dropped: 1, sampleTs: 'not-a-date' },
    });
    // A new poll delivers a fresh array (same poisoned tick) — the ref
    // guard must keep this at ONE message for the mount.
    rerender(
      <TickerNetFlowChart
        series={[...ticks]}
        candles={[]}
        date="2026-05-08"
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(droppedCalls()).toHaveLength(1);
  });

  it('surfaces a clamp-class sample (finite-but-ancient ts) in the Sentry message', () => {
    // V8 parses digit-bearing garbage to a FINITE far-away date (e.g.
    // 'garbage-1' → Jan 2001). Those ticks are range-clamped, not
    // NaN-dropped — the sample must still surface the raw string, since
    // that string IS the diagnosis.
    const ticks = [
      makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 100 }),
      makeTick({ ts: '2001-01-01T12:00:00Z', cumNcp: 999 }),
      makeTick({ ts: '2026-05-08T14:31:00Z', cumNcp: 200 }),
    ];
    render(
      <TickerNetFlowChart
        series={ticks}
        candles={[]}
        date="2026-05-08"
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'TickerNetFlowChart.droppedMalformedTicks',
      expect.objectContaining({
        extra: expect.objectContaining({
          dropped: 1,
          sampleTs: '2001-01-01T12:00:00Z',
        }),
      }),
    );
  });

  it('does not crash when ALL ts are malformed; falls back to fitContent', () => {
    const ticks = [
      makeTick({ ts: 'garbage', cumNcp: 100 }),
      makeTick({ ts: 'not-a-date', cumNcp: 200 }),
    ];
    expect(() =>
      render(
        <TickerNetFlowChart
          series={ticks}
          candles={[]}
          date="2026-05-08"
          ariaLabel="t"
        />,
      ),
    ).not.toThrow();
    // An empty grid can't span the session bounds — the pin must not be
    // attempted (it would throw "Value is null" inside the library).
    expect(mockChart.timeScale().setVisibleRange).not.toHaveBeenCalled();
    expect(mockChart.timeScale().fitContent).toHaveBeenCalled();
  });

  it('falls back to fitContent when the session pin throws (no 1h-tail view)', () => {
    const ticks = [
      makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 100 }),
      makeTick({ ts: '2026-05-08T14:31:00Z', cumNcp: 200 }),
    ];
    mockChart.timeScale().setVisibleRange.mockImplementationOnce(() => {
      throw new Error('Value is null');
    });
    expect(() =>
      render(
        <TickerNetFlowChart
          series={ticks}
          candles={[]}
          date="2026-05-08"
          ariaLabel="t"
        />,
      ),
    ).not.toThrow();
    // The failed pin degrades to "all data visible", not the library's
    // default right-aligned tail view.
    expect(mockChart.timeScale().fitContent).toHaveBeenCalled();
    // The existing skip breadcrumb is preserved.
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'TickerNetFlowChart.setVisibleRange skipped',
      expect.objectContaining({ level: 'warning' }),
    );
  });

  it.each([
    ['an Error', new Error('Value is null'), 'Value is null'],
    ['a non-Error', 'pin failed', 'pin failed'],
  ])(
    'reports the failed pin with its message when setVisibleRange throws %s',
    (_kind, thrown, message) => {
      mockChart.timeScale().setVisibleRange.mockImplementationOnce(() => {
        throw thrown;
      });
      render(
        <TickerNetFlowChart
          series={TWO_TICKS}
          candles={[]}
          date="2026-05-08"
          ariaLabel="t"
        />,
      );
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'TickerNetFlowChart.setVisibleRange skipped',
        { level: 'warning', extra: { date: '2026-05-08', error: message } },
      );
      expect(mockChart.timeScale().fitContent).toHaveBeenCalled();
    },
  );
});

// ============================================================
// MALFORMED `date` PROP
// ============================================================
// A `date` that ctSessionBounds can't read used to throw a RangeError from
// the flowData memo during render, which the panel's ErrorBoundary turned
// into a blank panel. Both strings below pass a regex or Date.parse check
// and still throw there. The chart now draws the ticks unpinned.

describe('TickerNetFlowChart: malformed date prop', () => {
  const t1 = sec('2026-05-08T14:30:00Z');
  const t2 = sec('2026-05-08T14:31:00Z');

  it.each(['2026-13-01', 'May 8 2026'])(
    'draws the ticks unpinned, without throwing or a pin warning, for date=%j',
    (badDate) => {
      const s = queueSeries();
      const { rerender } = render(
        <TickerNetFlowChart
          series={TWO_TICKS}
          candles={[]}
          date={badDate}
          ariaLabel="t"
        />,
      );
      // The panel is still there, and the ticks reach every flow series as
      // plain deduped points (no minute grid without session bounds).
      expect(screen.getByText('Net Premiums')).toBeInTheDocument();
      expect(s.ncp.setData).toHaveBeenLastCalledWith([
        { time: t1, value: 100 },
        { time: t2, value: 200 },
      ]);
      expect(s.npp.setData).toHaveBeenLastCalledWith([
        { time: t1, value: 50 },
        { time: t2, value: 80 },
      ]);
      expect(s.netVol.setData).toHaveBeenLastCalledWith([
        { time: t1, value: 20 },
        { time: t2, value: 20 },
      ]);
      // Unpinned: fitContent, never the session pin.
      expect(mockChart.timeScale().fitContent).toHaveBeenCalledTimes(1);
      expect(mockChart.timeScale().setVisibleRange).not.toHaveBeenCalled();
      // The next poll (a fresh series array) must not start warning either:
      // the old path would have sent "setVisibleRange skipped" every time.
      // (The one-time malformedDate report is pinned in "Sentry report".)
      rerender(
        <TickerNetFlowChart
          series={[...TWO_TICKS]}
          candles={[]}
          date={badDate}
          ariaLabel="t"
        />,
      );
      expect(mockChart.timeScale().fitContent).toHaveBeenCalledTimes(2);
      expect(mockChart.timeScale().setVisibleRange).not.toHaveBeenCalled();
      expect(mockCaptureMessage).not.toHaveBeenCalledWith(
        'TickerNetFlowChart.setVisibleRange skipped',
        expect.anything(),
      );
    },
  );

  it('still reports an unparsable tick to Sentry with a malformed date', () => {
    // isDroppedTickTs picks the sample string and also reads the bounds.
    render(
      <TickerNetFlowChart
        series={[
          makeTick({ ts: '2026-05-08T14:30:00Z' }),
          makeTick({ ts: 'not-a-date' }),
          makeTick({ ts: '2026-05-08T14:31:00Z' }),
        ]}
        candles={[]}
        date="2026-13-01"
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    // Two reports: this drop report and the one-time malformedDate report.
    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'TickerNetFlowChart.droppedMalformedTicks',
      {
        level: 'warning',
        extra: { symbol: 'SPY', dropped: 1, sampleTs: 'not-a-date' },
      },
    );
  });

  // sessionBoundsSec stays silent (it runs on every poll), so the component
  // reports the bad date itself: once per date, not once per poll.
  describe('Sentry report', () => {
    const DATE_REPORT = 'TickerNetFlowChart.malformedDate';
    const dateReports = () =>
      mockCaptureMessage.mock.calls.filter(([name]) => name === DATE_REPORT);

    it('sends one warning with the date, and none on a same-date rerender or poll', () => {
      const { rerender } = render(
        <TickerNetFlowChart
          series={TWO_TICKS}
          candles={[]}
          date="2026-13-01"
          ariaLabel="t"
        />,
      );
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(DATE_REPORT, {
        level: 'warning',
        extra: { date: '2026-13-01' },
      });
      // A poll hands over a fresh series array; another render changes a
      // different prop. Neither re-reports the same date.
      rerender(
        <TickerNetFlowChart
          series={[...TWO_TICKS]}
          candles={[]}
          date="2026-13-01"
          ariaLabel="t"
        />,
      );
      rerender(
        <TickerNetFlowChart
          series={[...TWO_TICKS]}
          candles={[]}
          date="2026-13-01"
          symbol="SPY"
          ariaLabel="t2"
        />,
      );
      expect(dateReports()).toHaveLength(1);
    });

    it('sends one more warning when the date changes to another malformed date', () => {
      const { rerender } = render(
        <TickerNetFlowChart
          series={TWO_TICKS}
          candles={[]}
          date="2026-13-01"
          ariaLabel="t"
        />,
      );
      rerender(
        <TickerNetFlowChart
          series={TWO_TICKS}
          candles={[]}
          date="May 8 2026"
          ariaLabel="t"
        />,
      );
      expect(dateReports()).toHaveLength(2);
      expect(mockCaptureMessage).toHaveBeenLastCalledWith(DATE_REPORT, {
        level: 'warning',
        extra: { date: 'May 8 2026' },
      });
      // Moving on to a valid date reports nothing further.
      rerender(
        <TickerNetFlowChart
          series={TWO_TICKS}
          candles={[]}
          date="2026-05-08"
          ariaLabel="t"
        />,
      );
      expect(dateReports()).toHaveLength(2);
    });

    it.each([
      ['a valid date', '2026-05-08'],
      ['no date', undefined],
    ])('sends none for %s', (_name, date) => {
      render(
        <TickerNetFlowChart
          series={TWO_TICKS}
          candles={[]}
          date={date}
          ariaLabel="t"
        />,
      );
      expect(dateReports()).toHaveLength(0);
    });
  });
});

// ============================================================
// CROSSHAIR READOUT STRIP
// ============================================================

describe('TickerNetFlowChart: crosshair readout strip', () => {
  const T = sec('2026-05-08T14:30:00Z'); // 09:30 CDT

  function mount() {
    const s = queueSeries();
    render(
      <TickerNetFlowChart series={TWO_TICKS} candles={[]} ariaLabel="t" />,
    );
    return { s, cb: crosshairCallback() };
  }

  it('reads price, NCP, NPP, the derived Δ and net volume at the cursor', () => {
    const { s, cb } = mount();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    hover(cb, T, [
      [s.price, { time: T, value: 200.5 }],
      [s.ncp, { time: T, value: 1_500_000 }],
      [s.npp, { time: T, value: -2_400 }],
      [s.netVol, { time: T, value: 2_500_000 }],
    ]);
    const strip = readStrip();
    // 09:30 is CT: the stamp is 14:30Z.
    expect(strip.time).toBe('09:30');
    // Δ = NCP − NPP = 1,500,000 − (−2,400) = 1,502,400.
    expect(strip.text).toEqual({
      $: '200.50',
      N: '+$1.50M',
      P: '−$2K',
      Δ: '+$1.50M',
      v: '+2.50M',
    });
    expect(strip.valueClass['Δ']).toContain('text-emerald-300');
    expect(strip.valueClass['v']).toContain('text-emerald-300');
  });

  it('uses the minus sign, rose color and the small units for negative and small values', () => {
    const { s, cb } = mount();
    hover(cb, T, [
      [s.ncp, { time: T, value: -3_200_000 }],
      [s.npp, { time: T, value: 450 }],
      [s.netVol, { time: T, value: -12_340 }],
    ]);
    const strip = readStrip();
    expect(strip.text).toEqual({
      N: '−$3.20M',
      P: '+$450',
      Δ: '−$3.20M',
      v: '−12.3K',
    });
    expect(strip.valueClass['Δ']).toContain('text-rose-300');
    expect(strip.valueClass['v']).toContain('text-rose-300');
  });

  it('shows a net volume under 1,000 as a bare count, and zero as non-negative', () => {
    const { s, cb } = mount();
    hover(cb, T, [[s.netVol, { time: T, value: 450 }]]);
    expect(readStrip().text).toEqual({ v: '+450' });
    // A zero Δ and a zero net volume are not negative: emerald, "+" sign.
    hover(cb, T, [
      [s.ncp, { time: T, value: 100 }],
      [s.npp, { time: T, value: 100 }],
      [s.netVol, { time: T, value: 0 }],
    ]);
    const strip = readStrip();
    expect(strip.text).toEqual({
      N: '+$100',
      P: '+$100',
      Δ: '+$0',
      v: '+0',
    });
    expect(strip.valueClass['Δ']).toContain('text-emerald-300');
    expect(strip.valueClass['v']).toContain('text-emerald-300');
  });

  // The color follows the figure the text prints, not the raw sign: a value
  // that rounds to zero prints "+$0" / "+0", so it takes the exact-zero color
  // (a rose "+$0" would contradict itself). From 0.5 up it rounds to 1 and
  // prints a minus, so it stays rose.
  it.each([
    [0, 'text-emerald-300'],
    [-0.3, 'text-emerald-300'],
    [-0.49, 'text-emerald-300'],
    [-0.5, 'text-rose-300'],
    [-0.6, 'text-rose-300'],
  ])(
    'colors a Δ and a net volume of %d by the figure the text prints (%s)',
    (value, expectedClass) => {
      const { s, cb } = mount();
      hover(cb, T, [
        [s.ncp, { time: T, value }],
        [s.npp, { time: T, value: 0 }],
        [s.netVol, { time: T, value }],
      ]);
      const strip = readStrip();
      expect(strip.valueClass['Δ']).toContain(expectedClass);
      expect(strip.valueClass['v']).toContain(expectedClass);
    },
  );

  it('gives a value that rounds to zero the same classes as an exact zero', () => {
    const { s, cb } = mount();
    const zeros = (value: number) => {
      hover(cb, T, [
        [s.ncp, { time: T, value }],
        [s.npp, { time: T, value: 0 }],
        [s.netVol, { time: T, value }],
      ]);
      return readStrip().valueClass;
    };
    const exactZero = zeros(0);
    expect(zeros(-0.3)).toEqual(exactZero);
  });

  it.each([
    [
      'price only',
      (s: ReturnType<typeof queueSeries>) =>
        [[s.price, { time: T, value: 200.5 }]] as [unknown, unknown][],
      { $: '200.50' },
    ],
    [
      'NCP and net volume, no NPP (so no Δ)',
      (s: ReturnType<typeof queueSeries>) =>
        [
          [s.ncp, { time: T, value: 5_000 }],
          [s.netVol, { time: T, value: 5 }],
        ] as [unknown, unknown][],
      { N: '+$5K', v: '+5' },
    ],
    [
      'NPP only (so no Δ)',
      (s: ReturnType<typeof queueSeries>) =>
        [[s.npp, { time: T, value: -5_000 }]] as [unknown, unknown][],
      { P: '−$5K' },
    ],
    [
      'a whitespace point: a time and no value',
      (s: ReturnType<typeof queueSeries>) =>
        [
          [s.price, { time: T }],
          [s.ncp, { time: T }],
          [s.npp, { time: T }],
          [s.netVol, { time: T }],
        ] as [unknown, unknown][],
      {},
    ],
    ['no series data at all', () => [] as [unknown, unknown][], {}],
  ])(
    'renders only the fields the cursor has values for: %s',
    (_name, values, expected) => {
      const { s, cb } = mount();
      hover(cb, T, values(s));
      expect(readStrip().text).toEqual(expected);
    },
  );

  it('shows Central Standard time in winter too', () => {
    const { cb } = mount();
    // 15:30Z in January is 09:30 CST, as 14:30Z in May is 09:30 CDT.
    hover(cb, sec('2026-01-15T15:30:00Z'), []);
    expect(readStrip().time).toBe('09:30');
  });

  it('removes the strip when the cursor leaves the chart', () => {
    const { s, cb } = mount();
    hover(cb, T, [[s.price, { time: T, value: 200.5 }]]);
    expect(screen.getByRole('status')).toBeInTheDocument();
    hover(cb, undefined, []);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('does not tell the parent the cursor left when our own crosshair clear fires the callback', () => {
    // clearCrosshairPosition dispatches a move with no time, synchronously,
    // while the sync flag is set. That must not echo onHoverTime(null) back
    // up to the parent (the mirror of the setCrosshairPosition case above).
    const onHoverTime = vi.fn();
    let cb: CrosshairCb | undefined;
    mockSubscribeCrosshairMove.mockImplementationOnce((c: CrosshairCb) => {
      cb = c;
    });
    mockClearCrosshairPosition.mockImplementationOnce(() => {
      cb?.({ seriesData: new Map() });
    });
    render(
      <TickerNetFlowChart
        series={TWO_TICKS}
        candles={[]}
        syncHoverTime={null}
        onHoverTime={onHoverTime}
        ariaLabel="t"
      />,
    );
    expect(mockClearCrosshairPosition).toHaveBeenCalledTimes(1);
    expect(cb).toBeDefined();
    expect(onHoverTime).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

// ============================================================
// COMPACT NUMBER FORMATS AT THEIR UNIT BOUNDARIES
// ============================================================
// Each formatter used to pick its unit before rounding, so a value just
// under a boundary rendered with the wrong unit: 999.6 as "1000" instead of
// "1K", 999,600 as "1000K" instead of "1.00M". The unit follows the rounded
// value now. Both sides of both boundaries are pinned for all three.
//
// The sign follows the rounded value too: a negative figure that rounds to
// zero used to print "−$0" / "−0" (the header's net volume already printed a
// bare "0"). Below 0.5 it takes no minus; from 0.5 up it rounds to 1 and
// does. The signed crosshair formats print a zero with their "+".

describe('TickerNetFlowChart: compact formats at unit boundaries', () => {
  const T = sec('2026-05-08T14:30:00Z');

  function strip(field: 'ncp' | 'netVol', value: number) {
    const s = queueSeries();
    render(
      <TickerNetFlowChart series={TWO_TICKS} candles={[]} ariaLabel="t" />,
    );
    hover(crosshairCallback(), T, [[s[field], { time: T, value }]]);
    return readStrip().text;
  }

  it.each([
    [-0.3, '+$0'],
    [-0.49, '+$0'],
    [-0.5, '−$1'],
    [-10, '−$10'],
    [999.4, '+$999'],
    [-999.4, '−$999'],
    [999.6, '+$1K'],
    [-999.6, '−$1K'],
    [999_400, '+$999K'],
    [-999_400, '−$999K'],
    [999_600, '+$1.00M'],
    [-999_600, '−$1.00M'],
  ])('crosshair $ value %d reads %s', (value, expected) => {
    expect(strip('ncp', value)).toEqual({ N: expected });
  });

  it.each([
    [-0.3, '+0'],
    [-0.49, '+0'],
    [-0.5, '−1'],
    [-10, '−10'],
    [999.4, '+999'],
    [-999.4, '−999'],
    [999.6, '+1.0K'],
    [999_940, '+999.9K'],
    [-999_940, '−999.9K'],
    [999_950, '+1.00M'],
    [-999_950, '−1.00M'],
  ])('crosshair net volume %d reads %s', (value, expected) => {
    expect(strip('netVol', value)).toEqual({ v: expected });
  });

  it.each([
    [-0.3, '0'],
    [-0.49, '0'],
    [-0.5, '−1'],
    [-10, '−10'],
    [999.4, '999'],
    [-999.4, '−999'],
    [999.6, '1K'],
    [-999.6, '−1K'],
    [999_400, '999K'],
    [-999_400, '−999K'],
    [999_600, '1.0M'],
    [-999_600, '−1.0M'],
  ])('header premium %d reads %s', (value, expected) => {
    render(
      <TickerNetFlowChart
        series={[
          makeTick({ ts: '2026-05-08T14:30:00Z', cumNcp: 0, cumNpp: 0 }),
          makeTick({ ts: '2026-05-08T14:31:00Z', cumNcp: value, cumNpp: 0 }),
        ]}
        candles={[]}
        symbol="SPY"
        ariaLabel="t"
      />,
    );
    // NPP is 0, so the Δ$ readout (NCP − NPP) shows the same figure.
    const valueOf = (label: string) =>
      screen.getByText(label).nextElementSibling?.textContent;
    expect(valueOf('NCP')).toBe(expected);
    expect(valueOf('Δ$')).toBe(expected);
  });
});

// ============================================================
// HEADER Δ COLORS FOLLOW THE PRINTED FIGURE
// ============================================================
// The header's Δ$ and Δv were colored by the raw sign, so a value that rounds
// to zero printed "0" in red. The color reads the same rounded figure the
// text does: a figure that prints no minus is green, one that prints a minus
// is red.

describe('TickerNetFlowChart: header Δ colors', () => {
  const headerFor = (value: number) => (
    <TickerNetFlowChart
      series={[
        makeTick({
          ts: '2026-05-08T14:30:00Z',
          cumNcp: 0,
          cumNpp: 0,
          cumNcv: 0,
          cumNpv: 0,
        }),
        makeTick({
          ts: '2026-05-08T14:31:00Z',
          cumNcp: value,
          cumNpp: 0,
          cumNcv: value,
          cumNpv: 0,
        }),
      ]}
      candles={[]}
      symbol="SPY"
      ariaLabel="t"
    />
  );
  // NPP and NPV are 0, so Δ$ and Δv both equal the value.
  const readDeltas = () => {
    const premium = screen.getByText('Δ$').nextElementSibling;
    const volume = screen.getByText('Δv').nextElementSibling;
    return {
      premiumText: premium?.textContent,
      premiumClass: premium?.className,
      volumeText: volume?.textContent,
      volumeClass: volume?.className,
    };
  };

  it.each([
    [0, 'text-green-300', 'text-green-300'],
    [-0.3, 'text-green-300', 'text-green-300'],
    [-0.49, 'text-green-300', 'text-green-300'],
    // The two header formatters round -0.5 differently (premium away from
    // zero, to "−1"; volume by Math.round, to "0"), and each color follows
    // its own text.
    [-0.5, 'text-red-300', 'text-green-300'],
    [-0.6, 'text-red-300', 'text-red-300'],
    [-10, 'text-red-300', 'text-red-300'],
    [10, 'text-green-300', 'text-green-300'],
  ])(
    'colors the header Δ$ and Δv of %d by the figure they print (%s, %s)',
    (value, premiumClass, volumeClass) => {
      render(headerFor(value));
      const deltas = readDeltas();
      expect(deltas.premiumClass).toContain(premiumClass);
      expect(deltas.volumeClass).toContain(volumeClass);
    },
  );

  it('gives a value that rounds to zero the same text and classes as an exact zero', () => {
    const { rerender } = render(headerFor(0));
    const exactZero = readDeltas();
    rerender(headerFor(-0.3));
    expect(readDeltas()).toEqual(exactZero);
  });
});

// ============================================================
// CT TIME FORMATTING ON THE AXIS AND IN THE CROSSHAIR TOOLTIP
// ============================================================

describe('TickerNetFlowChart: axis and tooltip time formatters', () => {
  it.each([
    ['CDT (May)', '2026-05-08T14:30:00Z'],
    ['CST (January)', '2026-01-15T15:30:00Z'],
  ])('format %s as 09:30 Central, not UTC', (_zone, iso) => {
    render(<TickerNetFlowChart series={[]} candles={[]} ariaLabel="t" />);
    const options = vi.mocked(createChart).mock.calls[0]![1] as unknown as {
      timeScale: { tickMarkFormatter: (t: number) => string };
      localization: { timeFormatter: (t: number) => string };
    };
    expect(options.timeScale.tickMarkFormatter(sec(iso))).toBe('09:30');
    expect(options.localization.timeFormatter(sec(iso))).toBe('09:30');
  });
});

// ============================================================
// PRICE CANDLES
// ============================================================

describe('TickerNetFlowChart: price candles', () => {
  it('drops a candle whose ts does not parse and plots the rest', () => {
    const s = queueSeries();
    render(
      <TickerNetFlowChart
        series={TWO_TICKS}
        candles={[
          makeCandle({ ts: 'not-a-date', close: 111 }),
          makeCandle({ ts: '2026-05-08T14:30:00Z', close: 200.2 }),
        ]}
        ariaLabel="t"
      />,
    );
    expect(s.price.setData).toHaveBeenCalledTimes(1);
    expect(s.price.setData).toHaveBeenCalledWith([
      { time: sec('2026-05-08T14:30:00Z'), value: 200.2 },
    ]);
  });
});

// ============================================================
// PREVIOUS-CLOSE LINE
// ============================================================

describe('TickerNetFlowChart: previous-close line', () => {
  const prevCloseCreates = () =>
    mockCreatePriceLine.mock.calls.filter(
      (c) => (c[0] as { title?: string }).title === 'prev close',
    );

  it('replaces the line when the value changes and removes it when cleared', () => {
    const zeroLine = { id: 'net-volume zero line' };
    const prevLine = { id: 'prev close 199.5' };
    // The create effect draws the net-volume zero line first, then the
    // previous-close effect draws the prev-close line.
    mockCreatePriceLine
      .mockReturnValueOnce(zeroLine)
      .mockReturnValueOnce(prevLine);
    const rerenderWith = (previousClose: number | null) => (
      <TickerNetFlowChart
        series={TWO_TICKS}
        candles={[makeCandle()]}
        previousClose={previousClose}
        ariaLabel="t"
      />
    );
    const { rerender } = render(rerenderWith(199.5));
    expect(mockRemovePriceLine).not.toHaveBeenCalled();
    expect(prevCloseCreates()).toHaveLength(1);

    rerender(rerenderWith(200.25));
    expect(mockRemovePriceLine).toHaveBeenCalledTimes(1);
    expect(mockRemovePriceLine).toHaveBeenCalledWith(prevLine);
    expect(prevCloseCreates()).toHaveLength(2);
    expect(prevCloseCreates()[1]![0]).toMatchObject({ price: 200.25 });

    rerender(rerenderWith(null));
    // The 200.25 line is removed and nothing replaces it.
    expect(mockRemovePriceLine).toHaveBeenCalledTimes(2);
    expect(prevCloseCreates()).toHaveLength(2);
  });
});

// ============================================================
// FIRE-TIME MARKER WITH A MALFORMED markerTs
// ============================================================

describe('TickerNetFlowChart: malformed markerTs', () => {
  it('draws no marker and never asks the chart for a coordinate', () => {
    mockTimeToCoordinate.mockReturnValue(75);
    const { container } = render(
      <TickerNetFlowChart
        series={TWO_TICKS}
        candles={[]}
        markerTs="not-a-date"
        ariaLabel="t"
      />,
    );
    expect(
      container.querySelector('div[style*="repeating-linear-gradient"]'),
    ).toBeNull();
    expect(mockTimeToCoordinate).not.toHaveBeenCalled();
  });
});

// ============================================================
// SYNCED-CROSSHAIR FAILURES
// ============================================================

describe('TickerNetFlowChart: setCrosshairPosition failure report', () => {
  it.each([
    ['an Error', new Error('Value is null'), 'Value is null'],
    ['a non-Error', 'not an Error', 'not an Error'],
  ])(
    'reports the skipped sync with its message when it throws %s',
    (_kind, thrown, message) => {
      mockSetCrosshairPosition.mockImplementationOnce(() => {
        throw thrown;
      });
      const t = sec('2026-05-08T14:32:00Z');
      render(
        <TickerNetFlowChart
          series={[]}
          candles={[]}
          syncHoverTime={t}
          ariaLabel="t"
        />,
      );
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'TickerNetFlowChart.setCrosshairPosition skipped',
        { level: 'warning', extra: { syncHoverTime: t, error: message } },
      );
    },
  );
});

// ============================================================
// CHART WITHOUT PANES
// ============================================================

describe('TickerNetFlowChart: chart without panes()', () => {
  it('renders the premiums pane, skips the stretch split and hides the volume title', () => {
    // lightweight-charts 5.x always has panes(); the guards exist so a library
    // shape change degrades instead of throwing, and are asserted as such.
    const [pane0, pane1] = mockChart.panes();
    const realPanes = mockChart.panes;
    (mockChart as { panes: unknown }).panes = undefined;
    try {
      render(
        <TickerNetFlowChart series={TWO_TICKS} candles={[]} ariaLabel="t" />,
      );
      expect(screen.getByText('Net Premiums')).toBeInTheDocument();
      expect(screen.queryByText('Net Volume')).not.toBeInTheDocument();
      expect(pane0.setStretchFactor).not.toHaveBeenCalled();
      expect(pane1.setStretchFactor).not.toHaveBeenCalled();
    } finally {
      mockChart.panes = realPanes;
    }
  });
});

// ============================================================
// "NET VOLUME" TITLE PLACEMENT AND RESIZING
// ============================================================

describe('TickerNetFlowChart: volume-pane title and resize observers', () => {
  class FakeResizeObserver {
    static readonly instances: FakeResizeObserver[] = [];
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
    callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      FakeResizeObserver.instances.push(this);
    }
    fire(entries: unknown[]) {
      act(() => {
        this.callback(
          entries as ResizeObserverEntry[],
          this as unknown as ResizeObserver,
        );
      });
    }
  }

  const paneGetHeight = () => mockChart.panes()[0].getHeight;
  const titleTop = () => screen.getByText('Net Volume').style.top;

  beforeEach(() => {
    FakeResizeObserver.instances.length = 0;
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the title hidden while the pane has no height, and shows it after the layout frames', () => {
    const frames = stubAnimationFrames();
    paneGetHeight().mockReturnValueOnce(0); // a hidden container
    render(
      <TickerNetFlowChart series={TWO_TICKS} candles={[]} ariaLabel="t" />,
    );
    expect(screen.queryByText('Net Volume')).not.toBeInTheDocument();
    // First frame only queues the second; the title is still missing.
    frames.flush();
    expect(screen.queryByText('Net Volume')).not.toBeInTheDocument();
    frames.flush();
    // The default pane height is 150, so the title sits 4px below it.
    expect(titleTop()).toBe('154px');
  });

  it('re-reads the pane height after two frames and cancels both on unmount', () => {
    const frames = stubAnimationFrames();
    // The pre-stretch read, then the post-stretch read two frames later.
    paneGetHeight().mockReturnValueOnce(100).mockReturnValueOnce(180);
    const { unmount } = render(
      <TickerNetFlowChart series={TWO_TICKS} candles={[]} ariaLabel="t" />,
    );
    expect(titleTop()).toBe('104px');
    frames.flush();
    expect(titleTop()).toBe('104px');
    frames.flush();
    expect(titleTop()).toBe('184px');
    expect(frames.cancelFrame).not.toHaveBeenCalled();
    unmount();
    expect(frames.cancelFrame).toHaveBeenCalledTimes(2);
    expect(frames.cancelFrame).toHaveBeenCalledWith(1);
    expect(frames.cancelFrame).toHaveBeenCalledWith(2);
  });

  it('observes the price pane element, re-pins the title when it resizes, and disconnects on unmount', () => {
    const paneEl = document.createElement('div');
    mockChart.panes()[0].getHTMLElement.mockReturnValueOnce(paneEl);
    const { unmount } = render(
      <TickerNetFlowChart series={TWO_TICKS} candles={[]} ariaLabel="t" />,
    );
    // Two observers: the pane's (volume-title effect), then the width one.
    expect(FakeResizeObserver.instances).toHaveLength(2);
    const [paneObserver, widthObserver] = FakeResizeObserver.instances;
    expect(paneObserver!.observe).toHaveBeenCalledWith(paneEl);
    expect(titleTop()).toBe('154px');

    paneGetHeight().mockReturnValueOnce(200);
    paneObserver!.fire([]);
    expect(titleTop()).toBe('204px');

    unmount();
    expect(paneObserver!.disconnect).toHaveBeenCalledTimes(1);
    expect(widthObserver!.disconnect).toHaveBeenCalledTimes(1);
  });

  it('observes no pane element when the chart has none', () => {
    render(
      <TickerNetFlowChart series={TWO_TICKS} candles={[]} ariaLabel="t" />,
    );
    // Only the width observer exists.
    expect(FakeResizeObserver.instances).toHaveLength(1);
  });

  it('resizes the chart to the width the observer reports', () => {
    render(
      <TickerNetFlowChart series={TWO_TICKS} candles={[]} ariaLabel="t" />,
    );
    const [widthObserver] = FakeResizeObserver.instances;
    expect(widthObserver!.observe).toHaveBeenCalledTimes(1);
    widthObserver!.fire([{ contentRect: { width: 640 } }]);
    expect(mockApplyOptions).toHaveBeenCalledWith({ width: 640 });
  });
});
