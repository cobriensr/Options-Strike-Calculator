/**
 * SilentBoomSection controls tests: the toolbar, scrubber, pager and persisted
 * state of `SilentBoom/index.tsx` that `SilentBoomSection.test.tsx` does not
 * reach. They live in their own file so that file (the slowest in the suite)
 * does not grow, and run beside it instead of after it.
 *
 * Both feed hooks are mocked, so `marketOpen={false}` is enough and nothing
 * fetches. The banners are stubbed to nothing, except that the day banner
 * prints the `total` it was handed. The ticker group is stubbed to expose what
 * the section hands it: whether it is expanded, its cluster-strike count, its
 * conviction flag, and a button that calls `onToggle`. Events are `fireEvent`
 * only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SilentBoomAlert } from '../components/SilentBoom/types';

// ── Mocks ─────────────────────────────────────────────────────────────

const { mockUseSilentBoomFeed, mockUseSilentBoomTickerCounts } = vi.hoisted(
  () => ({
    mockUseSilentBoomFeed: vi.fn(),
    mockUseSilentBoomTickerCounts: vi.fn(),
  }),
);

vi.mock('../hooks/useSilentBoomFeed', () => ({
  useSilentBoomFeed: mockUseSilentBoomFeed,
}));

vi.mock('../hooks/useSilentBoomTickerCounts', () => ({
  useSilentBoomTickerCounts: mockUseSilentBoomTickerCounts,
}));

vi.mock('../components/SilentBoom/SilentBoomRegimeBanner', () => ({
  SilentBoomRegimeBanner: () => null,
}));

vi.mock('../components/SilentBoom/SilentBoomDayBanner', () => ({
  SilentBoomDayBanner: ({ total }: { total: number }) => (
    <div data-testid="day-banner" data-total={String(total)} />
  ),
}));

interface StubGroupProps {
  ticker: string;
  alerts: SilentBoomAlert[];
  expanded: boolean;
  clusterStrikes: number;
  conviction: boolean;
  onToggle: (ticker: string) => void;
}

vi.mock('../components/SilentBoom/SilentBoomTickerGroup', () => ({
  SilentBoomTickerGroup: ({
    ticker,
    alerts,
    expanded,
    clusterStrikes,
    conviction,
    onToggle,
  }: StubGroupProps) => (
    <div
      data-testid={`silent-boom-group-${ticker}`}
      data-expanded={String(expanded)}
      data-cluster-strikes={String(clusterStrikes)}
      data-conviction={String(conviction)}
    >
      <button
        type="button"
        data-testid={`toggle-${ticker}`}
        onClick={() => onToggle(ticker)}
      >
        toggle {ticker}
      </button>
      {alerts.map((alert) => (
        <div
          key={alert.optionChainId}
          data-testid={`silent-boom-row-${alert.optionChainId}`}
          data-ticker={alert.underlyingSymbol}
        />
      ))}
    </div>
  ),
}));

import { SilentBoomSection } from '../components/SilentBoom';
import {
  PINNED_NOW,
  TODAY_ET,
  feedResult,
  makeAlert,
  noDataFeed,
  tickerCountsResult,
} from './helpers/silent-boom-section';

// ── Fixtures ──────────────────────────────────────────────────────────

// The alert factory, the feed-hook result builders and the pinned clock live
// in ./helpers/silent-boom-section (shared with SilentBoomSection.test.tsx).
// The live (today) view runs the never-vanish union, whose retain guard drops
// any alert not dated today (ET), so live fixtures use the factory's default
// date, TODAY_ET. The clock is pinned to 12:00 CT on a Monday; PAST is a day
// before it, which puts the section on its raw, server-anchored historical
// view.
const PAST = '2026-05-08';

function setCounts(tickers: Array<{ ticker: string; count: number }>) {
  mockUseSilentBoomTickerCounts.mockReturnValue(tickerCountsResult(tickers));
}

interface FeedArgs {
  date: string;
  page: number;
  ticker: string | null;
  sort: string;
  askPctBand: string | null;
  minDte: number;
  minPremium: number;
}

const feedCalls = (): FeedArgs[] =>
  mockUseSilentBoomFeed.mock.calls.map((c) => c[0] as FeedArgs);

function lastFeedArgs(): FeedArgs {
  const last = feedCalls().at(-1);
  if (last === undefined) throw new Error('the feed hook was never called');
  return last;
}

const renderSection = () => render(<SilentBoomSection marketOpen={false} />);

function pickDate(date: string) {
  fireEvent.change(screen.getByLabelText(/select trading day/i), {
    target: { value: date },
  });
}

const rowIds = (): Array<string | null> =>
  screen
    .queryAllByTestId(/^silent-boom-row-/)
    .map((el) => el.getAttribute('data-testid'));

beforeEach(() => {
  // Only Date is faked, so timers keep running.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(PINNED_NOW));
  vi.clearAllMocks();
  window.localStorage.clear();
  mockUseSilentBoomFeed.mockReturnValue(feedResult());
  setCounts([]);
});

afterEach(() => {
  vi.useRealTimers();
});

// ============================================================
// Persisted sort and ask% controls
// ============================================================

describe('SilentBoomSection controls: persisted sort mode', () => {
  it('falls back to newest when the stored sort mode is not one of the four', () => {
    window.localStorage.setItem('silentBoom.sortMode', 'bogus');
    renderSection();
    expect(screen.getByRole('button', { name: 'newest' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: 'spike ratio' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(lastFeedArgs().sort).toBe('newest');
    // The default is written over the rejected value.
    expect(window.localStorage.getItem('silentBoom.sortMode')).toBe('newest');
  });
});

describe('SilentBoomSection controls: persisted ask% band', () => {
  it.each([
    ['70-80', '70-80%'],
    ['80-90', '80-90%'],
    ['90-95', '90-95%'],
    ['95-99', '95-99%'],
    ['100', '100%'],
  ])('restores the stored band %s', (stored, label) => {
    window.localStorage.setItem('silentBoom.askPctBand', stored);
    renderSection();
    expect(screen.getByRole('button', { name: label })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: 'all ask%' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(lastFeedArgs().askPctBand).toBe(stored);
  });

  it('falls back to all ask% when the stored band is not one of the five', () => {
    window.localStorage.setItem('silentBoom.askPctBand', 'bogus');
    renderSection();
    expect(screen.getByRole('button', { name: 'all ask%' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: '95-99%' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(lastFeedArgs().askPctBand).toBeNull();
  });
});

// ============================================================
// Hook state before the first fetch
// ============================================================

describe('SilentBoomSection controls: no data yet', () => {
  it('shows the loading line when both hooks have no data and the feed is loading', () => {
    mockUseSilentBoomFeed.mockReturnValue(noDataFeed(true));
    mockUseSilentBoomTickerCounts.mockReturnValue({
      data: null,
      loading: true,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    renderSection();
    expect(screen.getByText('Loading silent-boom feed…')).toBeInTheDocument();
    expect(screen.queryByText('ticker')).not.toBeInTheDocument();
  });

  it('shows the empty state, with a zero total, when the feed has no data and is not loading', () => {
    mockUseSilentBoomFeed.mockReturnValue(noDataFeed(false));
    mockUseSilentBoomTickerCounts.mockReturnValue({
      data: null,
      loading: false,
      error: null,
      fetchedAt: null,
      refresh: vi.fn(),
    });
    renderSection();
    // The empty state and the alerts view (where the pager lives) are two arms
    // of one ternary, so finding the empty state is also the proof that no
    // pager is on screen.
    expect(screen.getByTestId('silent-boom-empty-state')).toHaveTextContent(
      `No silent-boom alerts on ${TODAY_ET}`,
    );
    expect(screen.getByTestId('day-banner')).toHaveAttribute('data-total', '0');
  });

  it('prints page 1, not NaN, when the feed loses its data on a page past the first', () => {
    // Page 0 has data and a next page; every later page has no data yet.
    mockUseSilentBoomFeed.mockImplementation(({ page }: { page: number }) =>
      page > 0
        ? noDataFeed(false)
        : feedResult({
            alerts: [makeAlert()],
            total: 120,
            hasMore: true,
          }),
    );
    renderSection();
    pickDate(PAST);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    const recovery = screen.getByTestId('silent-boom-past-last-page');
    // "page 1" is the `offset ?? 0` fallback's value (the ordinal comes from
    // the feed's offset, not from the page the user is on), not a requirement;
    // the NaN check is what guards the fallback.
    expect(recovery).toHaveTextContent(/No alerts on page 1 /);
    expect(recovery).not.toHaveTextContent('NaN');
  });
});

// ============================================================
// Pager and the past-last-page recovery
// ============================================================

describe('SilentBoomSection controls: pager', () => {
  it('steps to the next page and back with the prev and next buttons', () => {
    mockUseSilentBoomFeed.mockReturnValue(
      feedResult({ alerts: [makeAlert()], total: 120, hasMore: true }),
    );
    renderSection();
    pickDate(PAST);
    const prev = screen.getByRole('button', { name: 'Previous page' });
    const next = screen.getByRole('button', { name: 'Next page' });
    expect(prev).toBeDisabled();
    expect(lastFeedArgs().page).toBe(0);

    fireEvent.click(next);
    expect(lastFeedArgs().page).toBe(1);
    expect(prev).toBeEnabled();

    fireEvent.click(prev);
    expect(lastFeedArgs().page).toBe(0);
    expect(prev).toBeDisabled();
  });

  it('jumps back to page 1 from the past-last-page recovery', () => {
    // Page 0 has one alert and a next page; every later page is empty.
    mockUseSilentBoomFeed.mockImplementation(({ page }: { page: number }) =>
      page > 0
        ? feedResult({ alerts: [], total: 100, hasMore: false })
        : feedResult({
            alerts: [makeAlert({ optionChainId: 'PAGE0-ALERT' })],
            total: 100,
            hasMore: true,
          }),
    );
    renderSection();
    pickDate(PAST);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(lastFeedArgs().page).toBe(1);
    expect(
      screen.getByTestId('silent-boom-past-last-page'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /jump to page 1/i }));
    expect(lastFeedArgs().page).toBe(0);
    expect(
      screen.queryByTestId('silent-boom-past-last-page'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId('silent-boom-row-PAGE0-ALERT'),
    ).toBeInTheDocument();
  });
});

// ============================================================
// Numeric floors
// ============================================================

describe('SilentBoomSection controls: min DTE and min premium', () => {
  it.each([
    ['Minimum DTE', 'minDte', 3],
    ['Minimum premium in thousands of dollars', 'minPremium', 3000],
  ] as const)(
    'ignores a negative number typed into %s',
    (label, feedKey, validFeedValue) => {
      renderSection();
      const input = screen.getByLabelText<HTMLInputElement>(label);

      fireEvent.change(input, { target: { value: '-3' } });
      expect(input.value).toBe('');
      expect(feedCalls().every((args) => args[feedKey] === 0)).toBe(true);

      // A valid number is taken, so the rejection above is not a dead input.
      fireEvent.change(input, { target: { value: '3' } });
      expect(input.value).toBe('3');
      expect(lastFeedArgs()[feedKey]).toBe(validFeedValue);

      // And a later negative leaves it where it was.
      fireEvent.change(input, { target: { value: '-3' } });
      expect(input.value).toBe('3');
      expect(lastFeedArgs()[feedKey]).toBe(validFeedValue);
    },
  );
});

// ============================================================
// Hide counter-flow: the flat (delta 0) case
// ============================================================

describe('SilentBoomSection controls: hide counter-flow with a flat fire-time flow', () => {
  const FLAT = 5_000_000;
  const flatAlert = (side: 'C' | 'P') =>
    makeAlert({
      id: 1,
      optionChainId: 'FLAT',
      optionType: side,
      tickerCumNcpAtFire: FLAT,
      tickerCumNppAtFire: FLAT,
    });

  it.each([
    // A call is counter-flow when NCP < NPP, a put when NCP > NPP.
    { side: 'C', counterNcp: 1_000_000, counterNpp: 5_000_000 },
    { side: 'P', counterNcp: 5_000_000, counterNpp: 1_000_000 },
  ] as const)(
    'keeps a $side row whose NCP equals its NPP and does not count it as hidden',
    ({ side, counterNcp, counterNpp }) => {
      const counter = makeAlert({
        id: 2,
        optionChainId: 'COUNTER',
        optionType: side,
        tickerCumNcpAtFire: counterNcp,
        tickerCumNppAtFire: counterNpp,
      });
      mockUseSilentBoomFeed.mockReturnValue(
        feedResult({ alerts: [flatAlert(side), counter], total: 2 }),
      );
      renderSection();
      const chip = screen.getByTestId('silent-boom-hide-counter-flow-chip');
      fireEvent.click(chip);

      expect(screen.getByTestId('silent-boom-row-FLAT')).toBeInTheDocument();
      expect(
        screen.queryByTestId('silent-boom-row-COUNTER'),
      ).not.toBeInTheDocument();
      // One hidden, not two: the flat row is not counted.
      expect(chip).toHaveTextContent(/hide counter-flow\s*−1$/);
      expect(screen.getByText('(1 counter-flow hidden)')).toBeInTheDocument();
    },
  );

  it.each(['C', 'P'] as const)(
    'reports nothing hidden when the only %s row is flat',
    (side) => {
      mockUseSilentBoomFeed.mockReturnValue(
        feedResult({ alerts: [flatAlert(side)], total: 1 }),
      );
      renderSection();
      const chip = screen.getByTestId('silent-boom-hide-counter-flow-chip');
      fireEvent.click(chip);

      expect(chip).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('silent-boom-row-FLAT')).toBeInTheDocument();
      expect(chip).toHaveTextContent(/hide counter-flow$/);
      expect(screen.queryByText(/counter-flow hidden/)).not.toBeInTheDocument();
    },
  );
});

// ============================================================
// Hide counter-flow: a snapshot missing one side
// ============================================================

describe('SilentBoomSection controls: hide counter-flow with only one side of the fire-time flow', () => {
  // Treated as zero, the present side alone would make each of these a
  // counter-flow row: a missing NCP reads as a negative delta (a call
  // against it), a missing NPP as a positive one (a put against it).
  // The section must treat the snapshot as missing instead.
  it.each([
    { side: 'C', ncp: null, npp: 5_000_000 },
    { side: 'P', ncp: null, npp: 5_000_000 },
    { side: 'C', ncp: 5_000_000, npp: null },
    { side: 'P', ncp: 5_000_000, npp: null },
  ] as const)(
    'keeps a $side row with NCP $ncp and NPP $npp, and does not count it as hidden',
    ({ side, ncp, npp }) => {
      const oneSided = makeAlert({
        id: 1,
        optionChainId: 'ONE-SIDED',
        optionType: side,
        tickerCumNcpAtFire: ncp,
        tickerCumNppAtFire: npp,
      });
      // The counter-flow row for this side: a call with NCP below NPP, a put
      // with NCP above it.
      const counter = makeAlert({
        id: 2,
        optionChainId: 'COUNTER',
        optionType: side,
        tickerCumNcpAtFire: side === 'C' ? 1_000_000 : 5_000_000,
        tickerCumNppAtFire: side === 'C' ? 5_000_000 : 1_000_000,
      });
      mockUseSilentBoomFeed.mockReturnValue(
        feedResult({ alerts: [oneSided, counter], total: 2 }),
      );
      renderSection();
      const chip = screen.getByTestId('silent-boom-hide-counter-flow-chip');
      fireEvent.click(chip);

      expect(
        screen.getByTestId('silent-boom-row-ONE-SIDED'),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId('silent-boom-row-COUNTER'),
      ).not.toBeInTheDocument();
      // One hidden, not two: the one-sided row is not counted.
      expect(chip).toHaveTextContent(/hide counter-flow\s*−1$/);
      expect(screen.getByText('(1 counter-flow hidden)')).toBeInTheDocument();
    },
  );
});

// ============================================================
// The grouping projection
// ============================================================

describe('SilentBoomSection controls: grouping projection', () => {
  it('sorts a row whose bucket time does not parse after the valid one', () => {
    // The feed hands the unparseable row first. It must not lead the group.
    const bad = makeAlert({
      id: 1,
      optionChainId: 'BAD-TIME',
      bucketCt: 'not-a-date',
    });
    const good = makeAlert({
      id: 2,
      optionChainId: 'GOOD-TIME',
      bucketCt: '2026-05-08T14:30:00.000Z',
    });
    mockUseSilentBoomFeed.mockReturnValue(
      feedResult({ alerts: [bad, good], total: 2 }),
    );
    renderSection();
    pickDate(PAST);
    expect(rowIds()).toEqual([
      'silent-boom-row-GOOD-TIME',
      'silent-boom-row-BAD-TIME',
    ]);
  });

  it('hands each group its cluster-strike count only when the row is a suspicious cluster', () => {
    const cluster = makeAlert({
      id: 1,
      optionChainId: 'CLUSTER-4',
      underlyingSymbol: 'AAPL',
      suspiciousCluster: true,
      clusterStrikeCount: 4,
    });
    const clusterNoCount = makeAlert({
      id: 2,
      optionChainId: 'CLUSTER-NONE',
      underlyingSymbol: 'TSLA',
      suspiciousCluster: true,
    });
    const notCluster = makeAlert({
      id: 3,
      optionChainId: 'NOT-CLUSTER',
      underlyingSymbol: 'MSFT',
      suspiciousCluster: false,
      clusterStrikeCount: 7,
    });
    mockUseSilentBoomFeed.mockReturnValue(
      feedResult({ alerts: [cluster, clusterNoCount, notCluster], total: 3 }),
    );
    renderSection();
    expect(screen.getByTestId('silent-boom-group-AAPL')).toHaveAttribute(
      'data-cluster-strikes',
      '4',
    );
    expect(screen.getByTestId('silent-boom-group-TSLA')).toHaveAttribute(
      'data-cluster-strikes',
      '0',
    );
    expect(screen.getByTestId('silent-boom-group-MSFT')).toHaveAttribute(
      'data-cluster-strikes',
      '0',
    );
  });
});

// ============================================================
// Per-ticker expanded map: read, toggle, persist
// ============================================================

describe('SilentBoomSection controls: expanded-ticker map', () => {
  const STORAGE_KEY = 'silent-boom-ticker-expanded';
  const storedMap = (): unknown =>
    JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null');

  it.each([
    {
      name: 'an object: boolean values are kept, other values dropped',
      stored: '{"AAPL":true,"TSLA":false,"MSFT":"yes"}',
      expanded: 'true',
      persisted: { AAPL: true, TSLA: false },
    },
    {
      name: 'an array',
      stored: '[true]',
      expanded: 'false',
      persisted: {},
    },
    {
      name: 'null',
      stored: 'null',
      expanded: 'false',
      persisted: {},
    },
    {
      name: 'a number',
      stored: '42',
      expanded: 'false',
      persisted: {},
    },
    {
      name: 'text that is not JSON',
      stored: '{not json',
      expanded: 'false',
      persisted: {},
    },
  ])('reads $name', ({ stored, expanded, persisted }) => {
    window.localStorage.setItem(STORAGE_KEY, stored);
    mockUseSilentBoomFeed.mockReturnValue(
      feedResult({ alerts: [makeAlert()], total: 1 }),
    );
    renderSection();
    expect(screen.getByTestId('silent-boom-group-AAPL')).toHaveAttribute(
      'data-expanded',
      expanded,
    );
    expect(storedMap()).toEqual(persisted);
  });

  it('starts closed and persists each toggle of a ticker group', () => {
    mockUseSilentBoomFeed.mockReturnValue(
      feedResult({ alerts: [makeAlert()], total: 1 }),
    );
    renderSection();
    const group = screen.getByTestId('silent-boom-group-AAPL');
    expect(group).toHaveAttribute('data-expanded', 'false');
    expect(storedMap()).toEqual({});

    fireEvent.click(screen.getByTestId('toggle-AAPL'));
    expect(group).toHaveAttribute('data-expanded', 'true');
    expect(storedMap()).toEqual({ AAPL: true });

    fireEvent.click(screen.getByTestId('toggle-AAPL'));
    expect(group).toHaveAttribute('data-expanded', 'false');
    expect(storedMap()).toEqual({ AAPL: false });
  });
});

// ============================================================
// Ticker chip strip
// ============================================================

describe('SilentBoomSection controls: ticker chips', () => {
  const tickerRow = (): HTMLElement => {
    const row = screen.getByText('ticker').parentElement;
    if (row === null) throw new Error('the ticker label has no row');
    return row;
  };

  it('clears the ticker filter with the all chip', () => {
    setCounts([
      { ticker: 'AAPL', count: 2 },
      { ticker: 'TSLA', count: 1 },
    ]);
    renderSection();
    pickDate(PAST);
    expect(lastFeedArgs().ticker).toBeNull();

    fireEvent.click(screen.getByTitle('Filter to AAPL only (2 alerts today)'));
    expect(lastFeedArgs().ticker).toBe('AAPL');

    fireEvent.click(within(tickerRow()).getByRole('button', { name: 'all' }));
    expect(lastFeedArgs().ticker).toBeNull();
  });

  it('keeps a chip for a filtered ticker the counts no longer list, and clears the filter from it', () => {
    setCounts([{ ticker: 'AAPL', count: 2 }]);
    const { rerender } = renderSection();
    pickDate(PAST);
    fireEvent.click(screen.getByTitle('Filter to AAPL only (2 alerts today)'));
    expect(lastFeedArgs().ticker).toBe('AAPL');

    // The counts now omit AAPL, so only the stale-filter chip can clear it.
    setCounts([]);
    rerender(<SilentBoomSection marketOpen={false} />);
    const stale = screen.getByTitle(
      'Filter active but no alerts for this ticker in the current view — click to clear',
    );
    expect(stale).toHaveTextContent(/^AAPL 0$/);

    fireEvent.click(stale);
    expect(lastFeedArgs().ticker).toBeNull();
    expect(
      screen.queryByTitle(
        'Filter active but no alerts for this ticker in the current view — click to clear',
      ),
    ).not.toBeInTheDocument();
  });
});

// ============================================================
// The 5-minute bucket scrubber
// ============================================================

describe('SilentBoomSection controls: bucket scrubber', () => {
  const bucketSelect = () =>
    screen.getByLabelText<HTMLSelectElement>(
      /jump to a specific 5-min bucket/i,
    );
  const forwardButton = () =>
    screen.getByRole('button', { name: 'Step forward one 5-min bucket' });
  const liveChip = () => screen.getByRole('button', { name: 'Live' });

  it('seeds a forward step from the first bucket of the session when none is picked', () => {
    renderSection();
    expect(bucketSelect().value).toBe('');
    expect(screen.queryByText('(5-min)')).not.toBeInTheDocument();

    fireEvent.click(forwardButton());
    // 08:30 CT is the session open; one step forward from it is 08:35 CT.
    expect(bucketSelect().value).toBe('2026-06-15T13:35:00.000Z');
    expect(screen.getByText('(5-min)')).toBeInTheDocument();
    expect(liveChip()).toHaveAttribute('aria-pressed', 'false');
  });

  it('picks a bucket from the select and clears it again', () => {
    renderSection();
    fireEvent.change(bucketSelect(), {
      target: { value: '2026-06-15T14:30:00.000Z' },
    });
    expect(bucketSelect().value).toBe('2026-06-15T14:30:00.000Z');
    expect(screen.getByText('(5-min)')).toBeInTheDocument();
    expect(liveChip()).toHaveAttribute('aria-pressed', 'false');

    fireEvent.change(bucketSelect(), { target: { value: '' } });
    expect(bucketSelect().value).toBe('');
    expect(screen.queryByText('(5-min)')).not.toBeInTheDocument();
    expect(liveChip()).toHaveAttribute('aria-pressed', 'true');
  });

  it('disables the forward step on the current open bucket and says why', () => {
    renderSection();
    // The clock is pinned to 12:00 CT, so 17:00Z is the latest bucket today.
    fireEvent.change(bucketSelect(), {
      target: { value: '2026-06-15T17:00:00.000Z' },
    });
    expect(forwardButton()).toBeDisabled();
    expect(forwardButton()).toHaveAttribute(
      'title',
      'Cannot step past the current bucket',
    );
  });

  it('grows the select to the next bucket when 30 s tick over a bucket boundary', () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    // 17:04:40Z: the next 30 s tick lands at 17:05:10Z, in the next bucket.
    vi.setSystemTime(new Date('2026-06-15T17:04:40Z'));
    renderSection();
    const lastOption = () =>
      within(bucketSelect()).getAllByRole('option').at(-1)?.textContent;
    expect(lastOption()).toBe('12:00');
    expect(bucketSelect().title).toContain('(12:00)');

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(lastOption()).toBe('12:05');
    expect(bucketSelect().title).toContain('(12:05)');
  });

  it.each([
    { count: 1, expected: /^1 alert in 09:30 CT bucket/ },
    { count: 2, expected: /^2 alerts in 09:30 CT bucket/ },
  ])(
    'counts $count alert(s) in the picked bucket with the right plural',
    ({ count, expected }) => {
      const alerts = Array.from({ length: count }, (_, i) =>
        makeAlert({
          id: i + 1,
          optionChainId: `BUCKET-${i}`,
          bucketCt: '2026-06-15T14:30:00.000Z',
        }),
      );
      mockUseSilentBoomFeed.mockReturnValue(
        feedResult({ alerts, total: count }),
      );
      renderSection();
      fireEvent.change(bucketSelect(), {
        target: { value: '2026-06-15T14:30:00.000Z' },
      });
      expect(screen.getByText(/alerts? in/)).toHaveTextContent(expected);
    },
  );
});

// ============================================================
// Hidden counts while a bucket is scrubbed
// ============================================================

describe('SilentBoomSection controls: hidden counts while a bucket is scrubbed', () => {
  // The "−N" on a hide chip, and the "(N … hidden)" note in the header, count
  // what the chip removes from the whole page. With a 5-minute bucket picked
  // they read nothing: the bucket filter has already cut the list, and the
  // header counts the bucket's rows instead. Each case turns a filter on in the
  // live view, where its count shows, then picks the bucket and expects it gone.
  const BUCKET = '2026-06-15T14:30:00.000Z';
  // Strike 200 against a spot of 190 is an out-of-the-money call, so the OTM
  // case keeps it; it is no ghost print, not gated, and has no fire-time flow.
  const kept = makeAlert({
    id: 1,
    optionChainId: 'KEPT',
    bucketCt: BUCKET,
    underlyingPriceAtSpike: 190,
  });
  const hiddenBy = (overrides: Parameters<typeof makeAlert>[0]) =>
    makeAlert({
      id: 2,
      optionChainId: 'HIDDEN',
      bucketCt: BUCKET,
      underlyingPriceAtSpike: 190,
      ...overrides,
    });

  it.each([
    {
      filter: 'hide ghosts',
      // A ghost print is baselineVolume <= 50 with spikeRatio >= 100.
      hidden: hiddenBy({ baselineVolume: 10, spikeRatio: 150 }),
      chip: () => screen.getByRole('button', { name: /^hide ghosts/ }),
      note: '(1 ghost prints hidden)',
    },
    {
      filter: 'hide counter-trend',
      hidden: hiddenBy({ directionGated: true }),
      chip: () => screen.getByTestId('silent-boom-hide-gated-chip'),
      note: '(1 counter-trend hidden)',
    },
    {
      filter: 'hide counter-flow',
      // A call whose NCP sits below its NPP is counter-flow.
      hidden: hiddenBy({
        tickerCumNcpAtFire: 1_000_000,
        tickerCumNppAtFire: 5_000_000,
      }),
      chip: () => screen.getByTestId('silent-boom-hide-counter-flow-chip'),
      note: '(1 counter-flow hidden)',
    },
    {
      filter: 'OTM',
      // No spot snapshot: the moneyness filter drops it and counts it.
      hidden: hiddenBy({ underlyingPriceAtSpike: null }),
      chip: () => screen.getByTestId('silent-boom-moneyness-otm-chip'),
      // The moneyness chip has no note in the header.
      note: null,
    },
  ])(
    'reads no $filter count once a bucket is picked',
    ({ hidden, chip, note }) => {
      mockUseSilentBoomFeed.mockReturnValue(
        feedResult({ alerts: [kept, hidden], total: 2 }),
      );
      renderSection();
      fireEvent.click(chip());

      // Live: the filter hides the row and counts it.
      expect(screen.getByTestId('silent-boom-row-KEPT')).toBeInTheDocument();
      expect(screen.queryByTestId('silent-boom-row-HIDDEN')).toBeNull();
      expect(chip()).toHaveTextContent(/−1$/);
      if (note !== null) {
        expect(screen.getByText(note)).toBeInTheDocument();
      }

      fireEvent.change(
        screen.getByLabelText(/jump to a specific 5-min bucket/i),
        { target: { value: BUCKET } },
      );

      // Scrubbed: the filter still hides the row, and the count is gone.
      expect(screen.getByText('(5-min)')).toBeInTheDocument();
      expect(screen.getByTestId('silent-boom-row-KEPT')).toBeInTheDocument();
      expect(screen.queryByTestId('silent-boom-row-HIDDEN')).toBeNull();
      expect(chip()).not.toHaveTextContent(/−\d/);
      if (note !== null) {
        expect(screen.queryByText(note)).not.toBeInTheDocument();
      }
    },
  );
});

// ============================================================
// Header notes
// ============================================================

describe('SilentBoomSection controls: header burst note', () => {
  it('prints the grey burst filter note in grey', () => {
    mockUseSilentBoomFeed.mockReturnValue(
      feedResult({ alerts: [makeAlert()], total: 1 }),
    );
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: '⚪ <20×' }));
    expect(screen.getByText('grey burst only')).toHaveClass('text-neutral-400');
  });
});

// ============================================================
// Export links
// ============================================================

describe('SilentBoomSection controls: export links', () => {
  const paramsOf = (name: RegExp): Record<string, string> => {
    const href = screen.getByRole('link', { name }).getAttribute('href');
    if (href === null) throw new Error('the export link has no href');
    const url = new URL(href, 'http://localhost');
    expect(url.pathname).toBe('/api/silent-boom-export');
    return Object.fromEntries(url.searchParams);
  };

  it('carries every active filter, and no dte, on the filtered link', () => {
    setCounts([{ ticker: 'AAPL', count: 2 }]);
    renderSection();
    pickDate(PAST);
    fireEvent.click(screen.getByTitle('Filter to AAPL only (2 alerts today)'));
    fireEvent.click(screen.getByRole('button', { name: 'calls' }));
    fireEvent.click(screen.getByRole('button', { name: '🔥🔥 Tier 2+' }));
    fireEvent.click(screen.getByRole('button', { name: 'MID' }));
    fireEvent.click(screen.getByRole('button', { name: '🔴 ≥50×' }));
    fireEvent.click(screen.getByRole('button', { name: '90-95%' }));

    expect(paramsOf(/⤓ filtered/)).toEqual({
      date: PAST,
      ticker: 'AAPL',
      optionType: 'C',
      minVolOi: '0.5',
      minScore: '8',
      tod: 'MID',
      burst: 'red',
      askPctBand: '90-95',
    });
  });

  it('carries only the date on the all link, whatever the filters', () => {
    renderSection();
    pickDate(PAST);
    fireEvent.click(screen.getByRole('button', { name: 'calls' }));
    expect(paramsOf(/⤓ all/)).toEqual({ date: PAST });
  });
});

// ============================================================
// Conviction: multi-leg legs count as one fire
// ============================================================

// Owner decision 2026-12-09 ("exclude multi-leg"). The section's row mapper
// hands each alert's `anchorLegKind` to the grouping hook, which counts the legs
// of one multi-leg order (the same bucket) as one fire. These render the real
// hook and mapper; the stubbed group shows the `conviction` flag it gets.
describe('SilentBoomSection controls: multi-leg legs count as one fire for conviction', () => {
  const alertAt = (
    id: number,
    strike: number,
    anchorLegKind: 'single' | 'multi_leg',
  ) =>
    makeAlert({
      id,
      optionChainId: `AAPL-${id}`,
      strike,
      anchorLegKind,
      bucketCt: '2026-05-08T14:30:00Z',
    });

  it('flags no conviction for the three legs of one multi-leg order', () => {
    const alerts = [
      alertAt(1, 200, 'multi_leg'),
      alertAt(2, 205, 'multi_leg'),
      alertAt(3, 210, 'multi_leg'),
    ];
    mockUseSilentBoomFeed.mockReturnValue(feedResult({ alerts, total: 3 }));
    renderSection();
    expect(screen.getByTestId('silent-boom-group-AAPL')).toHaveAttribute(
      'data-conviction',
      'false',
    );
  });

  it('flags conviction for three separate single alerts in the same bucket', () => {
    const alerts = [
      alertAt(1, 200, 'single'),
      alertAt(2, 205, 'single'),
      alertAt(3, 210, 'single'),
    ];
    mockUseSilentBoomFeed.mockReturnValue(feedResult({ alerts, total: 3 }));
    renderSection();
    expect(screen.getByTestId('silent-boom-group-AAPL')).toHaveAttribute(
      'data-conviction',
      'true',
    );
  });
});
