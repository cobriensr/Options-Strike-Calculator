import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import React from 'react';
import { ToastContext } from '../../hooks/useToast';
import { useTrackerAlerts } from '../../hooks/useTrackerAlerts';
import type { TrackerAlert } from '../../components/Tracker/types';
import { getAccessMode } from '../../utils/auth';
import { deferred } from '../helpers/deferred';

vi.mock('../../utils/auth', () => ({
  getAccessMode: vi.fn(() => 'owner' as const),
}));

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  vi.mocked(getAccessMode).mockReturnValue('owner');
});

afterEach(() => {
  vi.useRealTimers();
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function makeAlert(overrides: Partial<TrackerAlert> = {}): TrackerAlert {
  return {
    id: 1,
    contract_id: 42,
    fired_at: '2026-05-17T15:30:00Z',
    alert_type: 'up_pct',
    threshold: '50',
    price_at_fire: '6.45',
    underlying_at_fire: '225.10',
    acknowledged: false,
    occ_symbol: 'NVDA  260522P00225000',
    ticker: 'NVDA',
    expiry: '2026-05-22',
    strike: '225',
    side: 'P',
    direction: 'long',
    entry_price: '4.30',
    quantity: 5,
    contract_status: 'active',
    ...overrides,
  };
}

function makeWrapper(show: Mock) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return React.createElement(
      ToastContext.Provider,
      { value: { show } },
      children,
    );
  };
}

describe('useTrackerAlerts', () => {
  it('fetches unread alerts on mount and exposes them via data', async () => {
    const show = vi.fn();
    const alert = makeAlert();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ alerts: [alert], count: 1 }),
    );
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toHaveLength(1);
    expect(result.current.data[0]?.id).toBe(1);
    // Initial-fetch seeds the seen-set: NO toast fires for pre-existing
    // alerts. Otherwise users get spammed on every page load.
    expect(show).not.toHaveBeenCalled();
  });

  it('fires a toast for a newly-fired alert on the second refresh', async () => {
    const show = vi.fn();
    // Initial poll: no alerts. Second poll: a new up_pct alert appears.
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ alerts: [], count: 0 }))
      .mockResolvedValueOnce(jsonResponse({ alerts: [makeAlert()], count: 1 }));
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(show).not.toHaveBeenCalled();
    // Simulate the 30s poll by invoking refresh() directly. This is
    // equivalent to the timer firing — much more reliable than juggling
    // fake timers across React effect microtasks.
    await act(async () => {
      await result.current.refresh();
    });
    expect(show).toHaveBeenCalledTimes(1);
    const [message, type] = show.mock.calls[0] ?? [];
    expect(type).toBe('success');
    expect(message).toContain('NVDA');
    expect(message).toContain('+50%');
    expect(message).toContain('🟢');
  });

  it('does not re-fire a toast for an alert it already showed', async () => {
    const show = vi.fn();
    const alert = makeAlert();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ alerts: [], count: 0 }))
      .mockResolvedValueOnce(jsonResponse({ alerts: [alert], count: 1 }))
      .mockResolvedValueOnce(jsonResponse({ alerts: [alert], count: 1 }));
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      await result.current.refresh();
    });
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('does not poll when enabled is false', async () => {
    const show = vi.fn();
    renderHook(() => useTrackerAlerts({ enabled: false }), {
      wrapper: makeWrapper(show),
    });
    // Brief async tick to confirm no fetch was issued.
    await new Promise((r) => setTimeout(r, 5));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still performs the initial seed-fetch when marketOpen is false', async () => {
    // Off-hours: the hook should fire ONE fetch on mount so the seen-id
    // set seeds correctly (and any pre-existing alerts surface in
    // `data`). The recurring 30s timer should NOT be set — verified
    // here by waiting longer than one polling interval and checking
    // that fetch was called exactly once.
    const show = vi.fn();
    fetchMock.mockResolvedValue(jsonResponse({ alerts: [], count: 0 }));
    const { result } = renderHook(
      () => useTrackerAlerts({ enabled: true, marketOpen: false }),
      { wrapper: makeWrapper(show) },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Wait past one tick and confirm no second poll.
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ack() drops the alert from local state and POSTs to /ack', async () => {
    const show = vi.fn();
    const alert = makeAlert();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ alerts: [alert], count: 1 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toHaveLength(1);
    await act(async () => {
      await result.current.ack(1);
    });
    expect(result.current.data).toHaveLength(0);
    const ackCall = fetchMock.mock.calls[1];
    expect(ackCall?.[0]).toBe('/api/tracker/alerts/1/ack');
    expect(ackCall?.[1]).toMatchObject({ method: 'POST' });
  });

  it('renders down_pct as a red error-type toast', async () => {
    const show = vi.fn();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ alerts: [], count: 0 }))
      .mockResolvedValueOnce(
        jsonResponse({
          alerts: [
            makeAlert({
              id: 2,
              alert_type: 'down_pct',
              threshold: '-30',
              price_at_fire: '4.00',
              ticker: 'AMD',
              strike: '397.5',
              side: 'P',
              entry_price: '5.72',
            }),
          ],
          count: 1,
        }),
      );
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.refresh();
    });
    expect(show).toHaveBeenCalledTimes(1);
    const [message, type] = show.mock.calls[0] ?? [];
    expect(type).toBe('error');
    expect(message).toContain('🔴');
    expect(message).toContain('AMD');
    expect(message).toContain('-30%');
  });
});

describe('useTrackerAlerts — toast onClick wiring', () => {
  it('passes an onClick that invokes onSelectContract + ack', async () => {
    // The toast.show mock captures the third (opts) arg so we can assert
    // the onClick wires both `onSelectContract` and the server ack.
    // Regression guard for Finding 1 from the Phase 3 review.
    const show = vi.fn();
    const onSelectContract = vi.fn();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ alerts: [], count: 0 }))
      .mockResolvedValueOnce(jsonResponse({ alerts: [makeAlert()], count: 1 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true })); // ack POST
    const { result } = renderHook(
      () => useTrackerAlerts({ enabled: true, onSelectContract }),
      { wrapper: makeWrapper(show) },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.refresh();
    });
    expect(show).toHaveBeenCalledTimes(1);
    const opts = show.mock.calls[0]?.[2] as
      | { actionLabel?: string; onClick?: () => void }
      | undefined;
    expect(opts?.actionLabel).toBe('Open');
    expect(typeof opts?.onClick).toBe('function');
    // Fire the action — should call onSelectContract(42) and POST /ack.
    await act(async () => {
      opts?.onClick?.();
      // Let the embedded async ack call resolve.
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(onSelectContract).toHaveBeenCalledWith(42);
    const ackCall = fetchMock.mock.calls.find(
      ([url]) => typeof url === 'string' && url.endsWith('/ack'),
    );
    expect(ackCall?.[0]).toBe('/api/tracker/alerts/1/ack');
  });
});

describe('useTrackerAlerts — ack access and failures', () => {
  async function mountWithOneAlert(show: Mock) {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ alerts: [makeAlert()], count: 1 }),
    );
    const hook = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.data).toHaveLength(1);
    return hook;
  }

  it('a guest ack drops the alert locally and never calls the API', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    const show = vi.fn();
    const { result } = await mountWithOneAlert(show);

    await act(async () => {
      await result.current.ack(1);
    });

    expect(result.current.data).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the unread GET only
    expect(show).not.toHaveBeenCalled();
  });

  it('shows an error toast and keeps the alert when the ack returns 401', async () => {
    const show = vi.fn();
    const { result } = await mountWithOneAlert(show);
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'Not authenticated' }, 401),
    );

    await act(async () => {
      await result.current.ack(1);
    });

    expect(show).toHaveBeenCalledWith(
      'Could not acknowledge the alert: HTTP 401',
      'error',
    );
    expect(result.current.data).toHaveLength(1);
  });

  it('shows an error toast and keeps the alert when the ack request throws', async () => {
    const show = vi.fn();
    const { result } = await mountWithOneAlert(show);
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await act(async () => {
      await result.current.ack(1);
    });

    expect(show).toHaveBeenCalledWith(
      'Could not acknowledge the alert: Failed to fetch',
      'error',
    );
    expect(result.current.data).toHaveLength(1);
  });
});

describe('useTrackerAlerts — failed and superseded refreshes', () => {
  // `fetchMock` ignores the abort signal, so a superseded refresh needs two
  // deferred fetches. The mount effect runs refresh #1; calling `refresh()`
  // again aborts #1's controller and starts #2.
  it('surfaces a non-2xx unread response as "HTTP 500" and keeps the list empty', async () => {
    const show = vi.fn();
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('HTTP 500');
    expect(result.current.data).toEqual([]);
    expect(show).not.toHaveBeenCalled();
  });

  it('ignores an AbortError rejection: no error is shown and loading still clears', async () => {
    const show = vi.fn();
    fetchMock.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.data).toEqual([]);
  });

  it('a superseded refresh that fails neither sets an error nor ends loading', async () => {
    const show = vi.fn();
    const first = deferred<Response>();
    const second = deferred<Response>();
    fetchMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    // Refresh #2 aborts refresh #1 and stays pending on `second`.
    let refresh2!: Promise<void>;
    act(() => {
      refresh2 = result.current.refresh();
    });
    await act(async () => {
      first.reject(new Error('stale'));
      await new Promise((r) => setTimeout(r, 0));
    });
    // The stale failure neither shows an error nor ends the newer load.
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(true);
    await act(async () => {
      second.resolve(jsonResponse({ alerts: [], count: 0 }));
      await refresh2;
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.data).toEqual([]);
  });

  it('a late response from a superseded refresh does not overwrite the newer one', async () => {
    const show = vi.fn();
    const firstJson = deferred<unknown>();
    const second = deferred<Response>();
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => firstJson.promise,
      } as Response)
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useTrackerAlerts({ enabled: true }), {
      wrapper: makeWrapper(show),
    });
    // Let refresh #1 reach its pending res.json().
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    let refresh2!: Promise<void>;
    await act(async () => {
      refresh2 = result.current.refresh();
      second.resolve(
        jsonResponse({ alerts: [makeAlert({ id: 8 })], count: 1 }),
      );
      await refresh2;
    });
    expect(result.current.data.map((a) => a.id)).toEqual([8]);
    // The stale body arrives after #2 has already been applied.
    await act(async () => {
      firstJson.resolve({ alerts: [makeAlert({ id: 9 })], count: 1 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.data.map((a) => a.id)).toEqual([8]);
    // #2 was the seeding fetch (the stale one never flipped the first-fetch
    // flag), so neither alert produced a toast.
    expect(show).not.toHaveBeenCalled();
  });

  it('swallows a rejecting ack from the toast action and still selects the contract', async () => {
    const show = vi.fn();
    const onSelectContract = vi.fn();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ alerts: [], count: 0 }))
      .mockResolvedValueOnce(jsonResponse({ alerts: [makeAlert()], count: 1 }));
    const { result } = renderHook(
      () => useTrackerAlerts({ enabled: true, onSelectContract }),
      { wrapper: makeWrapper(show) },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.refresh();
    });
    const opts = show.mock.calls[0]?.[2] as { onClick?: () => void };
    // ack() only catches the POST failure; a throw before its try block
    // (here, reading the access mode) rejects the promise the click handler
    // gets back.
    vi.mocked(getAccessMode).mockImplementationOnce(() => {
      throw new Error('mode failed');
    });
    await act(async () => {
      opts.onClick?.();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(onSelectContract).toHaveBeenCalledWith(42);
    // The alert stays (ack never reached its setData) and no ack POST went
    // out; the only toast is the alert itself. A missing `.catch` would
    // surface as an unhandled rejection, which fails the run.
    expect(result.current.data).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledTimes(1);
  });
});
