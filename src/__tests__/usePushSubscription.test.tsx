// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

// The hook reports every failure through captureUnlessAuth; mocking it lets
// the catch paths assert what was captured instead of reaching Sentry.
vi.mock('../lib/sentry-helpers', () => ({
  captureUnlessAuth: vi.fn(),
}));

import { captureUnlessAuth } from '../lib/sentry-helpers';
import { usePushSubscription } from '../hooks/usePushSubscription';

// ── Helpers ────────────────────────────────────────────────────

const SUB_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc';
const SUB_KEYS = { p256dh: 'p256-key', auth: 'auth-key' };
const PUSH_TAG = { tags: { context: 'push_subscription' } };

interface SubscriptionJson {
  endpoint?: string;
  keys?: { p256dh: string; auth: string };
}

interface MockSubscription {
  endpoint: string;
  unsubscribe: ReturnType<typeof vi.fn>;
  toJSON: () => SubscriptionJson;
}

function makeSubscription(
  endpoint = SUB_ENDPOINT,
  json: SubscriptionJson = { endpoint, keys: SUB_KEYS },
): MockSubscription {
  return {
    endpoint,
    // PushSubscription.unsubscribe() resolves to a boolean: true when the
    // browser dropped the subscription.
    unsubscribe: vi.fn().mockResolvedValue(true),
    toJSON: () => json,
  };
}

/** Make Notification.requestPermission resolve to `p`; returns the mock. */
function stubRequestPermission(
  p: NotificationPermission,
): ReturnType<typeof vi.fn> {
  const requestPermission = vi.fn().mockResolvedValue(p);
  (
    Notification as unknown as { requestPermission: typeof requestPermission }
  ).requestPermission = requestPermission;
  return requestPermission;
}

/** The last Error handed to captureUnlessAuth, with its options. */
function lastCapture(): {
  error: Error & { status?: number };
  options: unknown;
} {
  const call = vi.mocked(captureUnlessAuth).mock.calls.at(-1);
  if (!call) throw new Error('captureUnlessAuth was not called');
  return { error: call[0] as Error & { status?: number }, options: call[1] };
}

function mockServiceWorker(opts: {
  existing?: MockSubscription | null;
  subscribeResult?: MockSubscription;
}) {
  const getSubscription = vi.fn().mockResolvedValue(opts.existing ?? null);
  const subscribe = vi
    .fn()
    .mockResolvedValue(opts.subscribeResult ?? makeSubscription());
  Object.defineProperty(globalThis.navigator, 'serviceWorker', {
    configurable: true,
    value: {
      ready: Promise.resolve({
        pushManager: { getSubscription, subscribe },
      }),
    },
  });
  return { getSubscription, subscribe };
}

function setNotificationPermission(p: NotificationPermission): void {
  const requestPermission = vi.fn().mockResolvedValue(p);
  Object.defineProperty(globalThis, 'Notification', {
    configurable: true,
    value: Object.assign(
      function Notification() {
        /* stub */
      },
      { permission: p, requestPermission },
    ),
  });
}

function mockPushManager(): void {
  // Mark PushManager as present on globalThis so hasPushSupport returns true.
  Object.defineProperty(globalThis, 'PushManager', {
    configurable: true,
    value: function PushManager() {
      /* stub */
    },
  });
}

function mockFetch(ok = true): ReturnType<typeof vi.fn> {
  const fetch = vi.fn().mockResolvedValue({
    ok,
    status: ok ? 200 : 500,
    json: vi.fn().mockResolvedValue({}),
  });
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

beforeEach(() => {
  vi.mocked(captureUnlessAuth).mockClear();
  import.meta.env.VITE_VAPID_PUBLIC_KEY = 'BJsxxx-test-vapid-pubkey-base64';
  setNotificationPermission('default');
  mockPushManager();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (import.meta.env as Record<string, unknown>).VITE_VAPID_PUBLIC_KEY;
});

describe('usePushSubscription mount check', () => {
  it('reports subscribed=false when no existing subscription', async () => {
    mockServiceWorker({ existing: null });
    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(false);
    });
  });

  it('reports subscribed=true when an existing subscription is found', async () => {
    mockServiceWorker({ existing: makeSubscription() });
    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(true);
    });
  });

  it('falls back to subscribed=false when serviceWorker is unsupported', async () => {
    // Remove the navigator.serviceWorker shim entirely.
    Object.defineProperty(globalThis.navigator, 'serviceWorker', {
      configurable: true,
      value: undefined,
    });
    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(false);
    });
  });

  it('settles on subscribed=false, with no error, when the service worker never becomes ready', async () => {
    // Created immediately before renderHook so the effect attaches its
    // handlers in the same tick and no unhandled rejection fires.
    Object.defineProperty(globalThis.navigator, 'serviceWorker', {
      configurable: true,
      value: { ready: Promise.reject(new Error('sw failed')) },
    });
    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(false);
    });
    expect(result.current.error).toBeNull();
  });

  it('settles on subscribed=false, with no error, when getSubscription() rejects', async () => {
    const { getSubscription } = mockServiceWorker({ existing: null });
    getSubscription.mockRejectedValue(new Error('push manager failed'));
    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(false);
    });
    expect(getSubscription).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });
});

describe('subscribe()', () => {
  it('runs grant + register + POST when permission granted', async () => {
    const newSub = makeSubscription();
    const { subscribe } = mockServiceWorker({
      existing: null,
      subscribeResult: newSub,
    });
    setNotificationPermission('default');
    const requestPermission = vi
      .fn()
      .mockResolvedValue('granted' as NotificationPermission);
    (
      Notification as unknown as { requestPermission: typeof requestPermission }
    ).requestPermission = requestPermission;
    const fetch = mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).not.toBeNull();
    });

    await act(async () => {
      await result.current.subscribe();
    });

    expect(requestPermission).toHaveBeenCalled();
    expect(subscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        userVisibleOnly: true,
        // Decoded VAPID key arrives as the underlying ArrayBuffer per
        // the BufferSource cast in usePushSubscription — see the
        // PushManager TS lib typing.
        applicationServerKey: expect.any(ArrayBuffer),
      }),
    );
    expect(fetch).toHaveBeenCalledWith(
      '/api/push/subscribe',
      expect.objectContaining({
        method: 'POST',
      }),
    );
    expect(result.current.subscribed).toBe(true);
  });

  it('sets error when permission is denied', async () => {
    mockServiceWorker({ existing: null });
    const requestPermission = vi
      .fn()
      .mockResolvedValue('denied' as NotificationPermission);
    (
      Notification as unknown as { requestPermission: typeof requestPermission }
    ).requestPermission = requestPermission;
    mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).not.toBeNull();
    });

    await act(async () => {
      await result.current.subscribe();
    });

    expect(result.current.error).toContain('denied');
    expect(result.current.subscribed).toBe(false);
  });

  it('is a silent no-op when VITE_VAPID_PUBLIC_KEY is empty', async () => {
    import.meta.env.VITE_VAPID_PUBLIC_KEY = '';
    mockServiceWorker({ existing: null });
    const fetch = mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).not.toBeNull();
    });

    await act(async () => {
      await result.current.subscribe();
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();
  });

  it('reuses an existing subscription without calling pushManager.subscribe()', async () => {
    const existing = makeSubscription();
    const { subscribe } = mockServiceWorker({ existing });
    const requestPermission = vi
      .fn()
      .mockResolvedValue('granted' as NotificationPermission);
    (
      Notification as unknown as { requestPermission: typeof requestPermission }
    ).requestPermission = requestPermission;
    mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(true);
    });

    await act(async () => {
      await result.current.subscribe();
    });

    expect(subscribe).not.toHaveBeenCalled(); // existing reused
    expect(result.current.subscribed).toBe(true);
  });

  it('reports server rejection as an error', async () => {
    mockServiceWorker({ existing: null });
    const requestPermission = vi
      .fn()
      .mockResolvedValue('granted' as NotificationPermission);
    (
      Notification as unknown as { requestPermission: typeof requestPermission }
    ).requestPermission = requestPermission;
    mockFetch(false); // server returns 500

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).not.toBeNull();
    });

    await act(async () => {
      await result.current.subscribe();
    });

    expect(result.current.error).toContain('500');
  });

  it('captures the server rejection with its status', async () => {
    mockServiceWorker({ existing: null });
    stubRequestPermission('granted');
    mockFetch(false); // server returns 500

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).not.toBeNull();
    });

    await act(async () => {
      await result.current.subscribe();
    });

    expect(result.current.error).toBe('Server rejected subscription: 500');
    expect(result.current.subscribed).toBe(false);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    const { error, options } = lastCapture();
    expect(error.message).toBe('Server rejected subscription: 500');
    expect(error.status).toBe(500);
    expect(options).toEqual(PUSH_TAG);
  });

  it.each([
    ['endpoint', { keys: SUB_KEYS }],
    ['keys', { endpoint: SUB_ENDPOINT }],
  ] satisfies [string, SubscriptionJson][])(
    'reports a browser subscription missing its %s, without calling the server',
    async (_missing, json) => {
      mockServiceWorker({
        existing: null,
        subscribeResult: makeSubscription(SUB_ENDPOINT, json),
      });
      stubRequestPermission('granted');
      const fetch = mockFetch(true);

      const { result } = renderHook(() => usePushSubscription());
      await waitFor(() => {
        expect(result.current.subscribed).toBe(false);
      });

      await act(async () => {
        await result.current.subscribe();
      });

      expect(result.current.error).toBe(
        'Browser returned subscription without endpoint/keys',
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(result.current.subscribed).toBe(false);
      expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
      const { error, options } = lastCapture();
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(
        'Browser returned subscription without endpoint/keys',
      );
      expect(options).toEqual(PUSH_TAG);
    },
  );

  it('reports an error without prompting when the browser lacks Web Push', async () => {
    const requestPermission = stubRequestPermission('granted');
    const fetch = mockFetch(true);
    Object.defineProperty(globalThis.navigator, 'serviceWorker', {
      configurable: true,
      value: undefined,
    });

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(false);
    });

    await act(async () => {
      await result.current.subscribe();
    });

    expect(result.current.error).toBe('Web Push not supported in this browser');
    expect(requestPermission).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.subscribed).toBe(false);
  });

  it('reports a thrown non-Error value by its string form', async () => {
    const { subscribe: pushSubscribe } = mockServiceWorker({ existing: null });
    pushSubscribe.mockRejectedValue('quota exceeded');
    stubRequestPermission('granted');
    const fetch = mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(false);
    });

    await act(async () => {
      await result.current.subscribe();
    });

    expect(result.current.error).toBe('quota exceeded');
    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.subscribed).toBe(false);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledWith('quota exceeded', PUSH_TAG);
  });
});

describe('unsubscribe()', () => {
  it('calls browser.unsubscribe() and POSTs to server', async () => {
    const existing = makeSubscription();
    mockServiceWorker({ existing });
    const fetch = mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(true);
    });

    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(existing.unsubscribe).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      '/api/push/unsubscribe',
      expect.objectContaining({
        method: 'POST',
      }),
    );
    expect(result.current.subscribed).toBe(false);
  });

  it('no-ops when no subscription exists', async () => {
    mockServiceWorker({ existing: null });
    const fetch = mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(false);
    });

    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.subscribed).toBe(false);
  });

  it('marks the hook unsubscribed once the browser let go, even when the server POST fails (B1)', async () => {
    const existing = makeSubscription();
    mockServiceWorker({ existing });
    const fetch = mockFetch(false); // server returns 500

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(true);
    });

    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/push/unsubscribe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: SUB_ENDPOINT }),
    });
    // The browser holds no subscription any more, so the hook must not
    // keep offering "unsubscribe"; the server error still surfaces.
    expect(result.current.subscribed).toBe(false);
    expect(result.current.error).toBe('Server rejected unsubscribe: 500');
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    const { error, options } = lastCapture();
    expect(error.message).toBe('Server rejected unsubscribe: 500');
    expect(error.status).toBe(500);
    expect(options).toEqual(PUSH_TAG);
  });

  it('drops subscribed as soon as the browser unsubscribes, before the server answers (B1)', async () => {
    const existing = makeSubscription();
    mockServiceWorker({ existing });
    // The Promise executor runs synchronously, so answerServer is assigned
    // before the first use.
    let answerServer!: (res: unknown) => void;
    const serverAnswer = new Promise((resolve) => {
      answerServer = resolve;
    });
    const fetch = vi.fn().mockReturnValue(serverAnswer);
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(true);
    });

    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.unsubscribe();
    });
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    // The POST is still in flight and the hook already reports false.
    expect(result.current.subscribed).toBe(false);
    expect(result.current.error).toBeNull();

    await act(async () => {
      answerServer({ ok: true, status: 200 });
      await pending;
    });
    expect(result.current.subscribed).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('keeps subscribed=true, skips the server and shows an error when the browser reports it did not unsubscribe (B1-B)', async () => {
    const existing = makeSubscription();
    existing.unsubscribe.mockResolvedValue(false);
    mockServiceWorker({ existing });
    const fetch = mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(true);
    });

    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.subscribed).toBe(true);
    expect(result.current.error).toBe(
      'Browser could not remove the push subscription',
    );
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    const { error, options } = lastCapture();
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      'Browser could not remove the push subscription',
    );
    expect(options).toEqual(PUSH_TAG);
  });

  it('flips to subscribed=false without calling anything when Web Push is unsupported', async () => {
    const existing = makeSubscription();
    mockServiceWorker({ existing });
    const fetch = mockFetch(true);

    const { result } = renderHook(() => usePushSubscription());
    await waitFor(() => {
      expect(result.current.subscribed).toBe(true);
    });

    // Support disappears after mount (e.g. the worker was unregistered).
    Object.defineProperty(globalThis.navigator, 'serviceWorker', {
      configurable: true,
      value: undefined,
    });
    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(result.current.subscribed).toBe(false);
    expect(result.current.error).toBeNull();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['an Error', new Error('boom'), 'boom'],
    ['a non-Error value', 'denied', 'denied'],
  ])(
    'surfaces %s thrown by the browser unsubscribe and leaves subscribed=true',
    async (_kind, thrown, message) => {
      const existing = makeSubscription();
      existing.unsubscribe.mockRejectedValue(thrown);
      mockServiceWorker({ existing });
      const fetch = mockFetch(true);

      const { result } = renderHook(() => usePushSubscription());
      await waitFor(() => {
        expect(result.current.subscribed).toBe(true);
      });

      await act(async () => {
        await result.current.unsubscribe();
      });

      expect(result.current.error).toBe(message);
      expect(result.current.subscribed).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
      expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
      expect(captureUnlessAuth).toHaveBeenCalledWith(thrown, PUSH_TAG);
    },
  );
});
