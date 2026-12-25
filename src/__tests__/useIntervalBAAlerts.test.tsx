// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

// ── Mocks ─────────────────────────────────────────────────────
vi.mock('../utils/auth', () => ({
  getAccessMode: vi.fn(() => 'owner' as const),
}));

vi.mock('../utils/anomaly-sound', () => ({
  playSweepAlarm: vi.fn(),
}));

const { toastShow } = vi.hoisted(() => ({ toastShow: vi.fn() }));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ show: toastShow }),
}));

// Shorten the poll interval to 30 ms so waitFor() catches the second
// fetch in <100 ms instead of waiting the production 10 s. Fake timers
// don't play well with @testing-library/waitFor (it polls via
// setTimeout internally, which freezes under vi.useFakeTimers).
vi.mock('../constants', async () => {
  const actual =
    await vi.importActual<typeof import('../constants')>('../constants');
  return {
    ...actual,
    POLL_INTERVALS: { ...actual.POLL_INTERVALS, ALERTS: 30 },
  };
});

import {
  useIntervalBAAlerts,
  formatIntervalBATitle,
  formatIntervalBANotificationTitle,
  formatIntervalBABody,
  __resetChimesForTests,
  type IntervalBAAlert,
} from '../hooks/useIntervalBAAlerts';
import { getAccessMode } from '../utils/auth';
import { playSweepAlarm } from '../utils/anomaly-sound';

const baseAlert: IntervalBAAlert = {
  id: 1,
  option_chain: 'SPXW260512C07360000',
  ticker: 'SPXW',
  option_type: 'C',
  strike: 7360,
  expiry: '2026-05-12',
  bucket_start: '2026-05-12T17:05:00.000Z',
  bucket_end: '2026-05-12T17:10:00.000Z',
  fired_at: '2026-05-12T17:08:42.000Z',
  ratio_pct: 79.03,
  ask_premium: 1225000,
  total_premium: 1550000,
  trade_count: 5,
  top_trade_premium: 560040,
  top_trade_size: 780,
  top_trade_executed_at: '2026-05-12T17:08:41.000Z',
  top_trade_is_sweep: true,
  top_trade_is_floor: false,
  underlying_price: 7355,
  confluence_tickers: [],
  acknowledged: false,
  severity: 'extreme',
};

function mockFetchJson(payload: unknown, ok = true): void {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok,
    status: ok ? 200 : 500,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as typeof fetch;
}

describe('formatIntervalBATitle', () => {
  it('formats ticker + strike + type + ratio rounded to int', () => {
    expect(formatIntervalBATitle(baseAlert)).toBe('SPXW 7360C 79% ASK');
  });

  it('renders put option_type', () => {
    expect(
      formatIntervalBATitle({ ...baseAlert, option_type: 'P', strike: 7350 }),
    ).toBe('SPXW 7350P 79% ASK');
  });

  it('rounds non-integer strike', () => {
    expect(formatIntervalBATitle({ ...baseAlert, strike: 7355.5 })).toBe(
      'SPXW 7356C 79% ASK',
    );
  });

  it('does NOT decorate with confluence partners (banner pill carries it)', () => {
    // formatIntervalBATitle stays pure — the in-banner display adds a
    // separate +PARTNER pill so we don't duplicate. The OS-notification
    // formatter below is the one that suffixes.
    expect(
      formatIntervalBATitle({
        ...baseAlert,
        confluence_tickers: ['SPY', 'QQQ'],
      }),
    ).toBe('SPXW 7360C 79% ASK');
  });
});

describe('formatIntervalBANotificationTitle', () => {
  it('returns the bare title when no confluence partners', () => {
    expect(formatIntervalBANotificationTitle(baseAlert)).toBe(
      'SPXW 7360C 79% ASK',
    );
  });

  it('appends single +TICKER suffix', () => {
    expect(
      formatIntervalBANotificationTitle({
        ...baseAlert,
        confluence_tickers: ['SPY'],
      }),
    ).toBe('SPXW 7360C 79% ASK +SPY');
  });

  it('sorts and appends multiple +TICKER suffixes alphabetically', () => {
    // Insert reverse-sorted to confirm the formatter re-sorts.
    expect(
      formatIntervalBANotificationTitle({
        ...baseAlert,
        confluence_tickers: ['SPY', 'QQQ'],
      }),
    ).toBe('SPXW 7360C 79% ASK +QQQ +SPY');
  });
});

describe('formatIntervalBABody', () => {
  it('renders sub-million premium in $K', () => {
    expect(
      formatIntervalBABody({
        ...baseAlert,
        total_premium: 560040,
        trade_count: 1,
        top_trade_premium: 560040,
        top_trade_size: 780,
        top_trade_is_sweep: true,
        top_trade_is_floor: false,
      }),
    ).toBe('$560K premium / 1 trade — top: $560K sweep');
  });

  it('renders >= $1M premium in $X.XXM form', () => {
    expect(
      formatIntervalBABody({
        ...baseAlert,
        total_premium: 1_550_000,
        trade_count: 5,
        top_trade_premium: 560_040,
        top_trade_is_sweep: true,
      }),
    ).toBe('$1.55M premium / 5 trades — top: $560K sweep');
  });

  it('omits top-trade clause when fields are null', () => {
    expect(
      formatIntervalBABody({
        ...baseAlert,
        total_premium: 300_000,
        trade_count: 2,
        top_trade_premium: null,
        top_trade_size: null,
        top_trade_is_sweep: null,
        top_trade_is_floor: null,
      }),
    ).toBe('$300K premium / 2 trades');
  });

  it('includes floor flag when set', () => {
    expect(
      formatIntervalBABody({
        ...baseAlert,
        total_premium: 500_000,
        trade_count: 1,
        top_trade_premium: 500_000,
        top_trade_size: 100,
        top_trade_is_sweep: false,
        top_trade_is_floor: true,
      }),
    ).toBe('$500K premium / 1 trade — top: $500K floor');
  });

  it('joins sweep + floor when both set', () => {
    expect(
      formatIntervalBABody({
        ...baseAlert,
        top_trade_is_sweep: true,
        top_trade_is_floor: true,
        top_trade_premium: 200_000,
      }),
    ).toContain('sweep floor');
  });

  it('renders a top trade of $1M or more in $X.XXM form', () => {
    expect(
      formatIntervalBABody({
        ...baseAlert,
        total_premium: 2_000_000,
        trade_count: 3,
        top_trade_premium: 1_500_000,
        top_trade_size: 10,
        top_trade_is_sweep: true,
        top_trade_is_floor: false,
      }),
    ).toBe('$2.00M premium / 3 trades — top: $1.50M sweep');
  });

  it('ends at the top trade amount when it is neither a sweep nor a floor print', () => {
    expect(
      formatIntervalBABody({
        ...baseAlert,
        total_premium: 560_040,
        trade_count: 1,
        top_trade_premium: 560_040,
        top_trade_size: 780,
        top_trade_is_sweep: false,
        top_trade_is_floor: false,
      }),
    ).toBe('$560K premium / 1 trade — top: $560K');
  });
});

describe('useIntervalBAAlerts', () => {
  beforeEach(() => {
    vi.mocked(getAccessMode).mockReturnValue('owner');
    vi.mocked(playSweepAlarm).mockClear();
    toastShow.mockClear();
    sessionStorage.clear();
    // Clear the module-level chime dedupe map so alert id=1 in test A
    // doesn't suppress alert id=1 in test B.
    __resetChimesForTests();
  });

  afterEach(() => {
    __resetChimesForTests();
    vi.restoreAllMocks();
  });

  it('does not poll for public (signed-out) visitors', () => {
    vi.mocked(getAccessMode).mockReturnValue('public');
    globalThis.fetch = vi.fn() as unknown as typeof fetch;

    renderHook(() => useIntervalBAAlerts(true));
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('polls for guests with a valid guest-key session', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    mockFetchJson({ alerts: [baseAlert] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });
    expect(globalThis.fetch).toHaveBeenCalled();
    unmount();
  });

  it('does not poll when market closed', () => {
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
    renderHook(() => useIntervalBAAlerts(false));
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('fetches on mount when owner + marketOpen, surfaces new alerts', async () => {
    mockFetchJson({ alerts: [baseAlert] });

    const { result } = renderHook(() => useIntervalBAAlerts(true));

    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });
    expect(result.current.alerts[0]?.id).toBe(1);
    expect(result.current.unacknowledgedCount).toBe(1);
    expect(vi.mocked(playSweepAlarm)).toHaveBeenCalledWith('extreme');
  });

  it('deduplicates alerts across polls (does not re-fire chime)', async () => {
    mockFetchJson({ alerts: [baseAlert] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));

    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });
    expect(vi.mocked(playSweepAlarm)).toHaveBeenCalledTimes(1);

    // Wait through several poll cycles (30 ms × 3 = 90 ms). The same
    // alert id arrives each time but must not re-fire the chime.
    await new Promise((r) => setTimeout(r, 100));
    expect(vi.mocked(playSweepAlarm)).toHaveBeenCalledTimes(1);

    unmount(); // Stop the polling interval cleanly.
  });

  it('appends ?since= on subsequent polls', async () => {
    mockFetchJson({ alerts: [baseAlert] });

    const { unmount } = renderHook(() => useIntervalBAAlerts(true));

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalled();
    });
    const firstCallUrl = (globalThis.fetch as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as string;
    expect(firstCallUrl).toBe('/api/interval-ba-alerts');

    await waitFor(
      () => {
        expect(
          (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length,
        ).toBeGreaterThanOrEqual(2);
      },
      { timeout: 1_000 },
    );
    const secondCallUrl = (globalThis.fetch as ReturnType<typeof vi.fn>).mock
      .calls[1]?.[0] as string;
    expect(secondCallUrl).toContain('?since=');
    expect(secondCallUrl).toContain('2026-05-12T17%3A08%3A42.000Z');

    unmount();
  });

  it('ignores acknowledged alerts in the response', async () => {
    mockFetchJson({ alerts: [{ ...baseAlert, acknowledged: true }] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalled();
    });
    // Tick the microtask queue so the post-fetch state settle resolves
    // even though no alerts are pushed (the hook short-circuits).
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current.alerts).toHaveLength(0);
    expect(vi.mocked(playSweepAlarm)).not.toHaveBeenCalled();

    unmount();
  });

  it('acknowledge() POSTs and marks the alert acknowledged', async () => {
    mockFetchJson({ alerts: [baseAlert] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    // Swap fetch mock so the ack call returns a fresh fixture.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ acknowledged: 1 }),
    }) as unknown as typeof fetch;

    await act(async () => {
      await result.current.acknowledge(1);
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/interval-ba-alerts-ack',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ id: 1 }),
      }),
    );
    expect(result.current.alerts[0]?.acknowledged).toBe(true);
    expect(result.current.unacknowledgedCount).toBe(0);

    unmount();
  });

  it('does NOT mark alert acknowledged when ack POST returns non-ok', async () => {
    // Reproduces the bug where dismissed alerts reappeared on refresh:
    // a 401/403/500 on POST /api/interval-ba-alerts-ack resolved
    // silently and the local state lied that the dismiss succeeded.
    // Now the alert must stay visible so the user notices + retries.
    mockFetchJson({ alerts: [baseAlert] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: vi.fn().mockResolvedValue({ error: 'unauthorized' }),
    }) as unknown as typeof fetch;

    await act(async () => {
      await result.current.acknowledge(1);
    });

    expect(result.current.alerts[0]?.acknowledged).toBe(false);
    expect(result.current.unacknowledgedCount).toBe(1);

    unmount();
  });

  it('does not crash when fetch returns malformed payload', async () => {
    mockFetchJson({ unexpected: 'shape' });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalled();
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current.alerts).toHaveLength(0);

    unmount();
  });

  it('silently handles fetch failure', async () => {
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(new Error('network down')) as unknown as typeof fetch;

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current.alerts).toHaveLength(0);

    unmount();
  });

  it('when muted, populates alerts but does NOT chime or notify', async () => {
    mockFetchJson({ alerts: [baseAlert] });

    const { result, unmount } = renderHook(() =>
      useIntervalBAAlerts(true, true),
    );

    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });
    // Alert IS in state so the count badge + restored stack reflect it.
    expect(result.current.unacknowledgedCount).toBe(1);
    // ...but the chime never fires.
    expect(vi.mocked(playSweepAlarm)).not.toHaveBeenCalled();

    unmount();
  });

  it('flipping muted=true mid-flight stops the repeating chime', async () => {
    // Without the [muted] effect that loops stopChime over seenIdsRef,
    // an extreme alert's 5s repeating chime would keep ringing for the
    // full interval after the user hit mute. Spy on clearInterval since
    // stopChime is module-private; it's the smoking gun for the stop.
    mockFetchJson({ alerts: [baseAlert] });
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');

    const { result, rerender, unmount } = renderHook(
      ({ muted }: { muted: boolean }) => useIntervalBAAlerts(true, muted),
      { initialProps: { muted: false } },
    );

    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });
    // Chime started. Now flip mute on.
    expect(vi.mocked(playSweepAlarm)).toHaveBeenCalled();
    const clearsBeforeMute = clearSpy.mock.calls.length;

    rerender({ muted: true });

    // The [muted] effect ran stopChime over the seen id; that calls
    // clearInterval on the active chime handle. At least one new
    // clearInterval call must appear vs. before the mute flip.
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearsBeforeMute);

    clearSpy.mockRestore();
    unmount();
  });

  it('un-muting after a muted fire does not retroactively chime past alerts', async () => {
    mockFetchJson({ alerts: [baseAlert] });

    const { result, rerender, unmount } = renderHook(
      ({ muted }: { muted: boolean }) => useIntervalBAAlerts(true, muted),
      { initialProps: { muted: true } },
    );

    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });
    expect(vi.mocked(playSweepAlarm)).not.toHaveBeenCalled();

    // Flip mute off — the past alert is already in the dedupe set so
    // the next poll should NOT re-emit a chime for it. Only NEW fires
    // would chime.
    rerender({ muted: false });
    await new Promise((r) => setTimeout(r, 100));
    expect(vi.mocked(playSweepAlarm)).not.toHaveBeenCalled();

    unmount();
  });
});

describe('useIntervalBAAlerts — dismiss access and failures', () => {
  beforeEach(() => {
    vi.mocked(getAccessMode).mockReturnValue('owner');
    toastShow.mockClear();
    sessionStorage.clear();
    __resetChimesForTests();
  });

  afterEach(() => {
    __resetChimesForTests();
    vi.restoreAllMocks();
  });

  it('a guest dismissal marks the alert acknowledged without calling the API', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    mockFetchJson({ alerts: [baseAlert] });
    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    await act(async () => {
      await result.current.acknowledge(1);
    });

    // The 30 ms test poll may still GET the feed; no call may hit the ack.
    expect(fetchSpy).not.toHaveBeenCalledWith(
      '/api/interval-ba-alerts-ack',
      expect.anything(),
    );
    expect(result.current.alerts[0]?.acknowledged).toBe(true);
    expect(result.current.unacknowledgedCount).toBe(0);
    expect(toastShow).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps a guest dismissal for the tab session (survives a remount)', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    mockFetchJson({ alerts: [baseAlert] });
    const first = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(first.result.current.alerts).toHaveLength(1);
    });
    await act(async () => {
      await first.result.current.acknowledge(1);
    });
    first.unmount();
    __resetChimesForTests();

    // A reload re-reads the same unacknowledged row from the server, next
    // to a newer alert (id 2) that the guest has not dismissed.
    const newer = { ...baseAlert, id: 2, fired_at: '2026-05-12T17:07:00.000Z' };
    mockFetchJson({ alerts: [newer, baseAlert] });
    const second = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(second.result.current.alerts).toHaveLength(1);
    });
    expect(second.result.current.alerts[0]?.id).toBe(2);
    expect(second.result.current.unacknowledgedCount).toBe(1);
    second.unmount();
  });

  it('shows a guest-dismissed alert again once the tab is in owner mode', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    mockFetchJson({ alerts: [baseAlert] });
    const asGuest = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(asGuest.result.current.alerts).toHaveLength(1);
    });
    await act(async () => {
      await asGuest.result.current.acknowledge(1);
    });
    asGuest.unmount();
    __resetChimesForTests();

    // The owner signs in (the OAuth redirect reloads the tab); the server
    // row is still unacknowledged, so the owner must see it.
    vi.mocked(getAccessMode).mockReturnValue('owner');
    mockFetchJson({ alerts: [baseAlert] });
    const asOwner = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(asOwner.result.current.alerts).toHaveLength(1);
    });
    expect(asOwner.result.current.alerts[0]?.id).toBe(1);
    expect(asOwner.result.current.unacknowledgedCount).toBe(1);
    asOwner.unmount();
  });

  it('a guest dismissal still holds in memory when sessionStorage throws', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    mockFetchJson({ alerts: [baseAlert] });
    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    await act(async () => {
      await result.current.acknowledge(1);
    });

    // The 30 ms test poll may still GET the feed; no call may hit the ack.
    expect(fetchSpy).not.toHaveBeenCalledWith(
      '/api/interval-ba-alerts-ack',
      expect.anything(),
    );
    expect(result.current.alerts[0]?.acknowledged).toBe(true);
    unmount();
  });

  it('shows an error toast and keeps the alert when the owner ack returns 401', async () => {
    mockFetchJson({ alerts: [baseAlert] });
    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: vi.fn().mockResolvedValue({ error: 'Not authenticated' }),
    }) as unknown as typeof fetch;

    await act(async () => {
      await result.current.acknowledge(1);
    });

    expect(toastShow).toHaveBeenCalledWith(
      'Could not dismiss the alert: HTTP 401',
      'error',
    );
    expect(result.current.alerts[0]?.acknowledged).toBe(false);
    unmount();
  });

  it('shows an error toast when the owner ack request throws', async () => {
    mockFetchJson({ alerts: [baseAlert] });
    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(
        new TypeError('Failed to fetch'),
      ) as unknown as typeof fetch;

    await act(async () => {
      await result.current.acknowledge(1);
    });

    expect(toastShow).toHaveBeenCalledWith(
      'Could not dismiss the alert: Failed to fetch',
      'error',
    );
    expect(result.current.alerts[0]?.acknowledged).toBe(false);
    unmount();
  });
});

describe('useIntervalBAAlerts — feed edges, notifications and guest dismissals', () => {
  beforeEach(() => {
    vi.mocked(getAccessMode).mockReturnValue('owner');
    vi.mocked(playSweepAlarm).mockClear();
    sessionStorage.clear();
    __resetChimesForTests();
  });

  afterEach(() => {
    __resetChimesForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // The browser Notification API, as a class the hook can construct. jsdom
  // has none, so each test installs the stand-in it needs.
  function stubNotification(
    permission: NotificationPermission,
    onConstruct?: () => void,
  ) {
    const constructed: Array<{
      title: string;
      options: NotificationOptions | undefined;
    }> = [];
    class FakeNotification {
      static readonly permission = permission;
      constructor(title: string, options?: NotificationOptions) {
        onConstruct?.();
        constructed.push({ title, options });
      }
    }
    vi.stubGlobal('Notification', FakeNotification);
    return constructed;
  }

  it('shows a browser notification for a new extreme alert, with its title, body and tag', async () => {
    const constructed = stubNotification('granted');
    mockFetchJson({
      alerts: [{ ...baseAlert, confluence_tickers: ['SPY'] }],
    });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    expect(constructed).toHaveLength(1);
    expect(constructed[0]).toEqual({
      title: 'SPXW 7360C 79% ASK +SPY',
      options: {
        body: '$1.55M premium / 5 trades — top: $560K sweep',
        icon: '/icon-192.png',
        tag: 'interval-ba-1',
        requireInteraction: true,
      },
    });
    unmount();
  });

  it('does not require interaction on a warning-severity notification', async () => {
    const constructed = stubNotification('granted');
    mockFetchJson({ alerts: [{ ...baseAlert, severity: 'warning' }] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    expect(constructed).toHaveLength(1);
    expect(constructed[0]?.options?.requireInteraction).toBe(false);
    unmount();
  });

  it('shows no browser notification when permission is not granted', async () => {
    const constructed = stubNotification('denied');
    mockFetchJson({ alerts: [baseAlert] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    expect(constructed).toEqual([]);
    // The chime is independent of the notification permission.
    expect(vi.mocked(playSweepAlarm)).toHaveBeenCalledWith('extreme');
    unmount();
  });

  it('still lists the alert and chimes when the Notification constructor throws', async () => {
    stubNotification('granted', () => {
      throw new Error('Illegal constructor');
    });
    mockFetchJson({ alerts: [baseAlert] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    expect(vi.mocked(playSweepAlarm)).toHaveBeenCalledWith('extreme');
    unmount();
  });

  it('shows nothing from a non-ok poll, even when its body carries alerts', async () => {
    mockFetchJson({ alerts: [baseAlert] }, false);

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalled();
    });
    await new Promise((r) => setTimeout(r, 50));

    expect(result.current.alerts).toEqual([]);
    expect(vi.mocked(playSweepAlarm)).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps polling from the start when the feed answers with no alerts', async () => {
    mockFetchJson({ alerts: [] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(vi.mocked(globalThis.fetch).mock.calls.length).toBeGreaterThan(1);
    });

    expect(result.current.alerts).toEqual([]);
    expect(vi.mocked(playSweepAlarm)).not.toHaveBeenCalled();
    // No alert ever set the `since` cursor, so every poll asks from the start.
    for (const call of vi.mocked(globalThis.fetch).mock.calls) {
      expect(call[0]).toBe('/api/interval-ba-alerts');
    }
    unmount();
  });

  it('shows the alerts when the stored guest dismissals are not an array', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    sessionStorage.setItem('intervalBA:guestDismissed', '{"a":1}');
    mockFetchJson({ alerts: [baseAlert] });

    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(1);
    });

    expect(result.current.alerts[0]?.id).toBe(1);
    expect(result.current.unacknowledgedCount).toBe(1);
    unmount();
  });

  it('a guest dismissal leaves the other alerts alone and stores only its own id', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    const newer = { ...baseAlert, id: 2, fired_at: '2026-05-12T17:07:00.000Z' };
    mockFetchJson({ alerts: [newer, baseAlert] });
    const { result, unmount } = renderHook(() => useIntervalBAAlerts(true));
    await waitFor(() => {
      expect(result.current.alerts).toHaveLength(2);
    });

    await act(async () => {
      await result.current.acknowledge(1);
    });

    const byId = new Map(result.current.alerts.map((a) => [a.id, a]));
    expect(byId.get(1)?.acknowledged).toBe(true);
    expect(byId.get(2)?.acknowledged).toBe(false);
    expect(result.current.unacknowledgedCount).toBe(1);
    expect(sessionStorage.getItem('intervalBA:guestDismissed')).toBe('[1]');
    unmount();
  });
});
