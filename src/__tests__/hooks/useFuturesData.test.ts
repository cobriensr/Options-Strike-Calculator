import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useFuturesData } from '../../hooks/useFuturesData';
import type {
  FuturesSnapshotResponse,
  VixTermStructureData,
} from '../../hooks/useFuturesData';
import { POLL_INTERVALS } from '../../constants';

const VIX_TERM: VixTermStructureData = {
  live: {
    vix: 16.5,
    vix3m: 18.6,
    ratio: 0.887,
    band: 'CONTANGO',
    asOf: '2026-04-05T15:29:30Z',
  },
  priorClose: { vix: 16.39, vix3m: 18.58, ratio: 0.882, band: 'CONTANGO' },
  futuresRegime: 'CONTANGO',
};

// ============================================================
// MOCK FETCH
// ============================================================

const mockFetch = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Helpers ──────────────────────────────────────────────────

function makeApiResponse(
  overrides: Partial<FuturesSnapshotResponse> = {},
): FuturesSnapshotResponse {
  return {
    snapshots: [
      {
        symbol: 'ES',
        price: 5700,
        change1hPct: 0.15,
        changeDayPct: -0.3,
        volumeRatio: 1.2,
      },
      {
        symbol: 'NQ',
        price: 20500,
        change1hPct: 0.25,
        changeDayPct: 0.5,
        volumeRatio: 0.9,
      },
    ],
    vixTermStructure: VIX_TERM,
    esSpxBasis: 2.5,
    updatedAt: '2026-04-05T15:30:00Z',
    oldestTs: null,
    requestedAt: null,
    ...overrides,
  };
}

function mockOkResponse(data: FuturesSnapshotResponse) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
  });
}

function mockErrorResponse(status = 500) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    json: () => Promise.resolve({ error: 'Server error' }),
  });
}

// ============================================================
// TESTS
// ============================================================

describe('useFuturesData', () => {
  // ── Loading state ───────────────────────────────────────

  it('returns loading state initially', () => {
    // Never resolve so we stay in loading state
    mockFetch.mockReturnValueOnce(new Promise(() => {}));
    const { result } = renderHook(() => useFuturesData());

    expect(result.current.loading).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.snapshots).toEqual([]);
  });

  // ── Successful fetch ────────────────────────────────────

  it('fetches data on mount and populates all fields', async () => {
    const apiData = makeApiResponse();
    mockOkResponse(apiData);

    const { result } = renderHook(() => useFuturesData());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.snapshots).toHaveLength(2);
    expect(result.current.snapshots[0]!.symbol).toBe('ES');
    expect(result.current.snapshots[0]!.price).toBe(5700);
    expect(result.current.vixTermStructure).toEqual(VIX_TERM);
    expect(result.current.esSpxBasis).toBe(2.5);
    // Server returns ISO; hook coerces to canonical epoch ms.
    expect(result.current.fetchedAt).toBe(Date.parse('2026-04-05T15:30:00Z'));
    expect(result.current.error).toBeNull();

    expect(mockFetch).toHaveBeenCalledWith(
      '/api/futures/snapshot',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  // ── Error handling ──────────────────────────────────────

  it('handles fetch error gracefully', async () => {
    mockErrorResponse(500);

    const { result } = renderHook(() => useFuturesData());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Backend body: { error: 'Server error' } — surfaced verbatim.
    expect(result.current.error).toContain('Server error');
    expect(result.current.error).toContain('500');
    expect(result.current.snapshots).toEqual([]);
  });

  it('handles network error gracefully', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network failure'));

    const { result } = renderHook(() => useFuturesData());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.error).toBe('Network failure');
    expect(result.current.snapshots).toEqual([]);
  });

  // ── AbortController cleanup ─────────────────────────────

  it('aborts fetch on unmount', async () => {
    let abortSignal: AbortSignal | null | undefined;
    mockFetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
      abortSignal = init?.signal;
      return new Promise(() => {}); // never resolve
    });

    const { unmount } = renderHook(() => useFuturesData());
    unmount();

    expect(abortSignal?.aborted).toBe(true);
  });

  // ── Refetch ─────────────────────────────────────────────

  it('refresh function triggers a new fetch', async () => {
    const firstData = makeApiResponse();
    mockOkResponse(firstData);

    const { result } = renderHook(() => useFuturesData());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.snapshots).toHaveLength(2);

    // Set up second fetch with different data
    const secondData = makeApiResponse({
      snapshots: [
        {
          symbol: 'ES',
          price: 5750,
          change1hPct: 0.5,
          changeDayPct: 0.8,
          volumeRatio: 1.5,
        },
      ],
      updatedAt: '2026-04-05T16:00:00Z',
    });
    mockOkResponse(secondData);

    await act(async () => {
      result.current.refresh();
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.snapshots).toHaveLength(1);
    expect(result.current.snapshots[0]!.price).toBe(5750);
    expect(result.current.fetchedAt).toBe(Date.parse('2026-04-05T16:00:00Z'));
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // ── Superseded request must not flip loading off early (AUD-L11) ──

  it('keeps loading=true when a superseded request settles before the latest', async () => {
    // First request: a promise we never resolve directly — refresh() will
    // abort its controller. Its `finally` still runs (AbortError path), but
    // the guard must prevent it from clearing `loading` while request #2 is
    // still pending.
    let rejectFirst: ((e: unknown) => void) | undefined;
    mockFetch.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectFirst = reject;
      }),
    );
    // Second request: stays pending so the hook should remain in loading.
    mockFetch.mockReturnValueOnce(new Promise(() => {}));

    const { result } = renderHook(() => useFuturesData());
    expect(result.current.loading).toBe(true);

    // Supersede request #1 with request #2 (aborts controller #1).
    await act(async () => {
      result.current.refresh();
    });

    // Now let request #1 settle via its (now-aborted) controller. Simulate
    // the fetch rejecting with an AbortError, which hits the catch+return,
    // then `finally`. The guard (abortRef !== controller1) must keep loading.
    await act(async () => {
      rejectFirst?.(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });

    // Request #2 is still in flight → loading must stay true.
    expect(result.current.loading).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('does not surface the failure of a superseded request', async () => {
    // Same overlap as above, but request #1 fails with a plain network error
    // (not an AbortError) after request #2 replaced it. The newer request
    // owns the UI state, so the late failure must not reach `error`.
    let rejectFirst: ((e: unknown) => void) | undefined;
    mockFetch.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectFirst = reject;
      }),
    );
    mockFetch.mockReturnValueOnce(new Promise(() => {}));

    const { result } = renderHook(() => useFuturesData());

    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      rejectFirst?.(new Error('late network failure'));
      await Promise.resolve();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(true);
  });

  it('coalesces a response without snapshots to an empty list', async () => {
    mockOkResponse({
      ...makeApiResponse(),
      snapshots: undefined,
    } as unknown as FuturesSnapshotResponse);

    const { result } = renderHook(() => useFuturesData());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.snapshots).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it.each([
    ['missing', undefined],
    ['unparseable', 'not-a-date'],
  ])(
    'reads a %s updatedAt as a null fetchedAt, not NaN',
    async (_label, updatedAt) => {
      mockOkResponse({
        ...makeApiResponse(),
        updatedAt,
      } as unknown as FuturesSnapshotResponse);

      const { result } = renderHook(() => useFuturesData());

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      expect(result.current.fetchedAt).toBeNull();
      expect(result.current.snapshots).toHaveLength(2);
    },
  );

  // ── Null fields ─────────────────────────────────────────

  it('handles null fields in API response', async () => {
    const data = makeApiResponse({
      snapshots: [
        {
          symbol: 'ES',
          price: 5700,
          change1hPct: null,
          changeDayPct: null,
          volumeRatio: null,
        },
      ],
      vixTermStructure: null,
      esSpxBasis: null,
    });
    mockOkResponse(data);

    const { result } = renderHook(() => useFuturesData());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const snap = result.current.snapshots[0]!;
    expect(snap.change1hPct).toBeNull();
    expect(snap.changeDayPct).toBeNull();
    expect(snap.volumeRatio).toBeNull();
    expect(result.current.vixTermStructure).toBeNull();
    expect(result.current.esSpxBasis).toBeNull();
  });

  it('coalesces a response without vixTermStructure to null', async () => {
    const withoutVix: Partial<FuturesSnapshotResponse> = makeApiResponse();
    delete withoutVix.vixTermStructure;
    mockOkResponse(withoutVix as FuturesSnapshotResponse);

    const { result } = renderHook(() => useFuturesData());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.vixTermStructure).toBeNull();
    expect(result.current.snapshots).toHaveLength(2);
  });

  // ── Empty snapshots ─────────────────────────────────────

  it('returns empty snapshots array when API returns no data', async () => {
    const data = makeApiResponse({
      snapshots: [],
      vixTermStructure: null,
      esSpxBasis: null,
    });
    mockOkResponse(data);

    const { result } = renderHook(() => useFuturesData());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.snapshots).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  // ── AbortError is silenced ──────────────────────────────

  it('does not set error on AbortError', async () => {
    const abortError = new DOMException('Aborted', 'AbortError');
    mockFetch.mockRejectedValueOnce(abortError);

    const { result } = renderHook(() => useFuturesData());

    // Give the effect time to settle. Since AbortError is swallowed,
    // loading should eventually turn false via the finally block.
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.error).toBeNull();
  });

  // ── Polling (Phase 1E) ───────────────────────────────────

  it('polls every FUTURES interval while marketOpen=true and no historical `at`', async () => {
    vi.useFakeTimers();
    try {
      mockFetch.mockImplementation(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(makeApiResponse()),
        }),
      );

      renderHook(() => useFuturesData(undefined, true));

      // Initial eager fetch flushes microtasks.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // First poll tick.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_INTERVALS.FUTURES);
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Second poll tick.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_INTERVALS.FUTURES);
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not poll when marketOpen=false — single fetch on mount only', async () => {
    vi.useFakeTimers();
    try {
      mockFetch.mockImplementation(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(makeApiResponse()),
        }),
      );

      renderHook(() => useFuturesData(undefined, false));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Advance well past several poll intervals — no recurring fetch.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_INTERVALS.FUTURES * 5);
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not poll when a historical `at` is set, even with marketOpen=true', async () => {
    vi.useFakeTimers();
    try {
      mockFetch.mockImplementation(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(makeApiResponse()),
        }),
      );

      // Historical snapshot view — static, polling would waste bandwidth.
      renderHook(() => useFuturesData('2026-05-15T15:00:00Z', true));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_INTERVALS.FUTURES * 5);
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
