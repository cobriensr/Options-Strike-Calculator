/**
 * Unit tests for usePeriscopeStrikes.
 *
 * Mocks global fetch + getAccessMode so the hook can be exercised
 * without a network round-trip. The lookback-walking logic
 * (latest + 1/2/3 slots back) is the load-bearing piece — most cases
 * here pin that contract.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { POLL_INTERVALS } from '../../constants';

const { mockGetAccessMode } = vi.hoisted(() => ({
  mockGetAccessMode: vi.fn(),
}));

vi.mock('../../utils/auth', () => ({
  getAccessMode: mockGetAccessMode,
}));

import {
  usePeriscopeStrikes,
  type PeriscopeStrikesResponse,
} from '../../hooks/usePeriscopeStrikes';

function makeResponse(
  overrides: Partial<PeriscopeStrikesResponse> = {},
): PeriscopeStrikesResponse {
  return {
    marketOpen: true,
    asOf: '2026-05-12T18:45:00.000Z',
    capturedAt: '2026-05-12T18:40:00.000Z',
    priorCapturedAt: '2026-05-12T18:30:00.000Z',
    spot: 7340,
    strikes: [
      { strike: 7350, gamma: 5000, charm: -400000 },
      { strike: 7375, gamma: 3000, charm: 33000 },
    ],
    availableSlots: [
      '2026-05-12T18:10:00.000Z',
      '2026-05-12T18:20:00.000Z',
      '2026-05-12T18:30:00.000Z',
      '2026-05-12T18:40:00.000Z',
    ],
    ...overrides,
  };
}

function mockFetch(handler: (url: string) => Response | Promise<Response>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      return handler(url);
    }),
  );
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  mockGetAccessMode.mockReturnValue('owner');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Belt-and-suspenders: if a test left fake timers running (e.g. it
  // threw before its own try/finally restored them), reset here so the
  // shared vitest worker doesn't poison sibling test files.
  vi.useRealTimers();
});

describe('usePeriscopeStrikes', () => {
  it('fetches latest + 10m/30m lookbacks and builds gamma maps', async () => {
    const calls: string[] = [];
    mockFetch((url) => {
      calls.push(url);
      // First call (no `?time`): latest.
      if (!url.includes('time=')) return jsonResponse(makeResponse());
      // Lookback calls — return distinct gamma values per slot so the
      // delta map keying is verifiable.
      if (url.includes('time=13%3A30') || url.includes('time=13:30'))
        return jsonResponse(
          makeResponse({
            capturedAt: '2026-05-12T18:30:00.000Z',
            strikes: [{ strike: 7350, gamma: 4500, charm: 0 }],
          }),
        );
      if (url.includes('time=13%3A10') || url.includes('time=13:10'))
        return jsonResponse(
          makeResponse({
            capturedAt: '2026-05-12T18:10:00.000Z',
            strikes: [{ strike: 7350, gamma: 3500, charm: 0 }],
          }),
        );
      return jsonResponse(makeResponse());
    });

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.latest?.capturedAt).toBe('2026-05-12T18:40:00.000Z');
    expect(result.current.prior10m?.get(7350)).toBe(4500);
    expect(result.current.prior30m?.get(7350)).toBe(3500);
    expect(result.current.error).toBeNull();
    // 3 HTTP calls — primary + 10m + 30m. 20m intentionally skipped
    // (no Phase 2 consumer; Phase 3 adds it back).
    expect(calls).toHaveLength(3);
  });

  it('returns null 30m lookback when not enough history exists', async () => {
    mockFetch((url) => {
      // Only two slots in availableSlots — only 10m lookback is reachable.
      if (!url.includes('time=')) {
        return jsonResponse(
          makeResponse({
            availableSlots: [
              '2026-05-12T18:30:00.000Z',
              '2026-05-12T18:40:00.000Z',
            ],
          }),
        );
      }
      return jsonResponse(
        makeResponse({
          capturedAt: '2026-05-12T18:30:00.000Z',
          strikes: [{ strike: 7350, gamma: 4500, charm: 0 }],
        }),
      );
    });

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.prior10m?.get(7350)).toBe(4500);
    expect(result.current.prior30m).toBeNull();
  });

  it('stays idle in public access mode (no fetch fired)', async () => {
    mockGetAccessMode.mockReturnValue('public');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.current.latest).toBeNull();
  });

  it('surfaces an error message when fetch rejects', async () => {
    mockFetch(() => {
      throw new Error('network down');
    });

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toContain('network down');
    expect(result.current.latest).toBeNull();
  });

  it('returns null latest on 401 without surfacing an error', async () => {
    mockFetch(() => new Response('', { status: 401 }));

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.latest).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('does NOT fetch lookbacks when latest has no capturedAt (empty slot)', async () => {
    const calls: string[] = [];
    mockFetch((url) => {
      calls.push(url);
      return jsonResponse(
        makeResponse({
          capturedAt: null,
          priorCapturedAt: null,
          strikes: [],
          availableSlots: [],
        }),
      );
    });

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.prior10m).toBeNull();
    expect(result.current.prior30m).toBeNull();
    // Only the primary fetch — no lookback round-trips.
    expect(calls).toHaveLength(1);
  });

  it('short-circuits when capturedAt is not present in availableSlots', async () => {
    // Defensive case: capturedAt missing from availableSlots means
    // indexOf returns -1, so no lookback slot can be computed. The
    // short-circuit must skip the .map() entirely — no lookback HTTP
    // calls fire. We pin this by asserting NO request URL carries a
    // `time=` param (the primary fetch only uses `date=`; lookback
    // fetches always include `time=`). The total-call-count assertion
    // alone is not enough — even without the outer short-circuit, the
    // per-index `idx < 0` guard would still suppress the fetches.
    const calls: string[] = [];
    mockFetch((url) => {
      calls.push(url);
      return jsonResponse(
        makeResponse({
          capturedAt: '2026-05-12T18:40:00.000Z',
          // capturedAt deliberately absent from availableSlots
          availableSlots: [
            '2026-05-12T18:10:00.000Z',
            '2026-05-12T18:20:00.000Z',
            '2026-05-12T18:30:00.000Z',
          ],
        }),
      );
    });

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.prior10m).toBeNull();
    expect(result.current.prior30m).toBeNull();
    expect(calls).toHaveLength(1);
    // No URL carries `time=` — confirms no lookback fetches fired.
    expect(calls.some((u) => u.includes('time='))).toBe(false);
  });

  it('does NOT poll when in snapshot mode (at param set)', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(async () => jsonResponse(makeResponse()));
    vi.stubGlobal('fetch', fetchSpy);

    try {
      renderHook(() =>
        usePeriscopeStrikes(true, '2026-05-12', '2026-05-12T18:40:00.000Z'),
      );
      // Let the initial async fetch settle.
      await vi.runOnlyPendingTimersAsync();
      // Advance well past the poll interval — no second fetch should fire.
      await vi.advanceTimersByTimeAsync(120_000);
      // 3 calls total = 1 primary + 10m + 30m lookbacks. No polling
      // = no 4th call. (20m intentionally not fetched in Phase 2.)
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts the in-flight request on unmount', async () => {
    const aborts: AbortSignal[] = [];
    // Direct stubGlobal with both args so we can capture `init.signal`
    // — the helper `mockFetch` above only forwards the URL.
    const stub = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal) aborts.push(init.signal);
        // Never resolves — request stays in-flight until aborted.
        return new Promise<Response>(() => {});
      },
    );
    vi.stubGlobal('fetch', stub);

    const { unmount } = renderHook(() =>
      usePeriscopeStrikes(true, '2026-05-12'),
    );
    await waitFor(() => expect(stub).toHaveBeenCalled());
    expect(aborts[0]?.aborted).toBe(false);

    unmount();
    expect(aborts[0]?.aborted).toBe(true);
  });

  it('aborts the in-flight request when the date prop changes mid-flight', async () => {
    const aborts: AbortSignal[] = [];
    let callCount = 0;
    // First date: requests hang until aborted (so we capture the signals).
    // Second date: requests resolve immediately so the new fetch completes.
    const stub = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        callCount += 1;
        if (init?.signal) aborts.push(init.signal);
        // First 3 calls (initial latest + 2 lookbacks for date #1) hang.
        if (callCount <= 3) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          });
        }
        // Subsequent calls for date #2 resolve cleanly.
        return jsonResponse(makeResponse());
      },
    );
    vi.stubGlobal('fetch', stub);

    const { rerender } = renderHook(
      ({ d }: { d: string }) => usePeriscopeStrikes(true, d),
      { initialProps: { d: '2026-05-12' } },
    );
    await waitFor(() => expect(stub).toHaveBeenCalled());
    expect(aborts[0]?.aborted).toBe(false);

    rerender({ d: '2026-05-13' });
    await waitFor(() => expect(aborts[0]?.aborted).toBe(true));
  });
});

/** A promise settled from outside, for a request a test holds in flight. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('usePeriscopeStrikes: failed requests', () => {
  it('reports a failed primary request by its status and keeps nothing', async () => {
    mockFetch(() => jsonResponse({}, 500));

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('periscope-strikes: HTTP 500');
    expect(result.current.latest).toBeNull();
    expect(result.current.prior10m).toBeNull();
  });

  it('treats a 401 on a lookback as no history, not an error', async () => {
    mockFetch((url) =>
      url.includes('time=')
        ? new Response('', { status: 401 })
        : jsonResponse(makeResponse()),
    );

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.latest?.capturedAt).toBe('2026-05-12T18:40:00.000Z');
    expect(result.current.prior10m).toBeNull();
    expect(result.current.prior30m).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('reports a failed lookback by its status while the primary stays', async () => {
    mockFetch((url) =>
      url.includes('time=')
        ? jsonResponse({}, 500)
        : jsonResponse(makeResponse()),
    );

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('periscope-strikes lookback: HTTP 500');
    expect(result.current.latest?.capturedAt).toBe('2026-05-12T18:40:00.000Z');
    expect(result.current.prior10m).toBeNull();
    expect(result.current.prior30m).toBeNull();
  });

  it('leaves both lookbacks null when the latest slot is the first one', async () => {
    const calls: string[] = [];
    mockFetch((url) => {
      calls.push(url);
      return jsonResponse(
        makeResponse({ availableSlots: ['2026-05-12T18:40:00.000Z'] }),
      );
    });

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.latest?.spot).toBe(7340);
    expect(result.current.prior10m).toBeNull();
    expect(result.current.prior30m).toBeNull();
    expect(result.current.error).toBeNull();
    // No slot is before the first one, so no lookback request goes out.
    expect(calls).toHaveLength(1);
  });
});

describe('usePeriscopeStrikes: a newer request replaces an older one', () => {
  type Rerender = (props: { e: string }) => void;

  async function mountThenSwitchExpiry(
    handler: (url: string, call: number) => Response | Promise<Response>,
  ) {
    let call = 0;
    mockFetch((url) => handler(url, ++call));
    const rendered = renderHook(
      ({ e }: { e: string }) => usePeriscopeStrikes(false, e),
      { initialProps: { e: '2026-05-12' } },
    );
    return { ...rendered, rerender: rendered.rerender as Rerender };
  }

  it('ignores a primary reply that lands after the expiry changed', async () => {
    const first = deferred<Response>();
    const { result, rerender } = await mountThenSwitchExpiry((_url, call) =>
      call === 1
        ? first.promise
        : jsonResponse(
            makeResponse({
              spot: 2222,
              capturedAt: null,
              priorCapturedAt: null,
              strikes: [],
              availableSlots: [],
            }),
          ),
    );

    rerender({ e: '2026-05-13' });
    await waitFor(() => expect(result.current.latest?.spot).toBe(2222));

    first.resolve(jsonResponse(makeResponse({ spot: 1111 })));
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.latest?.spot).toBe(2222);
    expect(result.current.prior10m).toBeNull();
  });

  it('ignores lookbacks that land after the expiry changed', async () => {
    const lookback10 = deferred<Response>();
    const lookback30 = deferred<Response>();
    const gamma = (g: number) =>
      jsonResponse(
        makeResponse({ strikes: [{ strike: 7350, gamma: g, charm: 0 }] }),
      );
    const { result, rerender } = await mountThenSwitchExpiry((url, call) => {
      if (!url.includes('time=')) return jsonResponse(makeResponse());
      // The first run's two lookbacks are calls 2 and 3.
      if (call === 2) return lookback10.promise;
      if (call === 3) return lookback30.promise;
      return gamma(777);
    });
    await waitFor(() => expect(result.current.latest).not.toBeNull());

    rerender({ e: '2026-05-13' });
    await waitFor(() => expect(result.current.prior10m?.get(7350)).toBe(777));

    lookback10.resolve(gamma(111));
    lookback30.resolve(gamma(111));
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.prior10m?.get(7350)).toBe(777);
    expect(result.current.prior30m?.get(7350)).toBe(777);
  });

  it('does not report an error from a request a newer one replaced', async () => {
    const first = deferred<Response>();
    const { result, rerender } = await mountThenSwitchExpiry((_url, call) =>
      call === 1 ? first.promise : jsonResponse(makeResponse({ spot: 2222 })),
    );

    rerender({ e: '2026-05-13' });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.latest?.spot).toBe(2222);

    first.reject(new Error('late'));
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.latest?.spot).toBe(2222);
  });
});

describe('usePeriscopeStrikes: polling and refresh', () => {
  it('polls on the interval while the market is open and shows the new payload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let spot = 7340;
    const fetchSpy = vi.fn(async () => jsonResponse(makeResponse({ spot })));
    vi.stubGlobal('fetch', fetchSpy);

    const { result } = renderHook(() =>
      usePeriscopeStrikes(true, '2026-05-12'),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    // Primary plus the 10m and 30m lookbacks.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(result.current.latest?.spot).toBe(7340);

    spot = 7400;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.STRIKE_BATTLE_MAP);
    });

    expect(fetchSpy).toHaveBeenCalledTimes(6);
    expect(result.current.latest?.spot).toBe(7400);
  });

  it('refresh() shows loading, fetches again and takes the new payload', async () => {
    let spot = 7340;
    const fetchSpy = vi.fn(async () => jsonResponse(makeResponse({ spot })));
    vi.stubGlobal('fetch', fetchSpy);

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12'),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    spot = 5555;
    act(() => {
      result.current.refresh();
    });
    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchSpy).toHaveBeenCalledTimes(6);
    expect(result.current.latest?.spot).toBe(5555);
  });
});

describe('usePeriscopeStrikes: the CT time of a snapshot', () => {
  // `at` becomes the `time=` of the primary request, read from Intl parts.
  // Stubbed on the prototype to the shapes an engine may return; the response
  // has no captured slot, so no lookback request adds its own `time=`.
  const AT = '2026-05-12T18:40:00.000Z';

  it.each([
    [
      "the hour '24' some engines print for midnight",
      { hour: '24', minute: '30' },
      '00:30',
    ],
    ['a missing hour part', { minute: '45' }, '00:45'],
    ['a missing minute part', { hour: '10' }, '10:00'],
    ['ordinary parts', { hour: '09', minute: '05' }, '09:05'],
  ])('asks for %s as the right CT time', async (_label, parts, expected) => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockReturnValue(
      Object.entries(parts).map(([type, value]) => ({
        type: type as Intl.DateTimeFormatPartTypes,
        value,
      })),
    );
    const urls: string[] = [];
    mockFetch((url) => {
      urls.push(url);
      return jsonResponse(
        makeResponse({ capturedAt: null, strikes: [], availableSlots: [] }),
      );
    });

    const { result } = renderHook(() =>
      usePeriscopeStrikes(false, '2026-05-12', AT),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]!, 'http://x').searchParams.get('time')).toBe(
      expected,
    );
  });
});
