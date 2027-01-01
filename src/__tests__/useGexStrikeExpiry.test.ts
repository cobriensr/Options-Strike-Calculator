/**
 * useGexStrikeExpiry — fetches per-strike GEX for SPY, QQQ, SPX, NDX in
 * parallel, each settling on its own. Owner-or-guest tier; public access
 * skips the fetch entirely. Polls live (no `at`) at
 * POLL_INTERVALS.STRIKE_BATTLE_MAP, single-shot in snapshot mode.
 */
import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { POLL_INTERVALS } from '../constants';
import type {
  GexStrikeExpiryResponse,
  GexStrikeExpiryTicker,
} from '../hooks/useGexStrikeExpiry';

// Mock the access-mode predicate so each test can flip owner/guest/public.
vi.mock('../utils/auth', () => ({
  getAccessMode: vi.fn(() => 'owner' as const),
  checkIsOwner: vi.fn(() => true),
}));

// The Sentry helper is replaced so the outer-catch tests can assert the report
// by name. getErrorMessage passes through to the real one; a test makes it
// throw once, which is the only way to fail the synchronous code that follows
// the fetches (a failed fetch is settled per ticker, never rejected).
vi.mock('../lib/sentry-helpers', () => ({ captureUnlessAuth: vi.fn() }));
vi.mock('../utils/error', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/error')>();
  return { ...actual, getErrorMessage: vi.fn(actual.getErrorMessage) };
});

import { useGexStrikeExpiry } from '../hooks/useGexStrikeExpiry';
import { captureUnlessAuth } from '../lib/sentry-helpers';
import { getAccessMode } from '../utils/auth';
import { getErrorMessage } from '../utils/error';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  vi.mocked(getAccessMode).mockReturnValue('owner');
  vi.mocked(captureUnlessAuth).mockReset();
  vi.mocked(getErrorMessage).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

function emptyResp(
  ticker: GexStrikeExpiryTicker,
  overrides: Partial<GexStrikeExpiryResponse> = {},
): GexStrikeExpiryResponse {
  return {
    ticker,
    expiry: '2026-05-07',
    at: null,
    rows: [],
    timestamps: [],
    asOf: '2026-05-07T20:00:00Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

/**
 * Build a fetch implementation that returns per-ticker results based on
 * the URL's `ticker=` query string, so we don't depend on call ordering.
 */
function tickerRouter(
  responses: Partial<
    Record<
      GexStrikeExpiryTicker,
      | { kind: 'ok'; body: GexStrikeExpiryResponse }
      | { kind: 'http'; status: number }
      | { kind: 'reject'; err: Error }
    >
  >,
): (url: string) => Promise<Response> {
  return async (url: string) => {
    const ticker = (
      ['SPY', 'QQQ', 'SPX', 'NDX'] as GexStrikeExpiryTicker[]
    ).find((t) => url.includes(`ticker=${t}`));
    if (ticker == null) throw new Error(`unknown ticker URL: ${url}`);
    const r = responses[ticker];
    if (!r) return jsonResponse(emptyResp(ticker));
    if (r.kind === 'reject') throw r.err;
    if (r.kind === 'http') return jsonResponse({ error: 'x' }, r.status);
    return jsonResponse(r.body);
  };
}

describe('useGexStrikeExpiry', () => {
  // Restores spies, such as the AbortSignal.timeout one the hung-endpoint tests
  // install.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('public access skips fetch and clears loading', async () => {
    vi.mocked(getAccessMode).mockReturnValue('public');
    const { result } = renderHook(() => useGexStrikeExpiry(true, '2026-05-07'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.data.SPY).toBeNull();
    expect(result.current.data.QQQ).toBeNull();
    expect(result.current.data.SPX).toBeNull();
    expect(result.current.data.NDX).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('owner mode + all 4 tickers succeed populates data and leaves error null', async () => {
    fetchMock.mockImplementation(
      tickerRouter({
        SPY: { kind: 'ok', body: emptyResp('SPY', { rows: [] }) },
        QQQ: { kind: 'ok', body: emptyResp('QQQ') },
        SPX: { kind: 'ok', body: emptyResp('SPX') },
        NDX: { kind: 'ok', body: emptyResp('NDX') },
      }),
    );
    const { result } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result.current.data.SPY?.ticker).toBe('SPY');
    expect(result.current.data.QQQ?.ticker).toBe('QQQ');
    expect(result.current.data.SPX?.ticker).toBe('SPX');
    expect(result.current.data.NDX?.ticker).toBe('NDX');
    expect(result.current.error).toBeNull();
    expect(result.current.errors.SPY).toBeNull();
    expect(result.current.errors.QQQ).toBeNull();
    expect(result.current.errors.SPX).toBeNull();
    expect(result.current.errors.NDX).toBeNull();
  });

  it('builds URL with ticker + expiry; no `at` in live mode', async () => {
    fetchMock.mockImplementation(tickerRouter({}));
    renderHook(() => useGexStrikeExpiry(false, '2026-05-07'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    const urls = fetchMock.mock.calls.map((c) => c[0] as string);
    for (const url of urls) {
      expect(url).toContain('/api/gex-strike-expiry?');
      expect(url).toContain('expiry=2026-05-07');
      expect(url).not.toContain('at=');
    }
    expect(urls.some((u) => u.includes('ticker=SPY'))).toBe(true);
    expect(urls.some((u) => u.includes('ticker=QQQ'))).toBe(true);
    expect(urls.some((u) => u.includes('ticker=SPX'))).toBe(true);
    expect(urls.some((u) => u.includes('ticker=NDX'))).toBe(true);
  });

  it('attaches `at` query param in snapshot mode', async () => {
    fetchMock.mockImplementation(tickerRouter({}));
    renderHook(() =>
      useGexStrikeExpiry(true, '2026-05-07', '2026-05-07T18:00:00Z'),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    const urls = fetchMock.mock.calls.map((c) => c[0] as string);
    for (const url of urls) {
      expect(url).toContain('at=2026-05-07T18%3A00%3A00Z');
    }
  });

  it('1 ticker single failure is swallowed; error surfaces after 2 consecutive misses', async () => {
    fetchMock.mockImplementation(
      tickerRouter({
        SPX: { kind: 'http', status: 500 },
      }),
    );
    const { result } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    // First failure swallowed by FAIL_GRACE_COUNT — keeps the user
    // out of a red-banner flash for a single transient hang.
    expect(result.current.error).toBeNull();
    expect(result.current.errors.SPX).toBeNull();
    // Successful tickers still populate.
    expect(result.current.data.SPY?.ticker).toBe('SPY');
    expect(result.current.data.QQQ?.ticker).toBe('QQQ');
    expect(result.current.data.NDX?.ticker).toBe('NDX');

    // Second consecutive failure → error surfaces.
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() =>
      expect(result.current.error).toBe('Partial fetch failure: SPX'),
    );
    expect(result.current.errors.SPX).toContain('SPX: HTTP 500');
    expect(result.current.errors.SPY).toBeNull();
    expect(result.current.errors.QQQ).toBeNull();
    expect(result.current.errors.NDX).toBeNull();
  });

  it('multiple tickers fail twice → error joins names in TICKERS order', async () => {
    fetchMock.mockImplementation(
      tickerRouter({
        SPX: { kind: 'http', status: 500 },
        NDX: { kind: 'reject', err: new Error('NDX network') },
      }),
    );
    const { result } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    // First miss swallowed.
    expect(result.current.error).toBeNull();
    // Second miss surfaces.
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() =>
      expect(result.current.error).toBe('Partial fetch failure: SPX, NDX'),
    );
    expect(result.current.errors.SPX).toBeTruthy();
    expect(result.current.errors.NDX).toBeTruthy();
    expect(result.current.errors.SPY).toBeNull();
    expect(result.current.errors.QQQ).toBeNull();
  });

  it('intermittent miss → success clears the failure counter', async () => {
    // First call: SPX 500. Second call: SPX OK. Third call: SPX 500 again.
    // Even after 2 total SPX failures, none consecutive → no error.
    let spxCallCount = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('ticker=SPX')) {
        spxCallCount += 1;
        if (spxCallCount === 1 || spxCallCount === 3) {
          return Promise.resolve(jsonResponse({ error: 'x' }, 500));
        }
        return Promise.resolve(jsonResponse(emptyResp('SPX')));
      }
      const t = (['SPY', 'QQQ', 'NDX'] as GexStrikeExpiryTicker[]).find((x) =>
        url.includes(`ticker=${x}`),
      );
      return Promise.resolve(jsonResponse(emptyResp(t ?? 'SPY')));
    });
    const { result } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(spxCallCount).toBe(2));
    expect(result.current.error).toBeNull();
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(spxCallCount).toBe(3));
    // 3rd SPX call failed, but it's the 1st in the current streak — silent.
    expect(result.current.error).toBeNull();
  });

  it('401 is graceful — that ticker stays null but is NOT in failed list', async () => {
    fetchMock.mockImplementation(
      tickerRouter({
        SPX: { kind: 'http', status: 401 },
      }),
    );
    const { result } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.errors.SPX).toBeNull();
    expect(result.current.data.SPX).toBeNull();
    expect(result.current.data.SPY?.ticker).toBe('SPY');
  });

  it('snapshot mode does not poll', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(tickerRouter({}));
    renderHook(() =>
      useGexStrikeExpiry(true, '2026-05-07', '2026-05-07T18:00:00Z'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.STRIKE_BATTLE_MAP * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('live mode polls every STRIKE_BATTLE_MAP', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(tickerRouter({}));
    renderHook(() => useGexStrikeExpiry(true, '2026-05-07'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.STRIKE_BATTLE_MAP);
    });
    // 4 more (one batch per tick).
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it('marketOpen=false in live mode does not poll', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(tickerRouter({}));
    renderHook(() => useGexStrikeExpiry(false, '2026-05-07'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.STRIKE_BATTLE_MAP * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('refresh() flips loading=true and triggers another fetch round', async () => {
    fetchMock.mockImplementation(tickerRouter({}));
    const { result } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(4);

    await act(async () => {
      result.current.refresh();
    });
    // After refresh begins, loading flipped true synchronously and
    // another 4 calls fire.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(8));
    await waitFor(() => expect(result.current.loading).toBe(false));
  });

  it('unmount mid-fetch does not write state', async () => {
    let resolveFetch: (v: unknown) => void = () => {};
    const pending = new Promise<unknown>((res) => {
      resolveFetch = res;
    });
    fetchMock.mockReturnValue(pending);

    const { result, unmount } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    unmount();
    // Resolve all 4 in-flight fetches post-unmount.
    resolveFetch(jsonResponse(emptyResp('SPY')));
    await act(async () => {});
    // Data stays at the initial empty state.
    expect(result.current.data.SPY).toBeNull();
    expect(result.current.data.QQQ).toBeNull();
    expect(result.current.data.SPX).toBeNull();
    expect(result.current.data.NDX).toBeNull();
  });

  // ── Superseded requests (R6 client: key ingests on a response-echoed
  // identity and abort superseded fetches) ──────────────────────────────

  /**
   * A fetch whose requests for any of `holdExpiries` hang until `release()`.
   * Every other expiry answers at once. Each response echoes its expiry, so a
   * test can tell which request a payload came from. With `honorAbort` the
   * held request rejects with an AbortError when its signal aborts, as the
   * browser does; without it the request answers late regardless, as a
   * response that was already in flight when it was superseded does.
   */
  function holdingFetch(
    { honorAbort }: { honorAbort: boolean },
    ...holdExpiries: string[]
  ) {
    const held: Array<() => void> = [];
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const params = new URL(url, 'http://localhost').searchParams;
      const expiry = params.get('expiry') ?? '';
      const ticker = params.get('ticker') as GexStrikeExpiryTicker;
      const body = jsonResponse(emptyResp(ticker, { expiry }));
      if (!holdExpiries.includes(expiry)) return Promise.resolve(body);
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((resolve, reject) => {
        held.push(() => resolve(body));
        if (honorAbort) {
          init?.signal?.addEventListener('abort', () =>
            reject(
              new DOMException('The operation was aborted.', 'AbortError'),
            ),
          );
        }
      });
    });
    return { release: () => held.forEach((r) => r()), signals };
  }

  const renderFor = (expiry: string) =>
    renderHook(({ e }) => useGexStrikeExpiry(false, e), {
      initialProps: { e: expiry },
    });

  it('ignores a late response from a request a newer one superseded', async () => {
    const { release } = holdingFetch({ honorAbort: false }, '2026-05-06');
    const { result, rerender } = renderFor('2026-05-06');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));

    rerender({ e: '2026-05-07' });
    await waitFor(() =>
      expect(result.current.data.SPY?.expiry).toBe('2026-05-07'),
    );

    // The superseded request answers after the newer one landed. Its fetch
    // ignores the abort here, as a response already in flight can.
    await act(async () => {
      release();
    });

    expect(result.current.data.SPY?.expiry).toBe('2026-05-07');
    expect(result.current.data.NDX?.expiry).toBe('2026-05-07');
    expect(result.current.error).toBeNull();
  });

  it('aborts the superseded request', async () => {
    const { signals } = holdingFetch({ honorAbort: true }, '2026-05-06');
    const { rerender } = renderFor('2026-05-06');
    await waitFor(() => expect(signals).toHaveLength(4));
    expect(signals.every((s) => !s.aborted)).toBe(true);

    rerender({ e: '2026-05-07' });

    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('does not count an aborted fetch as a missed poll', async () => {
    // Round one hangs and is aborted by round two, in which SPY really fails
    // once. One real miss is swallowed; an abort counted as a miss would make
    // it two and surface the error.
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const params = new URL(url, 'http://localhost').searchParams;
      const expiry = params.get('expiry') ?? '';
      const ticker = params.get('ticker') as GexStrikeExpiryTicker;
      if (expiry === '2026-05-06') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      if (ticker === 'SPY') return Promise.resolve(jsonResponse({}, 500));
      return Promise.resolve(jsonResponse(emptyResp(ticker, { expiry })));
    });
    const { result, rerender } = renderFor('2026-05-06');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));

    rerender({ e: '2026-05-07' });
    await waitFor(() =>
      expect(result.current.data.QQQ?.expiry).toBe('2026-05-07'),
    );
    await act(async () => {});

    expect(result.current.error).toBeNull();
    expect(result.current.errors.SPY).toBeNull();
  });

  it('keeps loading until the latest request lands, not the superseded one', async () => {
    const first = holdingFetch({ honorAbort: false }, '2026-05-06');
    const { result, rerender } = renderFor('2026-05-06');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(result.current.loading).toBe(true);

    // The newer request is held too; the superseded one settles first.
    fetchMock.mockReset();
    const second = holdingFetch({ honorAbort: false }, '2026-05-07');
    rerender({ e: '2026-05-07' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));

    await act(async () => {
      first.release();
    });
    expect(result.current.loading).toBe(true);

    await act(async () => {
      second.release();
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data.SPY?.expiry).toBe('2026-05-07');
  });

  it('aborts in-flight requests on unmount', async () => {
    const { signals } = holdingFetch({ honorAbort: true }, '2026-05-06');
    const { unmount } = renderFor('2026-05-06');
    await waitFor(() => expect(signals).toHaveLength(4));

    unmount();

    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  // ── A hung endpoint ──────────────────────────────────────────────────────
  // FETCH_TIMEOUT_MS equals the poll interval. A poll that aborted the round
  // in flight just before its timeout fired meant a request that hung past the
  // timeout was never counted as a miss, and no error ever surfaced. Only a new
  // key (expiry, at) or unmount aborts a round now; a poll tick or a refresh
  // with the same key waits for the round in flight, which then times out and
  // counts.

  /**
   * Hang every fetch, rejecting with its signal's reason when the signal
   * aborts, as the browser does. AbortSignal.timeout does not fire under fake
   * timers, so it is replaced by a signal that aborts on the fake clock. At a
   * shared instant the poll's interval fires before a timeout armed in the same
   * callback, as in Chrome (the interval re-arms first), because the interval
   * was scheduled earlier.
   */
  function hangingFetchWithClockTimeouts() {
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms: number) => {
        const timeout = new AbortController();
        setTimeout(
          () =>
            timeout.abort(
              new DOMException('The operation timed out.', 'TimeoutError'),
            ),
          ms,
        );
        return timeout.signal;
      });
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      if (signal) signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    });
    return {
      signals,
      /** The timeout the hook asks its requests for, in ms. */
      timeoutMs: () => timeoutSpy.mock.calls[0]?.[0] ?? 0,
    };
  }

  const ALL_FAILED = 'Partial fetch failure: SPY, QQQ, SPX, NDX';

  it('surfaces a hung endpoint after two timed-out rounds, though the poll ticks first', async () => {
    vi.useFakeTimers();
    const { timeoutMs } = hangingFetchWithClockTimeouts();
    const { result } = renderHook(() => useGexStrikeExpiry(true, '2026-05-07'));
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(timeoutMs()).toBeGreaterThan(0);

    // Round one times out, then the poll ticks and starts round two. One miss
    // is swallowed.
    await advance(timeoutMs());
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(result.current.error).toBeNull();

    // The poll ticks first and finds round two still in flight: it starts
    // nothing and aborts nothing. Then the round times out, its second miss.
    await advance(timeoutMs());
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(result.current.error).toBe(ALL_FAILED);
  });

  it('counts a request that times out as a missed poll', async () => {
    vi.useFakeTimers();
    const { timeoutMs } = hangingFetchWithClockTimeouts();
    const { result } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(timeoutMs());
    });
    expect(result.current.error).toBeNull();

    act(() => {
      result.current.refresh();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(timeoutMs());
    });

    expect(result.current.error).toBe(ALL_FAILED);
  });

  it('starts nothing when a poll ticks with the same round still in flight', async () => {
    // The real AbortSignal.timeout does not fire under fake timers, so the
    // round is still in flight when the poll ticks.
    vi.useFakeTimers();
    const { signals } = holdingFetch({ honorAbort: true }, '2026-05-07');
    renderHook(() => useGexStrikeExpiry(true, '2026-05-07'));
    await act(async () => {});
    expect(signals).toHaveLength(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.STRIKE_BATTLE_MAP);
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(signals.every((s) => !s.aborted)).toBe(true);
  });

  it('waits for the round in flight when a refresh asks for the same key', async () => {
    const { signals } = holdingFetch({ honorAbort: true }, '2026-05-07');
    const { result } = renderHook(() =>
      useGexStrikeExpiry(false, '2026-05-07'),
    );
    await waitFor(() => expect(signals).toHaveLength(4));

    act(() => {
      result.current.refresh();
    });
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(signals.every((s) => !s.aborted)).toBe(true);
    expect(result.current.loading).toBe(true);
  });

  it('aborts the round in flight when only `at` changes', async () => {
    const { signals } = holdingFetch({ honorAbort: true }, '2026-05-07');
    const { rerender } = renderHook(
      ({ at }) => useGexStrikeExpiry(false, '2026-05-07', at),
      { initialProps: { at: null as string | null } },
    );
    await waitFor(() => expect(signals).toHaveLength(4));

    rerender({ at: '2026-05-07T15:00:00Z' });

    expect(signals.slice(0, 4).every((s) => s.aborted)).toBe(true);
    await waitFor(() => expect(signals).toHaveLength(8));
    expect(signals.slice(4).every((s) => !s.aborted)).toBe(true);
  });

  it('starts its round again after a StrictMode mount, unmount, mount', async () => {
    fetchMock.mockImplementation(tickerRouter({}));
    const { result } = renderHook(
      () => useGexStrikeExpiry(false, '2026-05-07'),
      {
        wrapper: StrictMode,
      },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));

    // The first effect pass's round was aborted by the simulated unmount, and
    // must not keep the second pass from starting its own.
    expect(result.current.data.SPY?.ticker).toBe('SPY');
    expect(result.current.data.NDX?.ticker).toBe('NDX');
  });

  // ── A failure after the fetches settled (the outer catch) ────────────────
  // The fetches settle per ticker and never reject, so the only way into the
  // catch is the synchronous walk over their results. SPY misses once
  // (swallowed by the grace count); on the next round its second miss makes
  // the walk call getErrorMessage, which each test then makes throw.

  async function renderAfterOneSpyMiss() {
    fetchMock.mockImplementation(
      tickerRouter({ SPY: { kind: 'http', status: 500 } }),
    );
    const hook = renderHook(() => useGexStrikeExpiry(false, '2026-05-07'));
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.error).toBeNull();
    return hook;
  }

  it('reports a throw after the fetches settled to Sentry and surfaces its message', async () => {
    const { result } = await renderAfterOneSpyMiss();
    const boom = new Error('walk over the results failed');
    vi.mocked(getErrorMessage).mockImplementationOnce(() => {
      throw boom;
    });

    act(() => {
      result.current.refresh();
    });

    await waitFor(() => {
      expect(result.current.error).toBe('walk over the results failed');
      expect(result.current.loading).toBe(false);
    });
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledWith(boom, {
      tags: { context: 'gex_strike_expiry_outer' },
    });
    // The walk died before it published: no per-ticker error was recorded.
    expect(result.current.errors.SPY).toBeNull();
  });

  it('surfaces but does not report a throw that is an AbortError', async () => {
    const { result } = await renderAfterOneSpyMiss();
    const abort = new DOMException('aborted by the browser', 'AbortError');
    vi.mocked(getErrorMessage).mockImplementationOnce(() => {
      throw abort;
    });

    act(() => {
      result.current.refresh();
    });

    // jsdom's DOMException is not an Error, so the message is the generic one.
    await waitFor(() =>
      expect(result.current.error).toBe('An unexpected error occurred'),
    );
    expect(getErrorMessage).toHaveBeenLastCalledWith(abort);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it('stays silent about a throw once the round was superseded by an unmount', async () => {
    const { result, unmount } = await renderAfterOneSpyMiss();
    vi.mocked(getErrorMessage).mockImplementationOnce(() => {
      // The component goes away while the walk is running, so the round's
      // controller is aborted before the throw reaches the catch.
      unmount();
      throw new Error('walk over the results failed');
    });

    act(() => {
      result.current.refresh();
    });

    await waitFor(() => expect(getErrorMessage).toHaveBeenCalledTimes(1));
    await act(async () => {});
    // The catch returned at once: no report, and no second getErrorMessage
    // call to build the surfaced message.
    expect(captureUnlessAuth).not.toHaveBeenCalled();
    expect(getErrorMessage).toHaveBeenCalledTimes(1);
  });
});
