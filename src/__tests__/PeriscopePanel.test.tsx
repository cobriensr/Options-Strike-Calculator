/**
 * PeriscopePanel unit tests — pragmatic smoke + state-routing coverage.
 * The trade-plan computation is exercised via a populated-view smoke
 * test; the heavier `computeTradePlan` math has dedicated unit coverage
 * in `periscope-trade-plan.test.ts`.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { PeriscopeView } from '../hooks/usePeriscopeExposure';
import { PeriscopePanel } from '../components/Periscope/PeriscopePanel';
import { dealerClaims } from './helpers/dealer-claims';

// ── Fixture factory ───────────────────────────────────────────────────

function makeView(overrides: Partial<PeriscopeView> = {}): PeriscopeView {
  return {
    capturedAt: '2026-05-08T13:30:00Z',
    priorCapturedAt: '2026-05-08T13:20:00Z',
    expiry: '2026-05-08',
    spot: 5800.25,
    gamma: {
      ceiling: { strike: 5825, value: 5_000_000, ptsFromSpot: 25 },
      floor: { strike: 5775, value: 4_000_000, ptsFromSpot: -25 },
      accelTop: [
        { strike: 5750, value: -3_000_000, ptsFromSpot: -50 },
        { strike: 5740, value: -2_500_000, ptsFromSpot: -60 },
      ],
      topByAbsNear: [],
    },
    charm: {
      tallyNear50: 1_500_000,
      tallyWide100: 2_500_000,
      topByAbs: [{ strike: 5800, value: 800_000 }],
      charmZeroStrike: 5810,
    },
    vanna: {
      topByAbs: [{ strike: 5800, value: 600_000 }],
    },
    signFlips: [{ strike: 5790, from: -1_000_000, to: 500_000 }],
    cone: {
      coneUpper: 5850,
      coneLower: 5750,
      coneWidth: 100,
      asymmetryPts: 5,
      spotAtCalc: 5800,
    },
    breaches: [],
    ...overrides,
  };
}

const baseProps = {
  marketOpen: true,
  view: null as PeriscopeView | null,
  emptyReason: null as 'no_spot' | 'no_slot' | null,
  asOf: null as string | null,
  loading: false,
  error: null as string | null,
  onRefresh: vi.fn(),
  availableSlots: [] as string[],
  selectedSlot: null as { date: string; time: string } | null,
  onSelectSlot: vi.fn(),
};

// ============================================================
// SMOKE
// ============================================================

describe('PeriscopePanel: smoke', () => {
  it('renders a source-neutral section heading when there is no slice', () => {
    render(<PeriscopePanel {...baseProps} />);
    expect(
      screen.getByRole('heading', { name: 'Periscope Exposure' }),
    ).toBeInTheDocument();
  });

  // Owner decision D1 revised (2026-10-29): the panel replays both feeds,
  // so the title says which one the slice came from.
  it('titles a UW-scraper slice (before the 2026-05-26 cutover) as MM exposure', () => {
    render(<PeriscopePanel {...baseProps} view={makeView()} />);
    expect(
      screen.getByRole('heading', { name: 'Periscope MM Exposure (UW)' }),
    ).toBeInTheDocument();
    expect(screen.getByText('MM Exposure Map (UW)')).toBeInTheDocument();
  });

  it('titles a GEXBot slice as taker-side exposure, with no MM claim', () => {
    const view = makeView({
      capturedAt: '2026-10-27T15:00:00Z',
      priorCapturedAt: '2026-10-27T14:50:00Z',
      expiry: '2026-10-27',
    });
    render(<PeriscopePanel {...baseProps} view={view} />);
    expect(
      screen.getByRole('heading', {
        name: 'GEXBot Exposure (taker)',
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Exposure Map (GEXBot, taker)'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/MM Exposure/)).toBeNull();
  });

  it('renders the MM Exposure Map with the level ladder + setups + spot when given a populated view', () => {
    render(<PeriscopePanel {...baseProps} view={makeView()} />);
    // New layout — one map box replaces the old per-Greek sections.
    expect(screen.getByText(/MM Exposure Map/i)).toBeInTheDocument();
    // Level ladder rows
    expect(screen.getByText(/CEILING/)).toBeInTheDocument();
    expect(screen.getByText(/SPOT/)).toBeInTheDocument();
    expect(screen.getByText(/FLOOR/)).toBeInTheDocument();
    // LONG / SHORT / WAIT setup rows
    expect(screen.getByText(/^LONG$/)).toBeInTheDocument();
    expect(screen.getByText(/^SHORT$/)).toBeInTheDocument();
    // Header spot value
    expect(screen.getByText(/spot 5800\.25/)).toBeInTheDocument();
  });

  it('renders the regime tag on the map header', () => {
    render(<PeriscopePanel {...baseProps} view={makeView()} />);
    // Regime tag is one of the enum values; baseView produces drift-and-cap.
    const regimeText = screen.queryByText(
      /pin|drift-and-cap|chop|cone-breach-(up|down)|no-data/,
    );
    expect(regimeText).not.toBeNull();
  });
});

// ============================================================
// TRADE PLAN BY SOURCE — owner decision D1 revised (2026-10-29)
// ============================================================

describe('PeriscopePanel: trade plan by source', () => {
  // The plan is built on the UW market-maker hedge primitive, so it only
  // runs on UW Periscope (scraper-era) slices.
  const PAUSED =
    'Trade plan paused: built on UW market-maker mechanics; GEXBot rules pending.';

  function gexbotView(): PeriscopeView {
    return makeView({
      capturedAt: '2026-10-27T15:00:00Z',
      priorCapturedAt: '2026-10-27T14:50:00Z',
      expiry: '2026-10-27',
      gamma: {
        ceiling: { strike: 5825, value: 5_000_000, ptsFromSpot: 25 },
        floor: { strike: 5775, value: 4_000_000, ptsFromSpot: -25 },
        accelTop: [],
        topByAbsNear: [{ strike: 5850, value: 6_000_000 }],
      },
    });
  }

  it('does not render the plan on a GEXBot slice and says why', () => {
    render(<PeriscopePanel {...baseProps} view={gexbotView()} />);
    // A note, not a live region: it does not change while the slice is shown.
    expect(screen.getByText(PAUSED)).toHaveAttribute('role', 'note');
    expect(screen.queryByText(/^LONG$/)).toBeNull();
    expect(screen.queryByText(/^SHORT$/)).toBeNull();
    expect(screen.queryByText(/^WAIT$/)).toBeNull();
    expect(screen.queryByText(/^T1/)).toBeNull();
    expect(
      screen.queryByText(
        /^(pin|drift-and-cap|chop|cone-breach-(up|down)|no-data)$/,
      ),
    ).toBeNull();
  });

  it('pauses the plan on a slice whose time does not parse (source unknown)', () => {
    render(
      <PeriscopePanel
        {...baseProps}
        view={makeView({ capturedAt: 'not-a-date' })}
      />,
    );
    expect(screen.getByText(PAUSED)).toBeInTheDocument();
    expect(screen.queryByText(/^LONG$/)).toBeNull();
    expect(screen.queryByText(/^SHORT$/)).toBeNull();
    expect(screen.queryByText('CEILING')).toBeNull();
  });

  it('makes no dealer or market-maker claim on a GEXBot slice', () => {
    render(<PeriscopePanel {...baseProps} view={gexbotView()} />);
    const titles = Array.from(
      document.querySelectorAll<HTMLElement>('[title]'),
    ).map((el) => el.title);
    // The paused note names the UW mechanics it is not applying; strip that
    // disclaimer, then nothing else may make a dealer reading.
    const text = [document.body.textContent ?? '', ...titles]
      .join('\n')
      .replaceAll(PAUSED, '');
    expect(dealerClaims(text)).toEqual([]);
  });

  it('keeps the GEXBot numbers, labelled by taker side instead of ceiling / floor', () => {
    render(<PeriscopePanel {...baseProps} view={gexbotView()} />);
    expect(screen.getByText('+γ ABOVE')).toBeInTheDocument();
    expect(screen.getByText('+γ BELOW')).toBeInTheDocument();
    expect(screen.getByText('taker γ +5.0M')).toBeInTheDocument();
    expect(screen.getByText('taker γ +4.0M')).toBeInTheDocument();
    expect(screen.queryByText('CEILING')).toBeNull();
    expect(screen.queryByText('FLOOR')).toBeNull();
    expect(screen.getByText(/cone 5750/)).toBeInTheDocument();
    expect(screen.getByText(/charm zero 5810/)).toBeInTheDocument();
  });

  it('keeps the full plan on a UW-era replay', () => {
    render(<PeriscopePanel {...baseProps} view={makeView()} />);
    expect(screen.queryByText(PAUSED)).toBeNull();
    expect(screen.getByText('CEILING')).toBeInTheDocument();
    expect(screen.getByText(/^LONG$/)).toBeInTheDocument();
    expect(screen.getByText(/^SHORT$/)).toBeInTheDocument();
  });
});

// ============================================================
// STATE ROUTING — error / empty / loading
// ============================================================

describe('PeriscopePanel: states', () => {
  it('renders the error string when error is set', () => {
    render(<PeriscopePanel {...baseProps} error="HTTP 500" />);
    expect(screen.getByText('HTTP 500')).toBeInTheDocument();
  });

  it('renders the no_slot empty-state copy', () => {
    render(<PeriscopePanel {...baseProps} emptyReason="no_slot" />);
    expect(
      screen.getByText(/No GEXBot capture for today yet/i),
    ).toBeInTheDocument();
  });

  // Slots listed means captures exist today, so "none yet, the first lands at
  // the open" is false: the newest one is what cannot be read.
  it('says the latest capture is unusable on no_slot once slots are listed', () => {
    render(
      <PeriscopePanel
        {...baseProps}
        emptyReason="no_slot"
        availableSlots={['2026-05-08T13:30:00Z', '2026-05-08T13:40:00Z']}
      />,
    );
    expect(
      screen.getByText('No usable GEXBot capture right now.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No GEXBot capture for today yet/i)).toBeNull();
    expect(screen.queryByText(/8:30 CT/)).toBeNull();
  });

  it('keeps the before-the-open copy on no_slot with no slots listed', () => {
    render(<PeriscopePanel {...baseProps} emptyReason="no_slot" />);
    expect(
      screen.getByText(
        'No GEXBot capture for today yet. First slot lands around the cash open (8:30 CT).',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No usable GEXBot capture/)).toBeNull();
  });

  it('keeps the before-the-open copy when no reason is given, even with slots listed', () => {
    // Only a no_slot reply says the newest capture can't be read.
    render(
      <PeriscopePanel
        {...baseProps}
        availableSlots={['2026-05-08T13:30:00Z']}
      />,
    );
    expect(
      screen.getByText(/No GEXBot capture for today yet/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No usable GEXBot capture/)).toBeNull();
  });

  it('keeps the SPX-spot copy on no_spot even with slots listed', () => {
    render(
      <PeriscopePanel
        {...baseProps}
        emptyReason="no_spot"
        availableSlots={['2026-05-08T13:30:00Z']}
      />,
    );
    expect(
      screen.getByText('Waiting for SPX spot from index_candles_1m.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No usable GEXBot capture/)).toBeNull();
  });

  it('renders the no_spot empty-state copy (distinct from no_slot)', () => {
    render(<PeriscopePanel {...baseProps} emptyReason="no_spot" />);
    expect(
      screen.getByText(/Waiting for SPX spot from index_candles_1m/i),
    ).toBeInTheDocument();
  });

  it('falls back to no_slot copy when emptyReason is null and view is null', () => {
    // Default null/null state still produces a sensible message rather
    // than a blank panel.
    render(<PeriscopePanel {...baseProps} />);
    expect(
      screen.getByText(/No GEXBot capture for today yet/i),
    ).toBeInTheDocument();
  });
});

// ============================================================
// HEADER — refresh button + asOf timestamp
// ============================================================

describe('PeriscopePanel: header controls', () => {
  it('renders the asOf timestamp in CT when provided', () => {
    render(<PeriscopePanel {...baseProps} asOf="2026-05-08T19:30:00Z" />);
    // Just assert the CT suffix is present (locale-safe — content is
    // formatted by Intl.DateTimeFormat which varies test-runner timezone).
    expect(screen.getByText(/CT$/)).toBeInTheDocument();
  });

  it('disables refresh button while loading and shows ellipsis', () => {
    const onRefresh = vi.fn();
    render(
      <PeriscopePanel {...baseProps} loading={true} onRefresh={onRefresh} />,
    );
    const btn = screen.getByRole('button', { name: '…' });
    expect(btn).toBeDisabled();
  });

  it('invokes onRefresh when the refresh button is clicked', () => {
    const onRefresh = vi.fn();
    render(<PeriscopePanel {...baseProps} onRefresh={onRefresh} />);
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

// ============================================================
// TIME-TRAVEL NAVIGATION
// ============================================================

describe('PeriscopePanel: time-travel nav', () => {
  it('renders the date picker and prev/next/live controls', () => {
    render(<PeriscopePanel {...baseProps} />);
    expect(
      screen.getByRole('button', { name: /previous slot/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /next slot/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /return to live/i }),
    ).toBeInTheDocument();
    // The "live" button is highlighted (filled dot) when selectedSlot is null.
    expect(
      screen.getByRole('button', { name: /return to live/i }),
    ).toBeDisabled();
  });

  it('disables prev/next at the ends of availableSlots', () => {
    const view = makeView({
      capturedAt: '2026-05-08T14:00:00Z',
    });
    const slots = [
      '2026-05-08T13:50:00Z',
      '2026-05-08T14:00:00Z',
      '2026-05-08T14:10:00Z',
    ];
    render(
      <PeriscopePanel {...baseProps} view={view} availableSlots={slots} />,
    );
    // Middle slot — both buttons enabled.
    expect(
      screen.getByRole('button', { name: /previous slot/i }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole('button', { name: /next slot/i }),
    ).not.toBeDisabled();
  });

  it('disables prev when on the first slot', () => {
    const view = makeView({ capturedAt: '2026-05-08T13:50:00Z' });
    render(
      <PeriscopePanel
        {...baseProps}
        view={view}
        availableSlots={['2026-05-08T13:50:00Z', '2026-05-08T14:00:00Z']}
      />,
    );
    expect(
      screen.getByRole('button', { name: /previous slot/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /next slot/i }),
    ).not.toBeDisabled();
  });

  it('calls onSelectSlot with the prior slot on prev click', () => {
    const onSelectSlot = vi.fn();
    const view = makeView({ capturedAt: '2026-05-08T14:00:00Z' });
    render(
      <PeriscopePanel
        {...baseProps}
        view={view}
        availableSlots={['2026-05-08T13:50:00Z', '2026-05-08T14:00:00Z']}
        onSelectSlot={onSelectSlot}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /previous slot/i }));
    expect(onSelectSlot).toHaveBeenCalledTimes(1);
    const arg = onSelectSlot.mock.calls[0]?.[0] as {
      date: string;
      time: string;
    };
    expect(arg.date).toBe('2026-05-08');
    // Time is CT — depends on DST. 13:50Z in CDT (UTC-5) is 08:50.
    // Just assert it parses as HH:MM.
    expect(arg.time).toMatch(/^\d{2}:\d{2}$/);
  });

  it('calls onSelectSlot(null) when Live is clicked while on a historical slot', () => {
    const onSelectSlot = vi.fn();
    render(
      <PeriscopePanel
        {...baseProps}
        selectedSlot={{ date: '2026-05-07', time: '13:30' }}
        onSelectSlot={onSelectSlot}
      />,
    );
    const liveBtn = screen.getByRole('button', { name: /return to live/i });
    expect(liveBtn).not.toBeDisabled();
    fireEvent.click(liveBtn);
    expect(onSelectSlot).toHaveBeenCalledWith(null);
  });

  it('jumps to end-of-day when the date picker is changed', () => {
    const onSelectSlot = vi.fn();
    render(<PeriscopePanel {...baseProps} onSelectSlot={onSelectSlot} />);
    const dateInput = screen.getByLabelText(
      /periscope slot date/i,
    ) as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2026-05-07' } });
    expect(onSelectSlot).toHaveBeenCalledWith({
      date: '2026-05-07',
      time: '23:59',
    });
  });
});

// ============================================================
// SPOT HEADER
// ============================================================
//
// The Claude auto-playbook (which used to override the header spot
// with the DB-resolved SPX cash close at read_time) has been retired
// 2026-05-26. The panel header now always shows the snapshot's
// recorded UW spot.

describe('PeriscopePanel: spot header', () => {
  it('header shows the snapshot spot', () => {
    render(<PeriscopePanel {...baseProps} view={makeView()} />);
    // Default view spot is 5800.25.
    expect(screen.getByText(/spot 5800\.25/)).toBeInTheDocument();
  });
});

// ============================================================
// CLOSED SESSION — the live route after the close
// ============================================================
//
// After the close the hook holds the last session's live view and the server
// sends that session's slots (spec: gexbot-after-close-design). The panel
// says so with the shared CLOSED badge in its section header, with the capture
// time; a picked slot never does, nor does an error body.

describe('PeriscopePanel: closed session', () => {
  // Friday 2026-11-20 (CST, UTC-6): the 15:00 CT slot is 21:00Z.
  const FRIDAY_SLOTS = [
    '2026-11-20T20:40:00Z',
    '2026-11-20T20:50:00Z',
    '2026-11-20T21:00:00Z',
  ];
  const FRIDAY_LAST = '2026-11-20T21:00:00Z';
  const SATURDAY = new Date('2026-11-21T18:00:00Z');

  function fridayView(capturedAt = FRIDAY_LAST): PeriscopeView {
    return makeView({
      capturedAt,
      priorCapturedAt: '2026-11-20T20:50:00Z',
      expiry: '2026-11-20',
    });
  }

  /** Only Date is faked, so Testing Library's own timers keep running. */
  function setNow(now: Date) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the shared badge in the header and the normal slot header', () => {
    setNow(SATURDAY);
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView()}
        asOf={FRIDAY_LAST}
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    expect(screen.getByTestId('periscope-closed-badge').textContent).toBe(
      'CLOSED · as of Fri 3:00 PM CT',
    );
    // The body header reads as it does in session, expiry and all.
    expect(
      screen.getByText(/^Slot 3:00\sPM CT · 2026-11-20$/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/· CLOSED/)).toBeNull();
  });

  it('dates the badge from asOf, not from the view’s capture time', () => {
    setNow(SATURDAY);
    // The held view is the 2:50 slice; the live response's own capture is 3:00.
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView('2026-11-20T20:50:00Z')}
        asOf={FRIDAY_LAST}
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    expect(screen.getByTestId('periscope-closed-badge').textContent).toBe(
      'CLOSED · as of Fri 3:00 PM CT',
    );
  });

  it('shows the badge over an empty map the live response dated (no_spot)', () => {
    setNow(SATURDAY);
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        emptyReason="no_spot"
        asOf={FRIDAY_LAST}
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    expect(screen.getByTestId('periscope-closed-badge').textContent).toBe(
      'CLOSED · as of Fri 3:00 PM CT',
    );
    expect(
      screen.getByText('Waiting for SPX spot from index_candles_1m.'),
    ).toBeInTheDocument();
  });

  // The hook holds a picked slot's view, with asOf null, until the live read
  // lands after "Return to live": the panel is live and closed with a view and
  // nothing to date it by.
  it('no badge while the view held is no live response’s: live and closed, asOf null', () => {
    setNow(SATURDAY);
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView('2026-11-20T20:50:00Z')}
        asOf={null}
        loading={true}
        availableSlots={FRIDAY_SLOTS}
        selectedSlot={null}
      />,
    );
    expect(screen.queryByTestId('periscope-closed-badge')).toBeNull();
    expect(screen.queryByText(/CLOSED/)).toBeNull();
    // The held view still renders: only its dating is withheld.
    expect(
      screen.getByText(/^Slot 2:50\sPM CT · 2026-11-20$/),
    ).toBeInTheDocument();
  });

  it('puts the badge beside the slot picker in a spaced, wrapping row inside the section header', () => {
    setNow(SATURDAY);
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView()}
        asOf={FRIDAY_LAST}
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    const badge = screen.getByTestId('periscope-closed-badge');
    // SectionBox's header row is the toggle button's parent.
    const headerRow = screen.getByRole('button', {
      name: /^Toggle /,
    }).parentElement;
    expect(headerRow).not.toBeNull();
    expect(headerRow).toContainElement(badge);
    expect(badge.parentElement).toHaveClass(
      'flex',
      'flex-wrap',
      'items-center',
      'justify-end',
      'gap-2',
    );
    expect(badge.parentElement).toContainElement(
      screen.getByRole('combobox', { name: 'Periscope slot time' }),
    );
  });

  it('adds the date once the capture is more than 6 days old', () => {
    setNow(new Date('2026-11-28T18:00:00Z'));
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView()}
        asOf={FRIDAY_LAST}
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    expect(screen.getByTestId('periscope-closed-badge').textContent).toBe(
      'CLOSED · as of Fri Nov 20 3:00 PM CT',
    );
  });

  it('an unparseable capture time shows no badge and the normal header', () => {
    setNow(SATURDAY);
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={makeView({ capturedAt: 'not a time' })}
        asOf="not a time"
      />,
    );
    // No label to show, so no dangling CLOSED.
    expect(screen.queryByTestId('periscope-closed-badge')).toBeNull();
    expect(screen.queryByText(/CLOSED/)).toBeNull();
    expect(screen.getByText(/^Slot\s+CT · 2026-05-08$/)).toBeInTheDocument();
  });

  it('no badge over an error body', () => {
    setNow(SATURDAY);
    // Pick 14:50, click live, get a 500: the hook still holds the picked
    // slot's view while the live route errors. It is not "the close".
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView('2026-11-20T20:50:00Z')}
        asOf={FRIDAY_LAST}
        error="HTTP 500"
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    expect(screen.getByText('HTTP 500')).toBeInTheDocument();
    expect(screen.queryByTestId('periscope-closed-badge')).toBeNull();
  });

  it('no badge while there is no view to date it', () => {
    setNow(SATURDAY);
    render(<PeriscopePanel {...baseProps} marketOpen={false} />);
    expect(screen.queryByTestId('periscope-closed-badge')).toBeNull();
  });

  it("lists the session's slots in the time dropdown, on the view's date", () => {
    setNow(SATURDAY);
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView()}
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    const select = screen.getByRole('combobox', {
      name: 'Periscope slot time',
    });
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['14:40', '14:50', '15:00']);
    expect(select).toHaveValue(FRIDAY_LAST);
    // Saturday's CT date is 2026-11-21; the date shown is the view's.
    expect(screen.getByLabelText('Periscope slot date')).toHaveValue(
      '2026-11-20',
    );
  });

  it("sends the view's CT date, not today's, when a slot is picked", () => {
    setNow(SATURDAY);
    const onSelectSlot = vi.fn();
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView()}
        availableSlots={FRIDAY_SLOTS}
        onSelectSlot={onSelectSlot}
      />,
    );
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Periscope slot time' }),
      { target: { value: '2026-11-20T20:50:00Z' } },
    );
    expect(onSelectSlot).toHaveBeenCalledTimes(1);
    expect(onSelectSlot).toHaveBeenCalledWith({
      date: '2026-11-20',
      time: '14:50',
    });
  });

  it('drops the streaming dot and the asOf time from the live toggle', () => {
    setNow(SATURDAY);
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView()}
        asOf={FRIDAY_LAST}
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    const toggle = screen.getByRole('button', { name: 'Return to live' });
    expect(toggle).toHaveTextContent(/^live$/);
    expect(toggle).toBeDisabled();
    // The header carries the capture time; no bare "3:00 PM CT" beside it.
    expect(screen.queryByText(/^\d{1,2}:\d{2}\sPM CT$/)).toBeNull();
  });

  it('drops the dot while closed even with no view to label', () => {
    setNow(SATURDAY);
    render(<PeriscopePanel {...baseProps} marketOpen={false} />);
    expect(
      screen.getByRole('button', { name: 'Return to live' }),
    ).toHaveTextContent(/^live$/);
  });

  it('open: keeps the slot header, the live dot and the asOf time', () => {
    setNow(new Date('2026-11-20T21:30:00Z'));
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={true}
        view={fridayView()}
        asOf={FRIDAY_LAST}
        availableSlots={FRIDAY_SLOTS}
      />,
    );
    expect(
      screen.getByText(/^Slot 3:00\sPM CT · 2026-11-20$/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/CLOSED/)).toBeNull();
    expect(screen.queryByTestId('periscope-closed-badge')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Return to live' }),
    ).toHaveTextContent('● live');
    expect(screen.getByText(/^3:00\sPM CT$/)).toBeInTheDocument();
  });

  it('a picked slot after the close shows no badge', () => {
    setNow(SATURDAY);
    render(
      <PeriscopePanel
        {...baseProps}
        marketOpen={false}
        view={fridayView('2026-11-20T20:50:00Z')}
        asOf={FRIDAY_LAST}
        availableSlots={FRIDAY_SLOTS}
        selectedSlot={{ date: '2026-11-20', time: '14:50' }}
      />,
    );
    expect(screen.queryByTestId('periscope-closed-badge')).toBeNull();
    expect(screen.queryByText(/CLOSED/)).toBeNull();
    expect(
      screen.getByText(/^Slot 2:50\sPM CT · 2026-11-20$/),
    ).toBeInTheDocument();
    // Off the live route the toggle is the way back, not a status.
    const toggle = screen.getByRole('button', { name: 'Return to live' });
    expect(toggle).toHaveTextContent(/^live$/);
    expect(toggle).toBeEnabled();
  });
});
