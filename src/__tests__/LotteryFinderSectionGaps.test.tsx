/**
 * LotteryFinderSection gap tests: the parts of `LotteryFinder/index.tsx` that
 * `LotteryFinderSection.test.tsx` does not reach. They live in their own file so
 * that file (one of the slowest in the suite) does not grow, and run beside it
 * instead of after it.
 *
 * Both feed hooks are mocked, so `marketOpen={false}` is enough and nothing
 * fetches. The ticker group is stubbed to render its fires as rows, so a test
 * reads what the section filtered, not how a group draws it. Events are
 * `fireEvent` only. Fixtures are in ./helpers/lottery-finder-section.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { LotteryFire } from '../components/LotteryFinder/types';

// ── Mocks ─────────────────────────────────────────────────────────────

const { mockUseLotteryFinder, mockUseLotteryFinderTickerCounts } = vi.hoisted(
  () => ({
    mockUseLotteryFinder: vi.fn(),
    mockUseLotteryFinderTickerCounts: vi.fn(),
  }),
);

vi.mock('../hooks/useLotteryFinder', () => ({
  useLotteryFinder: mockUseLotteryFinder,
}));

vi.mock('../hooks/useLotteryFinderTickerCounts', () => ({
  useLotteryFinderTickerCounts: mockUseLotteryFinderTickerCounts,
}));

vi.mock('../components/LotteryFinder/LotteryFinderTickerGroup', () => ({
  LotteryFinderTickerGroup: ({
    fires,
    conviction,
  }: {
    fires: LotteryFire[];
    conviction?: boolean;
  }) => (
    <>
      {fires.map((fire) => (
        <div
          key={fire.optionChainId}
          data-testid={`lottery-row-${fire.optionChainId}`}
          data-ticker={fire.underlyingSymbol}
          data-conviction={String(conviction)}
        />
      ))}
    </>
  ),
}));

import { LotteryFinderSection } from '../components/LotteryFinder';
import {
  PINNED_NOW,
  feedResult,
  makeFire,
} from './helpers/lottery-finder-section';

// ── Fixtures ──────────────────────────────────────────────────────────

const renderSection = () => render(<LotteryFinderSection marketOpen={false} />);

/** A fire whose fire-time ticker NCP and NPP are the two given values. */
function fireWithFlow(
  overrides: Partial<LotteryFire>,
  ncp: number | null,
  npp: number | null,
): LotteryFire {
  const base = makeFire(overrides);
  return {
    ...base,
    macro: {
      ...base.macro,
      tickerCumNcpAtFire: ncp,
      tickerCumNppAtFire: npp,
    },
  };
}

beforeEach(() => {
  // Only Date is faked, so timers keep running.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(PINNED_NOW));
  vi.clearAllMocks();
  window.localStorage.clear();
  mockUseLotteryFinder.mockReturnValue(feedResult());
  mockUseLotteryFinderTickerCounts.mockReturnValue({
    data: { tickers: [] },
    loading: false,
    error: null,
    fetchedAt: null,
    refresh: vi.fn(),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

// ============================================================
// Hide counter-flow
// ============================================================

// A call is counter-flow when the ticker's fire-time NCP sits below its NPP, a
// put when NCP sits above NPP. `LotteryFinderSection.test.tsx` pins the plain
// cases ('drops call fires when ticker NCP < NPP at fire', 'drops put fires
// when ticker NCP > NPP at fire', 'NEVER drops fires with null fire-time
// snapshot', and the chip's −2 for two counter-flow calls). These add the flat
// delta, a snapshot missing one side, and the count for a put and in the header.

const FLAT = 5_000_000;

/** The counter-flow row for a side, as a pair of (NCP, NPP). */
const COUNTER_FLOW = {
  C: { ncp: 1_000_000, npp: 5_000_000 },
  P: { ncp: 5_000_000, npp: 1_000_000 },
} as const;

describe('LotteryFinderSection gaps: hide counter-flow with a flat fire-time flow', () => {
  it.each(['C', 'P'] as const)(
    'keeps a %s row whose NCP equals its NPP and does not count it as hidden',
    (side) => {
      const flat = fireWithFlow(
        { id: 1, optionChainId: 'FLAT', optionType: side },
        FLAT,
        FLAT,
      );
      const counter = fireWithFlow(
        { id: 2, optionChainId: 'COUNTER', optionType: side },
        COUNTER_FLOW[side].ncp,
        COUNTER_FLOW[side].npp,
      );
      mockUseLotteryFinder.mockReturnValue(
        feedResult({ fires: [flat, counter], total: 2 }),
      );
      renderSection();
      const chip = screen.getByTestId('lottery-hide-counter-flow-chip');
      fireEvent.click(chip);

      expect(screen.getByTestId('lottery-row-FLAT')).toBeInTheDocument();
      expect(
        screen.queryByTestId('lottery-row-COUNTER'),
      ).not.toBeInTheDocument();
      // One hidden, not two: the flat row is not counted.
      expect(chip).toHaveTextContent(/hide counter-flow\s*−1$/);
      expect(screen.getByText('(1 counter-flow hidden)')).toBeInTheDocument();
    },
  );

  it.each(['C', 'P'] as const)(
    'reports nothing hidden when the only %s row is flat',
    (side) => {
      const flat = fireWithFlow(
        { id: 1, optionChainId: 'FLAT', optionType: side },
        FLAT,
        FLAT,
      );
      mockUseLotteryFinder.mockReturnValue(
        feedResult({ fires: [flat], total: 1 }),
      );
      renderSection();
      const chip = screen.getByTestId('lottery-hide-counter-flow-chip');
      fireEvent.click(chip);

      expect(chip).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('lottery-row-FLAT')).toBeInTheDocument();
      expect(chip).toHaveTextContent(/hide counter-flow$/);
      expect(screen.queryByText(/counter-flow hidden/)).not.toBeInTheDocument();
    },
  );
});

describe('LotteryFinderSection gaps: hide counter-flow with only one side of the fire-time flow', () => {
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
      const oneSided = fireWithFlow(
        { id: 1, optionChainId: 'ONE-SIDED', optionType: side },
        ncp,
        npp,
      );
      const counter = fireWithFlow(
        { id: 2, optionChainId: 'COUNTER', optionType: side },
        COUNTER_FLOW[side].ncp,
        COUNTER_FLOW[side].npp,
      );
      mockUseLotteryFinder.mockReturnValue(
        feedResult({ fires: [oneSided, counter], total: 2 }),
      );
      renderSection();
      const chip = screen.getByTestId('lottery-hide-counter-flow-chip');
      fireEvent.click(chip);

      expect(screen.getByTestId('lottery-row-ONE-SIDED')).toBeInTheDocument();
      expect(
        screen.queryByTestId('lottery-row-COUNTER'),
      ).not.toBeInTheDocument();
      // One hidden, not two: the one-sided row is not counted.
      expect(chip).toHaveTextContent(/hide counter-flow\s*−1$/);
      expect(screen.getByText('(1 counter-flow hidden)')).toBeInTheDocument();
    },
  );
});

describe('LotteryFinderSection gaps: hide counter-flow count', () => {
  // Two rows hidden against three kept, so a count of the kept rows would not
  // land on the same number.
  it('counts a counter-flow call and a counter-flow put, and keeps the aligned and snapshot-less rows', () => {
    const fires = [
      fireWithFlow(
        { id: 1, optionChainId: 'COUNTER-C', optionType: 'C' },
        COUNTER_FLOW.C.ncp,
        COUNTER_FLOW.C.npp,
      ),
      fireWithFlow(
        { id: 2, optionChainId: 'COUNTER-P', optionType: 'P' },
        COUNTER_FLOW.P.ncp,
        COUNTER_FLOW.P.npp,
      ),
      // Aligned: the call rides NCP above NPP, the put NCP below NPP.
      fireWithFlow(
        { id: 3, optionChainId: 'ALIGNED-C', optionType: 'C' },
        COUNTER_FLOW.P.ncp,
        COUNTER_FLOW.P.npp,
      ),
      fireWithFlow(
        { id: 4, optionChainId: 'ALIGNED-P', optionType: 'P' },
        COUNTER_FLOW.C.ncp,
        COUNTER_FLOW.C.npp,
      ),
      fireWithFlow(
        { id: 5, optionChainId: 'NO-SNAPSHOT', optionType: 'C' },
        null,
        null,
      ),
    ];
    mockUseLotteryFinder.mockReturnValue(feedResult({ fires, total: 5 }));
    renderSection();
    const chip = screen.getByTestId('lottery-hide-counter-flow-chip');

    // Off: nothing hidden, so no count anywhere.
    expect(chip).toHaveTextContent(/hide counter-flow$/);
    expect(screen.queryByText(/counter-flow hidden/)).not.toBeInTheDocument();

    fireEvent.click(chip);

    expect(screen.queryByTestId('lottery-row-COUNTER-C')).toBeNull();
    expect(screen.queryByTestId('lottery-row-COUNTER-P')).toBeNull();
    expect(screen.getByTestId('lottery-row-ALIGNED-C')).toBeInTheDocument();
    expect(screen.getByTestId('lottery-row-ALIGNED-P')).toBeInTheDocument();
    expect(screen.getByTestId('lottery-row-NO-SNAPSHOT')).toBeInTheDocument();
    expect(chip).toHaveTextContent(/hide counter-flow\s*−2$/);
    expect(screen.getByText('(2 counter-flow hidden)')).toBeInTheDocument();
  });
});

// ============================================================
// Conviction: multi-leg legs count as one fire
// ============================================================

// Owner decision 2026-12-09 ("exclude multi-leg"). The section's row mapper
// hands each fire's `anchorLegKind` to the grouping hook, which counts the legs
// of one multi-leg order (the same trigger time) as one fire. These render the
// real hook and mapper; the stubbed group shows the `conviction` flag it gets.
describe('LotteryFinderSection gaps: multi-leg legs count as one fire for conviction', () => {
  const SECOND = '2026-05-08T19:30:00Z';

  function fireAt(
    id: number,
    strike: number,
    anchorLegKind: 'single' | 'multi_leg',
    triggerTimeCt = SECOND,
  ): LotteryFire {
    return makeFire({
      id,
      optionChainId: `AAPL-${id}`,
      strike,
      anchorLegKind,
      triggerTimeCt,
    });
  }

  it('flags no conviction for the three legs of one multi-leg order', () => {
    const fires = [
      fireAt(1, 200, 'multi_leg'),
      fireAt(2, 205, 'multi_leg'),
      fireAt(3, 210, 'multi_leg'),
    ];
    mockUseLotteryFinder.mockReturnValue(feedResult({ fires, total: 3 }));
    renderSection();
    expect(screen.getByTestId('lottery-row-AAPL-1')).toHaveAttribute(
      'data-conviction',
      'false',
    );
  });

  it('flags conviction for three separate single fires in the same second', () => {
    const fires = [
      fireAt(1, 200, 'single'),
      fireAt(2, 205, 'single'),
      fireAt(3, 210, 'single'),
    ];
    mockUseLotteryFinder.mockReturnValue(feedResult({ fires, total: 3 }));
    renderSection();
    expect(screen.getByTestId('lottery-row-AAPL-1')).toHaveAttribute(
      'data-conviction',
      'true',
    );
  });
});
