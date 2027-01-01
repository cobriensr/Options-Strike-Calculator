import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useDarkPoolLevels } from '../../hooks/useDarkPoolLevels';
import type { DarkPoolLevel } from '../../hooks/useDarkPoolLevels';
import { POLL_INTERVALS } from '../../constants';

// ── Mocks ─────────────────────────────────────────────────

vi.mock('../../utils/auth', () => ({
  checkIsOwner: vi.fn(() => true),
}));

import { checkIsOwner } from '../../utils/auth';

const mockFetch = vi.fn().mockResolvedValue({
  ok: true,
  json: async () => ({ levels: [], date: '2026-04-02' }),
});
vi.stubGlobal('fetch', mockFetch);

// ── Helpers ───────────────────────────────────────────────

function makeLevel(overrides: Partial<DarkPoolLevel> = {}): DarkPoolLevel {
  return {
    level: 6575,
    totalPremium: 1_300_000_000,
    tradeCount: 13,
    totalShares: 2_000_000,
    latestTime: '2026-04-02T16:30:00Z',
    updatedAt: '2026-04-02T16:35:00Z',
    ...overrides,
  };
}

// ── Lifecycle ─────────────────────────────────────────────

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  // Pinned to Thursday 2026-04-02 12:00 ET: ET midnight is 12 h away, so no
  // run, and none of the `advanceTimersByTime` calls below, can cross it. The
  // hook follows today across ET midnight: its date moves, so its fetch
  // callback changes, the eager-fetch effect refires and one fetch lands for
  // the new date, with any scrub dropped (a scrub belongs to its date). A
  // clock that started within a few poll intervals of midnight saw that fetch
  // in the "does not poll" tests. The latest past date below is 2026-03-28,
  // and the mocked responses carry 2026-04-02.
  vi.setSystemTime(new Date('2026-04-02T16:00:00Z'));
  mockFetch.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ levels: [], date: '2026-04-02' }),
  });
  vi.mocked(checkIsOwner).mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();

  vi.stubGlobal('fetch', mockFetch);
});

// ============================================================
// INITIAL STATE
// ============================================================

describe('useDarkPoolLevels: initial state', () => {
  it('returns empty levels initially', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));

    await act(async () => {});

    expect(result.current.levels).toEqual([]);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('starts in loading state', () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    expect(result.current.loading).toBe(true);
  });

  it('starts live with no scrub time', () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    expect(result.current.scrubTime).toBeNull();
    expect(result.current.isLive).toBe(true);
    expect(result.current.isScrubbed).toBe(false);
  });
});

// ============================================================
// FETCHING
// ============================================================

describe('useDarkPoolLevels: fetching', () => {
  it('fetches dark pool levels on mount when owner and market open', async () => {
    renderHook(() => useDarkPoolLevels(true));

    await act(async () => {});

    expect(mockFetch).toHaveBeenCalledTimes(1);
    // Live mode: always sends ?date= but never ?time=
    const url = mockFetch.mock.calls[0]?.[0] as string;
    expect(url).toContain('date=');
    expect(url).not.toContain('time=');
  });

  it('returns levels from API response', async () => {
    const levels = [makeLevel(), makeLevel({ level: 6600 })];
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ levels, date: '2026-04-02' }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));

    await waitFor(() => expect(result.current.levels).toHaveLength(2));

    expect(result.current.levels[0]!.level).toBe(6575);
    expect(result.current.error).toBeNull();
  });

  it('sets fetchedAt from first level (legacy fallback, epoch ms)', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        levels: [makeLevel({ updatedAt: '2026-04-02T17:00:00Z' })],
        date: '2026-04-02',
      }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));

    await waitFor(() =>
      expect(result.current.fetchedAt).toBe(Date.parse('2026-04-02T17:00:00Z')),
    );
  });

  // REGRESSION GUARD: the displayed freshness badge used to be derived
  // from levels[0].updatedAt (the highest-premium row's timestamp). On
  // days where the top row is a big anchor level that gets its only
  // prints early and never receives more, that timestamp freezes while
  // the cron is still happily writing lower-ranked levels every minute.
  // The server now returns meta.lastUpdated = MAX(updated_at) across all
  // rows, which reflects the cron's actual last successful write. The
  // hook must prefer meta.lastUpdated when present.
  it('prefers meta.lastUpdated over levels[0].updatedAt when both are present', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        // Top row has a STALE updatedAt (hours behind) — simulating a
        // frozen anchor level.
        levels: [makeLevel({ updatedAt: '2026-04-02T13:30:00Z' })],
        date: '2026-04-02',
        // The cron's actual last successful write is much more recent.
        meta: { lastUpdated: '2026-04-02T19:58:00Z' },
      }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));

    await waitFor(() =>
      expect(result.current.fetchedAt).toBe(Date.parse('2026-04-02T19:58:00Z')),
    );
  });

  it('turns an unparseable meta.lastUpdated into a null fetchedAt, not NaN', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        levels: [makeLevel()],
        date: '2026-04-02',
        meta: { lastUpdated: '2026-04-02T17:00:00Z' },
      }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        levels: [makeLevel({ level: 7000 })],
        date: '2026-04-02',
        meta: { lastUpdated: 'not-a-date' },
      }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));
    await waitFor(() =>
      expect(result.current.fetchedAt).toBe(Date.parse('2026-04-02T17:00:00Z')),
    );

    act(() => {
      result.current.refresh();
    });

    await waitFor(() => expect(result.current.levels[0]!.level).toBe(7000));
    expect(result.current.fetchedAt).toBeNull();
  });
});

// ============================================================
// POLLING
// ============================================================

describe('useDarkPoolLevels: polling', () => {
  it('polls at POLL_INTERVALS.DARK_POOL interval', async () => {
    renderHook(() => useDarkPoolLevels(true));

    await act(async () => {});

    const initialCalls = mockFetch.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL);
    });

    expect(mockFetch.mock.calls.length).toBeGreaterThan(initialCalls);
  });

  it('cleans up interval on unmount', async () => {
    const { unmount } = renderHook(() => useDarkPoolLevels(true));

    await act(async () => {});

    const callsAfterMount = mockFetch.mock.calls.length;
    unmount();

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL * 3);
    });

    expect(mockFetch.mock.calls).toHaveLength(callsAfterMount);
  });

  it('advances the displayed fetchedAt when polling fetches fresh data', async () => {
    // REGRESSION GUARD: the previous bug was that the hook coupled to
    // `selectedTime`, so every poll refetched the same stale snapshot. Fetch
    // counts still incremented, but the displayed `fetchedAt` never changed,
    // so the panel looked frozen to the user. This test asserts that the
    // user-facing state actually advances — not just that polling fires.
    //
    // Use today's date (computed at runtime) so the `isToday` branch in the
    // dispatch ladder activates polling. A hardcoded past date would fall
    // into the one-shot BACKTEST branch and never poll.
    const todayET = new Date().toLocaleDateString('en-CA', {
      timeZone: 'America/New_York',
    });

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        levels: [makeLevel({ updatedAt: `${todayET}T19:58:00Z` })],
        date: todayET,
      }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));

    await waitFor(() =>
      expect(result.current.fetchedAt).toBe(Date.parse(`${todayET}T19:58:00Z`)),
    );

    // Next poll: the cron has written a newer block. The displayed
    // fetchedAt must advance.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        levels: [makeLevel({ updatedAt: `${todayET}T19:59:00Z` })],
        date: todayET,
      }),
    });

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL);
    });

    await waitFor(() =>
      expect(result.current.fetchedAt).toBe(Date.parse(`${todayET}T19:59:00Z`)),
    );
  });

  it('does not poll when scrub time is set (scrubbed snapshots are static)', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // Enter scrub mode
    act(() => {
      result.current.scrubPrev();
    });
    await act(async () => {});

    const callsAfterScrub = mockFetch.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL * 3);
    });

    expect(mockFetch.mock.calls).toHaveLength(callsAfterScrub);
  });
});

// ============================================================
// GATING
// ============================================================

describe('useDarkPoolLevels: gating', () => {
  it('does not fetch when not owner', async () => {
    vi.mocked(checkIsOwner).mockReturnValue(false);

    renderHook(() => useDarkPoolLevels(true));

    await act(async () => {});

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fetches once but does not poll when market is closed', async () => {
    // After-hours BACKTEST view of today — still show the day's data, but
    // no point polling when no fresh blocks are being written.
    renderHook(() => useDarkPoolLevels(false));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL * 5);
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('sets loading to false when not owner', async () => {
    vi.mocked(checkIsOwner).mockReturnValue(false);

    const { result } = renderHook(() => useDarkPoolLevels(true));

    await act(async () => {});

    expect(result.current.loading).toBe(false);
  });

  it('sets loading to false when market closed', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(false));

    await act(async () => {});

    expect(result.current.loading).toBe(false);
  });
});

// ============================================================
// ERROR HANDLING
// ============================================================

describe('useDarkPoolLevels: error handling', () => {
  it('sets error on non-ok response after FAIL_GRACE_COUNT consecutive misses', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Internal error' }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));

    // First miss is swallowed by the grace count — banner stays quiet.
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();

    // Trigger a second poll → counter reaches FAIL_GRACE_COUNT.
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL);
    });
    await waitFor(() =>
      expect(result.current.error).toBe('Failed to load dark pool data'),
    );
  });

  it('does not set error on 401 response', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Not authenticated' }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));

    await act(async () => {});

    expect(result.current.error).toBeNull();
  });

  it('sets error on network failure after FAIL_GRACE_COUNT consecutive misses', async () => {
    mockFetch.mockRejectedValue(new Error('Network error'));

    const { result } = renderHook(() => useDarkPoolLevels(true));

    // First failure swallowed.
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();

    // Second consecutive failure → error surfaces.
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL);
    });
    await waitFor(() => expect(result.current.error).toBe('Network error'));
  });

  it('clears error on successful subsequent fetch', async () => {
    // Two consecutive failures first to actually surface the error.
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'fail' }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'fail' }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL);
    });
    await waitFor(() => expect(result.current.error).toBeTruthy());

    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ levels: [], date: '2026-04-02' }),
    });

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL);
    });

    await waitFor(() => expect(result.current.error).toBeNull());
  });
});

// ============================================================
// BACKTEST MODE (selectedDate)
// ============================================================

describe('useDarkPoolLevels: backtest mode', () => {
  it('fetches with date param when selectedDate is changed', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ levels: [makeLevel()], date: '2026-03-28' }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(false));
    await act(async () => {});

    act(() => {
      result.current.setSelectedDate('2026-03-28');
    });
    await act(async () => {});

    const calls = mockFetch.mock.calls;
    const lastCall = calls.at(-1)?.[0] as string;
    expect(lastCall).toContain('date=2026-03-28');
  });

  it('fetches once without polling after date changes to past', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ levels: [], date: '2026-03-28' }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(false));
    await act(async () => {});

    act(() => {
      result.current.setSelectedDate('2026-03-28');
    });
    await act(async () => {});

    const callsAfterDateChange = mockFetch.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL * 3);
    });

    expect(mockFetch.mock.calls).toHaveLength(callsAfterDateChange);
  });

  it('does not fetch in backtest mode when not owner', async () => {
    vi.mocked(checkIsOwner).mockReturnValue(false);

    const { result } = renderHook(() => useDarkPoolLevels(false));
    await act(async () => {});

    act(() => {
      result.current.setSelectedDate('2026-03-28');
    });
    await act(async () => {});

    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ============================================================
// TIME SCRUBBING
// ============================================================

describe('useDarkPoolLevels: time scrubbing', () => {
  it('does not include time= param in live mode', async () => {
    // REGRESSION GUARD: the hook must never send ?time= when the user has not
    // explicitly scrubbed. Coupling to the app's time picker caused the
    // "panel appears frozen while polling" bug — polling refetched the same
    // stale snapshot every cycle while updatedAt never advanced.
    renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    const url = mockFetch.mock.calls[0]?.[0] as string;
    expect(url).not.toContain('time=');
  });

  it('includes time= param after scrubPrev', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    act(() => {
      result.current.scrubPrev();
    });
    await act(async () => {});

    const lastUrl = mockFetch.mock.calls.at(-1)?.[0] as string;
    expect(lastUrl).toContain('time=');
    expect(result.current.isScrubbed).toBe(true);
    expect(result.current.isLive).toBe(false);
  });

  it('removes time= param after scrubLive', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // Enter scrub mode
    act(() => {
      result.current.scrubPrev();
    });
    await act(async () => {});

    // Return to live
    act(() => {
      result.current.scrubLive();
    });
    await act(async () => {});

    expect(result.current.isLive).toBe(true);
    expect(result.current.scrubTime).toBeNull();
  });

  it('canScrubPrev is true in live mode (entering scrub)', () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    expect(result.current.canScrubPrev).toBe(true);
  });

  it('canScrubNext is false in live mode', () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    expect(result.current.canScrubNext).toBe(false);
  });

  it('resets scrubTime when selectedDate changes', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // Enter scrub mode
    act(() => {
      result.current.scrubPrev();
    });
    await act(async () => {});
    expect(result.current.scrubTime).not.toBeNull();

    // Change date → scrub time should reset
    act(() => {
      result.current.setSelectedDate('2026-03-28');
    });
    await act(async () => {});
    expect(result.current.scrubTime).toBeNull();
  });

  it('scrubPrev from first grid slot stays at first slot (canScrubPrev becomes false)', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // Enter scrub mode — jumps to lastGridTimeBeforeNow()
    act(() => result.current.scrubPrev());
    await act(async () => {});

    const firstScrubTime = result.current.scrubTime;
    expect(firstScrubTime).not.toBeNull();

    // Keep pressing prev until we can't go further
    while (result.current.canScrubPrev) {
      act(() => result.current.scrubPrev());
    }
    await act(async () => {});

    // At the first slot, canScrubPrev is false
    expect(result.current.canScrubPrev).toBe(false);
    expect(result.current.scrubTime).toBe('08:30');
  });

  it('scrubNext when scrubTime is null is a no-op', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // In live mode, scrubTime is null — scrubNext should not move it
    expect(result.current.scrubTime).toBeNull();
    expect(result.current.canScrubNext).toBe(false);

    act(() => result.current.scrubNext());
    await act(async () => {});

    expect(result.current.scrubTime).toBeNull();
  });

  it('scrubNext advances the time slot forward from a scrubbed position', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // Enter scrub mode
    act(() => result.current.scrubPrev());
    await act(async () => {});

    // Now go prev all the way to '08:30' to guarantee canScrubNext is true
    while (result.current.canScrubPrev) {
      act(() => result.current.scrubPrev());
    }
    await act(async () => {});
    expect(result.current.scrubTime).toBe('08:30');

    // scrubNext should advance to '08:35'
    act(() => result.current.scrubNext());
    await act(async () => {});
    expect(result.current.scrubTime).toBe('08:35');
    expect(result.current.canScrubNext).toBe(true);
  });

  it('scrubNext at last grid slot stays at last slot', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // Scrub back to the first slot
    act(() => result.current.scrubPrev());
    await act(async () => {});
    while (result.current.canScrubPrev) {
      act(() => result.current.scrubPrev());
    }
    await act(async () => {});

    // Advance all the way to the last slot
    while (result.current.canScrubNext) {
      act(() => result.current.scrubNext());
    }
    await act(async () => {});

    expect(result.current.canScrubNext).toBe(false);
    expect(result.current.scrubTime).toBe('15:00');
  });

  it('scrubTo jumps directly to a valid mid-grid time slot', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    act(() => result.current.scrubTo('10:30'));
    await act(async () => {});

    expect(result.current.scrubTime).toBe('10:30');
    expect(result.current.isScrubbed).toBe(true);
  });

  it('scrubTo to the last grid slot (15:00) resumes live mode', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // First, scrub away from live.
    act(() => result.current.scrubPrev());
    await act(async () => {});
    expect(result.current.isScrubbed).toBe(true);

    // scrubTo('15:00') is the last slot — should reset to live (null).
    act(() => result.current.scrubTo('15:00'));
    await act(async () => {});

    expect(result.current.scrubTime).toBeNull();
    expect(result.current.isLive).toBe(true);
  });

  it('scrubTo with an invalid time string is a no-op', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // Starting from live; invalid time should not change scrubTime.
    act(() => result.current.scrubTo('99:99'));
    await act(async () => {});
    expect(result.current.scrubTime).toBeNull();

    // Also should not enter scrub mode from a non-grid value.
    act(() => result.current.scrubTo('12:34'));
    await act(async () => {});
    expect(result.current.scrubTime).toBeNull();
  });

  it('lastGridTimeBeforeNow anchors to 08:30 when current CT time is before market open', async () => {
    // Simulate a time well before market open (06:00 CT = 11:00 UTC in CDT)
    vi.setSystemTime(new Date('2026-04-13T11:00:00Z'));

    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // scrubPrev from live mode calls lastGridTimeBeforeNow() — when CT time is
    // before 08:30 no slot qualifies, so the function returns TIME_GRID[0] ('08:30')
    act(() => result.current.scrubPrev());
    await act(async () => {});

    expect(result.current.scrubTime).toBe('08:30');
  });
});

// ============================================================
// REFRESH
// ============================================================

describe('useDarkPoolLevels: refresh', () => {
  it('calls fetchLevels immediately when refresh is invoked', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(false));
    await act(async () => {});

    const callsBefore = mockFetch.mock.calls.length;

    act(() => {
      result.current.refresh();
    });
    await act(async () => {});

    expect(mockFetch.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it('sets loading to true when refresh is invoked', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(false));
    await act(async () => {});

    // At this point loading is false (fetch resolved)
    expect(result.current.loading).toBe(false);

    // Trigger a slow fetch so loading stays true for a moment
    let resolveHold: () => void = () => {};
    mockFetch.mockReturnValueOnce(
      new Promise((res) => {
        resolveHold = () =>
          res({
            ok: true,
            json: async () => ({ levels: [], date: '2026-04-02' }),
          });
      }),
    );

    act(() => {
      result.current.refresh();
    });

    // loading should be true while fetch is in-flight
    expect(result.current.loading).toBe(true);

    // Resolve the fetch
    await act(async () => {
      resolveHold();
    });
    expect(result.current.loading).toBe(false);
  });

  it('sends scrubTime in the refresh URL when scrubbed', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // Enter scrub mode
    act(() => result.current.scrubPrev());
    await act(async () => {});

    const scrubTime = result.current.scrubTime;
    expect(scrubTime).not.toBeNull();

    mockFetch.mockClear();
    act(() => result.current.refresh());
    await act(async () => {});

    const url = mockFetch.mock.calls[0]?.[0] as string;
    // URLSearchParams encodes ':' as '%3A'
    expect(url).toContain(`time=${encodeURIComponent(scrubTime!)}`);
  });
});

// ============================================================
// ABORT
// ============================================================

describe('useDarkPoolLevels: abort', () => {
  it('aborts the in-flight request when selectedSymbol changes mid-flight', async () => {
    vi.useRealTimers();
    // First fetch hangs until aborted; symbol switch should fire
    // AbortError on the old controller and let the new fetch land.
    const abortRef: { signal: AbortSignal | null } = { signal: null };
    mockFetch.mockReset();
    mockFetch.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          abortRef.signal = init.signal ?? null;
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        levels: [makeLevel({ level: 7000 })],
        date: '2026-04-02',
      }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));

    // First fetch in-flight.
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    // Switch symbol — old AbortController must fire, new fetch lands.
    act(() => {
      result.current.setSelectedSymbol('QQQ');
    });

    await waitFor(() => expect(result.current.levels).toHaveLength(1));
    expect(result.current.levels[0]!.level).toBe(7000);
    expect(result.current.error).toBeNull();
    expect(abortRef.signal?.aborted).toBe(true);
  });

  it('bails after fetch resolves if superseded by a newer selectedSymbol set', async () => {
    vi.useRealTimers();
    // First fetch resolves successfully AFTER it has been superseded
    // by the symbol change — the hook must check
    // `ctrl.signal.aborted` between resolve and JSON parse and bail
    // so the stale SPX response can't clobber the winning QQQ state.
    let resolveFirst!: (value: unknown) => void;
    const aborts: AbortSignal[] = [];
    mockFetch.mockReset();
    mockFetch.mockImplementationOnce((_url: string, init: RequestInit) => {
      if (init.signal) aborts.push(init.signal);
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        levels: [makeLevel({ level: 7000 })],
        date: '2026-04-02',
      }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    // Switch — first ctrl is aborted, second fetch resolves with QQQ.
    act(() => {
      result.current.setSelectedSymbol('QQQ');
    });
    await waitFor(() => expect(result.current.levels).toHaveLength(1));
    expect(result.current.levels[0]!.level).toBe(7000);
    expect(aborts[0]?.aborted).toBe(true);

    // Now resolve the first fetch's body — the hook should detect the
    // controller was superseded and bail without clobbering QQQ state.
    await act(async () => {
      resolveFirst({
        ok: true,
        json: async () => ({
          levels: [makeLevel({ level: 6575 })],
          date: '2026-04-02',
        }),
      });
      await Promise.resolve();
    });

    // Still showing QQQ result, not the stale SPX one.
    expect(result.current.levels).toHaveLength(1);
    expect(result.current.levels[0]!.level).toBe(7000);
  });

  it('drops a body that finishes parsing after the request was superseded', async () => {
    vi.useRealTimers();
    // The first response resolves (so the hook passes its post-fetch check)
    // and then parks on res.json(); the symbol changes while it waits.
    let resolveBody!: (value: unknown) => void;
    const firstJson = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveBody = resolve;
        }),
    );
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce({ ok: true, json: firstJson });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        levels: [makeLevel({ level: 7000 })],
        date: '2026-04-02',
      }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));
    await waitFor(() => expect(firstJson).toHaveBeenCalledTimes(1));

    act(() => {
      result.current.setSelectedSymbol('QQQ');
    });
    await waitFor(() => expect(result.current.levels).toHaveLength(1));
    expect(result.current.levels[0]!.level).toBe(7000);

    await act(async () => {
      resolveBody({
        levels: [makeLevel({ level: 6575 }), makeLevel({ level: 6600 })],
        date: '2026-04-02',
      });
      await Promise.resolve();
    });

    // The stale body never lands.
    expect(result.current.levels).toHaveLength(1);
    expect(result.current.levels[0]!.level).toBe(7000);
    expect(result.current.error).toBeNull();
  });

  it('does not count a failure from a request that was already superseded', async () => {
    vi.useRealTimers();
    let rejectFirst!: (reason: unknown) => void;
    mockFetch.mockReset();
    mockFetch.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        levels: [makeLevel({ level: 7000 })],
        date: '2026-04-02',
      }),
    });

    const { result } = renderHook(() => useDarkPoolLevels(true));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    act(() => {
      result.current.setSelectedSymbol('QQQ');
    });
    await waitFor(() => expect(result.current.levels).toHaveLength(1));

    // The superseded request fails with a plain error, not an AbortError.
    await act(async () => {
      rejectFirst(new Error('late failure'));
      await Promise.resolve();
    });
    expect(result.current.error).toBeNull();

    // One genuine miss is still inside the grace count. Had the late failure
    // counted, this would be the second miss and the banner would show.
    mockFetch.mockRejectedValueOnce(new Error('real failure'));
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
  });

  it('keeps loading on while a newer request is in flight when the superseded one settles', async () => {
    vi.useRealTimers();
    let rejectFirst!: (reason: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    mockFetch.mockReset();
    mockFetch
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { result } = renderHook(() => useDarkPoolLevels(true));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    act(() => {
      result.current.setSelectedSymbol('QQQ');
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));

    // The superseded request fails first. The newer one owns `loading` until
    // it settles itself.
    await act(async () => {
      rejectFirst(new Error('late failure'));
      await Promise.resolve();
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.error).toBeNull();

    await act(async () => {
      resolveSecond({
        ok: true,
        json: async () => ({
          levels: [makeLevel({ level: 7000 })],
          date: '2026-04-02',
        }),
      });
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.levels).toHaveLength(1);
  });

  it('aborts the in-flight request on unmount', async () => {
    vi.useRealTimers();
    const abortRef: { signal: AbortSignal | null } = { signal: null };
    mockFetch.mockReset();
    mockFetch.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise(() => {
          abortRef.signal = init.signal ?? null;
        }),
    );

    const { unmount } = renderHook(() => useDarkPoolLevels(true));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(abortRef.signal?.aborted).toBe(false);

    unmount();
    expect(abortRef.signal?.aborted).toBe(true);
  });
});

// ============================================================
// ET MIDNIGHT WHILE THE APP IS OPEN
//
// The panel follows today unless the owner picked another date. Every case
// starts 30 s before an ET midnight; the shared clock's timer is armed for
// 1 s past it, so 31 s lands just after. Owner decision 2026-11-14.
// ============================================================

describe.each([
  {
    zone: 'EST (winter)',
    start: '2026-11-10T04:59:30Z',
    night: '2026-11-09',
    morning: '2026-11-10',
  },
  {
    zone: 'EDT (summer)',
    start: '2026-07-15T03:59:30Z',
    night: '2026-07-14',
    morning: '2026-07-15',
  },
])('useDarkPoolLevels: across the $zone midnight', (m) => {
  beforeEach(() => {
    vi.setSystemTime(new Date(m.start));
  });

  async function crossMidnight() {
    await act(async () => {
      vi.advanceTimersByTime(31_000);
    });
  }

  const fetchedUrls = () => mockFetch.mock.calls.map((c) => c[0] as string);

  it('follows the new date and stays live', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});
    expect(result.current.selectedDate).toBe(m.night);
    expect(result.current.isLive).toBe(true);
    mockFetch.mockClear();

    await crossMidnight();

    expect(result.current.selectedDate).toBe(m.morning);
    expect(result.current.isLive).toBe(true);
    // The roll refetched, for the new date and with no ?time=.
    expect(fetchedUrls().at(-1)).toContain(`date=${m.morning}`);
    expect(fetchedUrls().at(-1)).not.toContain('time=');
  });

  it('polls the new date after the roll', async () => {
    renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});
    await crossMidnight();
    mockFetch.mockClear();

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL);
    });

    expect(fetchedUrls()).toHaveLength(1);
    expect(fetchedUrls()[0]).toContain(`date=${m.morning}`);
  });

  it('reads the date as today in a render just past midnight, before the clock ticks', async () => {
    const { result, rerender } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});

    // The wall clock is 0.5 s past midnight; the shared clock's timer (armed
    // for 1 s past it) has not fired, so the date is still the night's. A
    // render now must judge it live by the same clock, not by the wall clock.
    act(() => {
      vi.setSystemTime(new Date(Date.parse(m.start) + 30_500));
    });
    rerender();

    expect(result.current.selectedDate).toBe(m.night);
    expect(result.current.isLive).toBe(true);
  });

  it('clears a scrub in progress when the date rolls', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});
    act(() => {
      result.current.scrubPrev();
    });
    await act(async () => {});
    expect(result.current.isScrubbed).toBe(true);

    await crossMidnight();

    expect(result.current.scrubTime).toBeNull();
    expect(result.current.selectedDate).toBe(m.morning);
    expect(result.current.isLive).toBe(true);
  });

  // A scrub time belongs to the date and symbol it was set on. The commit
  // that carries a new date or symbol must not still hold the old time, or the
  // effect that fetches runs with both and requests the new view at the old
  // time before the clean request.
  describe('never asks for a new view at the old scrub time', () => {
    async function mountScrubbed() {
      const hook = renderHook(() => useDarkPoolLevels(true));
      await act(async () => {});
      act(() => {
        hook.result.current.scrubPrev();
      });
      await act(async () => {});
      expect(hook.result.current.isScrubbed).toBe(true);
      mockFetch.mockClear();
      return hook;
    }
    const timedUrls = (needle: string) =>
      fetchedUrls().filter((u) => u.includes(needle) && u.includes('time='));

    it('when the date rolls while scrubbed', async () => {
      await mountScrubbed();

      await crossMidnight();

      expect(timedUrls(`date=${m.morning}`)).toEqual([]);
      expect(fetchedUrls().at(-1)).toContain(`date=${m.morning}`);
      expect(fetchedUrls().at(-1)).not.toContain('time=');
    });

    it('when a date is picked while scrubbed', async () => {
      const { result } = await mountScrubbed();

      act(() => {
        result.current.setSelectedDate('2026-03-11');
      });
      await act(async () => {});

      expect(timedUrls('date=2026-03-11')).toEqual([]);
      expect(fetchedUrls().at(-1)).not.toContain('time=');
    });

    it('when the symbol changes while scrubbed', async () => {
      const { result } = await mountScrubbed();

      act(() => {
        result.current.setSelectedSymbol('NDX');
      });
      await act(async () => {});

      expect(timedUrls('symbol=NDX')).toEqual([]);
      expect(fetchedUrls().at(-1)).toContain('symbol=NDX');
      expect(fetchedUrls().at(-1)).not.toContain('time=');
    });

    it('and a scrub does not come back when the date returns', async () => {
      const { result } = await mountScrubbed();

      act(() => {
        result.current.setSelectedDate('2026-03-11');
      });
      await act(async () => {});
      act(() => {
        result.current.setSelectedDate(m.night);
      });
      await act(async () => {});

      expect(result.current.isScrubbed).toBe(false);
      expect(result.current.scrubTime).toBeNull();
    });
  });

  it('keeps a picked past date, and does not refetch or poll it', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});
    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });
    await act(async () => {});
    expect(result.current.selectedDate).toBe('2026-03-11');
    mockFetch.mockClear();

    await crossMidnight();
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DARK_POOL * 3);
    });

    expect(result.current.selectedDate).toBe('2026-03-11');
    expect(result.current.isLive).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps a picked past date when the symbol changes', async () => {
    // The effect that clears the scrub on a date or symbol change must
    // clear only the scrub, never the date.
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});
    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });
    await act(async () => {});

    act(() => {
      result.current.setSelectedSymbol('NDX');
    });
    await act(async () => {});

    expect(result.current.selectedDate).toBe('2026-03-11');
    expect(fetchedUrls().at(-1)).toContain('date=2026-03-11');
    expect(fetchedUrls().at(-1)).toContain('symbol=NDX');
  });

  it('LIVE from a past date goes back to following today', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});
    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });
    await act(async () => {});
    expect(result.current.isLive).toBe(false);

    act(() => {
      result.current.scrubLive();
    });
    await act(async () => {});

    expect(result.current.selectedDate).toBe(m.night);
    expect(result.current.isLive).toBe(true);
    expect(fetchedUrls().at(-1)).toContain(`date=${m.night}`);

    // It is following, not pinned to the night's string.
    await crossMidnight();
    expect(result.current.selectedDate).toBe(m.morning);
    expect(result.current.isLive).toBe(true);
  });

  it('follows today when the date field is emptied', async () => {
    const { result } = renderHook(() => useDarkPoolLevels(true));
    await act(async () => {});
    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });
    await act(async () => {});

    act(() => {
      result.current.setSelectedDate('');
    });
    await act(async () => {});

    expect(result.current.selectedDate).toBe(m.night);
    expect(fetchedUrls().at(-1)).not.toContain('date=&');
    expect(fetchedUrls().at(-1)).toContain(`date=${m.night}`);
  });
});
