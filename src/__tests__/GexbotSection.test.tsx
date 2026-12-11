import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';

import type {
  ExpectedMoveRow,
  GexbotView,
  SnapshotsLatestRow,
} from '../hooks/useGexbotData';
import type { PeriscopeView } from '../hooks/usePeriscopeExposure';
import type { DeltaRow, DeltaRowError } from '../types';

const mockUseGexbotData = vi.fn();
vi.mock('../hooks/useGexbotData', async () => {
  const actual = await vi.importActual<typeof import('../hooks/useGexbotData')>(
    '../hooks/useGexbotData',
  );
  return {
    ...actual,
    useGexbotData: (...args: unknown[]) => mockUseGexbotData(...args),
  };
});

// The ladder's open positions hook, mocked at its module boundary: its reads
// are useOpenShortStrikes.test.tsx's, and an owner with the market open would
// otherwise make it fetch.
const mockUseOpenShortStrikes = vi.fn();
vi.mock('../hooks/useOpenShortStrikes', () => ({
  useOpenShortStrikes: (...args: unknown[]) => mockUseOpenShortStrikes(...args),
}));

import { GexbotSection } from '../components/Gexbot';
import { PeriscopePanel } from '../components/Periscope/PeriscopePanel';
import { ScrubControls } from '../components/ScrubControls';
import { dealerClaims } from './helpers/dealer-claims';
import { makeWinner } from './helpers/makeWinner';

/**
 * The section's props beyond `marketOpen` and `spxSpot` for the tests that
 * don't care about the ladder's inputs: no calculator rows, no quote fetched,
 * the owner.
 */
const LIVE = {
  isOwner: true,
  allDeltas: null,
  quotesFetchedAt: null,
  session: 'regular',
} as const;
const CLOSED = {
  isOwner: true,
  allDeltas: null,
  quotesFetchedAt: null,
  session: 'closed',
} as const;

/** What the open positions hook answers with when nothing is held. */
const NO_POSITIONS = {
  strikes: [],
  source: null,
  fetchTime: null,
  unavailable: false,
  refreshed: false,
  refresh: vi.fn(),
};

beforeEach(() => {
  mockUseOpenShortStrikes.mockReset();
  mockUseOpenShortStrikes.mockReturnValue(NO_POSITIONS);
});

describe('<GexbotSection>', () => {
  beforeEach(() => {
    mockUseGexbotData.mockReset();
    mockUseGexbotData.mockReturnValue({
      rows: [],
      loading: false,
      error: null,
      freshestAt: null,
    });
  });

  it('renders without crashing with marketOpen=true', () => {
    const { container } = render(
      <GexbotSection {...LIVE} marketOpen spxSpot={6750} />,
    );
    expect(container.firstChild).not.toBeNull();
  });

  it('renders without crashing with marketOpen=false', () => {
    const { container } = render(
      <GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />,
    );
    expect(container.firstChild).not.toBeNull();
  });

  it('shows the source-honest section label', () => {
    render(<GexbotSection {...LIVE} marketOpen spxSpot={6750} />);
    expect(screen.getAllByText(/GEXBot Taker Flow/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Dealer State/i)).toBeNull();
  });

  it('footer names the 14 underlyings and makes no dealer claims', () => {
    const { container } = render(
      <GexbotSection {...LIVE} marketOpen spxSpot={6750} />,
    );
    const footer = container.querySelector('p');
    expect(footer).toHaveTextContent('14 underlyings');
    expect(dealerClaims(footer?.textContent ?? '')).toEqual([]);
  });

  it('no longer renders the cross-asset skew dashboard', () => {
    // Built on delta_risk_reversal, which GEXBot lists as discontinued.
    const { container } = render(
      <GexbotSection {...LIVE} marketOpen spxSpot={6750} />,
    );
    expect(screen.queryByTestId('skew-dashboard-empty')).toBeNull();
    expect(screen.queryByTestId('skew-dashboard')).toBeNull();
    expect(container.textContent ?? '').not.toMatch(/skew/i);
  });

  it('mounts the 9 child components (drives empty-state testids)', () => {
    render(<GexbotSection {...LIVE} marketOpen spxSpot={6750} />);
    expect(
      screen.getByTestId('dealer-state-summary-strip-empty'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('expected-move-tile-empty')).toBeInTheDocument();
    expect(screen.getByTestId('net-vanna-tile-empty')).toBeInTheDocument();
    expect(screen.getByTestId('level-ladder')).toBeInTheDocument();
    expect(screen.getByTestId('strike-mover-ladder-empty')).toBeInTheDocument();
    expect(screen.getByTestId('charm-clock-empty')).toBeInTheDocument();
    expect(screen.getByTestId('gamma-compass-empty')).toBeInTheDocument();
    expect(screen.getByTestId('dexoflow-tape-empty')).toBeInTheDocument();
    expect(screen.getByTestId('convexity-matrix-empty')).toBeInTheDocument();
  });

  it('forwards marketOpen=false to the data hook for each child', () => {
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    const calls = mockUseGexbotData.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call[1]).toBe(false);
    }
  });

  it('renders the trial-context footnote', () => {
    render(<GexbotSection {...LIVE} marketOpen spxSpot={6750} />);
    expect(screen.getByText(/GEXBot Orderflow-tier data/i)).toBeInTheDocument();
  });

  it('mounts the level ladder under the two tiles and above the strike movers', () => {
    render(<GexbotSection {...LIVE} marketOpen spxSpot={6750} />);
    const follows = (a: HTMLElement, b: HTMLElement) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const ladder = screen.getByTestId('level-ladder');
    expect(follows(screen.getByTestId('net-vanna-tile-empty'), ladder)).toBe(
      true,
    );
    expect(
      follows(ladder, screen.getByTestId('strike-mover-ladder-empty')),
    ).toBe(true);
  });

  it('renders the ladder without allDeltas: no candidate chips', () => {
    render(<GexbotSection {...LIVE} marketOpen spxSpot={6750} />);
    expect(screen.getByTestId('level-ladder')).toBeInTheDocument();
    expect(screen.queryByText(/CANDIDATE/)).toBeNull();
  });
});

describe('<GexbotSection> level ladder inputs', () => {
  const NOW = Date.parse('2026-11-25T15:46:00.000Z'); // 09:46 CT
  const deltaRow = (delta: number, callSnapped: number, putSnapped: number) =>
    ({ delta, callSnapped, putSnapped }) as unknown as DeltaRow;
  const DELTAS: ReadonlyArray<DeltaRow | DeltaRowError> = [
    deltaRow(10, 7620, 7555),
  ];

  /** SPX rows for the two views the ladder reads; GEXBot's spot is 7,588.1. */
  const snapshot: SnapshotsLatestRow = {
    ticker: 'SPX',
    capturedAt: '2026-11-25T15:45:12.000Z',
    spot: 7588.1,
    zeroGamma: null,
    zMlgamma: null,
    zMsgamma: null,
    zcvr: null,
    zgr: null,
    zvanna: null,
    zcharm: null,
    oMlgamma: null,
    oMsgamma: null,
    ocvr: null,
    ogr: null,
    ovanna: null,
    ocharm: null,
    oneDexoflow: null,
    oneGexoflow: null,
    oneCvroflow: null,
    zeroMcall: null,
    zeroMput: null,
    majorPosVol: null,
    majorPosOi: null,
    majorNegVol: null,
    majorNegOi: null,
    minDte: 0,
  };
  const move: ExpectedMoveRow = {
    ticker: 'SPX',
    capturedAt: '2026-11-25T15:46:00.000Z',
    asOf: '2026-11-25T15:46:00.000Z',
    spot: 7588.1,
    minDte: 0,
    atmStrike: 7590,
    atmIv: 0.11,
    dteFraction: 0.25,
    expectedMove: 23,
    lower: 7565.1,
    upper: 7611.1,
    unavailable: null,
    strikeIvs: [],
  };

  beforeEach(() => {
    mockUseGexbotData.mockReset();
    // Only the two views the ladder reads carry rows; the other tiles read
    // their own views, which stay empty.
    const rowsByView: Partial<Record<GexbotView['view'], unknown[]>> = {
      'snapshots-latest': [snapshot],
      'expected-move': [move],
    };
    mockUseGexbotData.mockImplementation((spec: GexbotView) => ({
      rows: rowsByView[spec.view] ?? [],
      loading: false,
      error: null,
      freshestAt: null,
      asOf: null,
    }));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("hands the ladder the calculator's rows", () => {
    render(
      <GexbotSection
        marketOpen
        isOwner
        spxSpot={7588.4}
        allDeltas={DELTAS}
        quotesFetchedAt={NOW - 5_000}
        session="regular"
      />,
    );
    expect(screen.getByTestId('level-ladder-row-7620')).toHaveTextContent(
      'CANDIDATE · 10Δ CALL',
    );
    expect(screen.getByTestId('level-ladder-row-7555')).toHaveTextContent(
      'CANDIDATE · 10Δ PUT',
    );
  });

  it('hands the ladder the quote age and the session', () => {
    // A quote 2 min old in a live session is stale: GEXBot's spot is used.
    const { unmount } = render(
      <GexbotSection
        marketOpen
        isOwner
        spxSpot={7500}
        allDeltas={null}
        quotesFetchedAt={NOW - 120_000}
        session="regular"
      />,
    );
    expect(screen.getByTestId('level-ladder-header')).toHaveTextContent(
      'GEXBot spot 7,588.1',
    );
    unmount();
    // The same age with the quote session closed is not judged: it is used.
    render(
      <GexbotSection
        marketOpen
        isOwner
        spxSpot={7500}
        allDeltas={null}
        quotesFetchedAt={NOW - 120_000}
        session="closed"
      />,
    );
    expect(screen.getByTestId('level-ladder-header')).toHaveTextContent(
      'spot 7,500.0',
    );
  });

  it('hands the ladder isOwner: an owner reads the open positions, a guest does not', () => {
    const { unmount } = render(
      <GexbotSection
        marketOpen
        isOwner
        spxSpot={7588.4}
        allDeltas={DELTAS}
        quotesFetchedAt={NOW - 5_000}
        session="regular"
      />,
    );
    expect(mockUseOpenShortStrikes).toHaveBeenCalledWith({ enabled: true });
    expect(mockUseOpenShortStrikes).not.toHaveBeenCalledWith({
      enabled: false,
    });
    unmount();
    mockUseOpenShortStrikes.mockClear();
    render(
      <GexbotSection
        marketOpen
        isOwner={false}
        spxSpot={7588.4}
        allDeltas={DELTAS}
        quotesFetchedAt={NOW - 5_000}
        session="regular"
      />,
    );
    expect(mockUseOpenShortStrikes).toHaveBeenCalledWith({ enabled: false });
    expect(mockUseOpenShortStrikes).not.toHaveBeenCalledWith({
      enabled: true,
    });
  });

  it("shows the owner's open strikes on the ladder in place of the candidates, and a guest the candidates", () => {
    mockUseOpenShortStrikes.mockReturnValue({
      ...NO_POSITIONS,
      strikes: [{ side: 'call', strike: 7630 }],
      source: 'paperMoney',
      fetchTime: '10:15',
    });
    const { unmount } = render(
      <GexbotSection
        marketOpen
        isOwner
        spxSpot={7588.4}
        allDeltas={DELTAS}
        quotesFetchedAt={NOW - 5_000}
        session="regular"
      />,
    );
    expect(screen.getByTestId('level-ladder-row-7630')).toHaveTextContent(
      'OPEN · SHORT CALL',
    );
    expect(screen.queryByText(/CANDIDATE/)).toBeNull();
    expect(screen.getByTestId('level-ladder-header')).toHaveTextContent(
      'paperMoney CSV · 10:15 CT',
    );
    unmount();
    // The hook still answers with its held strikes: the ladder ignores them.
    render(
      <GexbotSection
        marketOpen
        isOwner={false}
        spxSpot={7588.4}
        allDeltas={DELTAS}
        quotesFetchedAt={NOW - 5_000}
        session="regular"
      />,
    );
    expect(screen.queryByText(/OPEN ·/)).toBeNull();
    expect(screen.getByTestId('level-ladder-row-7620')).toHaveTextContent(
      'CANDIDATE · 10Δ CALL',
    );
    expect(screen.getByTestId('level-ladder-header')).not.toHaveTextContent(
      'paperMoney',
    );
    expect(
      screen.queryByRole('button', { name: 'Refresh positions' }),
    ).toBeNull();
  });
});

describe('<GexbotSection> after the close', () => {
  /** Fri 2026-11-20 15:00:49 CT: the last capture of the session. */
  const FRIDAY_CLOSE = '2026-11-20T21:00:49.000Z';
  const SATURDAY = new Date('2026-11-21T15:00:00Z');

  function snapshotRow(ticker: string, spot: number): SnapshotsLatestRow {
    return {
      ticker,
      capturedAt: FRIDAY_CLOSE,
      spot,
      zeroGamma: null,
      zMlgamma: null,
      zMsgamma: null,
      zcvr: null,
      zgr: null,
      zvanna: null,
      zcharm: null,
      oMlgamma: null,
      oMsgamma: null,
      ocvr: null,
      ogr: null,
      ovanna: null,
      ocharm: null,
      oneDexoflow: null,
      oneGexoflow: null,
      oneCvroflow: null,
      zeroMcall: null,
      zeroMput: null,
      majorPosVol: null,
      majorPosOi: null,
      majorNegVol: null,
      majorNegOi: null,
      minDte: 0,
    };
  }

  /** Friday's live Periscope view: the fields the panel reads, no more. */
  function periscopeView(): PeriscopeView {
    return {
      capturedAt: FRIDAY_CLOSE,
      priorCapturedAt: '2026-11-20T20:50:00.000Z',
      expiry: '2026-11-20',
      spot: 6600,
      gamma: {
        ceiling: { strike: 6625, value: 5_000_000, ptsFromSpot: 25 },
        floor: { strike: 6575, value: 4_000_000, ptsFromSpot: -25 },
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: 1_500_000,
        tallyWide100: 2_500_000,
        topByAbs: [],
        charmZeroStrike: 6610,
      },
      vanna: { topByAbs: [] },
      signFlips: [],
      cone: {
        coneUpper: 6650,
        coneLower: 6550,
        coneWidth: 100,
        asymmetryPts: 0,
        spotAtCalc: 6600,
      },
      breaches: [],
    };
  }

  /** Answers each view with its own body; any view not named reads empty. */
  function answerViews(
    bodies: Partial<
      Record<GexbotView['view'], { rows?: unknown[]; asOf?: string | null }>
    >,
  ) {
    mockUseGexbotData.mockImplementation((spec: GexbotView) => ({
      rows: [],
      loading: false,
      error: null,
      freshestAt: null,
      asOf: null,
      ...bodies[spec.view],
    }));
  }

  beforeEach(() => {
    mockUseGexbotData.mockReset();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(SATURDAY);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('labels the section CLOSED with the capture time', () => {
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
    });
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    expect(screen.getByTestId('gexbot-closed-label')).toHaveTextContent(
      'CLOSED · as of Fri 3:00 PM CT',
    );
    expect(mockUseGexbotData).toHaveBeenCalledWith(
      { view: 'snapshots-latest' },
      false,
    );
  });

  it('puts the label in the section header, beside the title', () => {
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
    });
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    const headerRow = screen.getByRole('button', {
      name: 'Toggle GEXBot Taker Flow',
    }).parentElement;
    expect(headerRow).toContainElement(
      screen.getByTestId('gexbot-closed-label'),
    );
  });

  // The label is "CLOSED · as of <time>"; with no time to show, a bare
  // "CLOSED · as of" would dangle, so the header stays plain.
  it.each([
    ['a capture time that does not parse', 'not a time'],
    ['an empty capture time', ''],
  ])('shows no label for %s', (_label, asOf) => {
    answerViews({
      'snapshots-latest': { rows: [snapshotRow('SPX', 6600)], asOf },
    });
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    expect(screen.queryByTestId('gexbot-closed-label')).toBeNull();
    expect(screen.queryByText(/CLOSED · as of/)).toBeNull();
  });

  it('adds the date once the capture is more than 6 days old', () => {
    vi.setSystemTime(new Date('2026-11-30T15:00:00Z'));
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
    });
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    expect(screen.getByTestId('gexbot-closed-label')).toHaveTextContent(
      'CLOSED · as of Fri Nov 20 3:00 PM CT',
    );
  });

  it('shows no label while the market is open', () => {
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
    });
    render(<GexbotSection {...LIVE} marketOpen spxSpot={6600} />);
    expect(screen.queryByTestId('gexbot-closed-label')).toBeNull();
  });

  it('shows no label after the close when the table has no capture time', () => {
    answerViews({});
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    expect(screen.queryByTestId('gexbot-closed-label')).toBeNull();
  });

  it('hands the ladder the SPX spot of the snapshots, not another ticker', () => {
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPY', 660), snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
      'maxchange-winners': {
        rows: [makeWinner('SPX', 'gex_zero/maxchange', 6600, 2_100)],
        asOf: FRIDAY_CLOSE,
      },
    });
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    expect(
      screen.getByTestId('strike-mover-ladder-spot-divider'),
    ).toHaveTextContent('SPX spot 6600');
    expect(
      screen.getByTestId('strike-mover-ladder-row-6600'),
    ).toBeInTheDocument();
  });

  it("keeps the ladder's rows off another session than the header's", () => {
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
      'maxchange-winners': {
        rows: [makeWinner('SPX', 'gex_zero/maxchange', 6600, 2_100)],
        asOf: '2026-11-19T21:00:00.000Z',
      },
    });
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    expect(screen.getByTestId('gexbot-closed-label')).toBeInTheDocument();
    expect(screen.getByTestId('strike-mover-ladder-empty')).toHaveTextContent(
      "No Classic GEX winners in the session's last 5 min (0DTE)",
    );
    expect(
      screen.queryByTestId('strike-mover-ladder-row-6600'),
    ).not.toBeInTheDocument();
  });

  it('reads "session closed" on the expected-move tile when the load finds no row', () => {
    // A reload after the close: the expected-move view keeps its 5-minute
    // window, so it answers empty while the snapshots still carry the capture.
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
      'expected-move': { rows: [], asOf: null },
    });
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    expect(screen.getByTestId('gexbot-closed-label')).toBeInTheDocument();
    expect(screen.getByTestId('expected-move-range')).toHaveTextContent(
      'session closed',
    );
    expect(
      screen.queryByTestId('expected-move-tile-empty'),
    ).not.toBeInTheDocument();
  });

  it('shows the closed line of the Charm Clock under the label', () => {
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
    });
    render(<GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />);
    expect(screen.getByTestId('charm-clock-closed')).toBeInTheDocument();
  });

  it('the three closed badges share one className and style', () => {
    answerViews({
      'snapshots-latest': {
        rows: [snapshotRow('SPX', 6600)],
        asOf: FRIDAY_CLOSE,
      },
    });
    render(
      <>
        <GexbotSection {...CLOSED} marketOpen={false} spxSpot={null} />
        <ScrubControls
          timestamp={FRIDAY_CLOSE}
          timestamps={[FRIDAY_CLOSE]}
          selectedDate="2026-11-20"
          onDateChange={vi.fn()}
          isLive={false}
          isScrubbed={false}
          canScrubPrev={false}
          canScrubNext={false}
          onScrubPrev={vi.fn()}
          onScrubNext={vi.fn()}
          onScrubTo={vi.fn()}
          onScrubLive={vi.fn()}
          onRefresh={vi.fn()}
          loading={false}
          sectionLabel="GEX landscape"
          closedAsOf={FRIDAY_CLOSE}
        />
        <PeriscopePanel
          marketOpen={false}
          view={periscopeView()}
          emptyReason={null}
          asOf={FRIDAY_CLOSE}
          loading={false}
          error={null}
          onRefresh={vi.fn()}
          availableSlots={[FRIDAY_CLOSE]}
          selectedSlot={null}
          onSelectSlot={vi.fn()}
        />
      </>,
    );
    const badges = [
      'gexbot-closed-label',
      'scrub-closed-badge',
      'periscope-closed-badge',
    ].map((id) => screen.getByTestId(id));
    const [first, ...rest] = badges;
    // Guard against the comparison passing on three empty pills.
    expect(first?.className).not.toBe('');
    expect(first?.style.color).not.toBe('');
    expect(first?.style.background).not.toBe('');
    for (const badge of rest) {
      expect(badge.textContent).toBe(first?.textContent);
      expect(badge.className).toBe(first?.className);
      expect(badge.style.cssText).toBe(first?.style.cssText);
    }
  });
});
