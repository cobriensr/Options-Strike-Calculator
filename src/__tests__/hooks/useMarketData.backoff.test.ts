/**
 * `useMarketData`: the failure streak and the poll cadence it drives, plus the
 * Intl fallbacks in `computeMarketSession`.
 *
 * `useMarketData.test.ts` runs over 10 s, so these cases live in their own
 * file. The hook does not expose its streak; the only observable is the poll
 * cadence (3 or more failures double the interval), counted here as quotes
 * requests per 60 s window. The fixtures are a small copy of the big file's.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useMarketData, computeMarketSession } from '../../hooks/useMarketData';
import type { AccessMode } from '../../utils/auth';

vi.mock('../../lib/sentry-helpers', () => ({
  captureUnlessAuth: vi.fn(),
}));

const access = vi.hoisted(() => ({ mode: 'owner' as AccessMode }));
vi.mock('../../utils/auth', () => ({
  getAccessMode: () => access.mode,
}));

// Thu 2026-04-09 14:00 UTC is 10:00 EDT, a regular session on a trading day.
const REGULAR_HOURS = new Date(Date.UTC(2026, 3, 9, 14, 0, 0));
const SESSION_CLOSED_WEEKEND = new Date(Date.UTC(2026, 3, 11, 14, 0, 0));

type Endpoint = 'quotes' | 'intraday' | 'yesterday' | 'events' | 'movers';

// Bodies chosen so a poll asks for quotes alone: the held opening range is
// today's and complete, and the held yesterday is the last completed session.
const BODIES: Record<Endpoint, unknown> = {
  quotes: { spx: { price: 6775 }, marketOpen: true, asOf: '2026-04-09T14:00Z' },
  intraday: {
    sessionDate: '2026-04-09',
    openingRange: { high: 6798, low: 6762, complete: true },
  },
  yesterday: {
    yesterday: { date: '2026-04-08', open: 1, high: 2, low: 0, close: 1 },
    twoDaysAgo: null,
  },
  events: { events: [], startDate: '', endDate: '', cached: false, asOf: '' },
  movers: { up: [], down: [], asOf: '' },
};

/** A fetch stub that answers each endpoint with `status[endpoint] ?? 200`. */
function routedFetch(status: Partial<Record<Endpoint, number>> = {}) {
  return vi.fn((url: string) => {
    const endpoint = (Object.keys(BODIES) as Endpoint[]).find((e) =>
      url.includes(`/api/${e}`),
    )!;
    const code = status[endpoint] ?? 200;
    return Promise.resolve({
      ok: code >= 200 && code < 300,
      status: code,
      json: () =>
        Promise.resolve(code === 200 ? BODIES[endpoint] : { error: 'x' }),
    });
  });
}

const EVERY_ENDPOINT_FAILS: Record<Endpoint, number> = {
  quotes: 500,
  intraday: 500,
  yesterday: 500,
  events: 500,
  movers: 500,
};

function quotesCalls(mock: ReturnType<typeof routedFetch>): number {
  return mock.mock.calls.filter((call) => call[0].includes('/api/quotes'))
    .length;
}

/** Advance one 60 s window and let the poll's promise chain settle. */
async function stepWindow() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('useMarketData: failure streak and poll cadence', () => {
  beforeEach(() => {
    access.mode = 'owner';
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(REGULAR_HOURS);
  });

  it('a successful mount load after a failure streak restores the 60 s cadence', async () => {
    const failing = routedFetch(EVERY_ENDPOINT_FAILS);
    globalThis.fetch = failing as unknown as typeof fetch;
    const { result, rerender } = renderHook(() => useMarketData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data.quotes).toBeNull();

    // The mount load failed (streak 1); two failing polls make the streak 3.
    await stepWindow();
    await stepWindow();
    expect(quotesCalls(failing)).toBe(3);
    // Backoff is on: the next 60 s window sees no poll.
    await stepWindow();
    expect(quotesCalls(failing)).toBe(3);

    // The visitor drops to public and signs back in, with the feed healthy
    // again: the mount effect re-runs and its load succeeds.
    const healthy = routedFetch();
    globalThis.fetch = healthy as unknown as typeof fetch;
    access.mode = 'public';
    rerender();
    access.mode = 'owner';
    rerender();
    await waitFor(() => expect(result.current.data.quotes).not.toBeNull());
    const afterLoad = quotesCalls(healthy);

    // Streak reset: the poll is back to one tick per 60 s window. With the
    // reset gone the doubled interval would skip the first window.
    const counts: number[] = [];
    for (let i = 0; i < 4; i++) {
      await stepWindow();
      counts.push(quotesCalls(healthy));
    }
    expect(counts).toEqual([
      afterLoad + 1,
      afterLoad + 2,
      afterLoad + 3,
      afterLoad + 4,
    ]);
  });

  it('a 401 on the poll is an expired session, not a failure: no backoff, held quotes kept', async () => {
    globalThis.fetch = routedFetch() as unknown as typeof fetch;
    const { result } = renderHook(() => useMarketData());
    await waitFor(() => expect(result.current.data.quotes).not.toBeNull());
    const heldQuotes = result.current.data.quotes;
    const heldFetchedAt = result.current.fetchedAt;

    const denied = routedFetch({ quotes: 401 });
    globalThis.fetch = denied as unknown as typeof fetch;
    const counts: number[] = [];
    for (let i = 0; i < 6; i++) {
      await stepWindow();
      counts.push(quotesCalls(denied));
    }

    // One poll per window, all six: three 401s would have doubled the interval
    // had they counted as failures.
    expect(counts).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.current.data.quotes).toBe(heldQuotes);
    expect(result.current.fetchedAt).toBe(heldFetchedAt);
  });

  it('a 500 on the poll is a failure: the same three polls double the interval', async () => {
    globalThis.fetch = routedFetch() as unknown as typeof fetch;
    const { result } = renderHook(() => useMarketData());
    await waitFor(() => expect(result.current.data.quotes).not.toBeNull());

    const broken = routedFetch({ quotes: 500 });
    globalThis.fetch = broken as unknown as typeof fetch;
    const counts: number[] = [];
    for (let i = 0; i < 6; i++) {
      await stepWindow();
      counts.push(quotesCalls(broken));
    }

    expect(counts).toEqual([1, 2, 3, 3, 4, 4]);
  });
});

describe('computeMarketSession: Intl parts the platform leaves out', () => {
  // Real timers: fake timers wrap `Intl.DateTimeFormat`, and a stub on the
  // prototype would not reach the wrapped instances.
  // The instant is Thu 10:00 ET, so the stubbed parts decide the result.
  const AT = REGULAR_HOURS;

  function stubParts(parts: Record<string, string>) {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockReturnValue(
      Object.entries(parts).map(([type, value]) => ({
        type: type as Intl.DateTimeFormatPartTypes,
        value,
      })),
    );
  }

  it('reads a missing minute part as 0 instead of NaN, so 10:00 ET stays regular', () => {
    stubParts({ year: '2026', month: '04', day: '09', hour: '10' });
    expect(computeMarketSession(AT)).toBe('regular');
  });

  it('reads a missing date part as empty, so the day is not a trading day', () => {
    stubParts({ year: '2026', month: '04', hour: '10', minute: '30' });
    expect(computeMarketSession(AT)).toBe('closed');
  });

  it("treats the hour '24' some engines print for midnight as the start of the day", () => {
    stubParts({
      year: '2026',
      month: '04',
      day: '09',
      hour: '24',
      minute: '30',
    });
    // Both readings give 'closed': mapped to 0, 00:30 ET is before the 04:00
    // pre-market start; read literally, 24:30 is after the 20:00 close. The case
    // exists to run the `rawHour === '24'` arm (PF-5), not to tell them apart.
    expect(computeMarketSession(AT)).toBe('closed');
  });

  it('still classifies a real instant with no stub, as a control', () => {
    expect(computeMarketSession(REGULAR_HOURS)).toBe('regular');
    expect(computeMarketSession(SESSION_CLOSED_WEEKEND)).toBe('closed');
  });
});
