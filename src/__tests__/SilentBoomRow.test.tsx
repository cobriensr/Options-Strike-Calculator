/**
 * SilentBoomRow unit tests — pragmatic smoke + key-interaction coverage.
 *
 * The 3 data hooks (useContractTape, useNetFlowHistory, useTickerCandles)
 * are mocked so the row doesn't trigger network calls. The two child
 * charts (ContractTapeChart, TickerNetFlowChart) are stubbed because
 * their internal recharts/lightweight-charts / SVG layout isn't what
 * we're testing here.
 */

import type { ComponentProps } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type {
  SilentBoomAlert,
  SilentBoomExitPolicy,
} from '../components/SilentBoom/types';
import { SILENT_BOOM_EXIT_POLICY_TOOLTIPS } from '../components/SilentBoom/types';
import {
  genericElementsWithAriaLabel,
  squashText,
  srHintText,
  titledElementsNeedingHint,
} from './helpers/aria';

// ── Mocks ─────────────────────────────────────────────────────────────

const { mockUseContractTape, mockUseNetFlowHistory, mockUseTickerCandles } =
  vi.hoisted(() => ({
    mockUseContractTape: vi.fn(),
    mockUseNetFlowHistory: vi.fn(),
    mockUseTickerCandles: vi.fn(),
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

// Stub the heavy chart components so the row's expand-state branch
// renders without dragging in lightweight-charts or SVG layout. Use
// data-testid markers so the expanded panel is detectable. The real charts
// name themselves with `role="img"`; the stubs do the same, so the
// screen-reader guard below doesn't trip on a stub. `data-series-length` shows
// how many bars the row handed the chart, so a test can tell an empty series
// from a missing one.
interface ChartStubProps {
  ariaLabel: string;
  series: readonly unknown[];
}
vi.mock('../components/charts/ContractTapeChart', () => ({
  ContractTapeChart: ({ ariaLabel, series }: ChartStubProps) => (
    <div
      data-testid="contract-tape-chart"
      role="img"
      aria-label={ariaLabel}
      data-series-length={series.length}
    />
  ),
}));
vi.mock('../components/charts/TickerNetFlowChart', () => ({
  TickerNetFlowChart: ({ ariaLabel, series }: ChartStubProps) => (
    <div
      data-testid="ticker-netflow-chart"
      role="img"
      aria-label={ariaLabel}
      data-series-length={series.length}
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
import { SilentBoomRow } from '../components/SilentBoom/SilentBoomRow';
import type { TickerNetFlowSnapshot } from '../hooks/useTickerNetFlowBatch';

// ── Fixture factory ───────────────────────────────────────────────────

function makeAlert(overrides: Partial<SilentBoomAlert> = {}): SilentBoomAlert {
  return {
    id: 1,
    date: '2026-05-08',
    bucketCt: '2026-05-08T14:30:00Z',
    optionChainId: 'AAPL260508C00200000',
    underlyingSymbol: 'AAPL',
    optionType: 'C',
    strike: 200,
    expiry: '2026-05-08',
    dte: 0,
    spikeVolume: 1500,
    baselineVolume: 100,
    spikeRatio: 15,
    askPct: 0.75,
    volOi: 0.45,
    entryPrice: 1.5,
    openInterest: 5000,
    score: 12,
    scoreTier: 'tier2',
    directionGated: false,
    mktTideDiff: 1500,
    zeroDteDiff: null,
    spxSpotGammaOi: null,
    underlyingPriceAtSpike: null,
    multiLegShare: null,
    tickerCumNcpAtFire: null,
    tickerCumNppAtFire: null,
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
    avgHoldMinutes: 197,
    outcomes: {
      peakCeilingPct: 47,
      minutesToPeak: 12,
      realized30mPct: null,
      realized60mPct: 22.5,
      realized120mPct: null,
      realizedEodPct: -10,
      realizedTrail3010Pct: null,
      enrichedAt: '2026-05-08T20:00:00Z',
    },
    insertedAt: '2026-05-08T14:31:00Z',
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
});

/**
 * Helper to render a row with a default exitPolicy. Tests that need
 * to vary the policy pass `policy=...`. Defaults to '60m' which is
 * the section's default.
 */
function renderRow(
  alert: SilentBoomAlert,
  marketOpen = false,
  policy: SilentBoomExitPolicy = 'realized60mPct',
  liveFlowSnapshot: TickerNetFlowSnapshot | null = null,
) {
  return render(
    <SilentBoomRow
      alert={alert}
      marketOpen={marketOpen}
      exitPolicy={policy}
      liveFlowSnapshot={liveFlowSnapshot}
    />,
  );
}

// ============================================================
// SMOKE
// ============================================================

describe('SilentBoomRow: smoke', () => {
  it('renders ticker, strike, and option type for a basic alert', () => {
    renderRow(makeAlert());
    expect(screen.getByText('AAPL')).toBeInTheDocument();
    expect(screen.getByText('200')).toBeInTheDocument();
    // Option-type "C" badge.
    expect(screen.getByText('C')).toBeInTheDocument();
  });

  it('renders the +60m realized return as the primary number under the default exitPolicy', () => {
    renderRow(
      makeAlert({
        outcomes: {
          peakCeilingPct: 47,
          minutesToPeak: 12,
          realized30mPct: null,
          realized60mPct: 22.5,
          realized120mPct: null,
          realizedEodPct: -10,
          realizedTrail3010Pct: null,
          enrichedAt: '2026-05-08T20:00:00Z',
        },
      }),
    );
    // Default exitPolicy = realized60mPct → +22.5% is the big primary
    // number with a "60m" label next to it. Peak shows as a small
    // reference chip ("peak +47.0%"). t+Nm only shows when peak is
    // primary.
    expect(screen.getByText('+22.5%')).toBeInTheDocument();
    expect(screen.getByText('60m')).toBeInTheDocument();
    expect(screen.getByText(/peak \+47\.0%/)).toBeInTheDocument();
  });

  it('renders spot and %OTM in the visible footer when underlyingPriceAtSpike is present (frozen at fire time)', () => {
    // Strike 200 (call) vs spot 198.50 → (200 - 198.50) / 198.50
    // = +0.755% → "+0.8%" formatted. Spot displays from the snapshot,
    // not from live candles, so the moneyness is what it was when the
    // spike fired.
    renderRow(makeAlert({ underlyingPriceAtSpike: 198.5 }));
    expect(
      screen.getByTestId(
        'silent-boom-row-spot-AAPL260508C00200000-2026-05-08T14:30:00Z',
      ),
    ).toHaveTextContent('198.50');
    expect(
      screen.getByTestId(
        'silent-boom-row-otm-pct-AAPL260508C00200000-2026-05-08T14:30:00Z',
      ),
    ).toHaveTextContent('%OTM 0.8%');
  });

  it('flips the OTM sign for puts (positive = OTM regardless of side)', () => {
    // Put with strike 195 vs spot 200 → raw (195 - 200) / 200 = -0.025
    // → flipped for puts → +0.025 → "2.5%" OTM. Sign convention: the
    // displayed % is positive when OTM and negative when ITM, so the
    // reader can compare calls and puts with a single mental model.
    renderRow(
      makeAlert({
        optionType: 'P',
        strike: 195,
        underlyingPriceAtSpike: 200,
      }),
    );
    expect(
      screen.getByTestId(
        'silent-boom-row-otm-pct-AAPL260508C00200000-2026-05-08T14:30:00Z',
      ),
    ).toHaveTextContent('%OTM 2.5%');
  });

  it('reads a strike 0.03% in the money as a flat 0.0%, never "-0.0%" in amber', () => {
    // Call 200 vs spot 200.06: raw otmPct is -0.0003, which prints "0.0".
    renderRow(makeAlert({ underlyingPriceAtSpike: 200.06 }));
    const footer = screen.getByTestId(
      'silent-boom-row-otm-pct-AAPL260508C00200000-2026-05-08T14:30:00Z',
    );
    expect(footer).toHaveAttribute(
      'title',
      'Strike was 0.0% out of the money at fire time.',
    );
    expect(footer).toHaveTextContent('%OTM 0.0%');
    expect(within(footer).getByText('0.0%').className).toContain(
      'text-neutral-300',
    );
  });

  it('omits spot and %OTM when underlyingPriceAtSpike is null (legacy / pending row)', () => {
    renderRow(makeAlert({ underlyingPriceAtSpike: null }));
    expect(
      screen.queryByTestId(
        'silent-boom-row-spot-AAPL260508C00200000-2026-05-08T14:30:00Z',
      ),
    ).toBeNull();
    expect(
      screen.queryByTestId(
        'silent-boom-row-otm-pct-AAPL260508C00200000-2026-05-08T14:30:00Z',
      ),
    ).toBeNull();
  });

  it('renders the UW contract link with the correct href', () => {
    renderRow(makeAlert());
    // The link's accessible name is the concatenation of its child
    // text nodes (ticker, strike, type letter, expiry chip). Match on
    // the title attribute directly via getAllByRole + filter on title.
    const link = screen
      .getAllByRole('link')
      .find(
        (el) =>
          el.getAttribute('title') ===
          'Open AAPL260508C00200000 on Unusual Whales',
      );
    expect(link).toBeDefined();
    expect(link).toHaveAttribute(
      'href',
      'https://unusualwhales.com/flow/option_chains?chain=AAPL260508C00200000',
    );
  });
});

// ============================================================
// EM-DASH FALLBACKS — null outcomes
// ============================================================

describe('SilentBoomRow: null outcomes', () => {
  it('renders em-dashes when peak / realized / eod are all null (pending enrich)', () => {
    renderRow(
      makeAlert({
        outcomes: {
          peakCeilingPct: null,
          minutesToPeak: null,
          realized30mPct: null,
          realized60mPct: null,
          realized120mPct: null,
          realizedEodPct: null,
          realizedTrail3010Pct: null,
          enrichedAt: null,
        },
      }),
    );
    // Every hint span's own text is " — <hint>", so a /—/ regex matches the
    // row whatever it prints for a null. Match the exact placeholder inside
    // the primary figure's wrapper (its title is the policy's tooltip).
    const primary = screen.getByTitle(
      SILENT_BOOM_EXIT_POLICY_TOOLTIPS.realized60mPct,
    );
    expect(within(primary).getByText('—')).toBeInTheDocument();
    expect(screen.getByText('pending enrich')).toBeInTheDocument();
  });
});

// ============================================================
// TIER + BURST + TIDE BADGES
// ============================================================

describe('SilentBoomRow: badges', () => {
  it('renders the Tier 1 emoji badge for tier1 alerts', () => {
    renderRow(makeAlert({ scoreTier: 'tier1', score: 22 }));
    expect(screen.getByText('🔥🔥🔥')).toBeInTheDocument();
  });

  it('renders the Tier 2 double-flame badge (amber) for tier2 alerts', () => {
    renderRow(makeAlert({ scoreTier: 'tier2', score: 12 }));
    const badge = screen.getByText('🔥🔥');
    expect(badge).toBeInTheDocument();
    // tier2 uses the amber bucket, never the tier1 rose or tier3 neutral.
    expect(badge.className).toMatch(/amber/);
  });

  it('renders the Tier 3 single-flame badge for tier3 alerts', () => {
    renderRow(makeAlert({ scoreTier: 'tier3', score: 5 }));
    expect(screen.getByText('🔥')).toBeInTheDocument();
  });

  it('paints the 50-100× spike bucket rose (score-neutral extreme outlier)', () => {
    // effectiveRatio = spikeVolume / max(baselineVolume, 100). 7500 / 100 =
    // 75× → the [50, 100) bucket → rose styling (NOT the muted ≥100 bucket).
    renderRow(
      makeAlert({ spikeRatio: 75, spikeVolume: 7500, baselineVolume: 100 }),
    );
    const label = screen.getByText(/×75/);
    const badge = label.closest('span');
    expect(badge?.className).toMatch(/text-rose-200/);
    expect(badge?.className).not.toMatch(/text-neutral-400/);
  });

  it('paints the 25-50× spike bucket amber', () => {
    // 3000 / 100 = 30× → the [25, 50) bucket → amber styling.
    renderRow(
      makeAlert({ spikeRatio: 30, spikeVolume: 3000, baselineVolume: 100 }),
    );
    const label = screen.getByText(/×30/);
    const badge = label.closest('span');
    expect(badge?.className).toMatch(/text-amber-200/);
  });

  it('paints the 5-25× spike bucket neutral (strongest-signal bucket)', () => {
    // 1500 / 100 = 15× → the default (< 25) bucket → neutral-300 styling.
    renderRow(
      makeAlert({ spikeRatio: 15, spikeVolume: 1500, baselineVolume: 100 }),
    );
    const label = screen.getByText(/×15 burst/);
    const badge = label.closest('span');
    expect(badge?.className).toMatch(/text-neutral-300/);
  });

  it('renders the spike-ratio "burst" badge with an integer multiplier', () => {
    // Display ratio is computed from spikeVolume / max(baselineVolume,
    // 100) so the badge stays mathematically grounded when the detector
    // gate's safety floor (100) was the qualifying denominator. With
    // baseline=100 the floor is a no-op and the badge equals the raw
    // ratio. 17.7 → "×18" via toFixed(0).
    renderRow(
      makeAlert({ spikeRatio: 17.7, spikeVolume: 1770, baselineVolume: 100 }),
    );
    expect(screen.getByText(/×18 burst/)).toBeInTheDocument();
  });

  it('caps the burst ratio at the 100-contract baseline floor when the real baseline is tiny', () => {
    // Small-denominator artifact case the detector gate at
    // silent-boom.ts:253 silently floors when qualifying, but the
    // stored `spike_ratio` doesn't — so e.g. baseline=2 produced
    // 8502× headlines that contradicted what the score model said.
    // The badge re-applies the floor: 17000 / max(2, 100) = 170×.
    renderRow(
      makeAlert({
        spikeRatio: 8502,
        spikeVolume: 17_000,
        baselineVolume: 2,
      }),
    );
    expect(screen.getByText(/×170 burst/)).toBeInTheDocument();
  });

  it('mutes the ≥100× penalty bucket with neutral styling (score model classifies it as -3 ghost prints)', () => {
    // Spike-ratio bucket ≥100× scores -3 per silent-boom-score.ts;
    // the badge should NOT paint these red "extreme outlier" since
    // that contradicts the model. Asserts the muted neutral classes
    // win over the rose classes used for the 50-100 bucket.
    renderRow(
      makeAlert({
        spikeRatio: 250,
        spikeVolume: 25_000,
        baselineVolume: 100,
      }),
    );
    const label = screen.getByText(/×250/);
    const badge = label.closest('span');
    expect(badge?.className).toMatch(/text-neutral-400/);
    expect(badge?.className).not.toMatch(/text-rose-200/);
  });

  it('omits the Tide badge when mktTideDiff is null', () => {
    renderRow(makeAlert({ mktTideDiff: null }));
    expect(screen.queryByText(/^Tide /)).not.toBeInTheDocument();
  });
});

// ============================================================
// PHASE 4: DIRECTION-GATE PILL + TRAIL-30/10 ROW
// ============================================================

describe('SilentBoomRow: direction-gate pill', () => {
  it('renders the Gated pill when directionGated is true', () => {
    // scoreTier: 'tier3' is explicit so this remains the hard-gate case
    // after the Soft-variant change (default scoreTier is tier2).
    renderRow(makeAlert({ directionGated: true, scoreTier: 'tier3' }));
    const pill = screen.getByTestId('silent-boom-gated-pill');
    expect(pill).toBeInTheDocument();
    expect(pill).toHaveTextContent('Gated');
  });

  it('does not render the Gated pill when directionGated is false', () => {
    renderRow(makeAlert({ directionGated: false }));
    expect(
      screen.queryByTestId('silent-boom-gated-pill'),
    ).not.toBeInTheDocument();
  });

  it('renders a "Soft" Gated pill when directionGated is true AND scoreTier is non-tier3', () => {
    renderRow(makeAlert({ directionGated: true, scoreTier: 'tier2' }));
    const pill = screen.getByTestId('silent-boom-gated-pill');
    expect(pill).toBeInTheDocument();
    expect(pill).toHaveTextContent(/Gated.*Soft/);
    expect(pill.getAttribute('title')).toMatch(/TAKE-IT|conviction|preserved/i);
  });

  it('renders the standard "Gated" pill (no Soft suffix) when directionGated is true AND scoreTier is tier3', () => {
    renderRow(makeAlert({ directionGated: true, scoreTier: 'tier3' }));
    const pill = screen.getByTestId('silent-boom-gated-pill');
    expect(pill).toBeInTheDocument();
    expect(pill).toHaveTextContent('Gated');
    expect(pill).not.toHaveTextContent(/Soft/);
  });

  it('renders the standard (hard) "Gated" pill when scoreTier is null even if directionGated is true', () => {
    renderRow(
      makeAlert({
        directionGated: true,
        scoreTier: null,
      } as Partial<SilentBoomAlert> as SilentBoomAlert),
    );
    const pill = screen.getByTestId('silent-boom-gated-pill');
    expect(pill).toBeInTheDocument();
    expect(pill).not.toHaveTextContent(/Soft/);
  });
});

describe('SilentBoomRow: spread-confirmed badge', () => {
  it('renders the Spread-Confirmed badge when multiLegShare is in the 10-50% sweet spot', () => {
    renderRow(makeAlert({ multiLegShare: 0.3 }));
    const badge = screen.getByTestId('silent-boom-spread-confirmed-badge');
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveTextContent('Spread-Confirmed');
    expect(badge).toHaveAttribute('title', expect.stringContaining('30%'));
  });

  it('renders the badge at the 10% lower boundary (inclusive)', () => {
    renderRow(makeAlert({ multiLegShare: 0.1 }));
    expect(
      screen.getByTestId('silent-boom-spread-confirmed-badge'),
    ).toBeInTheDocument();
  });

  it('renders the badge at the 50% upper boundary (inclusive)', () => {
    renderRow(makeAlert({ multiLegShare: 0.5 }));
    expect(
      screen.getByTestId('silent-boom-spread-confirmed-badge'),
    ).toBeInTheDocument();
  });

  it('omits the badge below the 10% threshold (single-leg dominated)', () => {
    renderRow(makeAlert({ multiLegShare: 0.05 }));
    expect(
      screen.queryByTestId('silent-boom-spread-confirmed-badge'),
    ).not.toBeInTheDocument();
  });

  it('omits the badge above the 50% threshold (dealer-hedge bucket)', () => {
    renderRow(makeAlert({ multiLegShare: 0.75 }));
    expect(
      screen.queryByTestId('silent-boom-spread-confirmed-badge'),
    ).not.toBeInTheDocument();
  });

  it('omits the badge when multiLegShare is null (pre-#146 rows)', () => {
    renderRow(makeAlert({ multiLegShare: null }));
    expect(
      screen.queryByTestId('silent-boom-spread-confirmed-badge'),
    ).not.toBeInTheDocument();
  });
});

describe('SilentBoomRow: trail-30/10 row', () => {
  it('renders trail30 with the realized value when populated', () => {
    renderRow(
      makeAlert({
        outcomes: {
          peakCeilingPct: 80,
          minutesToPeak: 22,
          realized30mPct: 30,
          realized60mPct: 50,
          realized120mPct: 60,
          realizedEodPct: -5,
          realizedTrail3010Pct: 35.7,
          enrichedAt: '2026-05-08T20:00:00Z',
        },
      }),
    );
    const trail = screen.getByTestId('silent-boom-trail3010');
    expect(trail).toHaveTextContent('trail30 +35.7%');
  });

  it('renders trail30 with em-dash when null (legacy / pending enrich)', () => {
    renderRow(
      makeAlert({
        outcomes: {
          peakCeilingPct: 80,
          minutesToPeak: 22,
          realized30mPct: null,
          realized60mPct: null,
          realized120mPct: null,
          realizedEodPct: null,
          realizedTrail3010Pct: null,
          enrichedAt: null,
        },
      }),
    );
    const trail = screen.getByTestId('silent-boom-trail3010');
    expect(trail).toHaveTextContent('trail30 —');
  });
});

// ============================================================
// EXIT POLICY CHIP — primary % swaps with the active policy
// ============================================================

describe('SilentBoomRow: exitPolicy', () => {
  const fixture = makeAlert({
    outcomes: {
      peakCeilingPct: 80,
      minutesToPeak: 22,
      realized30mPct: 30,
      realized60mPct: 50,
      realized120mPct: 60,
      realizedEodPct: -5,
      realizedTrail3010Pct: null,
      enrichedAt: '2026-05-08T20:00:00Z',
    },
  });

  it.each<[SilentBoomExitPolicy, string, string]>([
    ['realized30mPct', '+30.0%', '30m'],
    ['realized60mPct', '+50.0%', '60m'],
    ['realized120mPct', '+60.0%', '120m'],
    ['realizedEodPct', '-5.0%', 'eod'],
  ])(
    'renders the realized %s value as the primary number (%s) with the %s label',
    (policy, expectedPct, expectedLabel) => {
      renderRow(fixture, false, policy);
      expect(screen.getByText(expectedPct)).toBeInTheDocument();
      expect(screen.getByText(expectedLabel)).toBeInTheDocument();
      // Peak is shown as a small reference chip when not primary.
      expect(screen.getByText(/peak \+80\.0%/)).toBeInTheDocument();
    },
  );

  it('renders peak as the primary number with t+Nm hint when peakCeilingPct is selected', () => {
    renderRow(fixture, false, 'peakCeilingPct');
    expect(screen.getByText('+80.0%')).toBeInTheDocument();
    expect(screen.getByText('peak')).toBeInTheDocument();
    expect(screen.getByText('t+22m')).toBeInTheDocument();
    // No "peak +X%" reference chip when peak IS the primary.
    expect(screen.queryByText(/peak \+80\.0%/)).not.toBeInTheDocument();
  });

  it('renders em-dash for null primary value but still shows the peak reference chip', () => {
    renderRow(
      makeAlert({
        outcomes: {
          peakCeilingPct: 65,
          minutesToPeak: 18,
          realized30mPct: null,
          realized60mPct: 22.5,
          realized120mPct: null,
          realizedEodPct: -10,
          realizedTrail3010Pct: null,
          enrichedAt: '2026-05-08T20:00:00Z',
        },
      }),
      false,
      'realized30mPct',
    );
    // Primary slot shows em-dash for the null 30m value.
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.getByText('30m')).toBeInTheDocument();
    // Peak reference chip is still rendered since peak is non-null.
    expect(screen.getByText(/peak \+65\.0%/)).toBeInTheDocument();
  });

  it('omits t+Nm when peak is the primary policy but peak/mtp are both null', () => {
    renderRow(
      makeAlert({
        outcomes: {
          peakCeilingPct: null,
          minutesToPeak: null,
          realized30mPct: null,
          realized60mPct: null,
          realized120mPct: null,
          realizedEodPct: null,
          realizedTrail3010Pct: null,
          enrichedAt: null,
        },
      }),
      false,
      'peakCeilingPct',
    );
    expect(screen.getByText('peak')).toBeInTheDocument();
    // No t+Nm chip when there's no peak to point at.
    expect(screen.queryByText(/^t\+\d+m$/)).not.toBeInTheDocument();
  });
});

// ============================================================
// AVG HOLD MINUTES — cohort hint chip
// ============================================================

describe('SilentBoomRow: avgHoldMinutes chip', () => {
  it('renders the cohort avg-hold-minutes chip with the alert value', () => {
    renderRow(makeAlert({ avgHoldMinutes: 89 }));
    expect(screen.getByText('~89min')).toBeInTheDocument();
  });

  it('uses the alert value verbatim — does not look up the cohort table itself', () => {
    // The row trusts the API response. SPXW tier3 happens to be 296 in
    // the helper, but if the API returned 250 for some reason, that's
    // what we display.
    renderRow(makeAlert({ avgHoldMinutes: 250 }));
    expect(screen.getByText('~250min')).toBeInTheDocument();
  });
});

// ============================================================
// KEY INTERACTION — expand / collapse
// ============================================================

describe('SilentBoomRow: expand / collapse', () => {
  it('starts collapsed and renders neither chart panel', () => {
    renderRow(makeAlert());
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

    renderRow(makeAlert());

    const toggle = screen.getByRole('button', { name: /▸ expand/ });
    fireEvent.click(toggle);

    // Each chart is handed the one bar its hook returned.
    expect(screen.getByTestId('contract-tape-chart')).toHaveAttribute(
      'data-series-length',
      '1',
    );
    expect(screen.getByTestId('ticker-netflow-chart')).toHaveAttribute(
      'data-series-length',
      '1',
    );
    expect(screen.getByRole('button', { name: /▾ collapse/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('shows the loading text when the tape hook is loading and series is empty', () => {
    mockUseContractTape.mockReturnValue({
      data: { series: [] },
      loading: true,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    renderRow(makeAlert());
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
    renderRow(makeAlert());
    fireEvent.click(screen.getByRole('button', { name: /▸ expand/ }));
    expect(screen.getByText(/tape error: HTTP 500/)).toBeInTheDocument();
  });
});

// ============================================================
// CONTRACT TAPE STRIP — the Bid / Mid / Ask / Avg fill / total line above the
// expanded tape chart. computeTapeStats has its own table test; these pin
// what the row prints from it, so a row that stopped passing its series on
// (or dropped a figure) fails here.
// ============================================================

describe('SilentBoomRow: contract tape strip', () => {
  /** One tape bar; override only what a test cares about. */
  const bar = (over: Record<string, unknown> = {}) => ({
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
  });
  const mockSeries = (series: ReturnType<typeof bar>[]) => {
    mockUseContractTape.mockReturnValue({
      data: { series },
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
  };
  const expand = () =>
    fireEvent.click(screen.getByRole('button', { name: /▸ expand/ }));

  it('shows each side, the volume-weighted average fill and the total', () => {
    // bid 1.3K, mid 300, ask 2.3K and 100 with no side make a total of 4.0K.
    // Average fill: (1600 × 1.0 + 2400 × 2.0) / 4000 = $1.60.
    mockSeries([
      bar({
        bidVol: 1200,
        askVol: 300,
        midVol: 100,
        totalVol: 1600,
        avgPrice: 1.0,
      }),
      bar({
        bidVol: 100,
        askVol: 2000,
        midVol: 200,
        noSideVol: 100,
        totalVol: 2400,
        avgPrice: 2.0,
      }),
    ]);
    renderRow(makeAlert());
    expand();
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
    expect(screen.getByText('Avg fill')).toHaveTextContent(
      /^Avg fill \$1\.60$/,
    );
    expect(screen.getByText('total 4.0K')).toBeInTheDocument();
  });

  it('leaves out the average fill when no bar has a usable price', () => {
    // One bar has no price; the priced bar has no volume. Neither counts.
    mockSeries([
      bar({ bidVol: 10, askVol: 5, totalVol: 15, avgPrice: null }),
      bar({ totalVol: 0, avgPrice: 1.2 }),
    ]);
    renderRow(makeAlert());
    expand();
    expect(screen.getByText('Bid').parentElement).toHaveTextContent(/^Bid 10$/);
    expect(screen.getByText('Ask').parentElement).toHaveTextContent(/^Ask 5$/);
    expect(screen.getByText('total 15')).toBeInTheDocument();
    expect(screen.queryByText('Avg fill')).not.toBeInTheDocument();
  });

  it.each([
    ['an empty series', []],
    ['bars with no volume', [bar()]],
  ])('shows no strip for %s', (_name, series) => {
    mockSeries(series);
    renderRow(makeAlert());
    expand();
    expect(screen.queryByText('Bid')).not.toBeInTheDocument();
    expect(screen.getByTestId('contract-tape-chart')).toBeInTheDocument();
  });
});

describe('SilentBoomRow: flow-match badge', () => {
  it('renders "Flow Match" (emerald) for a call when live NCP > NPP', () => {
    renderRow(makeAlert({ optionType: 'C' }), true, 'realized60mPct', {
      cumNcp: 31_500_000,
      cumNpp: -13_400_000,
      asOfTs: '2026-05-15T19:59:00.000Z',
    });
    const badge = screen.getByTestId('silent-boom-flow-match-badge');
    expect(badge).toHaveTextContent('Flow Match');
    expect(badge.className).toContain('emerald');
  });

  it('renders "Flow Mismatch" (red) for a call when live NCP < NPP', () => {
    renderRow(makeAlert({ optionType: 'C' }), true, 'realized60mPct', {
      cumNcp: 5_000_000,
      cumNpp: 12_000_000,
      asOfTs: '2026-05-15T19:59:00.000Z',
    });
    const badge = screen.getByTestId('silent-boom-flow-match-badge');
    expect(badge).toHaveTextContent('Flow Mismatch');
    expect(badge.className).toContain('red');
  });

  it('omits the badge when liveFlowSnapshot is null (cold start)', () => {
    renderRow(makeAlert({ optionType: 'C' }), true, 'realized60mPct', null);
    expect(
      screen.queryByTestId('silent-boom-flow-match-badge'),
    ).not.toBeInTheDocument();
  });

  it('flips polarity for puts — NCP < NPP renders Flow Match', () => {
    renderRow(makeAlert({ optionType: 'P' }), true, 'realized60mPct', {
      cumNcp: 5_000_000,
      cumNpp: 12_000_000,
      asOfTs: '2026-05-15T19:59:00.000Z',
    });
    expect(
      screen.getByTestId('silent-boom-flow-match-badge'),
    ).toHaveTextContent('Flow Match');
  });
});

describe('SilentBoomRow: flow-inverted badge', () => {
  it('renders Flow Inverted (amber) when call alert was matched at fire and current is mismatch', () => {
    renderRow(
      makeAlert({
        optionType: 'C',
        tickerCumNcpAtFire: 10_000_000,
        tickerCumNppAtFire: 1_000_000,
      }),
      true,
      'realized60mPct',
      {
        cumNcp: 2_000_000,
        cumNpp: 15_000_000,
        asOfTs: '2026-05-15T19:59:00.000Z',
      },
    );
    const badge = screen.getByTestId('silent-boom-flow-inverted-badge');
    expect(badge).toHaveTextContent('Flow Inverted');
    expect(badge.className).toContain('amber');
  });

  it('omits Flow Inverted when fire-time was mismatched (no tailwind to lose)', () => {
    renderRow(
      makeAlert({
        optionType: 'C',
        tickerCumNcpAtFire: 1_000_000,
        tickerCumNppAtFire: 10_000_000,
      }),
      true,
      'realized60mPct',
      {
        cumNcp: 2_000_000,
        cumNpp: 15_000_000,
        asOfTs: '2026-05-15T19:59:00.000Z',
      },
    );
    expect(
      screen.queryByTestId('silent-boom-flow-inverted-badge'),
    ).not.toBeInTheDocument();
  });

  it('omits Flow Inverted when current still matches (stable)', () => {
    renderRow(
      makeAlert({
        optionType: 'C',
        tickerCumNcpAtFire: 10_000_000,
        tickerCumNppAtFire: 1_000_000,
      }),
      true,
      'realized60mPct',
      {
        cumNcp: 20_000_000,
        cumNpp: 5_000_000,
        asOfTs: '2026-05-15T19:59:00.000Z',
      },
    );
    expect(
      screen.queryByTestId('silent-boom-flow-inverted-badge'),
    ).not.toBeInTheDocument();
  });

  it('omits Flow Inverted when fire-time snapshot is null (pre-LATERAL row)', () => {
    renderRow(makeAlert({ optionType: 'C' }), true, 'realized60mPct', {
      cumNcp: 2_000_000,
      cumNpp: 15_000_000,
      asOfTs: '2026-05-15T19:59:00.000Z',
    });
    expect(
      screen.queryByTestId('silent-boom-flow-inverted-badge'),
    ).not.toBeInTheDocument();
  });
});

describe('SilentBoomRow: Flow chip', () => {
  it('renders Flow ⬆ when ticker NCP > NPP at fire', () => {
    renderRow(
      makeAlert({
        tickerCumNcpAtFire: 5_000_000,
        tickerCumNppAtFire: 2_000_000,
      }),
    );
    expect(screen.getByTestId('silent-boom-row-flow-chip')).toHaveTextContent(
      'Flow ⬆',
    );
  });

  it('renders Flow ⬇ when ticker NCP < NPP at fire', () => {
    renderRow(
      makeAlert({
        tickerCumNcpAtFire: 1_000_000,
        tickerCumNppAtFire: 4_000_000,
      }),
    );
    expect(screen.getByTestId('silent-boom-row-flow-chip')).toHaveTextContent(
      'Flow ⬇',
    );
  });

  it('renders Flow → when ticker NCP === NPP at fire (flat)', () => {
    renderRow(
      makeAlert({
        tickerCumNcpAtFire: 3_000_000,
        tickerCumNppAtFire: 3_000_000,
      }),
    );
    expect(screen.getByTestId('silent-boom-row-flow-chip')).toHaveTextContent(
      'Flow →',
    );
  });

  it('does not render Flow chip when either field is null', () => {
    renderRow(
      makeAlert({
        tickerCumNcpAtFire: null,
        tickerCumNppAtFire: 2_000_000,
      }),
    );
    expect(screen.queryByTestId('silent-boom-row-flow-chip')).toBeNull();
  });
});

describe('SilentBoomRow: EXIT badge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders EXIT (red) when cohort hold has expired', () => {
    const bucket = '2026-05-15T13:30:00.000Z';
    vi.setSystemTime(new Date(Date.parse(bucket) + 1000 * 60_000));
    renderRow(makeAlert({ bucketCt: bucket }));
    const exit = screen.getByTestId('silent-boom-exit-now-badge');
    expect(exit).toHaveTextContent('EXIT');
    expect(exit).toHaveAttribute(
      'title',
      expect.stringContaining('Cohort P75 hold elapsed'),
    );
  });

  it('renders EXIT when flow has inverted', () => {
    const bucket = '2026-05-15T13:30:00.000Z';
    vi.setSystemTime(new Date(Date.parse(bucket) + 30 * 60_000));
    renderRow(
      makeAlert({
        optionType: 'C',
        bucketCt: bucket,
        tickerCumNcpAtFire: 10_000_000,
        tickerCumNppAtFire: 1_000_000,
      }),
      true,
      'realized60mPct',
      {
        cumNcp: 1_000_000,
        cumNpp: 20_000_000,
        asOfTs: '2026-05-15T14:00:00.000Z',
      },
    );
    expect(screen.getByTestId('silent-boom-exit-now-badge')).toHaveAttribute(
      'title',
      expect.stringContaining('Ticker net flow inverted'),
    );
  });

  it('renders EXIT with combined tooltip when both rules fire', () => {
    const bucket = '2026-05-15T13:30:00.000Z';
    vi.setSystemTime(new Date(Date.parse(bucket) + 1000 * 60_000));
    renderRow(
      makeAlert({
        optionType: 'C',
        bucketCt: bucket,
        tickerCumNcpAtFire: 10_000_000,
        tickerCumNppAtFire: 1_000_000,
      }),
      true,
      'realized60mPct',
      {
        cumNcp: 1_000_000,
        cumNpp: 20_000_000,
        asOfTs: '2026-05-15T14:00:00.000Z',
      },
    );
    expect(screen.getByTestId('silent-boom-exit-now-badge')).toHaveAttribute(
      'title',
      expect.stringContaining('Hold expired + flow inverted'),
    );
  });

  it('omits EXIT when nothing has fired', () => {
    const bucket = '2026-05-15T13:30:00.000Z';
    vi.setSystemTime(new Date(Date.parse(bucket) + 30 * 60_000));
    renderRow(makeAlert({ bucketCt: bucket }));
    expect(
      screen.queryByTestId('silent-boom-exit-now-badge'),
    ).not.toBeInTheDocument();
  });
});

// ============================================================
// FIX 1 — liveFlowSnapshot drives a re-render (memo must not bail)
//
// The row is wrapped in React.memo with a custom comparator. Before
// the fix the comparator omitted liveFlowSnapshot, so a fresh snapshot
// from the ~60s batch poller was dropped and the Flow Inverted / EXIT
// badge never lit until some other alert field changed. These tests
// re-render the SAME row with only the snapshot changed and assert the
// badges update — i.e. the comparator returned false on the flow change.
// ============================================================

describe('SilentBoomRow: live flow snapshot re-render (memo comparator)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const renderRowEl = (
    alert: SilentBoomAlert,
    snapshot: TickerNetFlowSnapshot | null,
  ) => (
    <SilentBoomRow
      alert={alert}
      marketOpen
      exitPolicy="realized60mPct"
      liveFlowSnapshot={snapshot}
    />
  );

  it('lights the Flow Inverted badge when only liveFlowSnapshot changes from match → mismatch', () => {
    // Call alert that had a NCP tailwind at fire time.
    const alert = makeAlert({
      optionType: 'C',
      tickerCumNcpAtFire: 10_000_000,
      tickerCumNppAtFire: 1_000_000,
    });
    // First poll: flow still agrees (NCP > NPP) → no inversion.
    const { rerender } = render(
      renderRowEl(alert, {
        cumNcp: 20_000_000,
        cumNpp: 5_000_000,
        asOfTs: '2026-05-15T14:00:00.000Z',
      }),
    );
    expect(
      screen.queryByTestId('silent-boom-flow-inverted-badge'),
    ).not.toBeInTheDocument();

    // Next poll: SAME alert identity, only the snapshot inverts
    // (NPP now dominates). The memo must re-render and surface the badge.
    rerender(
      renderRowEl(alert, {
        cumNcp: 2_000_000,
        cumNpp: 15_000_000,
        asOfTs: '2026-05-15T14:01:00.000Z',
      }),
    );
    expect(
      screen.getByTestId('silent-boom-flow-inverted-badge'),
    ).toHaveTextContent('Flow Inverted');
  });

  it('lights the EXIT badge when a later poll inverts the flow (hold not yet expired)', () => {
    const bucket = '2026-05-15T13:30:00.000Z';
    // 30m past the bucket — cohort hold (197m) has NOT expired, so the
    // only path to EXIT is flow inversion. Proves the snapshot drove it.
    vi.setSystemTime(new Date(Date.parse(bucket) + 30 * 60_000));
    const alert = makeAlert({
      optionType: 'C',
      bucketCt: bucket,
      tickerCumNcpAtFire: 10_000_000,
      tickerCumNppAtFire: 1_000_000,
    });
    const { rerender } = render(
      renderRowEl(alert, {
        cumNcp: 20_000_000,
        cumNpp: 5_000_000,
        asOfTs: '2026-05-15T14:00:00.000Z',
      }),
    );
    expect(
      screen.queryByTestId('silent-boom-exit-now-badge'),
    ).not.toBeInTheDocument();

    rerender(
      renderRowEl(alert, {
        cumNcp: 1_000_000,
        cumNpp: 20_000_000,
        asOfTs: '2026-05-15T14:01:00.000Z',
      }),
    );
    expect(screen.getByTestId('silent-boom-exit-now-badge')).toHaveAttribute(
      'title',
      expect.stringContaining('Ticker net flow inverted'),
    );
  });
});

// ============================================================
// FIX 3 — realized exactly 0.0% is neutral, not green
//
// pctClass/formatPct previously colored n >= 0 green and prefixed '+',
// so a genuinely flat 0.0% looked like a small win. After the fix a
// strict 0 renders neutral with no leading '+'.
// ============================================================

describe('SilentBoomRow: flat 0.0% realized is neutral, not green', () => {
  const zeroEodAlert = (extra: Partial<SilentBoomAlert['outcomes']> = {}) =>
    makeAlert({
      outcomes: {
        peakCeilingPct: 47,
        minutesToPeak: 12,
        realized30mPct: null,
        realized60mPct: 0,
        realized120mPct: null,
        realizedEodPct: 0,
        realizedTrail3010Pct: null,
        enrichedAt: '2026-05-08T20:00:00Z',
        ...extra,
      },
    });

  it('renders "0.0%" without a leading "+" for a flat eod outcome', () => {
    renderRow(zeroEodAlert());
    const eod = screen.getByText(/eod 0\.0%/);
    expect(eod).toBeInTheDocument();
    expect(eod).not.toHaveTextContent('+0.0%');
  });

  it('paints the flat eod 0.0% neutral (not green)', () => {
    renderRow(zeroEodAlert());
    const eod = screen.getByText(/eod 0\.0%/);
    expect(eod.className).toMatch(/text-neutral-300/);
    expect(eod.className).not.toMatch(/text-green/);
  });

  it('paints a flat 0.0% primary value neutral (not green)', () => {
    // 60m primary is the default exitPolicy; set it to a flat 0.
    renderRow(zeroEodAlert());
    const primary = screen.getByText('0.0%');
    expect(primary.className).toMatch(/text-neutral-300/);
    expect(primary.className).not.toMatch(/text-green/);
  });

  it.each([0.04, -0.04])(
    'prints %s, which rounds to flat, as a bare neutral "0.0%"',
    (value) => {
      // The printed figure decides the sign and the color, so a figure that
      // rounds to 0.0 is neither a small win nor a small loss.
      renderRow(zeroEodAlert({ realized60mPct: value }));
      const primary = screen.getByText('0.0%');
      expect(primary.className).toMatch(/text-neutral-300/);
      expect(primary.className).not.toMatch(/text-(green|amber|red)/);
    },
  );

  it('still paints a genuine small win (>0) green', () => {
    renderRow(
      makeAlert({
        outcomes: {
          peakCeilingPct: 47,
          minutesToPeak: 12,
          realized30mPct: null,
          realized60mPct: 0.5,
          realized120mPct: null,
          realizedEodPct: null,
          realizedTrail3010Pct: null,
          enrichedAt: '2026-05-08T20:00:00Z',
        },
      }),
    );
    const primary = screen.getByText('+0.5%');
    expect(primary.className).toMatch(/text-green/);
  });
});

describe('SilentBoomRow: round-tripped dim treatment', () => {
  it('dims the container and renders the round-tripped pill when deduct < 0', () => {
    const { container } = renderRow(makeAlert({ roundTripScoreDeduct: -2 }));

    const row = container.querySelector('[data-round-tripped="true"]');
    expect(row).not.toBeNull();
    expect(row!.className).toMatch(/opacity-60/);

    const pill = screen.getByTestId('silent-boom-row-round-tripped-pill');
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
      expect.stringContaining('The tier is the one shown at the alert.'),
    );
    expect(pill).toHaveAttribute(
      'title',
      expect.stringContaining('on Lottery Finder fires'),
    );
    expect(pill.getAttribute('title')).not.toContain('lower-EV');

    // The pill is a bare div, so the tooltip reaches a screen reader as
    // hidden text after the visible "round-tripped -2", not as an
    // aria-label (prohibited on a generic element, mostly ignored).
    expect(pill).not.toHaveAttribute('aria-label');
    expect(srHintText(pill)).toBe(pill.getAttribute('title'));
    expect(srHintText(pill)).toContain(
      'The tier is the one shown at the alert.',
    );
    expect(pill.textContent).toMatch(/^round-tripped -2 — Sellers outweighed/);
  });

  it('leaves the container at full opacity and omits the pill when deduct is 0', () => {
    const { container } = renderRow(makeAlert({ roundTripScoreDeduct: 0 }));

    expect(container.querySelector('[data-round-tripped="true"]')).toBeNull();
    expect(
      screen.queryByTestId('silent-boom-row-round-tripped-pill'),
    ).not.toBeInTheDocument();
  });

  it('treats missing roundTripScoreDeduct as 0 (legacy alerts render normally)', () => {
    const alert = makeAlert();
    delete (alert as { roundTripScoreDeduct?: number }).roundTripScoreDeduct;

    const { container } = renderRow(alert);

    expect(container.querySelector('[data-round-tripped="true"]')).toBeNull();
    expect(
      screen.queryByTestId('silent-boom-row-round-tripped-pill'),
    ).not.toBeInTheDocument();
  });
});

// Spec 2026-10-28-classifier-replacement-design.md ("Badge"): whether the
// trigger print was one leg of a multi-leg order. Not part of the score; the
// kind feeds the ✦ conviction count (one fire per multi-leg order).
describe('SilentBoomRow: trigger-print leg badge', () => {
  const LEGS = [
    {
      optionType: 'P' as const,
      strike: 140,
      expiry: '2026-05-08',
      size: 40,
      price: 2.1,
      tradeCode: null,
    },
    {
      optionType: 'P' as const,
      strike: 135,
      expiry: '2026-05-08',
      size: 40,
      price: 1.15,
      tradeCode: 'mlet',
    },
  ];

  it('shows the spread leg with its shape and strikes', () => {
    renderRow(
      makeAlert({
        anchorLegKind: 'multi_leg',
        spreadShape: 'vertical',
        spreadLegs: LEGS,
      }),
    );
    expect(
      screen.getByText('trigger print: spread leg · put vertical 135/140'),
    ).toBeInTheDocument();
  });

  it('shows a stock-tied leg', () => {
    renderRow(makeAlert({ anchorLegKind: 'stock_tied' }));
    expect(
      screen.getByText('trigger print: stock-tied leg'),
    ).toBeInTheDocument();
  });

  // The tooltip says how the kind feeds the ✦ conviction count: the legs of
  // one multi-leg order are one fire, and a stock-tied print is a fire of its
  // own. It must not claim the badge is information only.
  it.each([
    [
      'a spread leg',
      { anchorLegKind: 'multi_leg' as const },
      'The exchange flagged the print that triggered this alert as one leg of a multi-leg order. Not part of the score. The ✦ conviction count treats the legs of one order as one fire.',
    ],
    [
      'a stock-tied leg',
      { anchorLegKind: 'stock_tied' as const },
      'The exchange flagged the print that triggered this alert as the option leg of a stock-and-option order. Not part of the score. The ✦ conviction count counts it as a fire of its own.',
    ],
  ])('words the tooltip of %s', (_label, fields, tooltip) => {
    renderRow(makeAlert(fields));
    expect(screen.getByTestId('silent-boom-trigger-leg-badge')).toHaveAttribute(
      'title',
      tooltip,
    );
  });

  it.each([
    ['single', { anchorLegKind: 'single' as const }],
    ['NULL kind', { anchorLegKind: null }],
    ['absent fields', {}],
  ])('shows nothing for %s', (_label, fields) => {
    renderRow(makeAlert(fields));
    expect(screen.queryByText(/trigger print:/)).not.toBeInTheDocument();
  });

  it.each([
    ['no shape or legs', {}],
    ['legs but no shape', { spreadLegs: LEGS }],
    ['a shape but no legs', { spreadShape: 'vertical' as const }],
  ])(
    'shows the bare spread leg flag for a multi_leg anchor with %s',
    (_label, extra) => {
      renderRow(makeAlert({ anchorLegKind: 'multi_leg', ...extra }));
      expect(screen.getByText('trigger print: spread leg')).toBeInTheDocument();
    },
  );

  // The row is memoized; each poll hands it a fresh spreadLegs array. A
  // re-render shows up as another useContractTape call (it runs every render).
  describe('memo comparison', () => {
    const spreadAlert = (legs: typeof LEGS) =>
      makeAlert({
        anchorLegKind: 'multi_leg',
        spreadShape: 'vertical',
        spreadLegs: legs,
      });
    const props = (alert: SilentBoomAlert) => ({
      alert,
      marketOpen: false,
      exitPolicy: 'realized60mPct' as const,
      liveFlowSnapshot: null,
    });

    it('skips a re-render when spreadLegs is a new array with equal content', () => {
      const { rerender } = render(
        <SilentBoomRow {...props(spreadAlert(LEGS))} />,
      );
      const renders = mockUseContractTape.mock.calls.length;
      rerender(
        <SilentBoomRow
          {...props(spreadAlert(LEGS.map((leg) => ({ ...leg }))))}
        />,
      );
      expect(mockUseContractTape.mock.calls).toHaveLength(renders);
    });

    it('re-renders when the badge label changes', () => {
      const { rerender } = render(
        <SilentBoomRow {...props(spreadAlert(LEGS))} />,
      );
      const renders = mockUseContractTape.mock.calls.length;
      rerender(
        <SilentBoomRow
          {...props(spreadAlert([{ ...LEGS[0]!, strike: 141 }, LEGS[1]!]))}
        />,
      );
      expect(mockUseContractTape.mock.calls.length).toBeGreaterThan(renders);
      expect(
        screen.getByText('trigger print: spread leg · put vertical 135/141'),
      ).toBeInTheDocument();
    });
  });

  it('renders alongside the unchanged Spread-Confirmed badge', () => {
    renderRow(
      makeAlert({
        multiLegShare: 0.3,
        anchorLegKind: 'multi_leg',
        spreadShape: 'vertical',
        spreadLegs: LEGS,
      }),
    );
    const confirmed = screen.getByTestId('silent-boom-spread-confirmed-badge');
    expect(confirmed).toHaveTextContent('Spread-Confirmed');
    expect(confirmed).toHaveAttribute('title', expect.stringContaining('30%'));
    expect(
      screen.getByText('trigger print: spread leg · put vertical 135/140'),
    ).toBeInTheDocument();
  });

  it('keeps Spread-Confirmed when the trigger print was a single leg', () => {
    renderRow(makeAlert({ multiLegShare: 0.3, anchorLegKind: 'single' }));
    expect(
      screen.getByTestId('silent-boom-spread-confirmed-badge'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/trigger print:/)).not.toBeInTheDocument();
  });
});

// ============================================================
// MEMO COMPARATOR — fields that fill in after the row first renders (B10)
//
// The SHAP flags (takeit-fill-shap), the round-trip deduct (evaluate-round-
// trip) and the at-fire ticker flow (fire-flow-repair) are written by later
// jobs and arrive on a later 30 s poll; the Take-It score is written by the
// detect INSERT (no scheduled job writes it after that; the manual backfill,
// scripts/backfill_takeit.py, is currently disabled: see open question 3 in
// docs/superpowers/specs/live-data-integrity-2026-11-06.md), and the row
// prints it. The comparator
// used to ignore all of them, so a quiet row kept its first render. Each test
// changes exactly one of them; a re-render shows up as another
// useContractTape call (the hook runs on every render).
// ============================================================

describe('SilentBoomRow: memo comparator, late-filled fields', () => {
  const rowOf = (alert: SilentBoomAlert) => (
    <SilentBoomRow
      alert={alert}
      marketOpen={false}
      exitPolicy="realized60mPct"
      liveFlowSnapshot={null}
    />
  );
  const FLAGS = {
    positive: [{ name: 'dte', shap_value: 0.12, feature_value: 0 }],
    negative: [{ name: 'vol_oi', shap_value: -0.05, feature_value: 3 }],
  };

  /** Render `before`, record the render count, then rerender with `after`. */
  const mountThenUpdate = (before: SilentBoomAlert, after: SilentBoomAlert) => {
    const { rerender } = render(rowOf(before));
    const rendersBefore = mockUseContractTape.mock.calls.length;
    rerender(rowOf(after));
    return {
      rendersBefore,
      rendersAfter: mockUseContractTape.mock.calls.length,
    };
  };

  it('re-renders when the Take-It score goes from null to a value', () => {
    const { rendersBefore, rendersAfter } = mountThenUpdate(
      makeAlert({ takeitProb: null }),
      makeAlert({ takeitProb: 0.72 }),
    );
    expect(rendersAfter).toBeGreaterThan(rendersBefore);
    expect(screen.getByTestId('takeit-score-chip')).toHaveTextContent('0.72');
  });

  it('re-renders when the Take-It score changes value', () => {
    const { rendersBefore, rendersAfter } = mountThenUpdate(
      makeAlert({ takeitProb: 0.55 }),
      makeAlert({ takeitProb: 0.72 }),
    );
    expect(rendersAfter).toBeGreaterThan(rendersBefore);
    expect(screen.getByTestId('takeit-score-chip')).toHaveTextContent('0.72');
  });

  it('re-renders when the SHAP flags land (the "flags…" placeholder gives way)', () => {
    const before = makeAlert({ takeitProb: 0.72, takeitTopFeatures: null });
    const { rerender } = render(rowOf(before));
    expect(screen.getByText('flags…')).toBeInTheDocument();
    const rendersBefore = mockUseContractTape.mock.calls.length;
    rerender(rowOf(makeAlert({ takeitProb: 0.72, takeitTopFeatures: FLAGS })));
    expect(mockUseContractTape.mock.calls.length).toBeGreaterThan(
      rendersBefore,
    );
    expect(screen.queryByText('flags…')).not.toBeInTheDocument();
    expect(screen.getByText('DTE')).toBeInTheDocument();
  });

  it('re-renders when the SHAP flag content changes', () => {
    const { rendersBefore, rendersAfter } = mountThenUpdate(
      makeAlert({ takeitProb: 0.72, takeitTopFeatures: FLAGS }),
      makeAlert({
        takeitProb: 0.72,
        takeitTopFeatures: {
          positive: [{ name: 'vol_oi', shap_value: 0.2, feature_value: 3 }],
          negative: [],
        },
      }),
    );
    expect(rendersAfter).toBeGreaterThan(rendersBefore);
    expect(screen.getByText('Vol/OI')).toBeInTheDocument();
    expect(screen.queryByText('DTE')).not.toBeInTheDocument();
  });

  it('skips a re-render when the SHAP flags are a fresh object with equal content', () => {
    // Every poll rebuilds the alert from the API JSON, so the features object
    // is new each time. A reference compare would re-render every row that has
    // flags on every poll.
    const { rendersBefore, rendersAfter } = mountThenUpdate(
      makeAlert({ takeitProb: 0.72, takeitTopFeatures: FLAGS }),
      makeAlert({
        takeitProb: 0.72,
        takeitTopFeatures: JSON.parse(JSON.stringify(FLAGS)) as typeof FLAGS,
      }),
    );
    expect(rendersAfter).toBe(rendersBefore);
  });

  it('skips a re-render when the SHAP flags go from absent to null (neither has flags)', () => {
    const { rendersBefore, rendersAfter } = mountThenUpdate(
      makeAlert({ takeitProb: 0.72 }),
      makeAlert({ takeitProb: 0.72, takeitTopFeatures: null }),
    );
    expect(rendersAfter).toBe(rendersBefore);
  });

  it('re-renders when the round-trip deduct lands, and shows the pill', () => {
    const { rendersBefore, rendersAfter } = mountThenUpdate(
      makeAlert(),
      makeAlert({ roundTripScoreDeduct: -2 }),
    );
    expect(rendersAfter).toBeGreaterThan(rendersBefore);
    expect(
      screen.getByTestId('silent-boom-row-round-tripped-pill'),
    ).toHaveTextContent('round-tripped -2');
  });

  it('re-renders when the at-fire ticker call flow changes, and moves the Flow chip', () => {
    const { rendersBefore, rendersAfter } = mountThenUpdate(
      makeAlert({
        tickerCumNcpAtFire: 5_000_000,
        tickerCumNppAtFire: 2_000_000,
      }),
      makeAlert({
        tickerCumNcpAtFire: 1_000_000,
        tickerCumNppAtFire: 2_000_000,
      }),
    );
    expect(rendersAfter).toBeGreaterThan(rendersBefore);
    expect(screen.getByTestId('silent-boom-row-flow-chip')).toHaveTextContent(
      'Flow ⬇',
    );
  });

  it('re-renders when the at-fire ticker put flow changes, and moves the Flow chip', () => {
    const { rendersBefore, rendersAfter } = mountThenUpdate(
      makeAlert({
        tickerCumNcpAtFire: 5_000_000,
        tickerCumNppAtFire: 2_000_000,
      }),
      makeAlert({
        tickerCumNcpAtFire: 5_000_000,
        tickerCumNppAtFire: 9_000_000,
      }),
    );
    expect(rendersAfter).toBeGreaterThan(rendersBefore);
    expect(screen.getByTestId('silent-boom-row-flow-chip')).toHaveTextContent(
      'Flow ⬇',
    );
  });
});

// ============================================================
// MEMO COMPARATOR — every other compared field (SBR-11)
//
// One case per field the comparator reads: change only that field between two
// renders and the row must render again (another useContractTape call), and
// where the field shows on the row the new text must be there. The control
// pins the other direction: a fresh copy with equal content must not render.
// ============================================================

describe('SilentBoomRow: memo comparator, compared fields', () => {
  type RowProps = ComponentProps<typeof SilentBoomRow>;
  const propsOf = (
    alert: SilentBoomAlert,
    over: Partial<RowProps> = {},
  ): RowProps => ({
    alert,
    marketOpen: false,
    exitPolicy: 'realized60mPct',
    liveFlowSnapshot: null,
    ...over,
  });
  const outcomesWith = (over: Partial<SilentBoomAlert['outcomes']>) => ({
    ...makeAlert().outcomes,
    ...over,
  });
  const snapshot = (
    cumNcp: number,
    cumNpp: number,
    asOfTs = '2026-05-15T14:00:00.000Z',
  ): TickerNetFlowSnapshot => ({ cumNcp, cumNpp, asOfTs });

  /** Render `before`, then `after`; true when the second render ran the row. */
  const reRenders = (before: RowProps, after: RowProps): boolean => {
    const { rerender } = render(<SilentBoomRow {...before} />);
    const rendersBefore = mockUseContractTape.mock.calls.length;
    rerender(<SilentBoomRow {...after} />);
    return mockUseContractTape.mock.calls.length > rendersBefore;
  };

  interface FieldCase {
    field: string;
    before: Partial<SilentBoomAlert>;
    after: Partial<SilentBoomAlert>;
    policy?: SilentBoomExitPolicy;
    /** What the row shows once `after` is in; omitted for a field it hides. */
    shown?: () => void;
  }
  const fieldCases: FieldCase[] = [
    // The id is not printed; it is the row's identity, so a swap must repaint.
    { field: 'id', before: { id: 1 }, after: { id: 2 } },
    {
      field: 'score',
      before: { score: 12 },
      after: { score: 15 },
      shown: () =>
        expect(screen.getByText('🔥🔥')).toHaveAttribute(
          'title',
          expect.stringContaining('score 15'),
        ),
    },
    {
      field: 'scoreTier',
      before: { scoreTier: 'tier2' },
      after: { scoreTier: 'tier1' },
      shown: () => expect(screen.getByText('🔥🔥🔥')).toBeInTheDocument(),
    },
    {
      field: 'directionGated',
      before: { directionGated: false },
      after: { directionGated: true },
      shown: () =>
        expect(
          screen.getByTestId('silent-boom-gated-pill'),
        ).toBeInTheDocument(),
    },
    {
      field: 'multiLegShare',
      before: { multiLegShare: null },
      after: { multiLegShare: 0.3 },
      shown: () =>
        expect(
          screen.getByTestId('silent-boom-spread-confirmed-badge'),
        ).toBeInTheDocument(),
    },
    {
      field: 'mktTideDiff',
      before: { mktTideDiff: 1500 },
      after: { mktTideDiff: -1500 },
      shown: () => expect(screen.getByText('Tide ⬇')).toBeInTheDocument(),
    },
    {
      field: 'gex.capturedAt',
      before: {},
      after: {
        gex: { ...makeAlert().gex, capturedAt: '2026-05-08T14:31:00Z' },
      },
      shown: () =>
        expect(screen.getByTestId('silent-boom-gex-badge')).toBeInTheDocument(),
    },
    {
      field: 'avgHoldMinutes',
      before: { avgHoldMinutes: 197 },
      after: { avgHoldMinutes: 89 },
      shown: () => expect(screen.getByText('~89min')).toBeInTheDocument(),
    },
    {
      field: 'outcomes.enrichedAt',
      before: { outcomes: outcomesWith({ enrichedAt: null }) },
      after: { outcomes: outcomesWith({ enrichedAt: '2026-05-08T20:00:00Z' }) },
      shown: () => expect(screen.getByText('enriched')).toBeInTheDocument(),
    },
    {
      field: 'outcomes.peakCeilingPct',
      before: { outcomes: outcomesWith({ peakCeilingPct: 47 }) },
      after: { outcomes: outcomesWith({ peakCeilingPct: 65 }) },
      shown: () =>
        expect(screen.getByText(/peak \+65\.0%/)).toBeInTheDocument(),
    },
    {
      field: 'outcomes.minutesToPeak',
      before: { outcomes: outcomesWith({ minutesToPeak: 12 }) },
      after: { outcomes: outcomesWith({ minutesToPeak: 30 }) },
      policy: 'peakCeilingPct',
      shown: () => expect(screen.getByText('t+30m')).toBeInTheDocument(),
    },
    {
      field: 'outcomes.realized30mPct',
      before: { outcomes: outcomesWith({ realized30mPct: null }) },
      after: { outcomes: outcomesWith({ realized30mPct: 30 }) },
      policy: 'realized30mPct',
      shown: () => expect(screen.getByText('+30.0%')).toBeInTheDocument(),
    },
    {
      field: 'outcomes.realized60mPct',
      before: { outcomes: outcomesWith({ realized60mPct: 22.5 }) },
      after: { outcomes: outcomesWith({ realized60mPct: 40 }) },
      shown: () => expect(screen.getByText('+40.0%')).toBeInTheDocument(),
    },
    {
      field: 'outcomes.realized120mPct',
      before: { outcomes: outcomesWith({ realized120mPct: null }) },
      after: { outcomes: outcomesWith({ realized120mPct: 60 }) },
      policy: 'realized120mPct',
      shown: () => expect(screen.getByText('+60.0%')).toBeInTheDocument(),
    },
    {
      field: 'outcomes.realizedEodPct',
      before: { outcomes: outcomesWith({ realizedEodPct: -10 }) },
      after: { outcomes: outcomesWith({ realizedEodPct: -20 }) },
      shown: () => expect(screen.getByText(/eod -20\.0%/)).toBeInTheDocument(),
    },
    {
      field: 'outcomes.realizedTrail3010Pct',
      before: { outcomes: outcomesWith({ realizedTrail3010Pct: null }) },
      after: { outcomes: outcomesWith({ realizedTrail3010Pct: 35.7 }) },
      shown: () =>
        expect(screen.getByTestId('silent-boom-trail3010')).toHaveTextContent(
          'trail30 +35.7%',
        ),
    },
  ];

  it.each(fieldCases)(
    're-renders when only $field changes',
    ({ before, after, policy, shown }) => {
      const over = policy == null ? {} : { exitPolicy: policy };
      expect(
        reRenders(
          propsOf(makeAlert(before), over),
          propsOf(makeAlert(after), over),
        ),
      ).toBe(true);
      shown?.();
    },
  );

  it('skips a re-render when a fresh alert carries equal content in every field', () => {
    // Each poll rebuilds the alert, its outcomes and its gex from the API
    // JSON; only the content decides.
    expect(reRenders(propsOf(makeAlert()), propsOf(makeAlert()))).toBe(false);
  });

  it('re-renders when marketOpen flips, and hands it on to the data hooks', () => {
    expect(
      reRenders(
        propsOf(makeAlert(), { marketOpen: false }),
        propsOf(makeAlert(), { marketOpen: true }),
      ),
    ).toBe(true);
    expect(mockUseContractTape).toHaveBeenLastCalledWith(
      expect.objectContaining({ marketOpen: true }),
    );
  });

  it('re-renders when the exit policy changes, and moves the primary figure', () => {
    expect(
      reRenders(
        propsOf(makeAlert(), { exitPolicy: 'realized60mPct' }),
        propsOf(makeAlert(), { exitPolicy: 'realizedEodPct' }),
      ),
    ).toBe(true);
    expect(screen.getByText('-10.0%')).toBeInTheDocument();
    expect(screen.queryByText('+22.5%')).not.toBeInTheDocument();
  });

  describe('live flow snapshot', () => {
    // A call alert: NCP above NPP is a Flow Match, NPP above NCP a Mismatch.
    const call = makeAlert({ optionType: 'C' });
    const matchBadge = () => screen.getByTestId('silent-boom-flow-match-badge');

    it('re-renders when the first snapshot arrives (cold start)', () => {
      expect(
        reRenders(
          propsOf(call, { liveFlowSnapshot: null }),
          propsOf(call, { liveFlowSnapshot: snapshot(20_000_000, 5_000_000) }),
        ),
      ).toBe(true);
      expect(matchBadge()).toHaveTextContent('Flow Match');
    });

    it('re-renders when only cumNcp changes', () => {
      expect(
        reRenders(
          propsOf(call, { liveFlowSnapshot: snapshot(5_000_000, 20_000_000) }),
          propsOf(call, { liveFlowSnapshot: snapshot(30_000_000, 20_000_000) }),
        ),
      ).toBe(true);
      expect(matchBadge()).toHaveTextContent('Flow Match');
    });

    it('re-renders when only cumNpp changes', () => {
      expect(
        reRenders(
          propsOf(call, { liveFlowSnapshot: snapshot(20_000_000, 5_000_000) }),
          propsOf(call, { liveFlowSnapshot: snapshot(20_000_000, 25_000_000) }),
        ),
      ).toBe(true);
      expect(matchBadge()).toHaveTextContent('Flow Mismatch');
    });

    it('skips a re-render for a new snapshot object with the same totals', () => {
      // The batch poller hands a fresh object every tick; only the two totals
      // reach the badges.
      expect(
        reRenders(
          propsOf(call, {
            liveFlowSnapshot: snapshot(
              20_000_000,
              5_000_000,
              '2026-05-15T14:00:00.000Z',
            ),
          }),
          propsOf(call, {
            liveFlowSnapshot: snapshot(
              20_000_000,
              5_000_000,
              '2026-05-15T14:01:00.000Z',
            ),
          }),
        ),
      ).toBe(false);
    });
  });
});

// ============================================================
// TIER BADGE, EXPIRY CHIP AND MONEYNESS — the row's remaining text arms
// ============================================================

describe('SilentBoomRow: tier badge without a score', () => {
  // The score can still be null when the tier is set (a row read before the
  // score landed); the tooltip then prints "?" where the number goes.
  it.each([
    ['tier1', '🔥🔥🔥', 'Tier 1 (score ? ≥ 21)'],
    ['tier2', '🔥🔥', 'Tier 2 (score ? = 8-20)'],
    [null, '🔥', 'Tier 3 (score ? < 8)'],
  ] as const)(
    'tier %s reads "%s" with a ? for the score',
    (tier, flames, text) => {
      renderRow(makeAlert({ scoreTier: tier, score: null }));
      expect(screen.getByText(flames)).toHaveAttribute(
        'title',
        expect.stringContaining(text),
      );
    },
  );
});

describe('SilentBoomRow: expiry chip', () => {
  it.each([
    [
      0,
      '2026-05-08',
      '5/8 · 0D',
      'Expires 05/08/2026 — 0DTE (same day)',
      'rose',
    ],
    [
      1,
      '2026-05-09',
      '5/9 · 1D',
      'Expires 05/09/2026 — 1 day to expiry',
      'amber',
    ],
    [
      2,
      '2026-05-10',
      '5/10 · 2D',
      'Expires 05/10/2026 — 2 days to expiry',
      'amber',
    ],
    [
      5,
      '2026-05-13',
      '5/13 · 5D',
      'Expires 05/13/2026 — 5 days to expiry',
      'neutral',
    ],
  ])(
    'a %i-day expiry reads "%s" and says how far off it is',
    (dte, expiry, text, title, tone) => {
      renderRow(makeAlert({ dte, expiry }));
      const chip = screen.getByText(text);
      expect(chip).toHaveAttribute('title', title);
      expect(chip.className).toContain(tone);
    },
  );
});

describe('SilentBoomRow: moneyness figure', () => {
  it.each([
    ['call', 'C', 195, 'Strike was 2.5% in the money at fire time.'],
    ['put', 'P', 205, 'Strike was 2.5% in the money at fire time.'],
  ] as const)(
    'a %s struck through the spot reads -2.5% in amber',
    (_name, optionType, strike, title) => {
      renderRow(makeAlert({ optionType, strike, underlyingPriceAtSpike: 200 }));
      const chip = screen.getByTestId(/^silent-boom-row-otm-pct-/);
      expect(chip).toHaveAttribute('title', title);
      // Exact own-text match: "2.5%" would not find "-2.5%".
      expect(within(chip).getByText('-2.5%').className).toContain(
        'text-amber-300',
      );
    },
  );

  it('an out-of-the-money call reads 2.5% in neutral', () => {
    renderRow(
      makeAlert({ optionType: 'C', strike: 205, underlyingPriceAtSpike: 200 }),
    );
    const chip = screen.getByTestId(/^silent-boom-row-otm-pct-/);
    expect(chip).toHaveAttribute(
      'title',
      'Strike was 2.5% out of the money at fire time.',
    );
    // Exact own-text match: it finds "2.5%" and would not find "-2.5%".
    expect(within(chip).getByText('2.5%').className).toContain(
      'text-neutral-300',
    );
  });
});

// ============================================================
// EXPANDED PANELS — tape and net flow states the earlier tests do not reach
// ============================================================

describe('SilentBoomRow: expanded panel states', () => {
  const hookState = (over: Record<string, unknown>) => ({
    data: { series: [] },
    loading: false,
    error: null,
    fetchedAt: null,
    refresh: vi.fn(),
    ...over,
  });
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
  const expand = () =>
    fireEvent.click(screen.getByRole('button', { name: /▸ expand/ }));

  it('says "Loading tape…" and "Loading net flow…" while both hooks have no data yet', () => {
    mockUseContractTape.mockReturnValue(
      hookState({ data: null, loading: true }),
    );
    mockUseNetFlowHistory.mockReturnValue(
      hookState({ data: null, loading: true }),
    );
    renderRow(makeAlert());
    expand();
    expect(screen.getByText('Loading tape…')).toBeInTheDocument();
    expect(screen.getByText('Loading net flow…')).toBeInTheDocument();
    expect(screen.queryByTestId('contract-tape-chart')).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('ticker-netflow-chart'),
    ).not.toBeInTheDocument();
  });

  it('prints the net flow error and no chart when the hook fails', () => {
    mockUseNetFlowHistory.mockReturnValue(hookState({ error: 'HTTP 500' }));
    renderRow(makeAlert());
    expand();
    expect(screen.getByText('net flow error: HTTP 500')).toBeInTheDocument();
    expect(
      screen.queryByTestId('ticker-netflow-chart'),
    ).not.toBeInTheDocument();
    // The tape panel next to it is unaffected.
    expect(screen.getByTestId('contract-tape-chart')).toBeInTheDocument();
  });

  it('keeps the net flow chart while a refresh runs over data it already has', () => {
    mockUseNetFlowHistory.mockReturnValue(
      hookState({ data: { series: [flowBar] }, loading: true }),
    );
    renderRow(makeAlert());
    expand();
    expect(screen.queryByText('Loading net flow…')).not.toBeInTheDocument();
    expect(screen.getByTestId('ticker-netflow-chart')).toHaveAttribute(
      'data-series-length',
      '1',
    );
  });

  it('hands both charts an empty series when the hooks have neither data, a load nor an error', () => {
    mockUseContractTape.mockReturnValue(hookState({ data: null }));
    mockUseNetFlowHistory.mockReturnValue(hookState({ data: null }));
    renderRow(makeAlert());
    expand();
    expect(screen.getByTestId('contract-tape-chart')).toHaveAttribute(
      'data-series-length',
      '0',
    );
    expect(screen.getByTestId('ticker-netflow-chart')).toHaveAttribute(
      'data-series-length',
      '0',
    );
  });
});

// ============================================================
// SIBLING PILLS
// ============================================================

describe('SilentBoomRow: sibling taker-flow pills', () => {
  it('asks for the read at the bucket start and labels it "5-min bucket start"', () => {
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
    renderRow(makeAlert({ bucketCt: '2026-05-08T14:30:00Z' }));
    expect(mockUseGexbotData).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'sibling-confirm',
        at: '2026-05-08T14:30:00.000Z',
      }),
      false,
    );
    const title =
      screen.getByTestId('sibling-pill-AAPL-SPY').getAttribute('title') ?? '';
    expect(title).toMatch(/as of 5-min bucket start/);
  });
});

// ============================================================
// SCREEN-READER TEXT — the badges' hover explanations must reach assistive
// tech. aria-label on a bare span or div is prohibited by ARIA 1.2 and
// mostly ignored, so each explanation is hidden text inside the badge (an
// `SrHint`) and `title` stays for the mouse.
// ============================================================

describe('SilentBoomRow: badge explanations reach screen readers', () => {
  const BUCKET = '2026-05-15T13:30:00.000Z';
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

  /** An alert that lights every badge the row can show. `flagsLanded` false
   *  leaves the SHAP top features null, so the Take-It tile shows its
   *  "flags…" placeholder instead of the flag chips. */
  function makeFullyBadgedAlert(flagsLanded: boolean): SilentBoomAlert {
    return makeAlert({
      optionType: 'C',
      bucketCt: BUCKET,
      scoreTier: 'tier2',
      directionGated: true,
      roundTripScoreDeduct: -2,
      mktTideDiff: 1500,
      tickerCumNcpAtFire: 10_000_000,
      tickerCumNppAtFire: 1_000_000,
      multiLegShare: 0.3,
      anchorLegKind: 'multi_leg',
      spreadShape: 'vertical',
      spreadLegs: LEGS,
      takeitProb: 0.72,
      takeitTopFeatures: flagsLanded
        ? {
            positive: [{ name: 'dte', shap_value: 0.12, feature_value: 0 }],
            negative: [{ name: 'vol_oi', shap_value: -0.05, feature_value: 3 }],
          }
        : null,
      underlyingPriceAtSpike: 198.5,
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
    });
  }

  /** `tailwind`: the live tape still agrees with the call (Flow Match).
   *  `inverted`: it has reversed (Flow Mismatch, Flow Inverted, EXIT).
   *  `peak-primary`: tailwind, the primary figure is the peak (so the t+Nm
   *  chip shows instead of the peak chip) and the SHAP flags haven't landed
   *  ("flags…"). */
  function renderFullyBadged(
    variant: 'tailwind' | 'inverted' | 'peak-primary',
  ) {
    vi.useFakeTimers();
    // Five minutes after the bucket: the "hot" chip shows and the cohort
    // countdown is still inside its window.
    vi.setSystemTime(new Date(Date.parse(BUCKET) + 5 * 60_000));
    mockUseGexbotData.mockReturnValue({
      rows: [
        {
          ticker: 'SPY',
          netDex: 1_500_000,
          zgr: 0.8,
          capturedAt: BUCKET,
          verdict: 'agree',
        },
        {
          ticker: 'QQQ',
          netDex: -900_000,
          zgr: 0.5,
          capturedAt: BUCKET,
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
      freshestAt: BUCKET,
    });
    const view = renderRow(
      makeFullyBadgedAlert(variant !== 'peak-primary'),
      true,
      variant === 'peak-primary' ? 'peakCeilingPct' : 'realized60mPct',
      variant === 'inverted'
        ? { cumNcp: 1_000_000, cumNpp: 20_000_000, asOfTs: BUCKET }
        : { cumNcp: 20_000_000, cumNpp: 5_000_000, asOfTs: BUCKET },
    );
    // The chart panels are part of the row too.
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

  it.each(['tailwind', 'inverted', 'peak-primary'] as const)(
    'a fully badged row (%s) has no aria-label on a role-less, non-interactive element',
    (variant) => {
      const { container } = renderFullyBadged(variant);
      // The badges this guards are on screen, so an empty result can't pass
      // by rendering less.
      for (const id of [
        'silent-boom-row-round-tripped-pill',
        'silent-boom-gated-pill',
        'silent-boom-row-flow-chip',
        'silent-boom-flow-match-badge',
        'silent-boom-spread-confirmed-badge',
        'silent-boom-trigger-leg-badge',
        'silent-boom-gex-badge',
        'takeit-score-tile',
        'sibling-pill-AAPL-SPY',
        'cohort-countdown',
        'contract-tape-chart',
        'ticker-netflow-chart',
      ]) {
        expect(screen.getByTestId(id)).toBeInTheDocument();
      }
      // The tier and Market Tide badges have no testid.
      expect(
        container.querySelector('[title^="Tier 2 (score"]'),
      ).not.toBeNull();
      expect(container.querySelector('[title^="Market Tide"]')).not.toBeNull();
      expect(screen.getByText('hot')).toBeInTheDocument();
      if (variant === 'inverted') {
        expect(
          screen.getByTestId('silent-boom-flow-inverted-badge'),
        ).toBeInTheDocument();
        expect(
          screen.getByTestId('silent-boom-exit-now-badge'),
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
      'silent-boom-row-round-tripped-pill',
      'silent-boom-gated-pill',
      'silent-boom-row-flow-chip',
      'silent-boom-flow-match-badge',
      'silent-boom-flow-inverted-badge',
      'silent-boom-spread-confirmed-badge',
      'silent-boom-exit-now-badge',
      'cohort-countdown',
    ]) {
      expect(hintOf(id), id).not.toBe('');
      expect(hintOf(id), id).toBe(titleOf(id));
      expect(screen.getByTestId(id), id).not.toHaveAttribute('aria-label');
    }

    // Tier and Market Tide chips have no testid; find them by hover text.
    for (const prefix of ['Tier 2 (score', 'Market Tide NCP']) {
      const badge = container.querySelector(`[title^="${prefix}"]`);
      expect(badge, prefix).not.toBeNull();
      expect(srHintText(badge!), prefix).toBe(badge!.getAttribute('title'));
      expect(badge!, prefix).not.toHaveAttribute('aria-label');
    }

    // The GEXBot badge keeps its terse single-line hint; the multi-line
    // tooltip stays in `title`.
    expect(hintOf('silent-boom-gex-badge')).toBe(
      'GexBot snapshot: next-expiry cvroflow 3.20 up',
    );
    expect(titleOf('silent-boom-gex-badge')).toContain('\n');

    // The label a sighted user sees comes first, the explanation after it.
    expect(screen.getByTestId('silent-boom-gated-pill').textContent).toMatch(
      /^Gated \(Soft\) — Counter-trend per Market Tide/,
    );
    expect(
      screen.getByTestId('silent-boom-exit-now-badge').textContent,
    ).toMatch(/^EXIT — Ticker net flow inverted/);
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
  it.each(['tailwind', 'inverted', 'peak-primary'] as const)(
    'a fully badged row (%s): every titled element has an SrHint child unless it has a role, is natively interactive or already shows its title',
    (variant) => {
      const { container } = renderFullyBadged(variant);
      // Badges that carry a title and no aria-label are on screen.
      for (const text of [
        'hot',
        '~197min',
        /burst$/,
        /^vol\/OI/,
        /^ask%/,
        /^eod /,
        /^trail30 /,
      ]) {
        expect(screen.getAllByText(text).length, String(text)).toBeGreaterThan(
          0,
        );
      }
      expect(
        screen.getByText('trigger print: spread leg · call vertical 726/727'),
      ).toBeInTheDocument();
      expect(screen.getByTestId('takeit-score-chip')).toBeInTheDocument();
      if (variant === 'peak-primary') {
        expect(screen.getByText('flags…')).toBeInTheDocument();
        expect(screen.getByText(/^t\+12m$/)).toBeInTheDocument();
      } else {
        expect(screen.getByText('Take-It')).toBeInTheDocument();
        expect(screen.getByText('DTE')).toBeInTheDocument(); // SHAP flag chip
        expect(screen.getByText(/^peak \+47\.0%$/)).toBeInTheDocument();
      }

      // The expiry chip is the only exception, pinned by `expiryChip`.
      expect(expiryChip(container)).toBeDefined();
    },
  );

  it('a fully badged row: a hint repeats its hover text word for word, except the terse GEXBot and sibling-pill hints and the expiry chip', () => {
    const { container } = renderFullyBadged('inverted');
    const needing = titledElementsNeedingHint(container);
    // Guards against passing by finding nothing to compare.
    expect(needing.length).toBeGreaterThan(20);
    const expiry = expiryChip(container);
    for (const el of needing) {
      const id = el.getAttribute('data-testid') ?? '';
      if (/^(silent-boom-gex-badge|sibling-pill-)/.test(id) || el === expiry) {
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
    expect(link).toHaveAccessibleName(/AAPL\s*200\s*C\s*— Call/);
    // The chip's own text carries the expiry and the DTE; its hover
    // sentence is not part of the name.
    expect(link).toHaveAccessibleName(/5\/8 · 0D/);
    expect(link).not.toHaveAccessibleName(/Expires/);
  });

  it('reads the primary figure and its label as one unit: one hover, one hint', () => {
    // Both share the exit-policy tooltip. Two adjacent hints would read the
    // same 100+ character sentence twice, so one wrapper carries the title
    // and the single hint, after the figure and the label.
    renderFullyBadged('tailwind');
    const figure = screen.getByText('+22.5%');
    const label = screen.getByText('60m');
    const unit = figure.closest('[title]')!;
    expect(label.closest('[title]')).toBe(unit);
    expect(unit.querySelectorAll('.sr-only')).toHaveLength(1);
    expect(srHintText(unit)).toBe(unit.getAttribute('title'));
    expect(unit.textContent).toMatch(/^\+22\.5%60m — /);
    // Neither child carries a title of its own.
    expect(figure).not.toHaveAttribute('title');
    expect(label).not.toHaveAttribute('title');
  });
});
