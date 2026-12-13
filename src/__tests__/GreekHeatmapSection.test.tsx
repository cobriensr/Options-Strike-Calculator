/**
 * GreekHeatmapSection unit tests — covers the rebuilt layout: ticker
 * dropdown, date picker, top-5 callout chips (with scroll-to-strike),
 * full-chain heatmap table with color-coded cells, and the
 * loading / error / empty states. The data hook is mocked so tests
 * never touch fetch; the rest of the sub-tree renders with real markup
 * so the integration stays meaningful.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import type {
  GreekHeatmapResponse,
  GreekHeatmapTopStrike,
} from '../hooks/useGreekHeatmap';

const { mockUseGreekHeatmap, mockRefresh } = vi.hoisted(() => ({
  mockUseGreekHeatmap: vi.fn(),
  mockRefresh: vi.fn(),
}));

vi.mock('../hooks/useGreekHeatmap', () => ({
  useGreekHeatmap: mockUseGreekHeatmap,
}));

import { GreekHeatmapSection } from '../components/GreekHeatmap';
import {
  genericElementsWithAriaLabel,
  srHintText,
  titledGenericsWithoutHint,
} from './helpers/aria';

function makeStrike(
  strike: number,
  netGamma: number,
  netCharm: number,
  netVanna: number,
): GreekHeatmapTopStrike {
  return {
    strike,
    callGammaOi: netGamma > 0 ? netGamma : 0,
    putGammaOi: netGamma < 0 ? netGamma : 0,
    netGamma,
    callCharmOi: netCharm,
    putCharmOi: 0,
    netCharm,
    callVannaOi: netVanna,
    putVannaOi: 0,
    netVanna,
  };
}

function makeData(
  overrides: Partial<GreekHeatmapResponse> = {},
): GreekHeatmapResponse {
  const topStrikes = [
    makeStrike(560, 200_000, 5_000, 800),
    makeStrike(562.5, 100_000, 2_500, 400),
    makeStrike(565, 150_000, 3_000, 500),
    makeStrike(570, -50_000, -1_000, -200),
    makeStrike(555, 80_000, 1_500, 300),
  ];
  return {
    ticker: 'SPY',
    date: '2026-05-15',
    at: null,
    asOf: '2026-05-15T16:30:00Z',
    underlyingPrice: 562.5,
    atmStrike: 562.5,
    regime: 'Long Γ',
    netGexK: 1591.2,
    chainStrikes: topStrikes,
    topStrikes,
    intradayRange: {
      min: '2026-05-15T13:30:00Z',
      max: '2026-05-15T16:30:00Z',
      count: 181,
    },
    netFlow: {
      cumulativeCallPrem: 1716,
      cumulativeCallVol: 6,
      cumulativePutPrem: 1990,
      cumulativePutVol: 17,
      asOf: '2026-05-15T16:30:01Z',
    },
    ...overrides,
  };
}

describe('GreekHeatmapSection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockUseGreekHeatmap.mockReturnValue({
      data: makeData(),
      loading: false,
      error: null,
      refresh: mockRefresh,
    });
  });

  it('renders the section title', () => {
    render(<GreekHeatmapSection marketOpen={false} />);
    expect(
      screen.getByRole('heading', { name: /0dte greek heatmap/i }),
    ).toBeInTheDocument();
  });

  it('shows the underlying price chip, saying what the price is in a hidden hint', () => {
    const { container } = render(<GreekHeatmapSection marketOpen={true} />);
    const price = screen.getByText('$562.50');
    expect(price).toBeInTheDocument();
    // The chip is a bare span: it names its price with a SrHint, not an
    // aria-label (ARIA 1.2 prohibits naming a generic element).
    const chip = price.parentElement as HTMLElement;
    expect(srHintText(chip)).toBe('current price');
    expect(chip).not.toHaveAttribute('aria-label');
    expect(genericElementsWithAriaLabel(container)).toEqual([]);
  });

  it('shows the snapshot time with a hidden hint saying what it is, and leaves no titled generic element without a hint', () => {
    const { container } = render(<GreekHeatmapSection marketOpen={true} />);
    const badge = screen.getByText(/^as of \d/);
    expect(srHintText(badge)).toBe('snapshot time, Central Time');
    expect(badge).toHaveAttribute('title', 'Snapshot timestamp (Central Time)');
    expect(titledGenericsWithoutHint(container)).toEqual([]);
  });

  it('shows the Long Γ regime chip with magnitude scaled to M/B', () => {
    const { container } = render(<GreekHeatmapSection marketOpen={true} />);
    expect(screen.getByText('Long Γ')).toBeInTheDocument();
    // netGexK = 1591.2 (thousands of dollars = $1.59M) renders as $1.6M.
    expect(screen.getByText('+$1.6M')).toBeInTheDocument();
    const chip = screen.getByText('Long Γ').parentElement as HTMLElement;
    expect(srHintText(chip)).toBe('dealer regime and net GEX');
    expect(chip).not.toHaveAttribute('aria-label');
    expect(genericElementsWithAriaLabel(container)).toEqual([]);
  });

  it('shows an image-role dash named "Regime unavailable" when the regime is unknown', () => {
    mockUseGreekHeatmap.mockReturnValue({
      data: makeData({ regime: null, netGexK: null }),
      loading: false,
      error: null,
      refresh: mockRefresh,
    });
    const { container } = render(<GreekHeatmapSection marketOpen={true} />);
    expect(
      screen.getByRole('img', { name: 'Regime unavailable' }),
    ).toHaveTextContent('—');
    expect(screen.queryByText('Long Γ')).not.toBeInTheDocument();
    expect(genericElementsWithAriaLabel(container)).toEqual([]);
  });

  it('renders the ticker dropdown with SPY selected by default', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    const select = screen.getByLabelText(
      /heatmap ticker/i,
    ) as HTMLSelectElement;
    expect(select.value).toBe('SPY');
    // A few representative options should be present.
    expect(Array.from(select.options).map((o) => o.value)).toEqual(
      expect.arrayContaining(['SPY', 'TSLA', 'NVDA']),
    );
  });

  it('switches the active ticker via the dropdown', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    const select = screen.getByLabelText(
      /heatmap ticker/i,
    ) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'TSLA' } });
    expect(select.value).toBe('TSLA');
    const lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
      | { ticker: string }
      | undefined;
    expect(lastCall?.ticker).toBe('TSLA');
  });

  it('renders the date picker bounded to the last 90 days', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    const dateInput = screen.getByLabelText(
      /heatmap expiry date/i,
    ) as HTMLInputElement;
    expect(dateInput.type).toBe('date');
    expect(dateInput.min).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(dateInput.max).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('passes a historical date to the hook when the user picks one', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    const dateInput = screen.getByLabelText(
      /heatmap expiry date/i,
    ) as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2026-04-01' } });
    const lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
      | { date?: string; enabled: boolean }
      | undefined;
    expect(lastCall?.date).toBe('2026-04-01');
    // Polling disabled when viewing a historical date.
    expect(lastCall?.enabled).toBe(false);
  });

  it('shows a Historical badge when not viewing today', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    const dateInput = screen.getByLabelText(
      /heatmap expiry date/i,
    ) as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2026-04-01' } });
    expect(screen.getByText(/historical/i)).toBeInTheDocument();
  });

  it('renders top-5 callout chips above the heatmap', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(screen.getByText(/top gex/i)).toBeInTheDocument();
    // Each chip has the strike value as a button label.
    expect(
      screen.getByRole('button', { name: /jump to strike 560/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /jump to strike 565/i }),
    ).toBeInTheDocument();
  });

  it('clicking a top-strikes chip highlights the corresponding heatmap row', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    const chip = screen.getByRole('button', { name: /jump to strike 565/i });
    fireEvent.click(chip);
    const row = document.getElementById('heatmap-strike-565');
    expect(row).not.toBeNull();
    expect(row!.className).toContain('ring-amber-400');
  });

  it('renders the full-chain heatmap rows with strike values', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    // ATM badge only appears in the heatmap table, and spells itself out in
    // a hidden hint rather than an aria-label on its bare span.
    const atmBadge = screen.getByText('ATM');
    expect(atmBadge).toBeInTheDocument();
    expect(srHintText(atmBadge)).toBe('at the money');
    expect(atmBadge).not.toHaveAttribute('aria-label');
    // Strike values appear in BOTH the callout chips AND the heatmap
    // rows — assert by row id to avoid ambiguity. Non-integer strikes
    // (e.g. 562.5) use `_` instead of `.` so the id is selector-safe.
    expect(document.getElementById('heatmap-strike-562_5')).not.toBeNull();
    expect(document.getElementById('heatmap-strike-560')).not.toBeNull();
    expect(document.getElementById('heatmap-strike-570')).not.toBeNull();
  });

  it('positions the heatmap scroller so hidden hints in its rows stay inside it', () => {
    // overflow-y-auto also scrolls sideways (overflow-x computes to auto),
    // and the ATM badge's SrHint is position: absolute with no offsets. Only
    // a positioned scroller contains and clips it.
    render(<GreekHeatmapSection marketOpen={true} />);
    const scroller = document
      .getElementById('heatmap-strike-560')!
      .closest('.overflow-y-auto');
    expect(scroller).toHaveClass('relative');
  });

  it('renders the net-flow row labels', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(screen.getByText('NCP')).toBeInTheDocument();
    expect(screen.getByText('NPP')).toBeInTheDocument();
    expect(screen.getByText('Total')).toBeInTheDocument();
  });

  // Each value is a bare span whose title is mouse-only, so it says what the
  // number is in a hidden hint after it, with the contract count the title
  // carries. The visible text and the titles stay as they were.
  describe('net-flow values', () => {
    /** The value span under a net-flow label ("NCP", "NPP" or "Total"). */
    const valueUnder = (label: string, shown: string) =>
      within(screen.getByText(label).parentElement as HTMLElement).getByText(
        shown,
      );

    it('says what each value is in a hidden hint, and keeps the titles', () => {
      // Fixture: call 1,716 over 6 contracts, put 1,990 over 17.
      const { container } = render(<GreekHeatmapSection marketOpen={true} />);

      const ncp = valueUnder('NCP', '$1.7K');
      expect(srHintText(ncp)).toBe('net call premium, 6 contracts');
      expect(ncp).toHaveAttribute('title', 'Net call premium · 6 contracts');

      const npp = valueUnder('NPP', '$2.0K');
      expect(srHintText(npp)).toBe('net put premium, 17 contracts');
      expect(npp).toHaveAttribute('title', 'Net put premium · 17 contracts');

      // Total is NCP minus NPP: 1,716 - 1,990 = -274, so puts lead.
      const total = valueUnder('Total', '-$274');
      expect(srHintText(total)).toBe('net call premium minus net put premium');
      expect(total).toHaveAttribute('title', 'NCP - NPP');

      for (const value of [ncp, npp, total]) {
        expect(value).not.toHaveAttribute('aria-label');
      }
      expect(titledGenericsWithoutHint(container)).toEqual([]);
    });

    it('formats a large contract count the same way in the hint as in the title', () => {
      mockUseGreekHeatmap.mockReturnValue({
        data: makeData({
          netFlow: {
            cumulativeCallPrem: 2_500_000,
            cumulativeCallVol: 12_345,
            cumulativePutPrem: -750_000,
            cumulativePutVol: 6_789,
            asOf: '2026-05-15T16:30:01Z',
          },
        }),
        loading: false,
        error: null,
        refresh: mockRefresh,
      });
      render(<GreekHeatmapSection marketOpen={true} />);

      const calls = (12_345).toLocaleString();
      const puts = (6_789).toLocaleString();
      const ncp = valueUnder('NCP', '$2.50M');
      expect(srHintText(ncp)).toBe(`net call premium, ${calls} contracts`);
      expect(ncp).toHaveAttribute(
        'title',
        `Net call premium · ${calls} contracts`,
      );
      const npp = valueUnder('NPP', '-$750.0K');
      expect(srHintText(npp)).toBe(`net put premium, ${puts} contracts`);
      expect(npp).toHaveAttribute(
        'title',
        `Net put premium · ${puts} contracts`,
      );
      // The total is the same sentence whichever way it points.
      // 2,500,000 - (-750,000) = 3,250,000.
      expect(srHintText(valueUnder('Total', '$3.25M'))).toBe(
        'net call premium minus net put premium',
      );
    });

    // Both inputs are ask-side minus bid-side premium, so put buying (NPP
    // up) is bearish and put selling is bullish: the Total is NCP - NPP.
    it.each([
      {
        case: 'calls lead (put selling)',
        call: 1_000_000,
        put: -500_000,
        shown: '$1.50M',
        colorClass: 'text-emerald-400',
      },
      {
        case: 'puts lead (put buying)',
        call: 0,
        put: 1_000_000,
        shown: '-$1.00M',
        colorClass: 'text-rose-400',
      },
      {
        case: 'calls and puts equal',
        call: 400_000,
        put: 400_000,
        shown: '$0',
        colorClass: 'text-neutral-300',
      },
    ])(
      'colors the Total by the sign of NCP - NPP when $case',
      ({ call, put, shown, colorClass }) => {
        mockUseGreekHeatmap.mockReturnValue({
          data: makeData({
            netFlow: {
              cumulativeCallPrem: call,
              cumulativeCallVol: 10,
              cumulativePutPrem: put,
              cumulativePutVol: 10,
              asOf: '2026-05-15T16:30:01Z',
            },
          }),
          loading: false,
          error: null,
          refresh: mockRefresh,
        });
        render(<GreekHeatmapSection marketOpen={true} />);

        const total = valueUnder('Total', shown);
        expect(total).toHaveClass(colorClass);
        for (const other of [
          'text-emerald-400',
          'text-rose-400',
          'text-neutral-300',
        ].filter((c) => c !== colorClass)) {
          expect(total).not.toHaveClass(other);
        }
      },
    );
  });

  it('shows a loading message when data is null and loading is true', () => {
    mockUseGreekHeatmap.mockReturnValue({
      data: null,
      loading: true,
      error: null,
      refresh: mockRefresh,
    });
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(
      screen.getByText(/loading spy .* greek snapshot/i),
    ).toBeInTheDocument();
  });

  it('shows the full error banner only on first-load failure (no data)', () => {
    mockUseGreekHeatmap.mockReturnValue({
      data: null,
      loading: false,
      error: 'HTTP 500',
      stale: false,
      refresh: mockRefresh,
    });
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(screen.getByText(/failed to load heatmap/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('transient first-load failure shows the soft Reconnecting placeholder, NOT the rose banner', () => {
    // HTTP 503 from the endpoint (retryable Neon timeout) with no
    // last-good data: the UI must render a muted, auto-retrying
    // placeholder instead of the alarming rose error card.
    mockUseGreekHeatmap.mockReturnValue({
      data: null,
      loading: false,
      error: 'HTTP 503',
      stale: false,
      transient: true,
      refresh: mockRefresh,
    });
    render(<GreekHeatmapSection marketOpen={true} />);

    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/failed to load heatmap/i),
    ).not.toBeInTheDocument();

    // Retry still wires to refresh.
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('non-transient first-load failure shows the rose banner, NOT the Reconnecting placeholder', () => {
    mockUseGreekHeatmap.mockReturnValue({
      data: null,
      loading: false,
      error: 'HTTP 500',
      stale: false,
      transient: false,
      refresh: mockRefresh,
    });
    render(<GreekHeatmapSection marketOpen={true} />);

    expect(screen.getByText(/failed to load heatmap/i)).toBeInTheDocument();
    expect(screen.queryByText(/reconnecting/i)).not.toBeInTheDocument();
  });

  it('on a stale poll failure shows the stale badge + grid, NOT the error banner', () => {
    // Transient poll failure: error is set but last-good data is preserved
    // and `stale` is true. The grid must stay rendered and the alarming
    // rose error banner must NOT stack over it — instead a muted stale
    // affordance appears (D1 regression fix).
    mockUseGreekHeatmap.mockReturnValue({
      data: makeData(),
      loading: false,
      error: 'poll boom',
      stale: true,
      refresh: mockRefresh,
    });
    render(<GreekHeatmapSection marketOpen={true} />);

    // No full error banner.
    expect(
      screen.queryByText(/failed to load heatmap/i),
    ).not.toBeInTheDocument();

    // Stale badge is shown instead.
    expect(screen.getByText(/stale — last good snapshot/i)).toBeInTheDocument();

    // The grid is still rendered (ATM row present).
    expect(document.getElementById('heatmap-strike-562_5')).not.toBeNull();

    // Stale-badge Retry still wires to refresh.
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  // The failing poll's error text is the strip's title, which is mouse-only:
  // it never reached a screen reader. A hidden hint after the Retry button
  // reads it, outside the button so Retry keeps its name.
  describe('the stale strip', () => {
    const staleStrip = () =>
      screen.getByText(/stale — last good snapshot/i)
        .parentElement as HTMLElement;

    it('reads the poll error in a hidden hint after Retry, and keeps it as the title', () => {
      mockUseGreekHeatmap.mockReturnValue({
        data: makeData(),
        loading: false,
        error: 'poll boom',
        stale: true,
        refresh: mockRefresh,
      });
      const { container } = render(<GreekHeatmapSection marketOpen={true} />);

      const strip = staleStrip();
      expect(strip).toHaveAttribute('title', 'poll boom');
      expect(srHintText(strip)).toBe('poll boom');
      // The hint comes right after the button, and Retry keeps its own name.
      const retry = screen.getByRole('button', { name: 'Retry' });
      expect(retry.nextElementSibling).toBe(strip.lastElementChild);
      expect(strip).not.toHaveAttribute('aria-label');
      expect(titledGenericsWithoutHint(container)).toEqual([]);
    });

    // No error text means nothing to read: a hint would be a bare " — ".
    it.each([
      ['no error text', null],
      ['an empty error string', ''],
    ])('adds no hint when there is %s', (_name, error) => {
      mockUseGreekHeatmap.mockReturnValue({
        data: makeData(),
        loading: false,
        error,
        stale: true,
        refresh: mockRefresh,
      });
      const { container } = render(<GreekHeatmapSection marketOpen={true} />);

      const strip = staleStrip();
      // The title is the error text, so it is absent or empty.
      expect(strip.getAttribute('title') ?? '').toBe('');
      expect(strip.querySelector('.sr-only')).toBeNull();
      expect(srHintText(strip)).toBeNull();
      expect(strip.lastElementChild).toBe(
        screen.getByRole('button', { name: 'Retry' }),
      );
      expect(titledGenericsWithoutHint(container)).toEqual([]);
    });
  });

  it('renders an empty-state hint when chainStrikes is empty and asOf is null', () => {
    mockUseGreekHeatmap.mockReturnValue({
      data: makeData({
        chainStrikes: [],
        topStrikes: [],
        asOf: null,
        atmStrike: null,
      }),
      loading: false,
      error: null,
      refresh: mockRefresh,
    });
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(screen.getByText(/no greek data for spy/i)).toBeInTheDocument();
  });

  it('gates polling on marketOpen + viewing-today', () => {
    render(<GreekHeatmapSection marketOpen={false} />);
    const firstCall = mockUseGreekHeatmap.mock.calls[0]?.[0] as
      | { enabled: boolean }
      | undefined;
    expect(firstCall?.enabled).toBe(false);
  });

  it('renders the minute scrubber in LIVE mode by default', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(
      screen.getByRole('button', { name: /previous minute/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /next minute/i }),
    ).toBeInTheDocument();
    // The chip's visible text already says "Live"; it carries no aria-label.
    const chip = screen.getByText('Live');
    expect(chip).not.toHaveAttribute('aria-label');
    expect(screen.queryByText('Scrubbed')).not.toBeInTheDocument();
  });

  it('disables the scrubber when intradayRange.count <= 1', () => {
    mockUseGreekHeatmap.mockReturnValue({
      data: makeData({
        intradayRange: {
          min: '2026-05-15T20:00:00Z',
          max: '2026-05-15T20:00:00Z',
          count: 1,
        },
      }),
      loading: false,
      error: null,
      refresh: mockRefresh,
    });
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(screen.getByText(/no intraday data/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /previous minute/i }),
    ).not.toBeInTheDocument();
  });

  it('stepping back one minute disables polling and passes `at` to the hook', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    // Default at=null (LIVE) → valueMs = range.max (16:30Z). One Prev
    // step lands at 16:29Z.
    fireEvent.click(screen.getByRole('button', { name: /previous minute/i }));
    const lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
      | { at?: string; enabled: boolean }
      | undefined;
    expect(lastCall?.at).toBe('2026-05-15T16:29:00.000Z');
    expect(lastCall?.enabled).toBe(false);
    // The chip flips to its visible "Scrubbed" text, still with no aria-label.
    const chip = screen.getByText('Scrubbed');
    expect(chip).not.toHaveAttribute('aria-label');
    expect(screen.queryByText('Live')).not.toBeInTheDocument();
  });

  it('Jump to live button resets scrubbedAt to null AND re-enables polling', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    fireEvent.click(screen.getByRole('button', { name: /previous minute/i }));
    // Mid-scrub: polling disabled.
    let lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
      | { at?: string; enabled: boolean }
      | undefined;
    expect(lastCall?.enabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /jump to live/i }));
    // After Jump to live: at undefined, polling re-enabled.
    lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
      | { at?: string; enabled: boolean }
      | undefined;
    expect(lastCall?.at).toBeUndefined();
    expect(lastCall?.enabled).toBe(true);
  });

  it('Next-minute step from the latest snaps back to LIVE (at=undefined)', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    // First scrub backward so we're SCRUBBED, then Next should walk
    // forward and re-snap to LIVE when we hit max.
    fireEvent.click(screen.getByRole('button', { name: /previous minute/i }));
    fireEvent.click(screen.getByRole('button', { name: /next minute/i }));
    const lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
      | { at?: string; enabled: boolean }
      | undefined;
    expect(lastCall?.at).toBeUndefined();
    expect(lastCall?.enabled).toBe(true);
  });

  it('CT time-picker fires the converted UTC `at` and disables polling', () => {
    // Pin the clock to the same trading day as the fixture's
    // intradayRange so `selectedDate` (derived from `new Date()` in
    // useState init) matches '2026-05-15'. Without this the section's
    // selectedDate would be today's real date and the time-picker
    // conversion would clamp to a range bound instead of round-tripping.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-15T18:00:00Z'));
    try {
      render(<GreekHeatmapSection marketOpen={true} />);
      const timeInput = screen.getByLabelText(
        /jump to \(central time\)/i,
      ) as HTMLInputElement;
      // 10:00 CT on 2026-05-15 (CDT, UTC-5) = 15:00 UTC — inside the
      // fixture's intradayRange [13:30Z, 16:30Z], so no clamp.
      fireEvent.change(timeInput, { target: { value: '10:00' } });
      const lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
        | { at?: string; enabled: boolean }
        | undefined;
      expect(lastCall?.at).toBe('2026-05-15T15:00:00.000Z');
      expect(lastCall?.enabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('changing date resets scrubbedAt so the new (ticker, date) starts at LIVE', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    fireEvent.click(screen.getByRole('button', { name: /previous minute/i }));
    let lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
      | { at?: string }
      | undefined;
    expect(lastCall?.at).toBe('2026-05-15T16:29:00.000Z');
    const dateInput = screen.getByLabelText(
      /heatmap expiry date/i,
    ) as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2026-04-01' } });
    lastCall = mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as
      | { at?: string }
      | undefined;
    // Date change should have reset scrubbedAt back to null → at undefined.
    expect(lastCall?.at).toBeUndefined();
  });

  it('renders ATM row with the amber left-border accent', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    const atmRow = document.getElementById('heatmap-strike-562_5');
    expect(atmRow).not.toBeNull();
    expect(atmRow!.className).toContain('border-l-amber-400');
  });

  it('shades positive-gamma cell green and negative-gamma cell rose', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    // Strike 565 has netGamma = +150_000 (positive) → emerald rgba.
    const positiveRow = document.getElementById('heatmap-strike-565');
    expect(positiveRow).not.toBeNull();
    const positiveGammaCell = positiveRow!.querySelectorAll('td')[1];
    expect(positiveGammaCell?.getAttribute('style')).toMatch(
      /rgba\(\s*34\s*,\s*197\s*,\s*94/,
    );
    // Strike 570 has netGamma = -50_000 (negative) → rose rgba.
    const negativeRow = document.getElementById('heatmap-strike-570');
    expect(negativeRow).not.toBeNull();
    const negativeGammaCell = negativeRow!.querySelectorAll('td')[1];
    expect(negativeGammaCell?.getAttribute('style')).toMatch(
      /rgba\(\s*244\s*,\s*63\s*,\s*94/,
    );
  });

  it('NetFlowRow renders the empty-state message when netFlow is null', () => {
    mockUseGreekHeatmap.mockReturnValue({
      data: makeData({ netFlow: null }),
      loading: false,
      error: null,
      refresh: mockRefresh,
    });
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(
      screen.getByText(/no net-flow data for this date/i),
    ).toBeInTheDocument();
  });
});

// ============================================================
// ET MIDNIGHT WHILE THE APP IS OPEN
//
// The section follows today unless the owner picked another date. It re-derived
// `today` only when the tab became visible, so an open tab kept treating
// yesterday as today until it was refocused; now the shared ET clock moves
// it. Every case starts 30 s before an ET midnight; the clock's timer is
// armed for 1 s past it, so 31 s lands just after. The real getETToday()
// reads the faked Date. Owner decision 2026-11-14.
// ============================================================

describe.each([
  {
    zone: 'EST (winter)',
    start: '2026-11-10T04:59:30Z',
    night: '2026-11-09',
    morning: '2026-11-10',
    // Today minus 90 calendar days. 2026-11-09 is 90 days after 2026-08-11, but
    // 90 x 24 h before 23:59 EST on 11-09 is 00:59 EDT on 08-12: the floor is
    // calendar arithmetic, not an instant 90 days back.
    floorNight: '2026-08-11',
    floorMorning: '2026-08-12',
  },
  {
    zone: 'EDT (summer)',
    start: '2026-07-15T03:59:30Z',
    night: '2026-07-14',
    morning: '2026-07-15',
    floorNight: '2026-04-15',
    floorMorning: '2026-04-16',
  },
])('GreekHeatmapSection: across the $zone midnight', (m) => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date(m.start));
    mockUseGreekHeatmap.mockReturnValue({
      data: makeData(),
      loading: false,
      error: null,
      refresh: mockRefresh,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The shared clock's timer fires, just past midnight. */
  function crossMidnight() {
    act(() => {
      vi.advanceTimersByTime(31_000);
    });
  }

  type HookArgs = {
    ticker: string;
    date?: string;
    at?: string;
    enabled: boolean;
  };
  const dateInput = () =>
    screen.getByLabelText<HTMLInputElement>('Heatmap expiry date');
  const historicalBadge = () => screen.queryByText('Historical');
  /** The arguments of the section's latest useGreekHeatmap call. */
  const lastArgs = () =>
    mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as HookArgs | undefined;
  const allArgs = () =>
    mockUseGreekHeatmap.mock.calls.map((c) => c[0] as HookArgs);

  function pick(date: string) {
    fireEvent.change(dateInput(), { target: { value: date } });
  }

  it('follows the new date and stays on the live data path', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(dateInput().value).toBe(m.night);
    expect(lastArgs()).toMatchObject({ date: undefined, enabled: true });

    crossMidnight();

    expect(dateInput().value).toBe(m.morning);
    expect(lastArgs()).toMatchObject({ date: undefined, enabled: true });
    expect(historicalBadge()).not.toBeInTheDocument();
  });

  it('rolls on the clock alone, with no visibilitychange', () => {
    // The section used to learn about the new day only when the tab became
    // visible. The shared clock's timer moves it; nothing here fires the event.
    const visibility = vi.fn();
    document.addEventListener('visibilitychange', visibility);
    try {
      render(<GreekHeatmapSection marketOpen={true} />);

      crossMidnight();

      expect(visibility).not.toHaveBeenCalled();
      expect(dateInput().value).toBe(m.morning);
      expect(dateInput().max).toBe(m.morning);
    } finally {
      document.removeEventListener('visibilitychange', visibility);
    }
  });

  it('keeps the picker floor 90 days back from today, and moves it across the roll', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(dateInput().min).toBe(m.floorNight);

    crossMidnight();

    expect(dateInput().min).toBe(m.floorMorning);
  });

  it('moves the picker max to the new day', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    expect(dateInput().max).toBe(m.night);

    crossMidnight();

    expect(dateInput().max).toBe(m.morning);
  });

  it('rolls with no parent re-render', () => {
    let parentRenders = 0;
    function Parent() {
      parentRenders += 1;
      return <GreekHeatmapSection marketOpen={true} />;
    }
    render(<Parent />);
    const callsBefore = mockUseGreekHeatmap.mock.calls.length;

    crossMidnight();

    expect(parentRenders).toBe(1);
    expect(mockUseGreekHeatmap.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(dateInput().value).toBe(m.morning);
  });

  it('judges the date live in a render just past midnight, before the clock ticks', () => {
    render(<GreekHeatmapSection marketOpen={true} />);

    // The wall clock is past midnight; the shared clock has not ticked, so
    // the date is still the night's. A render now (the strike-range change)
    // must judge it live by the same clock, not by the wall clock.
    act(() => {
      vi.setSystemTime(new Date(Date.parse(m.start) + 30_500));
    });
    fireEvent.change(screen.getByLabelText(/visible strike range/i), {
      target: { value: '20' },
    });

    expect(dateInput().value).toBe(m.night);
    expect(lastArgs()).toMatchObject({ date: undefined, enabled: true });
    expect(historicalBadge()).not.toBeInTheDocument();
  });

  it('keeps a picked past date', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    pick('2026-04-20');
    expect(lastArgs()).toMatchObject({ date: '2026-04-20', enabled: false });
    expect(historicalBadge()).toBeInTheDocument();

    crossMidnight();

    expect(dateInput().value).toBe('2026-04-20');
    expect(lastArgs()).toMatchObject({ date: '2026-04-20', enabled: false });
    expect(historicalBadge()).toBeInTheDocument();
  });

  it('turns a picked tomorrow live when midnight reaches it', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    pick(m.morning);
    expect(lastArgs()).toMatchObject({ date: m.morning, enabled: false });
    expect(historicalBadge()).toBeInTheDocument();

    crossMidnight();

    expect(dateInput().value).toBe(m.morning);
    expect(lastArgs()).toMatchObject({ date: undefined, enabled: true });
    expect(historicalBadge()).not.toBeInTheDocument();
  });

  it('keeps the picked date while the field is empty, and follows today once it is left', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    pick('2026-04-20');

    // Emptying the field (the first "0" of a zero-padded month does it) is
    // mid-edit: the data keeps the picked date.
    pick('');

    expect(dateInput().value).toBe('');
    expect(lastArgs()).toMatchObject({ date: '2026-04-20', enabled: false });

    // Leaving it empty follows today.
    fireEvent.blur(dateInput());

    expect(dateInput().value).toBe(m.night);
    expect(lastArgs()).toMatchObject({ date: undefined, enabled: true });

    crossMidnight();

    expect(dateInput().value).toBe(m.morning);
    expect(lastArgs()).toMatchObject({ date: undefined, enabled: true });
  });

  it('never asks for the new date at the old minute when it rolls while scrubbed', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    fireEvent.click(screen.getByRole('button', { name: /previous minute/i }));
    expect(lastArgs()?.at).toBeDefined();
    mockUseGreekHeatmap.mockClear();

    crossMidnight();

    // Not just the last call: no render, committed or not, may keep the
    // minute that belonged to the old date.
    expect(allArgs().filter((a) => a.at !== undefined)).toEqual([]);
    expect(lastArgs()).toMatchObject({ date: undefined, enabled: true });
  });

  it('never asks for a picked date at the old minute when a date is picked while scrubbed', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    fireEvent.click(screen.getByRole('button', { name: /previous minute/i }));
    mockUseGreekHeatmap.mockClear();

    pick('2026-04-20');

    expect(allArgs().filter((a) => a.at !== undefined)).toEqual([]);
    expect(lastArgs()).toMatchObject({ date: '2026-04-20', enabled: false });
  });

  it('never asks for a new ticker at the old minute when the ticker changes while scrubbed', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    fireEvent.click(screen.getByRole('button', { name: /previous minute/i }));
    mockUseGreekHeatmap.mockClear();

    fireEvent.change(screen.getByLabelText('Heatmap ticker'), {
      target: { value: 'QQQ' },
    });

    expect(allArgs().filter((a) => a.at !== undefined)).toEqual([]);
    expect(lastArgs()).toMatchObject({ ticker: 'QQQ' });
  });

  it('does not bring a scrubbed minute back when the date returns to the one it belonged to', () => {
    render(<GreekHeatmapSection marketOpen={true} />);
    fireEvent.click(screen.getByRole('button', { name: /previous minute/i }));

    pick('2026-04-20');
    pick(m.night);

    expect(lastArgs()?.at).toBeUndefined();
  });
});

describe('GreekHeatmapSection: typing a date', () => {
  it('takes a date typed key by key over the field', async () => {
    vi.resetAllMocks();
    mockUseGreekHeatmap.mockReturnValue({
      data: makeData(),
      loading: false,
      error: null,
      refresh: mockRefresh,
    });
    const user = userEvent.setup();
    render(<GreekHeatmapSection marketOpen={true} />);
    const input = screen.getByLabelText<HTMLInputElement>(
      'Heatmap expiry date',
    );

    // Emptying the field first must not snap it back to today and lose the
    // typing: the shared DateInput keeps an emptied field as a local draft.
    await user.clear(input);
    await user.type(input, '2026-04-21');

    expect(input.value).toBe('2026-04-21');
    expect(
      (mockUseGreekHeatmap.mock.calls.at(-1)?.[0] as { date?: string }).date,
    ).toBe('2026-04-21');
    expect(screen.getByText('Historical')).toBeInTheDocument();
  });
});
