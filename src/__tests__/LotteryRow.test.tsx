/**
 * LotteryRow unit tests — pragmatic smoke + key-interaction coverage.
 *
 * The 3 data hooks (useContractTape, useNetFlowHistory, useTickerCandles)
 * are mocked so the row doesn't trigger network calls. The two child
 * charts are stubbed because their internal recharts/lightweight-charts /
 * SVG layout isn't what we're testing here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  fireEvent,
  getNodeText,
  within,
} from '@testing-library/react';
import type {
  LotteryFire,
  LotteryFireMacro,
  LotteryTickerStats,
} from '../components/LotteryFinder/types';
import { EXIT_POLICY_TOOLTIPS } from '../components/LotteryFinder/types';
import {
  genericElementsWithAriaLabel,
  squashText,
  srHintText,
  titledElementsNeedingHint,
} from './helpers/aria';

// ── Mocks ─────────────────────────────────────────────────────────────

const {
  mockUseContractTape,
  mockUseNetFlowHistory,
  mockUseTickerCandles,
  mockUseNowMinute,
} = vi.hoisted(() => ({
  mockUseContractTape: vi.fn(),
  mockUseNetFlowHistory: vi.fn(),
  mockUseTickerCandles: vi.fn(),
  mockUseNowMinute: vi.fn(),
}));

vi.mock('../hooks/useContractTape', () => ({
  useContractTape: mockUseContractTape,
}));
vi.mock('../hooks/useNetFlowHistory', () => ({
  useNetFlowHistory: mockUseNetFlowHistory,
}));
vi.mock('../hooks/useTickerCandles', () => ({
  useTickerCandles: mockUseTickerCandles,
}));
// Mock the per-minute clock so `nowMs` is deterministic. The "still hot"
// badge must derive from this value (NOT an inline Date.now() read), so a
// controlled `nowMs` is what decides whether the badge shows.
vi.mock('../hooks/useNowMinute', () => ({
  useNowMinute: mockUseNowMinute,
}));

// Stub the heavy chart components so the row's expand-state branch
// renders without dragging in lightweight-charts or SVG layout. Use
// data-testid markers so the expanded panel is detectable. The real charts
// name themselves with `role="img"`; the stubs do the same, so the
// screen-reader guard below doesn't trip on a stub.
// The stubs also carry the row's hover sync: pointing at one chart reports a
// time through `onHoverTime`, and `data-sync-hover` shows the time the row
// hands back through `syncHoverTime` ('' when nothing is hovered).
// `data-series-length` shows how many bars the row handed the chart, so a test
// can tell an empty series from a missing one.
interface HoverSyncStubProps {
  ariaLabel: string;
  series: readonly unknown[];
  syncHoverTime?: number | null;
  onHoverTime?: (t: number | null) => void;
}
vi.mock('../components/charts/ContractTapeChart', () => ({
  ContractTapeChart: ({
    ariaLabel,
    series,
    syncHoverTime,
    onHoverTime,
  }: HoverSyncStubProps) => (
    <div
      data-testid="contract-tape-chart"
      role="img"
      aria-label={ariaLabel}
      data-series-length={series.length}
      data-sync-hover={syncHoverTime ?? ''}
      onMouseEnter={() => onHoverTime?.(1_700_000_000)}
      onMouseLeave={() => onHoverTime?.(null)}
    />
  ),
}));
vi.mock('../components/charts/TickerNetFlowChart', () => ({
  TickerNetFlowChart: ({
    ariaLabel,
    series,
    syncHoverTime,
    onHoverTime,
  }: HoverSyncStubProps) => (
    <div
      data-testid="ticker-netflow-chart"
      role="img"
      aria-label={ariaLabel}
      data-series-length={series.length}
      data-sync-hover={syncHoverTime ?? ''}
      onMouseEnter={() => onHoverTime?.(1_700_000_000)}
      onMouseLeave={() => onHoverTime?.(null)}
    />
  ),
}));

const { mockUseGexbotData } = vi.hoisted(() => ({
  mockUseGexbotData: vi.fn(
    (): {
      rows: unknown[];
      loading: boolean;
      error: string | null;
      freshestAt: string | null;
    } => ({ rows: [], loading: true, error: null, freshestAt: null }),
  ),
}));
vi.mock('../hooks/useGexbotData', () => ({
  useGexbotData: mockUseGexbotData,
}));

// Static import AFTER mocks so the mocks are registered first.
import { LotteryRow } from '../components/LotteryFinder/LotteryRow';

// ── Fixture factories ─────────────────────────────────────────────────

function makeMacro(
  overrides: Partial<LotteryFireMacro> = {},
): LotteryFireMacro {
  return {
    mktTideNcp: null,
    mktTideNpp: null,
    mktTideDiff: null,
    mktTideOtmDiff: null,
    tickerCumNcpAtFire: null,
    tickerCumNppAtFire: null,
    spxFlowDiff: null,
    spyEtfDiff: null,
    qqqEtfDiff: null,
    zeroDteDiff: null,
    spxSpotGammaOi: null,
    spxSpotGammaVol: null,
    spxSpotCharmOi: null,
    spxSpotVannaOi: null,
    gexStrikeCallMinusPut: null,
    gexStrikeCallAskMinusBid: null,
    gexStrikePutAskMinusBid: null,
    gexStrikeActualStrike: null,
    ...overrides,
  };
}

function makeFire(overrides: Partial<LotteryFire> = {}): LotteryFire {
  return {
    id: 1,
    date: '2026-05-08',
    triggerTimeCt: '2026-05-08T14:30:00Z',
    entryTimeCt: '2026-05-08T14:31:00Z',
    optionChainId: 'AAPL260508C00200000',
    underlyingSymbol: 'AAPL',
    optionType: 'C',
    strike: 200,
    expiry: '2026-05-08',
    dte: 0,
    score: 15,
    scoreTier: 'tier2',
    directionGated: false,
    forecastHighPeakPct: '40-60%',
    avgHoldMinutes: 160,
    tickerStats: null,
    fireCount: 1,
    firstFireTimeCt: '2026-05-08T14:30:00Z',
    trigger: {
      volToOiWindow: 1.5,
      volToOiCum: 2.2,
      iv: 0.35,
      delta: 0.25,
      askPct: 0.7,
      windowSize: 5,
      windowPrints: 50,
    },
    entry: {
      price: 0.85,
      openInterest: 5000,
      spotAtFirst: 198.5,
      spotAtTrigger: 198.5,
      alertSeq: 7,
      minutesSincePrevFire: 30,
    },
    tags: {
      flowQuad: 'call_ask',
      tod: 'PM',
      mode: 'A_intraday_0DTE',
      reload: false,
      cheapCallPm: true,
      burstRatioVsPrev: null,
      entryDropPctVsPrev: null,
    },
    macro: makeMacro({ mktTideDiff: 1500 }),
    gex: {
      oneCvroflow: null,
      netPutDex: null,
      oneDexoflow: null,
      oneGexoflow: null,
      zcvr: null,
      zeroGamma: null,
      spot: null,
      capturedAt: null,
    },
    outcomes: {
      realizedTrail30_10Pct: 22.5,
      realizedHard30mPct: null,
      realizedTier50HoldEodPct: null,
      realizedFlowInversionPct: null,
      realizedEodPct: -10,
      peakCeilingPct: 47,
      minutesToPeak: 12,
      enrichedAt: '2026-05-08T20:00:00Z',
    },
    qualityAdjustedScore: 15,
    inversionQuintile: null,
    inversionBlend: null,
    inversionN21d: null,
    inversionN90d: null,
    insertedAt: '2026-05-08T14:31:00Z',
    ...overrides,
  };
}

function makeStats(
  overrides: Partial<LotteryTickerStats> = {},
): LotteryTickerStats {
  return {
    nFires: 220,
    highPeakRate: 65.5,
    ciLower: 60.2,
    ciUpper: 70.8,
    ciWidth: 10.6,
    tier: '',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUseContractTape.mockReturnValue({
    data: { series: [] },
    loading: false,
    error: null,
    fetchedAt: null,
    refresh: vi.fn(),
  });
  mockUseNetFlowHistory.mockReturnValue({
    data: { series: [] },
    loading: false,
    error: null,
    fetchedAt: null,
    refresh: vi.fn(),
  });
  mockUseTickerCandles.mockReturnValue({
    data: null,
    loading: false,
    error: null,
    fetchedAt: null,
    refresh: vi.fn(),
  });
  // Default `nowMs`: delegate to the real clock so tests that drive time
  // via vi.setSystemTime (EXIT badge countdown) keep working exactly as
  // before — the production hook also reads Date.now(). Hot-badge tests
  // override this with an explicit mockReturnValue to pin `nowMs`.
  mockUseNowMinute.mockImplementation(() => Date.now());
});

// ============================================================
// SMOKE
// ============================================================

describe('LotteryRow: smoke', () => {
  it('renders ticker, strike, and option type for a basic fire', () => {
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('AAPL')).toBeInTheDocument();
    expect(screen.getByText('200')).toBeInTheDocument();
    // Option-type badge with the letter "C".
    expect(screen.getByText('C')).toBeInTheDocument();
  });

  it('renders the realized return percentage for the selected exit policy', () => {
    render(
      <LotteryRow
        fire={makeFire({
          outcomes: {
            realizedTrail30_10Pct: 22.5,
            realizedHard30mPct: null,
            realizedTier50HoldEodPct: null,
            realizedFlowInversionPct: null,
            realizedEodPct: null,
            peakCeilingPct: 47,
            minutesToPeak: 12,
            enrichedAt: '2026-05-08T20:00:00Z',
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('+22.5%')).toBeInTheDocument();
  });

  it('renders spot and %OTM in the always-visible row footer (frozen snapshot)', () => {
    // Fixture: strike 200 (call), spotAtTrigger 198.5 → (200-198.5)/198.5
    // = +0.755% → "+0.8%" formatted. Spot displays from spotAtTrigger,
    // not from live candles, because OTM% is frozen at fire time.
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    // Always-visible spot field (no expand click).
    expect(screen.getByText('198.50')).toBeInTheDocument();
    // Always-visible %OTM chip — disambiguated via testid because the
    // expanded CONTRACT strip also renders a %OTM chip. No sign on the
    // numeric: positive means OTM (neutral color), negative means ITM
    // (amber). Matches the convention of the existing expanded chip.
    expect(
      screen.getByTestId('lottery-row-otm-pct-AAPL260508C00200000'),
    ).toHaveTextContent('%OTM 0.8%');
  });

  it('falls back to spotAtFirst when spotAtTrigger is null (pre-#176 row)', () => {
    // Legacy row from before migration #176: spotAtTrigger is null, so
    // the visible footer + %OTM should drive off spotAtFirst (199.0).
    // Strike 200 vs spot 199.0 (call) → +0.5% OTM rounded.
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 0.85,
            openInterest: 5000,
            spotAtFirst: 199.0,
            spotAtTrigger: null,
            alertSeq: 7,
            minutesSincePrevFire: 30,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('199.00')).toBeInTheDocument();
    expect(
      screen.getByTestId('lottery-row-otm-pct-AAPL260508C00200000'),
    ).toHaveTextContent('%OTM 0.5%');
  });

  it('renders "—" for spot when neither snapshot is usable (resolveFireSpot null)', () => {
    // Both spot snapshots are non-positive, so resolveFireSpot returns null
    // (usableSpot rejects <= 0). The footer must render the em-dash, never
    // call .toFixed on the already-rejected fallback (which would print a
    // misleading "0.00"/negative).
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 1.2,
            openInterest: 5000,
            spotAtFirst: 0,
            spotAtTrigger: 0,
            alertSeq: 1,
            minutesSincePrevFire: 30,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    // Em-dash placeholder is shown.
    expect(screen.getByText('—')).toBeInTheDocument();
    // The misleading "0.00" fallback must NOT appear.
    expect(screen.queryByText('0.00')).not.toBeInTheDocument();
  });

  it('renders the cheap-call-PM badge when the tag is set', () => {
    render(
      <LotteryRow
        fire={makeFire({
          tags: {
            flowQuad: 'call_ask',
            tod: 'PM',
            mode: 'A_intraday_0DTE',
            reload: true,
            cheapCallPm: true,
            burstRatioVsPrev: 2.5,
            entryDropPctVsPrev: -45,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('cheap-call-PM')).toBeInTheDocument();
  });
});

// ============================================================
// "STILL HOT" badge — derives from useNowMinute (nowMs), not Date.now()
// ============================================================

describe('LotteryRow: still-hot badge', () => {
  // Fixture trigger is 2026-05-08T14:30:00Z.
  const TRIGGER_MS = new Date('2026-05-08T14:30:00Z').getTime();

  it('shows the hot badge when nowMs is within 10 min of the trigger and market is open', () => {
    // nowMs = trigger + 5 min → inside the 10-minute window. This proves
    // the badge reads the mocked `nowMs`: the real clock (2026-06) is far
    // outside the window, so a Date.now() read would hide the badge.
    mockUseNowMinute.mockReturnValue(TRIGGER_MS + 5 * 60_000);
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={true}
      />,
    );
    expect(screen.getByText('hot')).toBeInTheDocument();
  });

  it('hides the hot badge when nowMs is more than 10 min past the trigger', () => {
    mockUseNowMinute.mockReturnValue(TRIGGER_MS + 20 * 60_000);
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={true}
      />,
    );
    expect(screen.queryByText('hot')).not.toBeInTheDocument();
  });

  it('hides the hot badge when the market is closed even within the window', () => {
    mockUseNowMinute.mockReturnValue(TRIGGER_MS + 5 * 60_000);
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByText('hot')).not.toBeInTheDocument();
  });
});

// ============================================================
// RELOAD delta badge (lottery-reload-deltas-2026-05-21.md)
// ============================================================

describe('LotteryRow: RELOAD delta badge', () => {
  it('omits the badge on the first fire of a chain (no historicalFires)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 1.5,
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 1,
            minutesSincePrevFire: 0,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(
      screen.queryByTestId('lottery-row-reload-delta'),
    ).not.toBeInTheDocument();
  });

  it('renders green strict badge with option AND spx deltas when strict tag fires + opt drop ≥30%', () => {
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 0.58, // 0.58 / 1.0 - 1 = -42%
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 201, // 201 / 200 - 1 = +0.5% (rounds to +1%)
            alertSeq: 3,
            minutesSincePrevFire: 15,
          },
          tags: {
            flowQuad: 'call_ask',
            tod: 'PM',
            mode: 'A_intraday_0DTE',
            reload: true,
            cheapCallPm: false,
            burstRatioVsPrev: 2.5,
            entryDropPctVsPrev: -42,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const badge = screen.getByTestId('lottery-row-reload-delta');
    // U+2212 minus for negative; round-to-int; literal "spx" segment per spec.
    expect(badge).toHaveTextContent('RELOAD opt −42% · spx +1%');
    expect(badge.className).toContain('emerald');
  });

  it('renders amber soft badge when option drop is -18% and strict tag is false', () => {
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 0.82, // -18% from 1.00
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 4,
            minutesSincePrevFire: 20,
          },
          tags: {
            flowQuad: 'call_ask',
            tod: 'PM',
            mode: 'A_intraday_0DTE',
            reload: false,
            cheapCallPm: false,
            burstRatioVsPrev: 1.2,
            entryDropPctVsPrev: -18,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const badge = screen.getByTestId('lottery-row-reload-delta');
    expect(badge).toHaveTextContent('RELOAD opt −18%');
    expect(badge.className).toContain('amber');
    expect(badge.getAttribute('title')).toMatch(/Soft reload/);
  });

  it('renders neutral badge when option drop is shallow (-5%)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 0.95, // -5% from 1.00
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 2,
            minutesSincePrevFire: 10,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const badge = screen.getByTestId('lottery-row-reload-delta');
    expect(badge).toHaveTextContent('RELOAD opt −5%');
    expect(badge.className).toContain('neutral');
  });

  it('renders green strict badge when backend reload tag is set even if display Δ is only -20%', () => {
    // Spec amendment: fire.tags.reload is the backend cohort gate
    // (validated vs prior fire). optPct is the display delta vs FIRST
    // fire of the day. These legitimately diverge — a late-day re-fire
    // can pass the backend gate but only be -20% vs first fire. The
    // strict tag should always win the tier.
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 0.8, // -20% from 1.00 — NOT meeting the -30% display threshold
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 5,
            minutesSincePrevFire: 60,
          },
          tags: {
            flowQuad: 'call_ask',
            tod: 'PM',
            mode: 'A_intraday_0DTE',
            reload: true, // backend gate IS set
            cheapCallPm: false,
            burstRatioVsPrev: 2.5,
            entryDropPctVsPrev: -35,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const badge = screen.getByTestId('lottery-row-reload-delta');
    expect(badge.className).toContain('emerald');
    expect(badge.getAttribute('title')).toMatch(/RE-LOAD cohort/);
  });

  it('suppresses the badge when |rounded optPct| < 1 (e.g. -0.3% rounds to 0)', () => {
    // formatDeltaWhole guard: a re-fire entry within ±1% of the first
    // fire has no reload opportunity to surface, and the label would
    // read "0%" which is misleading. Suppress entirely.
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 0.997, // -0.3% from 1.00 — rounds to 0
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 2,
            minutesSincePrevFire: 10,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(
      screen.queryByTestId('lottery-row-reload-delta'),
    ).not.toBeInTheDocument();
  });

  it('suppresses the badge entirely when re-fire entry is flat or higher (+3%)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 1.03, // +3% from 1.00
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 2,
            minutesSincePrevFire: 10,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(
      screen.queryByTestId('lottery-row-reload-delta'),
    ).not.toBeInTheDocument();
  });

  it('omits the spx segment when the first fire has no spotAtTrigger (pre-#176 row)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 0.6, // -40% from 1.00
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 201,
            alertSeq: 2,
            minutesSincePrevFire: 10,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 1.0,
              spotAtTrigger: null,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const badge = screen.getByTestId('lottery-row-reload-delta');
    expect(badge).toHaveTextContent('RELOAD opt −40%');
    expect(badge.textContent).not.toMatch(/spx/);
  });

  it('suppresses the badge when the first fire entryPrice is non-positive (divide-by-zero guard)', () => {
    // reloadDelta bails when historicalFires[0].entryPrice <= 0 (or NaN) —
    // a zero/garbage first-fire price would make the option-delta % a
    // divide-by-zero. alertSeq > 1 AND a historicalFires entry are present,
    // so this exercises the entryPrice guard specifically (not the
    // alertSeq<=1 or missing-firstFire early returns).
    render(
      <LotteryRow
        fire={makeFire({
          entry: {
            price: 0.6,
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 201,
            alertSeq: 3,
            minutesSincePrevFire: 15,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 0, // non-positive → guarded
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(
      screen.queryByTestId('lottery-row-reload-delta'),
    ).not.toBeInTheDocument();
  });
});

// ============================================================
// AVG HOLD MINUTES — cohort hint chip
// ============================================================

describe('LotteryRow: avgHoldMinutes chip', () => {
  it('renders the cohort avg-hold-minutes chip with the fire value', () => {
    render(
      <LotteryRow
        fire={makeFire({ avgHoldMinutes: 343 })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('~343min')).toBeInTheDocument();
  });

  it('uses the tier1-specific tooltip phrasing on tier1 fires', () => {
    render(
      <LotteryRow
        fire={makeFire({
          scoreTier: 'tier1',
          score: 22,
          avgHoldMinutes: 343,
          underlyingSymbol: 'RKLB',
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const chip = screen.getByText('~343min');
    expect(chip.getAttribute('title')).toMatch(
      /tier 1 .* often run on slow tail moves/,
    );
  });

  it('uses the generic tooltip on tier2/tier3 fires', () => {
    render(
      <LotteryRow
        fire={makeFire({
          scoreTier: 'tier3',
          score: 5,
          avgHoldMinutes: 50,
          underlyingSymbol: 'SPXW',
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const chip = screen.getByText('~50min');
    expect(chip.getAttribute('title')).toMatch(/tier3 SPXW fires/);
    expect(chip.getAttribute('title')).not.toMatch(/slow tail moves/);
  });
});

// ============================================================
// EXIT-POLICY FALLBACK + EM-DASH BRANCHES
// ============================================================

describe('LotteryRow: exit-policy fallback', () => {
  it('renders an em-dash for the realized number when the selected policy is null', () => {
    render(
      <LotteryRow
        fire={makeFire({
          outcomes: {
            realizedTrail30_10Pct: null,
            realizedHard30mPct: null,
            realizedTier50HoldEodPct: null,
            realizedFlowInversionPct: null,
            realizedEodPct: null,
            peakCeilingPct: null,
            minutesToPeak: null,
            enrichedAt: null,
          },
        })}
        exitPolicy="realizedFlowInversionPct"
        marketOpen={false}
      />,
    );
    // Every hint span's own text is " — <hint>", so a /—/ regex matches the
    // row whatever it prints for a null. Read the realized figure's own text
    // nodes instead (getNodeText leaves out its hint child), and match the
    // peak chip's exact text.
    const realized = screen.getByTitle(
      EXIT_POLICY_TOOLTIPS.realizedFlowInversionPct,
    );
    expect(getNodeText(realized)).toBe('—');
    expect(screen.getByText('peak —')).toBeInTheDocument();
  });

  it('shows the EOD fallback when the selected policy is null but realizedEodPct is populated', () => {
    render(
      <LotteryRow
        fire={makeFire({
          outcomes: {
            realizedTrail30_10Pct: null,
            realizedHard30mPct: null,
            realizedTier50HoldEodPct: null,
            realizedFlowInversionPct: null,
            realizedEodPct: -12.5,
            peakCeilingPct: 5,
            minutesToPeak: 3,
            enrichedAt: '2026-05-08T20:00:00Z',
          },
        })}
        exitPolicy="realizedFlowInversionPct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('-12.5%')).toBeInTheDocument();
    expect(screen.getByText(/eod/)).toBeInTheDocument();
  });

  it('does not blame a late alert for a missing flow-inversion value', () => {
    // A late alert now gets a value, held to the close. The fallback's hint
    // must name what still leaves the value blank, not the old rule's cause.
    render(
      <LotteryRow
        fire={makeFire({
          outcomes: {
            realizedTrail30_10Pct: null,
            realizedHard30mPct: null,
            realizedTier50HoldEodPct: null,
            realizedFlowInversionPct: null,
            realizedEodPct: -12.5,
            peakCeilingPct: 5,
            minutesToPeak: 3,
            enrichedAt: '2026-05-08T20:00:00Z',
          },
        })}
        exitPolicy="realizedFlowInversionPct"
        marketOpen={false}
      />,
    );
    const hint = screen.getByTitle(/returned no exit for this fire/);
    const title = hint.getAttribute('title') ?? '';
    expect(title).not.toMatch(/late-PM/i);
    expect(title).not.toContain('<5 min');
    expect(title).toContain('the morning after the session');
    expect(title).toContain('no net-flow rows');
    expect(title).toContain('no usable quote');
  });
});

// ============================================================
// FLOW-INVERSION TOOLTIP — the rollover exit that replaced the hindsight rule
//
// The old text sold "+9.8pp uplift" and a "5x lottery rate", both measured on a
// rule that looked ahead. The text now describes the causal rule and quotes the
// study's averages, not market data.
// ============================================================

describe('LotteryRow: flow-inversion tooltip', () => {
  const tooltip = EXIT_POLICY_TOOLTIPS.realizedFlowInversionPct;

  it("drops the hindsight rule's uplift and lottery-rate figures", () => {
    expect(tooltip).not.toContain('9.8pp');
    expect(tooltip).not.toContain('5x');
    expect(tooltip).not.toContain('47k');
    expect(tooltip).not.toContain('parquet');
  });

  it('says what the rule does and how it is priced', () => {
    expect(tooltip).toContain('rolls over');
    expect(tooltip).toContain('5 minutes earlier for 5 minutes in a row');
    expect(tooltip).toContain('30% of its range so far');
    // The 30 minutes run from the alert, not from the session's open.
    expect(tooltip).toContain(
      'The sale is priced at the bid just after that minute, and never comes in the first 30 minutes after the alert.',
    );
    expect(tooltip).toContain('With no rollover, held to the close.');
    expect(tooltip).toContain('Fills in the morning after the session');
  });

  it("says that alerts before December 11, 2026 keep the old rule's number, last", () => {
    // The new rule applies from that session on; older fires were not redone.
    expect(tooltip).toContain(
      "Fills in the morning after the session. Alerts before December 11, 2026 keep the old rule's number, which used hindsight.",
    );
    expect(tooltip.endsWith('which used hindsight.')).toBe(true);
  });

  it('gives the study averages against holding to the close, and says it has not beaten holding', () => {
    // The shape, not the numbers: they are the study's, and move with it.
    expect(tooltip).toMatch(
      /On the first alert of each contract each day, [\d,]+ in all from September to December 2026, it averaged [−-]?\d+\.\d%, against [−-]?\d+\.\d% for holding to the close\./,
    );
    expect(tooltip).toContain('So far it has not beaten holding.');
  });

  it('is the title on the realized figure of a flow-inversion row', () => {
    render(
      <LotteryRow
        fire={makeFire({
          outcomes: {
            realizedTrail30_10Pct: null,
            realizedHard30mPct: null,
            realizedTier50HoldEodPct: null,
            realizedFlowInversionPct: 12.5,
            realizedEodPct: -12.5,
            peakCeilingPct: 40,
            minutesToPeak: 3,
            enrichedAt: '2026-05-08T20:00:00Z',
          },
        })}
        exitPolicy="realizedFlowInversionPct"
        marketOpen={false}
      />,
    );
    const figure = screen.getByTitle(/held to the close/);
    expect(figure).toHaveAttribute('title', tooltip);
    expect(getNodeText(figure)).toBe('+12.5%');
  });
});

// ============================================================
// B11 — a flat 0.0% is neutral, not green (matches Silent Boom's rows)
//
// formatPct/pctClass treated n >= 0 as a win: a flat outcome printed "+0.0%"
// in green. After the fix a strict 0 prints "0.0%" in the neutral color, and
// only a strictly positive figure is green.
// ============================================================

describe('LotteryRow: flat 0.0% realized is neutral, not green', () => {
  const flatOutcomes = (
    extra: Partial<LotteryFire['outcomes']> = {},
  ): LotteryFire['outcomes'] => ({
    realizedTrail30_10Pct: 0,
    realizedHard30mPct: null,
    realizedTier50HoldEodPct: null,
    realizedFlowInversionPct: null,
    realizedEodPct: null,
    peakCeilingPct: 47,
    minutesToPeak: 12,
    enrichedAt: '2026-05-08T20:00:00Z',
    ...extra,
  });

  it('renders "0.0%" without a leading "+" for a flat primary figure', () => {
    render(
      <LotteryRow
        fire={makeFire({ outcomes: flatOutcomes() })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const primary = screen.getByText('0.0%');
    expect(primary).toBeInTheDocument();
    expect(screen.queryByText('+0.0%')).not.toBeInTheDocument();
  });

  it('paints a flat 0.0% primary figure neutral (not green)', () => {
    render(
      <LotteryRow
        fire={makeFire({ outcomes: flatOutcomes() })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const primary = screen.getByText('0.0%');
    expect(primary.className).toMatch(/text-neutral-300/);
    expect(primary.className).not.toMatch(/text-green/);
  });

  it.each([0.04, -0.04])(
    'prints %s, which rounds to flat, as a bare neutral "0.0%"',
    (value) => {
      // The printed figure decides the sign and the color, so a figure that
      // rounds to 0.0 is neither a small win nor a small loss.
      render(
        <LotteryRow
          fire={makeFire({
            outcomes: flatOutcomes({ realizedTrail30_10Pct: value }),
          })}
          exitPolicy="realizedTrail30_10Pct"
          marketOpen={false}
        />,
      );
      const primary = screen.getByText('0.0%');
      expect(primary.className).toMatch(/text-neutral-300/);
      expect(primary.className).not.toMatch(/text-(green|amber|red)/);
    },
  );

  it('paints a flat 0.0% eod fallback neutral and without a "+"', () => {
    // The selected policy has no exit, so the row falls back to the eod
    // figure; a flat eod follows the same rule.
    render(
      <LotteryRow
        fire={makeFire({
          outcomes: flatOutcomes({
            realizedTrail30_10Pct: null,
            realizedEodPct: 0,
          }),
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const fallback = screen.getByText('0.0%');
    expect(fallback.className).toMatch(/text-neutral-300/);
    expect(fallback.className).not.toMatch(/text-green/);
    expect(screen.queryByText('+0.0%')).not.toBeInTheDocument();
  });

  it('still paints a genuine small win (>0) green', () => {
    render(
      <LotteryRow
        fire={makeFire({
          outcomes: flatOutcomes({ realizedTrail30_10Pct: 0.5 }),
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const primary = screen.getByText('+0.5%');
    expect(primary.className).toMatch(/text-green-400/);
  });
});

// ============================================================
// TIER + CI BADGES
// ============================================================

describe('LotteryRow: tier + reliability badges', () => {
  it('renders the Tier 1 emoji badge for tier1 fires', () => {
    render(
      <LotteryRow
        fire={makeFire({ scoreTier: 'tier1', score: 20 })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('🔥🔥🔥')).toBeInTheDocument();
  });

  it('renders the reliable ✓ indicator when ticker stats tier is "reliable"', () => {
    render(
      <LotteryRow
        fire={makeFire({
          tickerStats: makeStats({ tier: 'reliable', ciWidth: 8 }),
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('✓')).toBeInTheDocument();
  });

  it('renders the uncertain ⚠️ indicator when ticker stats tier is "uncertain"', () => {
    // CI >15pp → the small-sample / noisy-estimate warning branch of
    // ciIndicator (the sibling of the "reliable" ✓ path).
    render(
      <LotteryRow
        fire={makeFire({
          tickerStats: makeStats({ tier: 'uncertain', ciWidth: 22 }),
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('⚠️')).toBeInTheDocument();
  });

  it('renders NO ci indicator for the middle band (tier neither reliable nor uncertain)', () => {
    // Default makeStats tier is '' (10<CI<15 dead band) → ciIndicator returns
    // null, so neither ✓ nor ⚠️ is shown.
    render(
      <LotteryRow
        fire={makeFire({ tickerStats: makeStats({ tier: '', ciWidth: 12 }) })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByText('✓')).not.toBeInTheDocument();
    expect(screen.queryByText('⚠️')).not.toBeInTheDocument();
  });
});

// ============================================================
// PHASE 4: DIRECTION-GATE PILL
// ============================================================

describe('LotteryRow: direction-gate pill', () => {
  it('renders the Gated pill when directionGated is true', () => {
    render(
      <LotteryRow
        fire={makeFire({ directionGated: true })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const pill = screen.getByTestId('lottery-gated-pill');
    expect(pill).toBeInTheDocument();
    expect(pill).toHaveTextContent('Gated');
  });

  it('does not render the Gated pill when directionGated is false', () => {
    render(
      <LotteryRow
        fire={makeFire({ directionGated: false })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByTestId('lottery-gated-pill')).not.toBeInTheDocument();
  });
});

// ============================================================
// KEY INTERACTION — expand / collapse
// ============================================================

describe('LotteryRow: expand / collapse', () => {
  it('starts collapsed and renders neither chart panel', () => {
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByTestId('contract-tape-chart')).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('ticker-netflow-chart'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /▸ expand/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('expands to render both chart panels when the expand toggle is clicked', () => {
    // Provide non-empty tape + flow data so the component renders charts
    // (instead of the inline "Loading…" branch).
    mockUseContractTape.mockReturnValue({
      data: {
        series: [
          {
            ts: '2026-05-08T14:30:00Z',
            askVol: 100,
            bidVol: 50,
            midVol: 25,
            noSideVol: 0,
            totalVol: 175,
            avgPrice: 1.25,
            highPrice: 1.3,
            lowPrice: 1.2,
          },
        ],
      },
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    mockUseNetFlowHistory.mockReturnValue({
      data: {
        series: [
          {
            ts: '2026-05-08T14:30:00Z',
            ncp: 100,
            ncv: 50,
            npp: 60,
            npv: 30,
            cumNcp: 100,
            cumNcv: 50,
            cumNpp: 60,
            cumNpv: 30,
          },
        ],
      },
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    mockUseTickerCandles.mockReturnValue({
      data: {
        ticker: 'SPY',
        date: '2026-05-08',
        previousClose: 199.5,
        count: 1,
        candles: [
          {
            ts: '2026-05-08T14:30:00Z',
            open: 200,
            high: 200.5,
            low: 199.8,
            close: 200.2,
            volume: 1_000_000,
          },
        ],
        marketOpen: false,
        asOf: '2026-05-08T20:00:00Z',
      },
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });

    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );

    const toggle = screen.getByRole('button', { name: /▸ expand/ });
    fireEvent.click(toggle);

    expect(screen.getByTestId('contract-tape-chart')).toBeInTheDocument();
    expect(screen.getByTestId('ticker-netflow-chart')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /▾ collapse/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('renders OI / Prem / %OTM in the expanded CONTRACT header', () => {
    // Same fixtures as the smoke expand test so the header maths is
    // computable: tapeStats.total = 175, avgFill = 1.25 → premium $22K;
    // OI = 5000 → 5.0K; strike 200 vs spot 198.5 (call) → +0.8% OTM.
    // (The cumulative net-flow header — Vol/NPP/NCP — now lives inside
    // TickerNetFlowChart and is covered by its own unit tests.)
    mockUseContractTape.mockReturnValue({
      data: {
        series: [
          {
            ts: '2026-05-08T14:30:00Z',
            askVol: 100,
            bidVol: 50,
            midVol: 25,
            noSideVol: 0,
            totalVol: 175,
            avgPrice: 1.25,
            highPrice: 1.3,
            lowPrice: 1.2,
          },
        ],
      },
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    mockUseNetFlowHistory.mockReturnValue({
      data: {
        series: [
          {
            ts: '2026-05-08T14:30:00Z',
            ncp: 100,
            ncv: 50,
            npp: 60,
            npv: 30,
            cumNcp: 100,
            cumNcv: 50,
            cumNpp: 60,
            cumNpv: 30,
          },
        ],
      },
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    mockUseTickerCandles.mockReturnValue({
      data: {
        ticker: 'SPY',
        date: '2026-05-08',
        previousClose: 199.5,
        count: 1,
        candles: [
          {
            ts: '2026-05-08T14:30:00Z',
            open: 200,
            high: 200.5,
            low: 199.8,
            close: 200.2,
            volume: 1_000_000,
          },
        ],
        marketOpen: false,
        asOf: '2026-05-08T20:00:00Z',
      },
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /▸ expand/ }));

    // CONTRACT header carries OI / Prem / %OTM.
    expect(screen.getByText('OI')).toBeInTheDocument();
    // 5000 OI → '5.0K' via formatVol.
    expect(screen.getByText('5.0K')).toBeInTheDocument();
    expect(screen.getByText('Prem')).toBeInTheDocument();
    // Premium = 175 * 1.25 * 100 = 21875 → '$22K' via formatPremiumAmount.
    expect(screen.getByText('$22K')).toBeInTheDocument();
    // %OTM appears twice now: once in the always-visible row footer
    // (spot-at-fire moneyness chip) and once in the expanded CONTRACT
    // detail strip.
    expect(screen.getAllByText('%OTM')).toHaveLength(2);
  });

  it('shows the loading text when the tape hook is loading and series is empty', () => {
    mockUseContractTape.mockReturnValue({
      data: { series: [] },
      loading: true,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /▸ expand/ }));
    expect(screen.getByText(/Loading tape…/)).toBeInTheDocument();
  });

  it('renders the tape error message when the tape hook surfaces an error', () => {
    mockUseContractTape.mockReturnValue({
      data: { series: [] },
      loading: false,
      error: 'HTTP 500',
      fetchedAt: null,
      refresh: vi.fn(),
    });
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /▸ expand/ }));
    expect(screen.getByText(/tape error: HTTP 500/)).toBeInTheDocument();
  });
});

describe('LotteryRow: flow-match badge', () => {
  it('renders "Flow Match" (emerald) for a call when live NCP > NPP', () => {
    render(
      <LotteryRow
        fire={makeFire({ optionType: 'C' })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 31_500_000,
          cumNpp: -13_400_000,
          asOfTs: '2026-05-15T19:59:00.000Z',
        }}
      />,
    );
    const badge = screen.getByTestId('lottery-flow-match-badge');
    expect(badge).toHaveTextContent('Flow Match');
    expect(badge.className).toContain('emerald');
  });

  it('renders "Flow Mismatch" (red) for a call when live NCP < NPP', () => {
    render(
      <LotteryRow
        fire={makeFire({ optionType: 'C' })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 5_000_000,
          cumNpp: 12_000_000,
          asOfTs: '2026-05-15T19:59:00.000Z',
        }}
      />,
    );
    const badge = screen.getByTestId('lottery-flow-match-badge');
    expect(badge).toHaveTextContent('Flow Mismatch');
    expect(badge.className).toContain('red');
  });

  it('omits the badge when liveFlowSnapshot is null (cold start)', () => {
    render(
      <LotteryRow
        fire={makeFire({ optionType: 'C' })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={null}
      />,
    );
    expect(
      screen.queryByTestId('lottery-flow-match-badge'),
    ).not.toBeInTheDocument();
  });

  it('flips polarity for puts — NCP < NPP renders Flow Match', () => {
    render(
      <LotteryRow
        fire={makeFire({ optionType: 'P' })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 5_000_000,
          cumNpp: 12_000_000,
          asOfTs: '2026-05-15T19:59:00.000Z',
        }}
      />,
    );
    expect(screen.getByTestId('lottery-flow-match-badge')).toHaveTextContent(
      'Flow Match',
    );
  });
});

describe('LotteryRow: flow-inverted badge', () => {
  it('renders Flow Inverted (amber) when call alert was matched at fire and current is mismatch', () => {
    render(
      <LotteryRow
        fire={makeFire({
          optionType: 'C',
          macro: {
            ...makeFire().macro,
            tickerCumNcpAtFire: 10_000_000,
            tickerCumNppAtFire: 1_000_000,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 2_000_000,
          cumNpp: 15_000_000,
          asOfTs: '2026-05-15T19:59:00.000Z',
        }}
      />,
    );
    const badge = screen.getByTestId('lottery-flow-inverted-badge');
    expect(badge).toHaveTextContent('Flow Inverted');
    expect(badge.className).toContain('amber');
  });

  it('omits Flow Inverted when fire-time was mismatched (no tailwind to lose)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          optionType: 'C',
          macro: {
            ...makeFire().macro,
            tickerCumNcpAtFire: 1_000_000,
            tickerCumNppAtFire: 10_000_000,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 2_000_000,
          cumNpp: 15_000_000,
          asOfTs: '2026-05-15T19:59:00.000Z',
        }}
      />,
    );
    expect(
      screen.queryByTestId('lottery-flow-inverted-badge'),
    ).not.toBeInTheDocument();
  });

  it('omits Flow Inverted when current still matches (stable)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          optionType: 'C',
          macro: {
            ...makeFire().macro,
            tickerCumNcpAtFire: 10_000_000,
            tickerCumNppAtFire: 1_000_000,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 20_000_000,
          cumNpp: 5_000_000,
          asOfTs: '2026-05-15T19:59:00.000Z',
        }}
      />,
    );
    expect(
      screen.queryByTestId('lottery-flow-inverted-badge'),
    ).not.toBeInTheDocument();
  });

  it('omits Flow Inverted when fire-time snapshot is null (pre-LATERAL row)', () => {
    render(
      <LotteryRow
        fire={makeFire({ optionType: 'C' })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 2_000_000,
          cumNpp: 15_000_000,
          asOfTs: '2026-05-15T19:59:00.000Z',
        }}
      />,
    );
    expect(
      screen.queryByTestId('lottery-flow-inverted-badge'),
    ).not.toBeInTheDocument();
  });
});

describe('LotteryRow: EXIT badge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders EXIT (red) when cohort hold has expired', () => {
    // Trigger far enough in the past that avgHoldMinutes has elapsed.
    const trigger = '2026-05-15T13:30:00.000Z';
    vi.setSystemTime(
      new Date(Date.parse(trigger) + 1000 * 60_000), // 1000m later
    );
    render(
      <LotteryRow
        fire={makeFire({
          optionType: 'C',
          triggerTimeCt: trigger,
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const exit = screen.getByTestId('lottery-exit-now-badge');
    expect(exit).toHaveTextContent('EXIT');
    expect(exit).toHaveAttribute(
      'title',
      expect.stringContaining('Cohort P75 hold elapsed'),
    );
  });

  it('renders EXIT when flow has inverted (countdown still in window)', () => {
    const trigger = '2026-05-15T13:30:00.000Z';
    vi.setSystemTime(new Date(Date.parse(trigger) + 30 * 60_000));
    render(
      <LotteryRow
        fire={makeFire({
          optionType: 'C',
          triggerTimeCt: trigger,
          macro: {
            ...makeFire().macro,
            tickerCumNcpAtFire: 10_000_000,
            tickerCumNppAtFire: 1_000_000,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 1_000_000,
          cumNpp: 20_000_000,
          asOfTs: '2026-05-15T14:00:00.000Z',
        }}
      />,
    );
    const exit = screen.getByTestId('lottery-exit-now-badge');
    expect(exit).toHaveAttribute(
      'title',
      expect.stringContaining('Ticker net flow inverted'),
    );
  });

  it('renders EXIT with combined tooltip when both rules fire', () => {
    const trigger = '2026-05-15T13:30:00.000Z';
    vi.setSystemTime(new Date(Date.parse(trigger) + 1000 * 60_000));
    render(
      <LotteryRow
        fire={makeFire({
          optionType: 'C',
          triggerTimeCt: trigger,
          macro: {
            ...makeFire().macro,
            tickerCumNcpAtFire: 10_000_000,
            tickerCumNppAtFire: 1_000_000,
          },
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen
        liveFlowSnapshot={{
          cumNcp: 1_000_000,
          cumNpp: 20_000_000,
          asOfTs: '2026-05-15T14:00:00.000Z',
        }}
      />,
    );
    expect(screen.getByTestId('lottery-exit-now-badge')).toHaveAttribute(
      'title',
      expect.stringContaining('Hold expired + flow inverted'),
    );
  });

  it('omits EXIT when nothing has fired', () => {
    const trigger = '2026-05-15T13:30:00.000Z';
    vi.setSystemTime(new Date(Date.parse(trigger) + 30 * 60_000));
    render(
      <LotteryRow
        fire={makeFire({ optionType: 'C', triggerTimeCt: trigger })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(
      screen.queryByTestId('lottery-exit-now-badge'),
    ).not.toBeInTheDocument();
  });
});

// ============================================================
// Phase 3 of lottery-reignition-ui-2026-05-17 — REIGNITED chip
// ============================================================

describe('LotteryRow: REIGNITED chip', () => {
  it('renders the REIGNITED chip when fire.reignited is true', () => {
    render(
      <LotteryRow
        fire={makeFire({ reignited: true, fireCount: 8 })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('REIGNITED')).toBeInTheDocument();
  });

  it('hides the REIGNITED chip when fire.reignited is undefined', () => {
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByText('REIGNITED')).not.toBeInTheDocument();
  });

  it('hides the REIGNITED chip when fire.reignited is explicitly false', () => {
    render(
      <LotteryRow
        fire={makeFire({ reignited: false, fireCount: 8 })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByText('REIGNITED')).not.toBeInTheDocument();
  });
});

// ============================================================
// MEGA-CLUSTER chip (cluster-2026-05-15-1205ct-findings.md)
// ============================================================

describe('LotteryRow: MEGA-CLUSTER chip', () => {
  it('renders the chip with the ticker count when megaCluster=true + megaClusterSize is set', () => {
    render(
      <LotteryRow
        fire={makeFire({ megaCluster: true, megaClusterSize: 18 })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('CLUSTER ×18')).toBeInTheDocument();
  });

  it('falls back to "MEGA CLUSTER" label when size is undefined but flag is true', () => {
    render(
      <LotteryRow
        fire={makeFire({ megaCluster: true })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('MEGA CLUSTER')).toBeInTheDocument();
  });

  it('hides the chip when megaCluster is false / undefined', () => {
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(
      screen.queryByText(/MEGA CLUSTER|CLUSTER ×/),
    ).not.toBeInTheDocument();
  });
});

// ============================================================
// DUAL-FLAG chip (lf-vs-sb-backtest-findings-2026-05-17.md)
// ============================================================

describe('LotteryRow: DUAL-FLAG chip', () => {
  it('renders the chip when fire.dualFlag is true', () => {
    render(
      <LotteryRow
        fire={makeFire({ dualFlag: true })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('DUAL FLAG')).toBeInTheDocument();
  });

  it('hides the chip when dualFlag is undefined', () => {
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByText('DUAL FLAG')).not.toBeInTheDocument();
  });

  it('hides the chip when dualFlag is explicitly false', () => {
    render(
      <LotteryRow
        fire={makeFire({ dualFlag: false })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByText('DUAL FLAG')).not.toBeInTheDocument();
  });
});

// ============================================================
// Flow chip (net-flow-chip-and-filter-design-2026-05-18)
// ============================================================

describe('LotteryRow: Flow chip', () => {
  it('renders Flow ⬆ when ticker NCP > NPP at fire', () => {
    render(
      <LotteryRow
        fire={makeFire({
          macro: makeMacro({
            mktTideDiff: 1500,
            tickerCumNcpAtFire: 5_000_000,
            tickerCumNppAtFire: 2_000_000,
          }),
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByTestId('lottery-row-flow-chip')).toHaveTextContent(
      'Flow ⬆',
    );
  });

  it('renders Flow ⬇ when ticker NCP < NPP at fire', () => {
    render(
      <LotteryRow
        fire={makeFire({
          macro: makeMacro({
            mktTideDiff: 1500,
            tickerCumNcpAtFire: 1_000_000,
            tickerCumNppAtFire: 4_000_000,
          }),
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByTestId('lottery-row-flow-chip')).toHaveTextContent(
      'Flow ⬇',
    );
  });

  it('renders Flow → when ticker NCP === NPP at fire (flat)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          macro: makeMacro({
            mktTideDiff: 1500,
            tickerCumNcpAtFire: 3_000_000,
            tickerCumNppAtFire: 3_000_000,
          }),
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByTestId('lottery-row-flow-chip')).toHaveTextContent(
      'Flow →',
    );
  });

  it('does not render Flow chip when either field is null', () => {
    render(
      <LotteryRow
        fire={makeFire({
          macro: makeMacro({
            mktTideDiff: 1500,
            tickerCumNcpAtFire: null,
            tickerCumNppAtFire: 2_000_000,
          }),
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByTestId('lottery-row-flow-chip')).toBeNull();
  });
});

// ============================================================
// HIGH-Γ chip (gamma-deep-dive-findings-2026-05-17.md)
// ============================================================

describe('LotteryRow: HIGH-Γ chip', () => {
  it('renders the chip when gammaScoreAdjustment > 0', () => {
    render(
      <LotteryRow
        fire={makeFire({
          gammaAtTrigger: 0.05,
          gammaScoreAdjustment: 1,
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.getByText('HIGH-Γ')).toBeInTheDocument();
  });

  it('hides the chip when gammaScoreAdjustment is 0 (gamma below threshold)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          gammaAtTrigger: 0.01,
          gammaScoreAdjustment: 0,
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByText('HIGH-Γ')).not.toBeInTheDocument();
  });

  it('hides the chip when gammaScoreAdjustment is undefined (older fires)', () => {
    render(
      <LotteryRow
        fire={makeFire()}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(screen.queryByText('HIGH-Γ')).not.toBeInTheDocument();
  });
});

describe('LotteryRow: round-tripped dim treatment', () => {
  it('dims the container and renders the round-tripped pill when deduct < 0', () => {
    render(
      <LotteryRow
        fire={makeFire({ roundTripScoreDeduct: -2 })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );

    const row = screen.getByTestId('lottery-row');
    expect(row).toHaveAttribute('data-round-tripped', 'true');
    expect(row.className).toMatch(/opacity-60/);

    const pill = screen.getByTestId('lottery-row-round-tripped-pill');
    expect(pill).toHaveTextContent('round-tripped -2');
    expect(pill).toHaveAttribute(
      'title',
      expect.stringContaining('(deduct -2)'),
    );
    // The two figures the copy rests on: held fires finished about where
    // they stood when the deduct landed, shown at the -1 level.
    expect(pill).toHaveAttribute(
      'title',
      expect.stringContaining('finished about where they stood then'),
    );
    expect(pill).toHaveAttribute(
      'title',
      expect.stringContaining('at -1: down about 28%'),
    );
    expect(pill).toHaveAttribute(
      'title',
      expect.stringContaining('The tier is the one shown at the fire.'),
    );
    expect(pill.getAttribute('title')).not.toContain('lower-EV');

    // The pill is a bare div, so the tooltip reaches a screen reader as
    // hidden text after the visible "round-tripped -2", not as an
    // aria-label (prohibited on a generic element, mostly ignored).
    expect(pill).not.toHaveAttribute('aria-label');
    expect(srHintText(pill)).toBe(pill.getAttribute('title'));
    expect(srHintText(pill)).toContain(
      'The tier is the one shown at the fire.',
    );
    expect(pill.textContent).toMatch(/^round-tripped -2 — Sellers outweighed/);
  });

  it('leaves the container at full opacity and omits the pill when deduct is 0', () => {
    render(
      <LotteryRow
        fire={makeFire({ roundTripScoreDeduct: 0 })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );

    const row = screen.getByTestId('lottery-row');
    expect(row).not.toHaveAttribute('data-round-tripped');
    expect(row.className).not.toMatch(/opacity-60/);
    expect(
      screen.queryByTestId('lottery-row-round-tripped-pill'),
    ).not.toBeInTheDocument();
  });

  it('treats missing roundTripScoreDeduct as 0 (legacy fires render normally)', () => {
    const fire = makeFire();
    delete (fire as { roundTripScoreDeduct?: number }).roundTripScoreDeduct;

    render(
      <LotteryRow
        fire={fire}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );

    const row = screen.getByTestId('lottery-row');
    expect(row).not.toHaveAttribute('data-round-tripped');
    expect(
      screen.queryByTestId('lottery-row-round-tripped-pill'),
    ).not.toBeInTheDocument();
  });
});

// ============================================================
// FIRST-FIRE HEADER ANCHOR + REIGNITES EXPANDER
// (lottery-feed-quickwins-2026-06-08)
// ============================================================

/**
 * Mirror of the component's own America/Chicago HH:mm conversion, so the
 * expected strings track the same TZ math the row renders with — no
 * hardcoded offsets that drift with DST.
 */
const ctTime = (iso: string): string =>
  new Date(iso).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'America/Chicago',
  });

describe('LotteryRow: first-fire header anchor + reignites expander', () => {
  it('anchors the header timestamp on the FIRST fire, not the latest (multi-fire chain)', () => {
    const firstFireTimeCt = '2026-05-08T14:00:00Z'; // 09:00 CT
    const triggerTimeCt = '2026-05-08T16:45:00Z'; // 11:45 CT
    render(
      <LotteryRow
        fire={makeFire({
          fireCount: 3,
          firstFireTimeCt,
          triggerTimeCt,
          historicalFires: [
            {
              triggerTimeCt: firstFireTimeCt,
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
            {
              triggerTimeCt: '2026-05-08T15:10:00Z', // 10:10 CT
              entryPrice: 0.8,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    // Header shows the FIRST fire (09:00), never the latest (11:45).
    expect(
      screen.getByText(`${ctTime(firstFireTimeCt)} CT`),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(`${ctTime(triggerTimeCt)} CT`),
    ).not.toBeInTheDocument();
  });

  it('header timestamp carries a first/latest title on multi-fire chains', () => {
    const firstFireTimeCt = '2026-05-08T14:00:00Z';
    const triggerTimeCt = '2026-05-08T16:45:00Z';
    render(
      <LotteryRow
        fire={makeFire({
          fireCount: 2,
          firstFireTimeCt,
          triggerTimeCt,
          historicalFires: [
            {
              triggerTimeCt: firstFireTimeCt,
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const header = screen.getByText(`${ctTime(firstFireTimeCt)} CT`);
    expect(header.getAttribute('title')).toBe(
      `First fire ${ctTime(firstFireTimeCt)} CT · latest ${ctTime(triggerTimeCt)} CT`,
    );
  });

  it('renders a "+N reignites" toggle for a multi-fire chain (fireCount 4 → +3 reignites)', () => {
    render(
      <LotteryRow
        fire={makeFire({
          fireCount: 4,
          firstFireTimeCt: '2026-05-08T14:00:00Z',
          triggerTimeCt: '2026-05-08T16:45:00Z',
          entry: {
            price: 0.5,
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 4,
            minutesSincePrevFire: 10,
          },
          historicalFires: [
            {
              triggerTimeCt: '2026-05-08T14:00:00Z',
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
            {
              triggerTimeCt: '2026-05-08T15:10:00Z',
              entryPrice: 0.8,
              spotAtTrigger: 200,
            },
            {
              triggerTimeCt: '2026-05-08T15:55:00Z',
              entryPrice: 0.6,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    const toggle = screen.getByTestId('lottery-reignites-toggle');
    expect(toggle).toHaveTextContent('+3 reignites');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // List body is collapsed by default.
    expect(
      screen.queryByTestId('lottery-reignites-list'),
    ).not.toBeInTheDocument();
  });

  it('expanding reveals the LATER fires (historicalFires[1..] + latest) but NOT the first fire', () => {
    const firstFireTimeCt = '2026-05-08T14:00:00Z'; // 09:00 CT
    const secondFireTimeCt = '2026-05-08T15:10:00Z'; // 10:10 CT
    const thirdFireTimeCt = '2026-05-08T15:55:00Z'; // 10:55 CT
    const triggerTimeCt = '2026-05-08T16:45:00Z'; // 11:45 CT (latest)
    render(
      <LotteryRow
        fire={makeFire({
          fireCount: 4,
          firstFireTimeCt,
          triggerTimeCt,
          entry: {
            price: 0.5,
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 4,
            minutesSincePrevFire: 10,
          },
          historicalFires: [
            {
              triggerTimeCt: firstFireTimeCt,
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
            {
              triggerTimeCt: secondFireTimeCt,
              entryPrice: 0.8,
              spotAtTrigger: 200,
            },
            {
              triggerTimeCt: thirdFireTimeCt,
              entryPrice: 0.6,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    fireEvent.click(screen.getByTestId('lottery-reignites-toggle'));
    const list = screen.getByTestId('lottery-reignites-list');
    expect(list).toBeInTheDocument();
    // Later fires = slice(1) of historicalFires (10:10, 10:55) + latest (11:45).
    expect(list).toHaveTextContent(`${ctTime(secondFireTimeCt)} CT`);
    expect(list).toHaveTextContent(`${ctTime(thirdFireTimeCt)} CT`);
    expect(list).toHaveTextContent(`${ctTime(triggerTimeCt)} CT`);
    // First fire time is NOT a reignite — it's the header anchor.
    expect(list).not.toHaveTextContent(`${ctTime(firstFireTimeCt)} CT`);
    // aria-expanded flips true on the toggle.
    expect(screen.getByTestId('lottery-reignites-toggle')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('single-fire chain: no reignites toggle, header is that fire time', () => {
    const fire = makeFire(); // fireCount 1, first==latest
    render(
      <LotteryRow
        fire={fire}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(
      screen.queryByTestId('lottery-reignites-toggle'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(`${ctTime(fire.triggerTimeCt)} CT`),
    ).toBeInTheDocument();
  });

  it('fireCount 2 with one historicalFires element → expander shows exactly the latest fire', () => {
    const firstFireTimeCt = '2026-05-08T14:00:00Z'; // 09:00 CT
    const triggerTimeCt = '2026-05-08T16:45:00Z'; // 11:45 CT
    render(
      <LotteryRow
        fire={makeFire({
          fireCount: 2,
          firstFireTimeCt,
          triggerTimeCt,
          entry: {
            price: 0.7,
            openInterest: 5000,
            spotAtFirst: 200,
            spotAtTrigger: 200,
            alertSeq: 2,
            minutesSincePrevFire: 10,
          },
          historicalFires: [
            {
              triggerTimeCt: firstFireTimeCt,
              entryPrice: 1.0,
              spotAtTrigger: 200,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    // slice(1) of a one-element historicalFires is empty → only the latest fire.
    expect(screen.getByTestId('lottery-reignites-toggle')).toHaveTextContent(
      '+1 reignite',
    );
    fireEvent.click(screen.getByTestId('lottery-reignites-toggle'));
    const list = screen.getByTestId('lottery-reignites-list');
    expect(list).toHaveTextContent(`${ctTime(triggerTimeCt)} CT`);
    expect(list).not.toHaveTextContent(`${ctTime(firstFireTimeCt)} CT`);
    // Exactly one reignite row.
    expect(list.querySelectorAll('li')).toHaveLength(1);
  });
});

// ============================================================
// SPREAD-LEG BADGE + REIGNITE MARKERS (spec
// 2026-10-28-classifier-replacement-design.md, "Badge"). Information
// only: nothing here dims, filters or reorders the row.
// ============================================================

describe('LotteryRow: spread-leg badge', () => {
  const LEGS_726_727 = [
    {
      optionType: 'C' as const,
      strike: 726,
      expiry: '2026-05-08',
      size: 40,
      price: 1.15,
      tradeCode: 'mlet',
    },
    {
      optionType: 'C' as const,
      strike: 727,
      expiry: '2026-05-08',
      size: 40,
      price: 0.7,
      tradeCode: 'mlet',
    },
  ];
  const BADGE_TEXT = /spread leg|stock-tied leg/;

  const renderRow = (overrides: Partial<LotteryFire>) =>
    render(
      <LotteryRow
        fire={makeFire(overrides)}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );

  it('k of n: "spread leg on 2 of 5 fires · call vertical 726/727"', () => {
    renderRow({
      fireCount: 5,
      anchorLegKind: 'single',
      spreadLeg: {
        fires: 2,
        totalFires: 5,
        shape: 'vertical',
        legs: LEGS_726_727,
      },
    });
    const badge = screen.getByText(
      'spread leg on 2 of 5 fires · call vertical 726/727',
    );
    expect(badge).toBeInTheDocument();
    expect(badge.getAttribute('title')).toMatch(
      /Not part of the score\. The ✦ conviction count treats the legs of one order as one fire\.$/,
    );
  });

  it('k = n: "spread leg on all 3 fires · …"', () => {
    renderRow({
      fireCount: 3,
      anchorLegKind: 'multi_leg',
      spreadLeg: {
        fires: 3,
        totalFires: 3,
        shape: 'vertical',
        legs: LEGS_726_727,
      },
    });
    expect(
      screen.getByText('spread leg on all 3 fires · call vertical 726/727'),
    ).toBeInTheDocument();
  });

  it('a single-fire chain reads "spread leg · …" (no "all 1 fires")', () => {
    renderRow({
      fireCount: 1,
      anchorLegKind: 'multi_leg',
      spreadLeg: {
        fires: 1,
        totalFires: 1,
        shape: 'vertical',
        legs: LEGS_726_727,
      },
    });
    const badge = screen.getByText('spread leg · call vertical 726/727');
    // One fire: the tooltip names it, not "1 of this chain's 1 fires".
    expect(badge.getAttribute('title')).toBe(
      "The exchange flagged this fire's anchor print as one leg of a multi-leg order. Not part of the score. The ✦ conviction count treats the legs of one order as one fire.",
    );
  });

  it('k = 0 with a stock-tied latest fire: "stock-tied leg"', () => {
    renderRow({ fireCount: 3, anchorLegKind: 'stock_tied', spreadLeg: null });
    const badge = screen.getByText('stock-tied leg');
    // A stock-tied fire is not a multi-leg leg, so the count keeps it as a
    // fire of its own and the tooltip must not say it merges with others.
    expect(badge.getAttribute('title')).toBe(
      "The exchange flagged the latest fire's anchor print as the option leg of a stock-and-option order. Not part of the score. The ✦ conviction count counts it as a fire of its own.",
    );
  });

  it('a spread count wins over a stock-tied latest fire', () => {
    renderRow({
      fireCount: 4,
      anchorLegKind: 'stock_tied',
      spreadLeg: {
        fires: 1,
        totalFires: 4,
        shape: 'vertical',
        legs: LEGS_726_727,
      },
    });
    expect(
      screen.getByText('spread leg on 1 of 4 fires · call vertical 726/727'),
    ).toBeInTheDocument();
    expect(screen.queryByText('stock-tied leg')).not.toBeInTheDocument();
  });

  it.each([
    ['a single-leg latest fire', { anchorLegKind: 'single', spreadLeg: null }],
    ['NULL fields', { anchorLegKind: null, spreadLeg: null }],
    ['no fields at all (pre-#197 payload)', {}],
  ] as const)('renders no badge for %s', (_label, fields) => {
    renderRow(fields as Partial<LotteryFire>);
    expect(screen.queryByText(BADGE_TEXT)).not.toBeInTheDocument();
  });

  it('does not dim the row', () => {
    renderRow({
      fireCount: 5,
      anchorLegKind: 'multi_leg',
      spreadLeg: {
        fires: 5,
        totalFires: 5,
        shape: 'vertical',
        legs: LEGS_726_727,
      },
    });
    expect(screen.getByTestId('lottery-row').className).not.toContain(
      'opacity',
    );
  });
});

describe('LotteryRow: reignite-list leg markers', () => {
  const FIRST = '2026-05-08T14:00:00Z';
  const SECOND = '2026-05-08T15:10:00Z';
  const THIRD = '2026-05-08T15:55:00Z';
  const LATEST = '2026-05-08T16:45:00Z';

  function openList(kinds: {
    first?: LotteryFire['anchorLegKind'];
    second?: LotteryFire['anchorLegKind'];
    third?: LotteryFire['anchorLegKind'];
    latest?: LotteryFire['anchorLegKind'];
  }) {
    render(
      <LotteryRow
        fire={makeFire({
          fireCount: 4,
          firstFireTimeCt: FIRST,
          triggerTimeCt: LATEST,
          anchorLegKind: kinds.latest,
          historicalFires: [
            {
              triggerTimeCt: FIRST,
              entryPrice: 1.0,
              spotAtTrigger: 200,
              anchorLegKind: kinds.first,
            },
            {
              triggerTimeCt: SECOND,
              entryPrice: 0.8,
              spotAtTrigger: 200,
              anchorLegKind: kinds.second,
            },
            {
              triggerTimeCt: THIRD,
              entryPrice: 0.6,
              spotAtTrigger: 200,
              anchorLegKind: kinds.third,
            },
          ],
        })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    fireEvent.click(screen.getByTestId('lottery-reignites-toggle'));
    return screen.getByTestId('lottery-reignites-list');
  }

  it('marks each spread-leg and stock-tied entry with an accessible label', () => {
    const list = openList({
      first: 'multi_leg', // header anchor, not a list entry
      second: 'multi_leg',
      third: 'stock_tied',
      latest: 'single',
    });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    // 10:10 CT: spread leg.
    expect(items[0]).toHaveTextContent(`${ctTime(SECOND)} CT`);
    expect(
      within(items[0]!).getByRole('img', { name: 'spread-leg fire' }),
    ).toBeInTheDocument();
    // 10:55 CT: stock-tied.
    expect(
      within(items[1]!).getByRole('img', { name: 'stock-tied fire' }),
    ).toBeInTheDocument();
    expect(
      within(items[1]!).queryByRole('img', { name: 'spread-leg fire' }),
    ).not.toBeInTheDocument();
    // Latest, single-leg: no marker.
    expect(within(items[2]!).queryByRole('img')).not.toBeInTheDocument();
    // Exactly one of each across the list (the first fire isn't listed).
    expect(
      within(list).getAllByRole('img', { name: 'spread-leg fire' }),
    ).toHaveLength(1);
  });

  it("marks the latest entry from the row's own leg kind", () => {
    const list = openList({ latest: 'multi_leg' });
    const items = within(list).getAllByRole('listitem');
    expect(
      within(items[2]!).getByRole('img', { name: 'spread-leg fire' }),
    ).toBeInTheDocument();
  });

  it('shows no markers when no fire carries a leg kind', () => {
    const list = openList({ second: null, third: undefined, latest: null });
    expect(within(list).queryByRole('img')).not.toBeInTheDocument();
  });
});

// ============================================================
// SIBLING PILLS
// ============================================================

describe('LotteryRow: sibling taker-flow pills', () => {
  it('asks for the read at the fire trigger time and labels it "latest fire"', () => {
    mockUseGexbotData.mockReturnValue({
      rows: [
        {
          ticker: 'SPY',
          netDex: 1_500_000,
          zgr: 0.8,
          capturedAt: '2026-05-08T14:30:00.000Z',
          verdict: 'agree',
        },
      ],
      loading: false,
      error: null,
      freshestAt: '2026-05-08T14:30:00.000Z',
    });
    render(
      <LotteryRow
        fire={makeFire({ triggerTimeCt: '2026-05-08T14:30:00Z' })}
        exitPolicy="realizedTrail30_10Pct"
        marketOpen={false}
      />,
    );
    expect(mockUseGexbotData).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'sibling-confirm',
        at: '2026-05-08T14:30:00.000Z',
      }),
      false,
    );
    const title =
      screen.getByTestId('sibling-pill-AAPL-SPY').getAttribute('title') ?? '';
    expect(title).toMatch(/as of latest fire/);
  });
});

// ============================================================
// SCREEN-READER TEXT — the badges' hover explanations must reach assistive
// tech. aria-label on a bare span or div is prohibited by ARIA 1.2 and
// mostly ignored, so each explanation is hidden text inside the badge (an
// `SrHint`) and `title` stays for the mouse.
// ============================================================

describe('LotteryRow: badge explanations reach screen readers', () => {
  const TRIGGER = '2026-05-15T13:30:00.000Z';
  const LEGS = [
    {
      optionType: 'C' as const,
      strike: 726,
      expiry: '2026-05-15',
      size: 40,
      price: 1.15,
      tradeCode: 'mlet',
    },
    {
      optionType: 'C' as const,
      strike: 727,
      expiry: '2026-05-15',
      size: 40,
      price: 0.7,
      tradeCode: 'mlet',
    },
  ];

  /** A fire that lights every badge the row can show. `flagsLanded` false
   *  leaves the SHAP top features null, so the Take-It tile shows its
   *  "flags…" placeholder instead of the flag chips. */
  function makeFullyBadgedFire(flagsLanded: boolean): LotteryFire {
    return makeFire({
      optionType: 'C',
      triggerTimeCt: TRIGGER,
      firstFireTimeCt: '2026-05-15T13:00:00.000Z',
      fireCount: 4,
      scoreTier: 'tier2',
      directionGated: true,
      roundTripScoreDeduct: -2,
      inversionQuintile: 4,
      inversionBlend: 0.42,
      inversionN21d: 12,
      inversionN90d: 40,
      tickerStats: makeStats({ tier: 'reliable' }),
      takeitProb: 0.72,
      takeitTopFeatures: flagsLanded
        ? {
            positive: [{ name: 'dte', shap_value: 0.12, feature_value: 0 }],
            negative: [{ name: 'vol_oi', shap_value: -0.05, feature_value: 3 }],
          }
        : null,
      peakTakeitProb: 0.81,
      peakTakeitAt: '2026-05-15T13:10:00.000Z',
      entry: {
        price: 0.6,
        openInterest: 5000,
        spotAtFirst: 198.5,
        spotAtTrigger: 198.5,
        alertSeq: 3,
        minutesSincePrevFire: 15,
      },
      tags: {
        flowQuad: 'call_ask',
        tod: 'PM',
        mode: 'A_intraday_0DTE',
        reload: true,
        cheapCallPm: true,
        burstRatioVsPrev: 2.5,
        entryDropPctVsPrev: -42,
      },
      macro: makeMacro({
        mktTideDiff: 1500,
        tickerCumNcpAtFire: 10_000_000,
        tickerCumNppAtFire: 1_000_000,
      }),
      gex: {
        oneCvroflow: 3.2,
        netPutDex: -1200,
        oneDexoflow: 1.1,
        oneGexoflow: 0.4,
        zcvr: 0.9,
        zeroGamma: 5300,
        spot: 5310,
        capturedAt: '2026-05-15T13:29:50.000Z',
      },
      anchorLegKind: 'multi_leg',
      spreadLeg: { fires: 2, totalFires: 4, shape: 'vertical', legs: LEGS },
      historicalFires: [
        {
          triggerTimeCt: '2026-05-15T13:00:00.000Z',
          entryPrice: 1.0,
          spotAtTrigger: 200,
          anchorLegKind: 'single',
        },
        {
          triggerTimeCt: '2026-05-15T13:10:00.000Z',
          entryPrice: 0.8,
          spotAtTrigger: 200,
          anchorLegKind: 'multi_leg',
        },
        {
          triggerTimeCt: '2026-05-15T13:20:00.000Z',
          entryPrice: 0.7,
          spotAtTrigger: 200,
          anchorLegKind: 'stock_tied',
        },
      ],
      reignited: true,
      megaCluster: true,
      megaClusterSize: 14,
      dualFlag: true,
      gammaAtTrigger: 0.03,
      gammaScoreAdjustment: 1,
    });
  }

  /** `tailwind`: the live tape still agrees with the call (Flow Match).
   *  `inverted`: it has reversed (Flow Mismatch, Flow Inverted, EXIT).
   *  `pending`: tailwind, SHAP flags not landed yet ("flags…"), and an exit
   *  policy with no result, so the end-of-day fallback figure shows. */
  function renderFullyBadged(variant: 'tailwind' | 'inverted' | 'pending') {
    vi.useFakeTimers();
    // Five minutes after the trigger: the "hot" chip shows and the cohort
    // countdown is still inside its window.
    vi.setSystemTime(new Date(Date.parse(TRIGGER) + 5 * 60_000));
    // A non-empty tape, so the expanded panel's side-volume strip (avg fill,
    // OI, total premium, %OTM) renders.
    mockUseContractTape.mockReturnValue({
      data: {
        series: [
          {
            ts: TRIGGER,
            askVol: 100,
            bidVol: 50,
            midVol: 25,
            noSideVol: 0,
            totalVol: 175,
            avgPrice: 1.25,
            highPrice: 1.3,
            lowPrice: 1.2,
          },
        ],
      },
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    mockUseGexbotData.mockReturnValue({
      rows: [
        {
          ticker: 'SPY',
          netDex: 1_500_000,
          zgr: 0.8,
          capturedAt: TRIGGER,
          verdict: 'agree',
        },
        {
          ticker: 'QQQ',
          netDex: -900_000,
          zgr: 0.5,
          capturedAt: TRIGGER,
          verdict: 'disagree',
        },
        {
          ticker: 'IWM',
          netDex: null,
          zgr: null,
          capturedAt: null,
          verdict: 'none',
        },
      ],
      loading: false,
      error: null,
      freshestAt: TRIGGER,
    });
    const view = render(
      <LotteryRow
        fire={makeFullyBadgedFire(variant !== 'pending')}
        exitPolicy={
          variant === 'pending'
            ? 'realizedFlowInversionPct'
            : 'realizedTrail30_10Pct'
        }
        marketOpen
        liveFlowSnapshot={
          variant === 'inverted'
            ? { cumNcp: 1_000_000, cumNpp: 20_000_000, asOfTs: TRIGGER }
            : { cumNcp: 20_000_000, cumNpp: 5_000_000, asOfTs: TRIGGER }
        }
      />,
    );
    // The reignites list and the chart panels are part of the row too.
    fireEvent.click(screen.getByTestId('lottery-reignites-toggle'));
    fireEvent.click(screen.getByRole('button', { name: /▸ expand/ }));
    return view;
  }

  afterEach(() => {
    vi.useRealTimers();
    // The sibling bar's hook mock is shared by every test in the file;
    // put back its loading default so later tests start from it.
    mockUseGexbotData.mockReturnValue({
      rows: [],
      loading: true,
      error: null,
      freshestAt: null,
    });
  });

  it.each(['tailwind', 'inverted', 'pending'] as const)(
    'a fully badged row (%s) has no aria-label on a role-less, non-interactive element',
    (variant) => {
      const { container } = renderFullyBadged(variant);
      // The badges this guards are on screen, so an empty result can't pass
      // by rendering less.
      for (const id of [
        'lottery-row-round-tripped-pill',
        'lottery-quintile-chip',
        'lottery-gated-pill',
        'lottery-row-flow-chip',
        'lottery-flow-match-badge',
        'takeit-score-tile',
        'sibling-pill-AAPL-SPY',
        'lottery-gex-badge',
        'cohort-countdown',
        'lottery-row-reload-delta',
        'contract-tape-chart',
        'ticker-netflow-chart',
      ]) {
        expect(screen.getByTestId(id)).toBeInTheDocument();
      }
      // The tier, CI and Market Tide badges have no testid.
      expect(
        container.querySelector('[title^="Tier 2 (score"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[title^="AAPL: 220 fires"]'),
      ).not.toBeNull();
      expect(container.querySelector('[title^="Market Tide"]')).not.toBeNull();
      expect(
        within(screen.getByTestId('lottery-reignites-list')).getAllByRole(
          'img',
        ),
      ).toHaveLength(3); // the three spread / stock-tied fire markers
      expect(screen.getByText('hot')).toBeInTheDocument();
      if (variant === 'inverted') {
        expect(
          screen.getByTestId('lottery-flow-inverted-badge'),
        ).toBeInTheDocument();
        expect(
          screen.getByTestId('lottery-exit-now-badge'),
        ).toBeInTheDocument();
      }

      expect(genericElementsWithAriaLabel(container)).toEqual([]);
    },
  );

  it('gives every badge its hover explanation as hidden text after the visible label', () => {
    const { container } = renderFullyBadged('inverted');
    const hintOf = (testId: string) =>
      srHintText(screen.getByTestId(testId)) ?? '';
    const titleOf = (testId: string) =>
      screen.getByTestId(testId).getAttribute('title') ?? '';

    // Hidden text equals the hover text, badge by badge.
    for (const id of [
      'lottery-row-round-tripped-pill',
      'lottery-quintile-chip',
      'lottery-gated-pill',
      'lottery-row-flow-chip',
      'lottery-flow-match-badge',
      'lottery-flow-inverted-badge',
      'lottery-row-reload-delta',
      'lottery-exit-now-badge',
      'cohort-countdown',
    ]) {
      expect(hintOf(id), id).not.toBe('');
      expect(hintOf(id), id).toBe(titleOf(id));
      expect(screen.getByTestId(id), id).not.toHaveAttribute('aria-label');
    }

    // Tier badge, CI chip and Market Tide chip have no testid; find them by
    // the hover text they carry.
    for (const prefix of [
      'Tier 2 (score',
      'AAPL: 220 fires',
      'Market Tide NCP',
    ]) {
      const badge = container.querySelector(`[title^="${prefix}"]`);
      expect(badge, prefix).not.toBeNull();
      expect(srHintText(badge!), prefix).toBe(badge!.getAttribute('title'));
      expect(badge!, prefix).not.toHaveAttribute('aria-label');
    }

    // The GEXBot badge keeps its terse single-line hint; the multi-line
    // tooltip stays in `title`.
    expect(hintOf('lottery-gex-badge')).toBe(
      'GexBot snapshot: next-expiry cvroflow 3.20 up',
    );
    expect(titleOf('lottery-gex-badge')).toContain('\n');

    // The label a sighted user sees comes first, the explanation after it.
    expect(screen.getByTestId('lottery-gated-pill').textContent).toMatch(
      /^Gated — Counter-trend per OTM Market Tide/,
    );
    expect(screen.getByTestId('lottery-exit-now-badge').textContent).toMatch(
      /^EXIT — Ticker net flow inverted/,
    );
  });

  /** The one titled element left without a hint, pinned exactly: the expiry
   *  chip inside the UW contract link. Its text already shows the expiry and
   *  the DTE, and the link's accessible name is built from its content, so a
   *  hint would only repeat them. It keeps its `title` for the mouse. A
   *  second unhinted element, or a different one, fails here. */
  const expiryChip = (container: HTMLElement): Element => {
    const chips = titledElementsNeedingHint(container).filter(
      (el) => srHintText(el) == null,
    );
    expect(chips).toHaveLength(1);
    const chip = chips[0]!;
    expect(chip.closest('a[href]')).not.toBeNull();
    expect(chip.getAttribute('title')).toMatch(
      /^Expires \d\d\/\d\d\/\d{4} — 0DTE \(same day\)$/,
    );
    expect(chip.textContent).toBe('5/8 · 0D');
    return chip;
  };

  // The rule, precisely: an element with a non-empty `title` needs an
  // SrHint as a direct child, unless it has a role, is natively interactive
  // (button, a[href], input, select, textarea, summary) or already shows its
  // title text. `title` alone is mouse-only. The one exception is the expiry
  // chip inside the UW contract link (see `expiryChip`).
  it.each(['tailwind', 'inverted', 'pending'] as const)(
    'a fully badged row (%s): every titled element has an SrHint child unless it has a role, is natively interactive or already shows its title',
    (variant) => {
      const { container } = renderFullyBadged(variant);
      // Badges that carry a title and no aria-label are on screen.
      for (const text of [
        'REIGNITED',
        'DUAL FLAG',
        'HIGH-Γ',
        'hot',
        'cheap-call-PM',
        'PM', // time-of-day
        '~160min',
      ]) {
        expect(screen.getAllByText(text).length, text).toBeGreaterThan(0);
      }
      expect(screen.getByTestId('takeit-score-chip')).toBeInTheDocument();
      expect(screen.getByTestId('takeit-peak-marker')).toBeInTheDocument();
      expect(screen.getByText(/CLUSTER ×14/)).toBeInTheDocument();
      if (variant === 'pending') {
        expect(screen.getByText('flags…')).toBeInTheDocument();
        expect(screen.getByText('eod')).toBeInTheDocument();
      } else {
        expect(screen.getByText('Take-It')).toBeInTheDocument();
        expect(screen.getByText('DTE')).toBeInTheDocument(); // SHAP flag chip
      }

      // The expiry chip is the only exception, pinned by `expiryChip`.
      expect(expiryChip(container)).toBeDefined();
    },
  );

  it('a fully badged row: a hint repeats its hover text word for word, except the terse GEXBot and sibling-pill hints and the expiry chip', () => {
    const { container } = renderFullyBadged('inverted');
    const needing = titledElementsNeedingHint(container);
    // Guards against passing by finding nothing to compare.
    expect(needing.length).toBeGreaterThan(30);
    const expiry = expiryChip(container);
    for (const el of needing) {
      const id = el.getAttribute('data-testid') ?? '';
      if (/^(lottery-gex-badge|sibling-pill-)/.test(id) || el === expiry) {
        continue;
      }
      expect(squashText(srHintText(el)), el.outerHTML.slice(0, 100)).toBe(
        squashText(el.getAttribute('title')),
      );
    }
  });

  it('names the UW contract link by its ticker, strike and Call/Put, without repeating the expiry its chip shows', () => {
    renderFullyBadged('tailwind');
    const link = screen
      .getAllByRole('link')
      .find(
        (el) =>
          el.getAttribute('title') ===
          'Open AAPL260508C00200000 on Unusual Whales',
      );
    expect(link).toBeDefined();
    // The visible "C" is an abbreviation, so its hint stays.
    expect(link).toHaveAccessibleName(/200\s*C\s*— Call/);
    // The chip's own text carries the expiry and the DTE; its hover
    // sentence is not part of the name.
    expect(link).toHaveAccessibleName(/5\/8 · 0D$/);
    expect(link).not.toHaveAccessibleName(/Expires/);
  });
});

// ============================================================
// COVERAGE — footer and chip figures, the tape strip, the expanded panels,
// hover sync. Each test asserts what the row prints, not that it ran.
// ============================================================

function renderFire(fire: LotteryFire) {
  return render(
    <LotteryRow
      fire={fire}
      exitPolicy="realizedTrail30_10Pct"
      marketOpen={false}
    />,
  );
}

function expandRow() {
  fireEvent.click(screen.getByRole('button', { name: /▸ expand/ }));
}

/** One tape bar; override only what a test cares about. */
function tapeBar(over: Record<string, unknown> = {}) {
  return {
    ts: '2026-05-08T14:30:00Z',
    askVol: 0,
    bidVol: 0,
    midVol: 0,
    noSideVol: 0,
    totalVol: 0,
    avgPrice: null,
    highPrice: null,
    lowPrice: null,
    ...over,
  };
}

function mockTapeSeries(series: ReturnType<typeof tapeBar>[]) {
  mockUseContractTape.mockReturnValue({
    data: { series },
    loading: false,
    error: null,
    fetchedAt: null,
    refresh: vi.fn(),
  });
}

describe('LotteryRow: footer entry price and expiry chip', () => {
  it.each([
    [150.4, '$150'],
    [12.34, '$12.3'],
  ])('prints an entry price of %s as %s', (price, expected) => {
    renderFire(makeFire({ entry: { ...makeFire().entry, price } }));
    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  it('shows an expiry without dashes as it came, in the chip and its title', () => {
    renderFire(makeFire({ expiry: 'soon' }));
    const chip = screen.getByText('soon · 0D');
    expect(chip).toHaveAttribute('title', 'Expires soon — 0DTE (same day)');
  });

  it.each([
    [
      1,
      'border-amber-500/40 bg-amber-950/30 text-amber-200',
      '1 day to expiry',
    ],
    [
      2,
      'border-amber-500/40 bg-amber-950/30 text-amber-200',
      '2 days to expiry',
    ],
    [
      5,
      'border-neutral-700 bg-neutral-900 text-neutral-300',
      '5 days to expiry',
    ],
  ])('colors and words a dte of %s', (dte, classes, words) => {
    renderFire(makeFire({ dte, expiry: '2026-05-09' }));
    const chip = screen.getByText(`5/9 · ${dte}D`);
    expect(chip.className).toContain(classes);
    expect(chip).toHaveAttribute('title', `Expires 05/09/2026 — ${words}`);
  });
});

describe('LotteryRow: time-of-day badge', () => {
  it.each([
    ['AM_open', 'border-amber-500/40 bg-amber-950/30 text-amber-200'],
    ['MID', 'border-blue-500/40 bg-blue-950/30 text-blue-200'],
    ['LUNCH', 'border-neutral-700 bg-neutral-900 text-neutral-300'],
    ['PM', 'border-purple-500/40 bg-purple-950/30 text-purple-200'],
  ] as const)('paints %s', (tod, classes) => {
    renderFire(makeFire({ tags: { ...makeFire().tags, tod } }));
    expect(screen.getByText(tod).className).toContain(classes);
  });

  it('paints an unknown bucket neutral instead of throwing (outside data)', () => {
    // TimeOfDay has four values; a bad payload could carry anything else.
    renderFire(
      makeFire({
        tags: {
          ...makeFire().tags,
          tod: 'OVERNIGHT' as unknown as LotteryFire['tags']['tod'],
        },
      }),
    );
    expect(screen.getByText('OVERNIGHT').className).toContain(
      'border-neutral-700 bg-neutral-900 text-neutral-300',
    );
  });
});

describe('LotteryRow: inversion quintile chip', () => {
  it.each([
    [1, 'bg-red-900/40 text-red-300'],
    [2, 'bg-amber-900/40 text-amber-300'],
    [3, 'bg-neutral-800 text-neutral-400'],
    [4, 'bg-emerald-900/40 text-emerald-300'],
    [5, 'bg-emerald-800 text-emerald-200'],
  ])('paints quintile %s', (inversionQuintile, classes) => {
    renderFire(makeFire({ inversionQuintile }));
    const chip = screen.getByTestId('lottery-quintile-chip');
    expect(chip).toHaveTextContent(`Q${inversionQuintile}`);
    expect(chip.className).toContain(classes);
  });

  it('explains a populated blend with its win rate and sample sizes', () => {
    renderFire(
      makeFire({
        inversionQuintile: 4,
        inversionBlend: 0.42,
        inversionN21d: 30,
        inversionN90d: 120,
      }),
    );
    expect(screen.getByTestId('lottery-quintile-chip')).toHaveAttribute(
      'title',
      'Inversion-win rate: 42.0% (Wilson 95% LCB)\nSample: n=30 (21d) / n=120 (90d)',
    );
  });

  it('says there is no sample-size data when the blend is null', () => {
    renderFire(makeFire({ inversionQuintile: 2, inversionBlend: null }));
    expect(screen.getByTestId('lottery-quintile-chip')).toHaveAttribute(
      'title',
      'Q2 ticker — no sample-size data',
    );
  });

  it('counts missing sample sizes as 0 (outside data)', () => {
    renderFire(
      makeFire({
        inversionQuintile: 3,
        inversionBlend: 0.4,
        inversionN21d: null,
        inversionN90d: null,
      }),
    );
    expect(screen.getByTestId('lottery-quintile-chip')).toHaveAttribute(
      'title',
      expect.stringContaining('n=0 (21d) / n=0 (90d)'),
    );
  });
});

describe('LotteryRow: tier badge with no score', () => {
  it.each([
    ['tier1', '🔥🔥🔥', 'Tier 1 (score ? ≥ 18)'],
    ['tier2', '🔥🔥', 'Tier 2 (score ? = 12-17)'],
    ['tier3', '🔥', 'Tier 3 (score ? < 12)'],
  ] as const)('puts a ? where the %s score would be', (tier, label, text) => {
    renderFire(makeFire({ scoreTier: tier, score: null }));
    expect(screen.getByText(label).getAttribute('title')).toContain(text);
  });
});

describe('LotteryRow: moneyness in the footer and the expanded strip', () => {
  const PRICED_TAPE = [tapeBar({ bidVol: 50, totalVol: 50, avgPrice: 1.25 })];

  it('words an out-of-the-money strike in the footer and in the strip', () => {
    // Fixture: call, strike 200, spot 198.5 → 0.8% out of the money.
    mockTapeSeries(PRICED_TAPE);
    renderFire(makeFire());
    expandRow();
    expect(
      screen.getByTestId('lottery-row-otm-pct-AAPL260508C00200000'),
    ).toHaveAttribute(
      'title',
      'Strike was 0.8% out of the money at fire time.',
    );
    expect(screen.getByTitle('0.8% out of the money')).toHaveTextContent(
      '%OTM 0.8%',
    );
  });

  it('words an in-the-money strike amber in the footer and in the strip', () => {
    mockTapeSeries(PRICED_TAPE);
    renderFire(
      makeFire({
        strike: 195,
        entry: { ...makeFire().entry, spotAtTrigger: 200, spotAtFirst: 200 },
      }),
    );
    expandRow();
    const footer = screen.getByTestId(
      'lottery-row-otm-pct-AAPL260508C00200000',
    );
    expect(footer).toHaveAttribute(
      'title',
      'Strike was 2.5% in the money at fire time.',
    );
    expect(footer).toHaveTextContent('%OTM -2.5%');
    expect(within(footer).getByText('-2.5%').className).toContain(
      'text-amber-300',
    );
    const strip = screen.getByTitle('2.5% in the money');
    expect(strip).toHaveTextContent('%OTM -2.5%');
    expect(within(strip).getByText('-2.5%').className).toContain(
      'text-amber-300',
    );
  });

  it('reads a strike 0.03% in the money as a flat 0.0%, never "-0.0%" in amber', () => {
    // Call 200 vs spot 200.06: raw otmPct is -0.0003, which prints "0.0".
    mockTapeSeries(PRICED_TAPE);
    renderFire(
      makeFire({
        entry: {
          ...makeFire().entry,
          spotAtTrigger: 200.06,
          spotAtFirst: 200.06,
        },
      }),
    );
    expandRow();
    const footer = screen.getByTestId(
      'lottery-row-otm-pct-AAPL260508C00200000',
    );
    expect(footer).toHaveAttribute(
      'title',
      'Strike was 0.0% out of the money at fire time.',
    );
    expect(footer).toHaveTextContent('%OTM 0.0%');
    expect(within(footer).getByText('0.0%').className).toContain(
      'text-neutral-300',
    );
    const strip = screen.getByTitle('0.0% out of the money');
    expect(strip).toHaveTextContent('%OTM 0.0%');
    expect(within(strip).getByText('0.0%').className).toContain(
      'text-neutral-200',
    );
  });
});

describe('LotteryRow: contract tape strip', () => {
  // Two priced bars: bid 1.3K, mid 300, ask 2.3K, 100 with no side, so the
  // total is 4.0K. The average fill weights each price by its bar's volume:
  // (1600 × 1.0 + 2400 × 2.0) / 4000 = $1.60. Premium = 4000 × 1.6 × 100.
  const TWO_BARS = [
    tapeBar({
      bidVol: 1200,
      askVol: 300,
      midVol: 100,
      totalVol: 1600,
      avgPrice: 1.0,
    }),
    tapeBar({
      bidVol: 100,
      askVol: 2000,
      midVol: 200,
      noSideVol: 100,
      totalVol: 2400,
      avgPrice: 2.0,
    }),
  ];

  it('shows each side, the average fill, the open interest, the premium and the total', () => {
    mockTapeSeries(TWO_BARS);
    renderFire(
      makeFire({ entry: { ...makeFire().entry, openInterest: 1_500_000 } }),
    );
    expandRow();
    // Anchored, so "Bid 1.3K" is not satisfied by "Bid 1.3K0" or "Bid 11.3K".
    expect(screen.getByText('Bid').parentElement).toHaveTextContent(
      /^Bid 1\.3K$/,
    );
    expect(screen.getByText('Mid').parentElement).toHaveTextContent(
      /^Mid 300$/,
    );
    expect(screen.getByText('Ask').parentElement).toHaveTextContent(
      /^Ask 2\.3K$/,
    );
    expect(screen.getByText('Avg fill')).toBeInTheDocument();
    // These three carry a hidden hint after the figure, so each figure is
    // matched whole on its own element instead.
    expect(
      within(
        screen.getByTitle('Volume-weighted avg fill across the session'),
      ).getByText('$1.60'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTitle('Open interest at fire time')).getByText('1.5M'),
    ).toBeInTheDocument();
    expect(
      within(
        screen.getByTitle(
          'Total premium traded today = totalVol × avgFill × 100',
        ),
      ).getByText('$640K'),
    ).toBeInTheDocument();
    expect(screen.getByText('total 4.0K')).toBeInTheDocument();
  });

  it('leaves out the average fill and the premium when no bar has a usable price', () => {
    // One bar with no price, and one priced bar with no volume: neither counts.
    mockTapeSeries([
      tapeBar({ bidVol: 10, askVol: 5, totalVol: 15, avgPrice: null }),
      tapeBar({ totalVol: 0, avgPrice: 1.2 }),
    ]);
    renderFire(makeFire());
    expandRow();
    expect(screen.getByText('Bid').parentElement).toHaveTextContent(/^Bid 10$/);
    expect(screen.getByText('Ask').parentElement).toHaveTextContent(/^Ask 5$/);
    expect(screen.getByText('total 15')).toBeInTheDocument();
    expect(screen.queryByText('Avg fill')).not.toBeInTheDocument();
    expect(screen.queryByText('Prem')).not.toBeInTheDocument();
    // The open interest does not depend on the tape's prices.
    expect(screen.getByText('OI')).toBeInTheDocument();
  });

  it.each([
    ['an empty series', []],
    ['bars with no volume', [tapeBar()]],
  ])('shows no strip for %s', (_name, series) => {
    mockTapeSeries(series);
    renderFire(makeFire());
    expandRow();
    expect(screen.queryByText('Bid')).not.toBeInTheDocument();
    expect(screen.queryByText('OI')).not.toBeInTheDocument();
    expect(screen.getByTestId('contract-tape-chart')).toBeInTheDocument();
  });
});

describe('LotteryRow: expanded panels while the hooks load, fail or have no data yet', () => {
  const LOADED = { series: [] as never[] };
  const flowBar = {
    ts: '2026-05-08T14:30:00Z',
    ncp: 100,
    ncv: 50,
    npp: 60,
    npv: 30,
    cumNcp: 100,
    cumNcv: 50,
    cumNpp: 60,
    cumNpv: 30,
  };

  const netFlowState = (over: Record<string, unknown>) =>
    mockUseNetFlowHistory.mockReturnValue({
      data: LOADED,
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
      ...over,
    });

  it('shows the loading text for both panels when the hooks have no data yet', () => {
    mockUseContractTape.mockReturnValue({
      data: null,
      loading: true,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    netFlowState({ data: null, loading: true });
    renderFire(makeFire());
    expandRow();
    expect(screen.getByText(/Loading tape…/)).toBeInTheDocument();
    expect(screen.getByText(/Loading net flow…/)).toBeInTheDocument();
    expect(screen.queryByTestId('contract-tape-chart')).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('ticker-netflow-chart'),
    ).not.toBeInTheDocument();
  });

  it('hands both charts an empty series when the hooks answered with no data and no error', () => {
    mockUseContractTape.mockReturnValue({
      data: null,
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    netFlowState({ data: null });
    renderFire(makeFire());
    expandRow();
    expect(screen.getByTestId('contract-tape-chart')).toHaveAttribute(
      'data-series-length',
      '0',
    );
    expect(screen.getByTestId('ticker-netflow-chart')).toHaveAttribute(
      'data-series-length',
      '0',
    );
  });

  it('shows the net flow error and no net flow chart', () => {
    netFlowState({ error: 'HTTP 500' });
    renderFire(makeFire());
    expandRow();
    expect(screen.getByText(/net flow error: HTTP 500/)).toBeInTheDocument();
    expect(
      screen.queryByTestId('ticker-netflow-chart'),
    ).not.toBeInTheDocument();
  });

  it('keeps the net flow chart on screen while a refresh loads over existing data', () => {
    netFlowState({ data: { series: [flowBar] }, loading: true });
    renderFire(makeFire());
    expandRow();
    expect(screen.getByTestId('ticker-netflow-chart')).toHaveAttribute(
      'data-series-length',
      '1',
    );
    expect(screen.queryByText(/Loading net flow…/)).not.toBeInTheDocument();
  });
});

describe('LotteryRow: hover sync between the two charts', () => {
  it('hands the time one chart reports to the other, and clears it on leave', () => {
    renderFire(makeFire());
    expandRow();
    const tape = screen.getByTestId('contract-tape-chart');
    const flow = screen.getByTestId('ticker-netflow-chart');
    expect(tape).toHaveAttribute('data-sync-hover', '');
    expect(flow).toHaveAttribute('data-sync-hover', '');

    fireEvent.mouseEnter(tape);
    expect(flow).toHaveAttribute('data-sync-hover', '1700000000');
    expect(tape).toHaveAttribute('data-sync-hover', '1700000000');

    fireEvent.mouseLeave(tape);
    expect(flow).toHaveAttribute('data-sync-hover', '');

    fireEvent.mouseEnter(flow);
    expect(tape).toHaveAttribute('data-sync-hover', '1700000000');
    fireEvent.mouseLeave(flow);
    expect(tape).toHaveAttribute('data-sync-hover', '');
  });
});

describe('LotteryRow: header time when the first fire time is missing', () => {
  it('falls back to the latest fire time in the header and its title (outside data)', () => {
    const triggerTimeCt = '2026-05-08T14:30:00Z';
    renderFire(makeFire({ fireCount: 2, firstFireTimeCt: '', triggerTimeCt }));
    const header = screen.getByText(`${ctTime(triggerTimeCt)} CT`);
    expect(header).toHaveAttribute(
      'title',
      `First fire ${ctTime(triggerTimeCt)} CT · latest ${ctTime(triggerTimeCt)} CT`,
    );
  });
});
