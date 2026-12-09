import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useDealerRegime } from '../../hooks/useDealerRegime';
import { POLL_INTERVALS } from '../../constants';

vi.mock('../../utils/auth', () => ({
  getAccessMode: vi.fn(() => 'owner'),
}));

import { getAccessMode } from '../../utils/auth';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const SAMPLE_RESPONSE = {
  rows: [
    {
      ticker: 'SPX',
      ts: '2026-05-01T20:04:33.280Z',
      spot: 7230,
      zeroGamma: 7187.47,
      confidence: 0.392,
      netGammaAtSpot: 3_500_000_000,
    },
  ],
  asOf: '2026-05-01T20:05:00Z',
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  mockFetch.mockReset().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => SAMPLE_RESPONSE,
  });
  vi.mocked(getAccessMode).mockReturnValue('owner');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.stubGlobal('fetch', mockFetch);
});

describe('useDealerRegime', () => {
  it('fetches once on mount and populates data', async () => {
    const { result } = renderHook(() => useDealerRegime(true));
    await act(async () => {});
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual(SAMPLE_RESPONSE);
    expect(result.current.error).toBeNull();
  });

  it('short-circuits when access mode is public — no fetch, no error', async () => {
    vi.mocked(getAccessMode).mockReturnValue('public');
    const { result } = renderHook(() => useDealerRegime(true));
    await act(async () => {});
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.current.data).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('starts polling when market is open', async () => {
    renderHook(() => useDealerRegime(true));
    await act(async () => {});
    mockFetch.mockClear();
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DEALER_REGIME);
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not poll when market is closed (one-shot fetch only)', async () => {
    renderHook(() => useDealerRegime(false));
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledTimes(1);
    mockFetch.mockClear();
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DEALER_REGIME * 3);
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('treats 401 as non-fatal: data null, error null', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });
    const { result } = renderHook(() => useDealerRegime(true));
    await act(async () => {});
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('surfaces non-401 fetch errors as error string', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
    const { result } = renderHook(() => useDealerRegime(true));
    await act(async () => {});
    await waitFor(() => expect(result.current.error).toMatch(/HTTP 500/));
  });

  it('surfaces fetch rejection as error', async () => {
    mockFetch.mockRejectedValueOnce(new Error('network down'));
    const { result } = renderHook(() => useDealerRegime(true));
    await act(async () => {});
    await waitFor(() => expect(result.current.error).toBe('network down'));
  });

  it('stops polling on unmount', async () => {
    const { unmount } = renderHook(() => useDealerRegime(true));
    await act(async () => {});
    mockFetch.mockClear();
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DEALER_REGIME * 2);
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not update state when component unmounts mid-fetch (cleanup race)', async () => {
    // Simulate a slow fetch: resolve only after the component unmounts.
    let resolveFetch: (v: unknown) => void = () => {};
    mockFetch.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const { result, unmount } = renderHook(() => useDealerRegime(true));
    // Snapshot the pre-unmount state — we'll assert the resolved fetch
    // doesn't mutate React state after unmount (no console error or
    // dangling update).
    const before = result.current;
    unmount();

    // Now resolve the fetch. The unmount cleanup aborted the request's
    // controller, so the hook returns before any setState call. A setState
    // after unmount is a no-op in React 18 and 19, so this test only shows
    // that a resolve after unmount is harmless; "aborts the in-flight
    // request on unmount" pins the abort that the hook's guard relies on.
    await act(async () => {
      resolveFetch({
        ok: true,
        status: 200,
        json: async () => SAMPLE_RESPONSE,
      });
    });
    expect(result.current).toBe(before);
  });

  it('passes an AbortSignal with timeout to fetch', async () => {
    renderHook(() => useDealerRegime(true));
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/dealer-regime',
      expect.objectContaining({
        credentials: 'same-origin',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('refresh() triggers an additional fetch and re-enters loading', async () => {
    const { result } = renderHook(() => useDealerRegime(false));
    await act(async () => {});
    await waitFor(() => expect(result.current.loading).toBe(false));
    mockFetch.mockClear();
    act(() => {
      result.current.refresh();
    });
    expect(result.current.loading).toBe(true);
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // ── Phase 5b: scrubber params ──────────────────────────────

  it('appends ?date=YYYY-MM-DD when scrubbed to a past date', async () => {
    renderHook(() => useDealerRegime(true, '2026-05-01', null));
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/dealer-regime?date=2026-05-01',
      expect.any(Object),
    );
  });

  it('appends ?at=ISO when scrubbed to a specific minute', async () => {
    renderHook(() => useDealerRegime(true, null, '2026-05-01T19:00:00.000Z'));
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/dealer-regime?at=2026-05-01T19%3A00%3A00.000Z',
      expect.any(Object),
    );
  });

  it('does not poll when date is set — past data is static', async () => {
    renderHook(() => useDealerRegime(true, '2026-05-01', null));
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledTimes(1);
    mockFetch.mockClear();
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DEALER_REGIME * 3);
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not poll when at is set — snapshot is static', async () => {
    renderHook(() => useDealerRegime(true, null, '2026-05-01T19:00:00.000Z'));
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledTimes(1);
    mockFetch.mockClear();
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.DEALER_REGIME * 3);
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('aborts the in-flight request on unmount', async () => {
    const aborts: AbortSignal[] = [];
    mockFetch.mockReset().mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise(() => {
          if (init.signal) aborts.push(init.signal);
        }),
    );
    const { unmount } = renderHook(() => useDealerRegime(true));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(aborts[0]?.aborted).toBe(false);
    unmount();
    expect(aborts[0]?.aborted).toBe(true);
  });

  it('aborts the in-flight request when the ticker filter changes mid-flight', async () => {
    const aborts: AbortSignal[] = [];
    // First fetch hangs until aborted.
    mockFetch.mockReset().mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          if (init.signal) aborts.push(init.signal);
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    // Second fetch resolves with NDX-filtered data.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ...SAMPLE_RESPONSE, rows: [] }),
    });

    const { result, rerender } = renderHook(
      ({ ticker }: { ticker: string | null }) => useDealerRegime(true, ticker),
      { initialProps: { ticker: null as string | null } },
    );
    await waitFor(() => expect(result.current.loading).toBe(true));

    rerender({ ticker: 'NDX' });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(aborts[0]?.aborted).toBe(true);
  });

  describe('a request that ignores its abort and settles late', () => {
    const FIRST_BODY = { ...SAMPLE_RESPONSE, asOf: '2026-05-01T19:00:00Z' };
    const SECOND_BODY = { ...SAMPLE_RESPONSE, asOf: '2026-05-04T19:00:00Z' };

    /**
     * The first fetch stays pending and ignores its signal; a date change
     * supersedes it, and the second fetch settles at once with SECOND_BODY.
     */
    async function supersedeFirst() {
      let settleFirst!: {
        resolve: (value: unknown) => void;
        reject: (reason: unknown) => void;
      };
      mockFetch.mockReset().mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            settleFirst = { resolve, reject };
          }),
      );
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => SECOND_BODY,
      });
      const hook = renderHook(
        ({ date }: { date: string }) => useDealerRegime(false, date),
        { initialProps: { date: '2026-05-01' } },
      );
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
      hook.rerender({ date: '2026-05-04' });
      await waitFor(() =>
        expect(hook.result.current.data).toEqual(SECOND_BODY),
      );
      return { ...hook, settleFirst };
    }

    it('keeps the newer response when the superseded one resolves afterwards', async () => {
      const { result, settleFirst } = await supersedeFirst();

      await act(async () => {
        settleFirst.resolve({
          ok: true,
          status: 200,
          json: async () => FIRST_BODY,
        });
      });

      expect(result.current.data).toEqual(SECOND_BODY);
      expect(result.current.error).toBeNull();
    });

    it('does not show the failure of a superseded request', async () => {
      const { result, settleFirst } = await supersedeFirst();

      await act(async () => {
        settleFirst.reject(new Error('late failure'));
      });

      expect(result.current.error).toBeNull();
      expect(result.current.data).toEqual(SECOND_BODY);
    });

    it('keeps loading on while a newer request is in flight when the superseded one settles', async () => {
      const settle: Array<(value: unknown) => void> = [];
      mockFetch.mockReset().mockImplementation(
        () =>
          new Promise((resolve) => {
            settle.push(resolve);
          }),
      );
      const { result, rerender } = renderHook(
        ({ date }: { date: string }) => useDealerRegime(false, date),
        { initialProps: { date: '2026-05-01' } },
      );
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
      rerender({ date: '2026-05-04' });
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));

      // The superseded request settles first. The newer one owns `loading`
      // until it settles itself.
      await act(async () => {
        settle[0]?.({ ok: true, status: 200, json: async () => FIRST_BODY });
      });
      expect(result.current.loading).toBe(true);
      expect(result.current.data).toBeNull();

      await act(async () => {
        settle[1]?.({ ok: true, status: 200, json: async () => SECOND_BODY });
      });
      expect(result.current.loading).toBe(false);
      expect(result.current.data).toEqual(SECOND_BODY);
    });
  });
});
