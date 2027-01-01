/**
 * useLotteryFinder — fetches /api/lottery-finder with a paginated +
 * filterable query. Polls every POLL_INTERVALS.OTM_FLOW when marketOpen,
 * no minute scrubber selected, and on page 0.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useLotteryFinder } from '../hooks/useLotteryFinder';
import { POLL_INTERVALS } from '../constants';
import { getETToday } from '../utils/timezone';
import { captureUnlessAuth } from '../lib/sentry-helpers';
import { INVALID_SHAPE_ERROR } from '../lib/response-guard';
import type { LotteryFinderResponse } from '../components/LotteryFinder/types';
import { useFetchedData } from '../hooks/useFetchedData';

vi.mock('../lib/sentry-helpers', () => ({
  captureUnlessAuth: vi.fn(),
}));
const mockCaptureUnlessAuth = vi.mocked(captureUnlessAuth);

// Passes through to the real hook. The one test of a payload that arrives
// with no fetch time overrides it for that test (reset in `beforeEach`).
vi.mock('../hooks/useFetchedData', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useFetchedData')>();
  return { ...actual, useFetchedData: vi.fn(actual.useFetchedData) };
});

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  mockCaptureUnlessAuth.mockReset();
  vi.mocked(useFetchedData).mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function emptyFinder(
  overrides: Partial<LotteryFinderResponse> = {},
): LotteryFinderResponse {
  return {
    date: '2026-05-07',
    asOf: null,
    minute: null,
    filters: {},
    count: 0,
    total: 0,
    limit: 50,
    offset: 0,
    hasMore: false,
    fires: [],
    ...overrides,
  };
}

/** Mount the hook on a closed-market day and wait for `body` to settle. */
async function load(body: unknown) {
  fetchMock.mockResolvedValueOnce(jsonResponse(body));
  const hook = renderHook(() =>
    useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
  );
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook;
}

describe('useLotteryFinder', () => {
  it('builds default URL with date, limit=50, offset=0 and omits all optional params', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain('/api/lottery-finder?');
    expect(url).toContain('date=2026-05-07');
    expect(url).toContain('limit=50');
    expect(url).toContain('offset=0');
    // sort=chronological is default — should NOT be on the wire.
    expect(url).not.toContain('sort=');
    expect(url).not.toContain('minute=');
    expect(url).not.toContain('ticker=');
    expect(url).not.toContain('reload=');
    expect(url).not.toContain('cheapCallPm=');
    expect(url).not.toContain('mode=');
    expect(url).not.toContain('optionType=');
    expect(url).not.toContain('tod=');
    expect(url).not.toContain('minScore=');
    // minPremium default (null) is also omitted from the wire so the
    // server's `.optional()` default holds.
    expect(url).not.toContain('minPremium=');
  });

  it.each(['tier1', 'tier2'] as const)(
    'sends minTier=%s when given',
    async (minTier) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
      renderHook(() =>
        useLotteryFinder({ date: '2026-05-07', marketOpen: false, minTier }),
      );
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const url = fetchMock.mock.calls[0]![0] as string;
      expect(new URL(url, 'http://x').searchParams.get('minTier')).toBe(
        minTier,
      );
      expect(url).not.toContain('minScore=');
    },
  );

  it.each([
    ['null', { minTier: null }],
    ['left out', {}],
  ])('omits minTier when %s', async (_label, args) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false, ...args }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('minTier=');
  });

  it('omits minPremium when 0 (matches null floor)', async () => {
    // The chip resets to 0 (no floor); the hook must NOT serialize a
    // 0 floor — it would pin the server to `minPremium=0` and trip
    // the `> 0` server guard. Mirrors useSilentBoomFeed's behavior.
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        minPremium: 0,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('minPremium=');
  });

  it('appends minPremium when > 0 (server-side $-floor)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        minPremium: 100_000,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain('minPremium=100000');
  });

  it('omits minFireCount when null or <=1 (matches "all" floor)', async () => {
    // The Burst chip resets to 'all' (numeric 1) → no server-side
    // filter. Like minPremium, the hook must NOT serialize the
    // no-op floor.
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        minFireCount: 1,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('minFireCount=');
  });

  it('appends minFireCount when > 1 (server-side burst filter)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        minFireCount: 16,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain('minFireCount=16');
  });

  it('omits maxFireCount when null (default OFF — no cap)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        maxFireCount: null,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('maxFireCount=');
  });

  it('appends maxFireCount when >= 1 (server-side burst cap)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        maxFireCount: 12,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain('maxFireCount=12');
  });

  it('omits minTakeitProb when null or 0 (matches "all" preset)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        minTakeitProb: 0,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).not.toContain('minTakeitProb=');
  });

  it('appends minTakeitProb when > 0 (server-side TAKE-IT filter)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        minTakeitProb: 0.7,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain('minTakeitProb=0.7');
  });

  it('attaches all optional filters when supplied', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: false,
        minute: '2026-05-07T13:30:00Z',
        ticker: 'SPY',
        reload: true,
        cheapCallPm: false,
        mode: 'A_intraday_0DTE',
        optionType: 'C',
        tod: 'AM_open',
        sort: 'score',
        minTier: 'tier1',
        page: 2,
        pageSize: 25,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain('limit=25');
    expect(url).toContain('offset=50'); // page * pageSize
    expect(url).toContain('minute=2026-05-07T13%3A30%3A00Z');
    expect(url).toContain('ticker=SPY');
    expect(url).toContain('reload=true');
    expect(url).toContain('cheapCallPm=false');
    expect(url).toContain('mode=A_intraday_0DTE');
    expect(url).toContain('optionType=C');
    expect(url).toContain('tod=AM_open');
    expect(url).toContain('sort=score');
    expect(url).toContain('minTier=tier1');
    expect(url).not.toContain('minScore=');
  });

  it('populates fires + pagination metadata on success', async () => {
    // Phase 2M-5: hook now returns `{ data, loading, error, refresh,
    // fetchedAt }` — `fires`, `reignitedFires`, and the paged scalars
    // live under `data` and are read via `result.current.data?.fires`.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        emptyFinder({
          total: 100,
          limit: 50,
          offset: 0,
          hasMore: true,
          count: 1,
          fires: [
            // Use a structurally minimal Fire — the hook copies through verbatim.
            { id: 1 } as unknown as LotteryFinderResponse['fires'][number],
          ],
        }),
      ),
    );
    const { result } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data?.fires).toHaveLength(1);
    expect(result.current.data?.total).toBe(100);
    expect(result.current.data?.limit).toBe(50);
    expect(result.current.data?.offset).toBe(0);
    expect(result.current.data?.hasMore).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.fetchedAt).not.toBeNull();
  });

  it('surfaces reignitedFires from the response, with [] fallback when absent', async () => {
    // Reignited rows ride alongside `fires` independent of pagination —
    // the hook must pass them through verbatim, and default to [] for
    // back-compat with server builds that haven't shipped the field.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        emptyFinder({
          reignitedFires: [
            { id: 999 } as unknown as LotteryFinderResponse['fires'][number],
          ],
        }),
      ),
    );
    const { result } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data?.reignitedFires).toHaveLength(1);
    expect(result.current.data?.reignitedFires?.[0]!.id).toBe(999);
  });

  it('passes reignitedFires through verbatim (undefined when omitted)', async () => {
    // The legacy hook coerced `undefined` → `[]`. With useFetchedData
    // the response is delivered verbatim — consumers apply the
    // `?? []` fallback. Mirrors SilentBoom's Phase 2M-4 contract.
    fetchMock.mockResolvedValueOnce(jsonResponse(emptyFinder()));
    const { result } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data?.reignitedFires).toBeUndefined();
  });

  it('exposes error on non-2xx response', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'boom' }, 500));
    const { result } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toContain('500');
  });

  it('captures error message on fetch reject', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Network down'));
    const { result } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(result.current.error).toBe('Network down'));
  });

  it('polls every OTM_FLOW when marketOpen and no minute, page 0', async () => {
    vi.useFakeTimers();
    // Pin wall-clock to a fixed instant so the hook's `historical` gate
    // (`date !== today`, the shared ET clock) sees `date` AS today. Fake
    // timers mock Date, so without this the hook would read 1970 and gate
    // historical.
    vi.setSystemTime(new Date('2026-06-09T18:00:00Z'));
    const today = getETToday();
    fetchMock.mockResolvedValue(jsonResponse(emptyFinder({ date: today })));
    renderHook(() =>
      // TODAY in ET — otherwise FIX 2 gates this to historical (no poll).
      useLotteryFinder({ date: today, marketOpen: true }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.OTM_FLOW);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not poll when minute is set (historical scrub)', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({
        date: '2026-05-07',
        marketOpen: true,
        minute: '2026-05-07T13:30:00Z',
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.OTM_FLOW * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not poll when page > 0', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: true, page: 1 }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.OTM_FLOW * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not poll a HISTORICAL (past) date even on page 0 with no minute', async () => {
    // FIX 2: a past trading day is an immutable snapshot. `historical` must
    // include the `date !== today` term, so browsing a past date (page 0,
    // no minute) single-fetches instead of polling an unchanging snapshot.
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(
      jsonResponse(emptyFinder({ date: '2020-01-02' })),
    );
    renderHook(() =>
      useLotteryFinder({ date: '2020-01-02', marketOpen: true }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.OTM_FLOW * 3);
    });
    // Still a single fetch — no polling of an immutable past snapshot.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not poll when marketOpen=false', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(emptyFinder()));
    renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.OTM_FLOW * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refresh() triggers a fresh fetch', async () => {
    fetchMock.mockResolvedValue(jsonResponse(emptyFinder()));
    const { result } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('aborts in-flight fetch on unmount', async () => {
    let resolveFetch: (v: unknown) => void = () => {};
    const pending = new Promise<unknown>((res) => {
      resolveFetch = res;
    });
    fetchMock.mockReturnValueOnce(pending);

    const { result, unmount } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    unmount();
    resolveFetch(jsonResponse(emptyFinder({ total: 99 })));
    await act(async () => {});
    expect(result.current.data).toBeNull();
  });

  it('serves cached page data immediately when revisiting a previously-loaded URL', async () => {
    // Page cache: forward navigation does a real fetch; returning to
    // a prior page should render the cached response instantly while
    // a background revalidate runs. Validates that the cached value
    // is surfaced in `result.current.data` BEFORE the revalidating
    // fetch resolves — proving the cache is the source for the
    // pending render.
    // Each page echoes its requested `offset` (page * 50) — the cache's
    // ownership guard (FIX 3) attributes a payload to a url only when its
    // `offset` matches the requested offset.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(emptyFinder({ total: 100, count: 1, offset: 0 })),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse(emptyFinder({ total: 100, count: 2, offset: 50 })),
    );

    const { result, rerender } = renderHook(
      ({ page }: { page: number }) =>
        useLotteryFinder({ date: '2026-05-07', marketOpen: false, page }),
      { initialProps: { page: 0 } },
    );

    // Page 0 loads — cache now contains page 0's URL.
    await waitFor(() => expect(result.current.data?.count).toBe(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Navigate forward to page 1. New URL → cache miss → fetch.
    rerender({ page: 1 });
    await waitFor(() => expect(result.current.data?.count).toBe(2));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Hold the revalidating fetch for page 0 open so we can prove
    // the cache renders instantly while the network is still in flight.
    let resolveRevalidate: (v: unknown) => void = () => {};
    fetchMock.mockReturnValueOnce(
      new Promise((res) => {
        resolveRevalidate = res;
      }),
    );

    rerender({ page: 0 });
    // Cache hit: page 0's stored response surfaces immediately, even
    // though the revalidating fetch hasn't resolved yet.
    await waitFor(() => expect(result.current.data?.count).toBe(1));
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Cleanup — resolve the held fetch so other tests don't inherit it.
    resolveRevalidate(
      jsonResponse(emptyFinder({ total: 100, count: 1, offset: 0 })),
    );
  });

  it('FIX 3: back-nav after a page-0 poll returns the CACHED page, not the just-polled page-0 data', async () => {
    // Per-URL freshness. With a single GLOBAL lastSavedFetchedAt the memo,
    // when the URL flips back to a cached page in the SAME commit that a
    // page-0 poll resolved, sees `fetched.fetchedAt` (the fresh page-0 tick) >
    // global lastSaved and returns page-0's payload under the page-2 URL for
    // one frame — the exact stale flash the cache exists to prevent. Freshness
    // must be tracked PER URL.
    //
    // count is the page marker: page 0 → 10/11; page 2 → 22. Each page echoes
    // its requested offset (page 0 → 0, page 2 → 100) so the cache's ownership
    // guard attributes each payload to the right url.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(emptyFinder({ total: 200, count: 10, offset: 0 })),
    ); // page 0 initial
    fetchMock.mockResolvedValueOnce(
      jsonResponse(emptyFinder({ total: 200, count: 22, offset: 100 })),
    ); // page 2 initial

    const { result, rerender } = renderHook(
      ({ page }: { page: number }) =>
        useLotteryFinder({ date: '2026-05-07', marketOpen: false, page }),
      { initialProps: { page: 0 } },
    );

    // Page 0 loads → cache[url0] = {count:10}, global lastSaved advances to t0.
    await waitFor(() => expect(result.current.data?.count).toBe(10));

    // Forward to page 2 → cache[url2] = {count:22}, global lastSaved → t2.
    rerender({ page: 2 });
    await waitFor(() => expect(result.current.data?.count).toBe(22));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Back on page 0. Its revalidate resolves with a FRESH payload (count 11)
    // — its `fetchedAt` becomes the newest. CRUCIALLY, in the SAME act flush
    // we also flip the URL back to page 2 right after the resolve, before the
    // save effect for that fresh page-0 payload advances the global lastSaved.
    // At the page-2 render the memo sees `fetched.fetchedAt` (page-0 t3) >
    // global lastSaved (still t2) and a GLOBAL check returns the page-0 (11)
    // payload under url2 — the one-frame stale flash. Per-URL freshness must
    // return the page-2 cache (22).
    let resolvePage0: (v: unknown) => void = () => {};
    fetchMock.mockReturnValueOnce(
      new Promise((res) => {
        resolvePage0 = res;
      }),
    );
    // page-2 revalidate (held open) for the final flip back.
    fetchMock.mockReturnValueOnce(
      new Promise(() => {
        // never resolves during the assertion window
      }),
    );

    rerender({ page: 0 });
    // Cache hit renders page 0's stored {count:10} immediately.
    await waitFor(() => expect(result.current.data?.count).toBe(10));
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => {
      // Resolve the fresh page-0 payload (offset 0), then flip to page 2 in
      // the SAME flush so the save effect hasn't advanced freshness yet.
      resolvePage0(
        jsonResponse(emptyFinder({ total: 200, count: 11, offset: 0 })),
      );
      rerender({ page: 2 });
    });

    // The cached page-2 payload (22), NOT the fresher page-0 payload, must
    // render. A global lastSavedFetchedAt yields 11 here; per-URL + the
    // offset-ownership guard keep the page-2 cache.
    expect(result.current.data?.count).toBe(22);
  });

  it('cancels prior in-flight fetch when filters change', async () => {
    // First request is held open; the rerender supersedes it.
    let resolveFirst: (v: unknown) => void = () => {};
    const pendingFirst = new Promise<unknown>((res) => {
      resolveFirst = res;
    });
    fetchMock.mockReturnValueOnce(pendingFirst);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(emptyFinder({ total: 5, count: 0 })),
    );

    const { result, rerender } = renderHook(
      ({ ticker }: { ticker: string | null }) =>
        useLotteryFinder({ date: '2026-05-07', marketOpen: false, ticker }),
      { initialProps: { ticker: null as string | null } },
    );

    rerender({ ticker: 'SPY' });
    // Resolve the now-stale first request — should not clobber state.
    resolveFirst(jsonResponse(emptyFinder({ total: 9999, count: 0 })));

    await waitFor(() => expect(result.current.data?.total).toBe(5));
    expect(result.current.data?.total).not.toBe(9999);
  });

  it('wires the cross-day gate BEFORE the page cache: a prior-day response is nulled', async () => {
    // Proves the hook passes `requestKey: date` + `responseKey` so the
    // primitive gate fires at the data layer — a prior-day response is
    // nulled BEFORE the page-cache save effect reads `fetched.data`, so the
    // cache never stores cross-day data and every derived value (fires,
    // total, hasMore, offset) stays coherent. (The matching-date
    // passthrough is covered by the success/cache tests above.)
    fetchMock.mockResolvedValueOnce(
      jsonResponse(emptyFinder({ date: '2026-05-06', total: 100, count: 1 })),
    );
    const { result } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toBeNull();
  });

  it('sends showAll=true when asked, and not otherwise', async () => {
    fetchMock.mockResolvedValue(jsonResponse(emptyFinder()));
    const { rerender } = renderHook(
      ({ showAll }: { showAll: boolean }) =>
        useLotteryFinder({ date: '2026-05-07', marketOpen: false, showAll }),
      { initialProps: { showAll: true } },
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const withIt = fetchMock.mock.calls[0]![0] as string;
    expect(new URL(withIt, 'http://x').searchParams.get('showAll')).toBe(
      'true',
    );

    rerender({ showAll: false });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const without = fetchMock.mock.calls[1]![0] as string;
    expect(without).not.toContain('showAll=');
  });

  it('keeps the 10 most recently loaded pages and drops the oldest', async () => {
    // Each page echoes its own offset (the cache's ownership guard) and a
    // count that names it: count = page + 1.
    fetchMock.mockImplementation((url: string) => {
      const offset = Number(
        new URL(url, 'http://x').searchParams.get('offset'),
      );
      return Promise.resolve(
        jsonResponse(
          emptyFinder({ total: 1000, count: offset / 50 + 1, offset }),
        ),
      );
    });
    const { result, rerender } = renderHook(
      ({ page }: { page: number }) =>
        useLotteryFinder({ date: '2026-05-07', marketOpen: false, page }),
      { initialProps: { page: 0 } },
    );
    // Eleven pages in turn: the cache holds pages 1-10 once page 10 lands.
    for (let page = 0; page <= 10; page++) {
      if (page > 0) rerender({ page });
      await waitFor(() => expect(result.current.data?.count).toBe(page + 1));
    }

    // Every revisit now waits on the network, so only the cache can answer.
    fetchMock.mockImplementation(() => new Promise(() => {}));

    // Page 1 is still cached: its own payload paints at once.
    rerender({ page: 1 });
    expect(result.current.data?.count).toBe(2);

    // Page 0 was the oldest, so it was dropped: it falls back to what the
    // fetch hook still holds (page 10's payload), never page 0's old one.
    rerender({ page: 0 });
    expect(result.current.data?.count).toBe(11);
  });

  it('keeps the held payload when a page is revisited while the page in between is still loading', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(emptyFinder({ total: 100, count: 1, offset: 0 })),
      )
      // Page 1 never answers, so the fetch hook still holds page 0's payload
      // when the visitor comes back to page 0.
      .mockReturnValueOnce(new Promise(() => {}))
      .mockReturnValueOnce(new Promise(() => {}));
    const { result, rerender } = renderHook(
      ({ page }: { page: number }) =>
        useLotteryFinder({ date: '2026-05-07', marketOpen: false, page }),
      { initialProps: { page: 0 } },
    );
    await waitFor(() => expect(result.current.data?.count).toBe(1));
    const firstPayload = result.current.data;

    rerender({ page: 1 });
    await act(async () => {});
    rerender({ page: 0 });

    expect(result.current.data).toBe(firstPayload);
    expect(result.current.data?.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not cache a payload that has no fetch time, so a revisit falls back to the fetch hook', async () => {
    // useFetchedData stamps `fetchedAt` together with every payload, so this
    // cannot happen today. The cache keys its freshness on that stamp, so a
    // payload without one is never stored; stubbing the hook at its module
    // boundary is the only way to send one.
    const real = await vi.importActual<
      typeof import('../hooks/useFetchedData')
    >('../hooks/useFetchedData');
    vi.mocked(useFetchedData).mockImplementation(((
      opts: Parameters<typeof real.useFetchedData>[0],
    ) => ({
      ...real.useFetchedData(opts),
      fetchedAt: null,
    })) as typeof useFetchedData);
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(emptyFinder({ total: 100, count: 1, offset: 0 })),
      )
      .mockResolvedValueOnce(
        jsonResponse(emptyFinder({ total: 100, count: 2, offset: 50 })),
      )
      .mockReturnValueOnce(new Promise(() => {}));
    const { result, rerender } = renderHook(
      ({ page }: { page: number }) =>
        useLotteryFinder({ date: '2026-05-07', marketOpen: false, page }),
      { initialProps: { page: 0 } },
    );
    await waitFor(() => expect(result.current.data?.count).toBe(1));
    expect(result.current.fetchedAt).toBeNull();

    rerender({ page: 1 });
    await waitFor(() => expect(result.current.data?.count).toBe(2));

    // Back to page 0 with its refetch pending: nothing was cached for it, so
    // the fetch hook's own payload (page 1's) is all there is.
    rerender({ page: 0 });
    expect(result.current.data?.count).toBe(2);
  });
});

// ============================================================
// Spread-leg fields (spec 2026-10-28-classifier-replacement-design.md,
// "Badge"). The response schema guards the fields the row badge and the
// reignites markers render from; everything else passes through.
// ============================================================

describe('useLotteryFinder: spread-leg response schema', () => {
  type Fire = LotteryFinderResponse['fires'][number];
  const fire = (fields: Record<string, unknown>): Fire =>
    ({ id: 1, ...fields }) as unknown as Fire;

  const LEGS = [
    {
      optionType: 'C',
      strike: 726,
      expiry: '2026-05-07',
      size: 40,
      price: 1.15,
      tradeCode: 'mlet',
    },
    {
      optionType: 'C',
      strike: 727,
      expiry: '2026-05-07',
      size: 40,
      price: 0.7,
      tradeCode: null,
    },
  ];
  const SPREAD_LEG = { fires: 2, totalFires: 5, shape: 'vertical', legs: LEGS };

  it('accepts and passes through the spread-leg fields', async () => {
    const body = emptyFinder({
      fires: [
        fire({
          anchorLegKind: 'single',
          spreadLeg: SPREAD_LEG,
          historicalFires: [
            {
              triggerTimeCt: '2026-05-07T14:00:00Z',
              entryPrice: 0.5,
              spotAtTrigger: 100,
              anchorLegKind: 'multi_leg',
            },
          ],
        }),
      ],
      reignitedFires: [
        fire({ id: 2, anchorLegKind: 'stock_tied', spreadLeg: null }),
      ],
    });
    const { result } = await load(body);
    expect(result.current.error).toBeNull();
    expect(result.current.data?.fires[0]).toMatchObject({
      anchorLegKind: 'single',
      spreadLeg: SPREAD_LEG,
      historicalFires: [{ anchorLegKind: 'multi_leg' }],
    });
    expect(result.current.data?.reignitedFires?.[0]?.anchorLegKind).toBe(
      'stock_tied',
    );
    expect(mockCaptureUnlessAuth).not.toHaveBeenCalled();
  });

  it('accepts missing and null spread-leg fields (old rows, pre-#197 fires)', async () => {
    const body = emptyFinder({
      fires: [
        fire({}),
        fire({
          id: 2,
          anchorLegKind: null,
          spreadLeg: null,
          historicalFires: [
            { triggerTimeCt: '2026-05-07T14:00:00Z', entryPrice: 0.5 },
            {
              triggerTimeCt: '2026-05-07T14:10:00Z',
              entryPrice: 0.5,
              anchorLegKind: null,
            },
          ],
        }),
      ],
    });
    const { result } = await load(body);
    expect(result.current.error).toBeNull();
    expect(result.current.data?.fires).toHaveLength(2);
    expect(mockCaptureUnlessAuth).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown anchorLegKind', { anchorLegKind: 'spread' }],
    [
      'an unknown spread shape',
      { spreadLeg: { ...SPREAD_LEG, shape: 'iron_condor' } },
    ],
    ['legs that are not an array', { spreadLeg: { ...SPREAD_LEG, legs: {} } }],
    [
      'a leg with a string strike',
      {
        spreadLeg: {
          ...SPREAD_LEG,
          legs: [{ ...LEGS[0], strike: '726' }],
        },
      },
    ],
    ['a zero spread-leg count', { spreadLeg: { ...SPREAD_LEG, fires: 0 } }],
    ['a fractional total', { spreadLeg: { ...SPREAD_LEG, totalFires: 2.5 } }],
    [
      'an unknown leg kind on a past fire',
      {
        historicalFires: [
          {
            triggerTimeCt: '2026-05-07T14:00:00Z',
            entryPrice: 0.5,
            anchorLegKind: 'multi',
          },
        ],
      },
    ],
  ])(
    'rejects a fire with %s: handled as a failed fetch and reported once',
    async (_label, fields) => {
      const { result } = await load(emptyFinder({ fires: [fire(fields)] }));
      expect(result.current.error).toBe(INVALID_SHAPE_ERROR);
      expect(result.current.data).toBeNull();
      expect(mockCaptureUnlessAuth).toHaveBeenCalledTimes(1);
      const [err, ctx] = mockCaptureUnlessAuth.mock.calls[0]!;
      expect((err as Error).message).toBe(
        'lottery-finder response failed schema validation',
      );
      expect(ctx).toMatchObject({
        contexts: {
          lotteryFinder: {
            date: '2026-05-07',
            issues: [expect.stringMatching(/^fires\.0\./)],
            issueCount: 1,
          },
        },
      });
    },
  );

  it('rejects a malformed pinned reignited fire too', async () => {
    const { result } = await load(
      emptyFinder({ reignitedFires: [fire({ anchorLegKind: 'x' })] }),
    );
    expect(result.current.error).toBe(INVALID_SHAPE_ERROR);
    expect(result.current.data).toBeNull();
  });

  it('rejects a body whose fires is not an array', async () => {
    const { result } = await load({ ...emptyFinder(), fires: null });
    expect(result.current.error).toBe(INVALID_SHAPE_ERROR);
    expect(result.current.data).toBeNull();
  });

  it('keeps the last good payload, and reports a repeating failure once until a good response re-arms it', async () => {
    const good = emptyFinder({ total: 7, fires: [fire({ spreadLeg: null })] });
    const bad = emptyFinder({ fires: [fire({ anchorLegKind: 'x' })] });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(good))
      .mockResolvedValueOnce(jsonResponse(bad))
      .mockResolvedValueOnce(jsonResponse(bad))
      .mockResolvedValueOnce(jsonResponse(good))
      .mockResolvedValueOnce(jsonResponse(bad));
    const { result } = renderHook(() =>
      useLotteryFinder({ date: '2026-05-07', marketOpen: false }),
    );
    await waitFor(() => expect(result.current.data?.total).toBe(7));

    const refreshAndSettle = async (calls: number) => {
      await act(async () => {
        result.current.refresh();
      });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(calls));
      await waitFor(() => expect(result.current.loading).toBe(false));
    };

    await refreshAndSettle(2);
    expect(result.current.error).toBe(INVALID_SHAPE_ERROR);
    // Nothing malformed is stored: the last good payload stays.
    expect(result.current.data?.total).toBe(7);
    await refreshAndSettle(3);
    expect(mockCaptureUnlessAuth).toHaveBeenCalledTimes(1);

    await refreshAndSettle(4);
    expect(result.current.error).toBeNull();
    await refreshAndSettle(5);
    expect(mockCaptureUnlessAuth).toHaveBeenCalledTimes(2);
  });
});

// ============================================================
// tierCutoffs (nightly pipeline phase 4, Task 8a). The feed echoes the
// active weights version's tier cutoffs; the chips read them in Task 8b, so
// a malformed value must not reach state.
// ============================================================

describe('useLotteryFinder: tierCutoffs response schema', () => {
  const CUTOFFS = { version: 'v7', tier1MinScore: 13, tier2MinScore: 9 };

  it('passes tierCutoffs and filters.minTier through to the caller', async () => {
    const { result } = await load(
      emptyFinder({
        tierCutoffs: CUTOFFS,
        filters: { minTier: 'tier1' },
      }),
    );
    expect(result.current.error).toBeNull();
    expect(result.current.data?.tierCutoffs).toEqual(CUTOFFS);
    expect(result.current.data?.filters.minTier).toBe('tier1');
    expect(mockCaptureUnlessAuth).not.toHaveBeenCalled();
  });

  it('accepts a body with no tierCutoffs (an older server build)', async () => {
    const { result } = await load(emptyFinder());
    expect(result.current.error).toBeNull();
    expect(result.current.data?.tierCutoffs).toBeUndefined();
    expect(mockCaptureUnlessAuth).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['a cutoff sent as a string', { ...CUTOFFS, tier1MinScore: '13' }],
    ['a missing tier2 cutoff', { version: 'v7', tier1MinScore: 13 }],
    ['a null cutoff', { ...CUTOFFS, tier2MinScore: null }],
    ['a missing version', { tier1MinScore: 13, tier2MinScore: 9 }],
    ['a numeric version', { ...CUTOFFS, version: 7 }],
  ])(
    'rejects tierCutoffs that is %s: handled as a failed fetch and reported once',
    async (_label, tierCutoffs) => {
      const { result } = await load({ ...emptyFinder(), tierCutoffs });
      expect(result.current.error).toBe(INVALID_SHAPE_ERROR);
      expect(result.current.data).toBeNull();
      expect(mockCaptureUnlessAuth).toHaveBeenCalledTimes(1);
      const [err, ctx] = mockCaptureUnlessAuth.mock.calls[0]!;
      expect((err as Error).message).toBe(
        'lottery-finder response failed schema validation',
      );
      expect(ctx).toMatchObject({
        contexts: {
          lotteryFinder: {
            date: '2026-05-07',
            issues: [expect.stringMatching(/^tierCutoffs/)],
            issueCount: 1,
          },
        },
      });
    },
  );
});

// ============================================================
// Midnight rollover (docs/superpowers/specs/panel-date-rollover-2026-11-14.md,
// design item 3)
//
// The hook gates polling on `date !== today`: a past day is an immutable
// snapshot and is fetched once. `today` was the CT date read from the wall
// clock on each render, which is wrong twice. Lottery Finder's days are
// stamped with the ET date, so from 23:00 to 24:00 CT, when ET is already on
// the new day, the new day was called historical and not polled. And nothing
// re-rendered the hook at midnight, so a day that had become yesterday kept
// polling. `today` is the shared ET clock now. Every case starts 30 s before
// an ET midnight; the clock's timer is armed for 1 s past it, so 31 s lands
// just after, which is 23:00:01 CT the evening before. Owner decision
// 2026-11-14.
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
])('useLotteryFinder: across the $zone midnight', (m) => {
  type Args = Parameters<typeof useLotteryFinder>[0];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(m.start));
    // Answer each request with the date it asked for, so no response is
    // gated out as another day's.
    fetchMock.mockImplementation(async (url: string) =>
      jsonResponse(
        emptyFinder({
          date: new URL(url, 'http://x').searchParams.get('date') ?? '',
        }),
      ),
    );
  });

  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  /** The `date` of every request so far, in order. */
  const datesRequested = () =>
    fetchMock.mock.calls.map((c) =>
      new URL(c[0] as string, 'http://x').searchParams.get('date'),
    );

  function mount(args: Partial<Args> = {}) {
    return renderHook((p: Partial<Args>) =>
      useLotteryFinder({ date: m.night, marketOpen: true, ...args, ...p }),
    );
  }

  it('stops polling the night once it is yesterday', async () => {
    mount();
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The poll at 30 s is the night's; the roll comes at 31 s.
    await advance(31_000);
    const afterRoll = fetchMock.mock.calls.length;
    await advance(POLL_INTERVALS.OTM_FLOW * 3);

    expect(fetchMock.mock.calls).toHaveLength(afterRoll);
    expect(new Set(datesRequested())).toEqual(new Set([m.night]));
  });

  it('polls the new day as live, though CT has not reached it', async () => {
    const { rerender } = mount();
    await advance(0);
    await advance(31_000);

    // The panel moves to the new day. By the wall clock it is 23:00:01 CT the
    // evening before, so a CT comparison calls the new day historical.
    rerender({ date: m.morning });
    await advance(0);
    expect(datesRequested().at(-1)).toBe(m.morning);

    const before = fetchMock.mock.calls.length;
    await advance(POLL_INTERVALS.OTM_FLOW);

    expect(fetchMock.mock.calls).toHaveLength(before + 1);
    expect(datesRequested().at(-1)).toBe(m.morning);
  });

  it('keeps polling the night in a render just past midnight, before the clock ticks', async () => {
    const { rerender } = mount();
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The wall clock is past midnight; the shared clock has not ticked. A
    // render now (a filter change) reads the same clock the rest of the app
    // does, so the night is still the live day, not the wall clock's
    // yesterday.
    act(() => {
      vi.setSystemTime(new Date(Date.parse(m.start) + 30_500));
    });
    rerender({ ticker: 'AAPL' });
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // The poll interval, 30 s after mount, fires before the clock's 31 s.
    await advance(POLL_INTERVALS.OTM_FLOW);

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('fetches a past day once, across the roll', async () => {
    mount({ date: '2026-04-20' });
    await advance(0);
    await advance(31_000);
    await advance(POLL_INTERVALS.OTM_FLOW * 3);

    expect(datesRequested()).toEqual(['2026-04-20']);
  });
});
