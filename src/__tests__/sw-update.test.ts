import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  applyUpdate,
  getNeedsRefresh,
  holdAutoUpdate,
  markNeedsRefresh,
  resetUpdateState,
  setUpdateFn,
  startUpdateChecks,
} from '../lib/sw-update';
import { captureUnlessAuth } from '../lib/sentry-helpers';

vi.mock('../lib/sentry-helpers', () => ({ captureUnlessAuth: vi.fn() }));

// The spec'd values, written out so a changed constant fails a test.
const INTERVAL_MS = 15 * 60 * 1000;
const VISIBLE_THROTTLE_MS = 60 * 1000;
const SAFE_MOMENT_INTERVAL_MS = 60 * 1000;
const SW_URL = '/sw.js';

type UpdateSWFn = (reloadPage?: boolean) => Promise<void>;
type UpdateSWMock = Mock<UpdateSWFn>;

type FakeRegistration = {
  installing: object | null;
  waiting: object | null;
  update: ReturnType<typeof vi.fn>;
};

function makeRegistration(): FakeRegistration {
  return {
    installing: null,
    waiting: null,
    update: vi.fn().mockResolvedValue(undefined),
  };
}

function start(registration: FakeRegistration): () => void {
  return startUpdateChecks(
    registration as unknown as ServiceWorkerRegistration,
    SW_URL,
  );
}

const fetchMock = vi.fn();
let visibility: 'visible' | 'hidden';
let onLine: ReturnType<typeof vi.spyOn>;

function changeVisibility(next: 'visible' | 'hidden'): void {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(
    () => visibility,
  );
  onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  fetchMock.mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  resetUpdateState();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('startUpdateChecks scheduling', () => {
  it('does nothing until it is started', async () => {
    await advance(2 * INTERVAL_MS);
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not check at start, then checks at 15 and 30 minutes', async () => {
    const registration = makeRegistration();
    start(registration);

    await advance(0);
    expect(fetchMock).not.toHaveBeenCalled();

    await advance(INTERVAL_MS - 1);
    expect(fetchMock).not.toHaveBeenCalled();

    await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(registration.update).toHaveBeenCalledTimes(1);

    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(registration.update).toHaveBeenCalledTimes(2);
  });

  it('fetches the worker script uncached before it calls update()', async () => {
    const registration = makeRegistration();
    start(registration);
    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledWith(
      SW_URL,
      expect.objectContaining({
        cache: 'no-store',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('gives the worker script fetch a 30 second timeout signal', async () => {
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
    start(makeRegistration());

    await advance(INTERVAL_MS);

    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(fetchMock).toHaveBeenCalledWith(SW_URL, {
      cache: 'no-store',
      signal,
    });
  });

  it.each([200, 503])(
    'cancels the unread body of a %i worker script response',
    async (status) => {
      const cancel = vi.fn().mockResolvedValue(undefined);
      fetchMock.mockResolvedValue({ status, body: { cancel } });
      start(makeRegistration());

      await advance(INTERVAL_MS);

      expect(cancel).toHaveBeenCalledTimes(1);
    },
  );

  it('carries on, with no unhandled rejection, when cancelling the body fails', async () => {
    // A plain function, not vi.fn(): the spy tracks the promise it returns,
    // which would count as handling it and hide an unhandled rejection.
    let cancelCalls = 0;
    const body = {
      cancel: () => {
        cancelCalls += 1;
        return Promise.reject(new TypeError('stream is locked'));
      },
    };
    fetchMock.mockResolvedValue({ status: 200, body });
    const registration = makeRegistration();
    start(registration);

    await advance(INTERVAL_MS);

    expect(cancelCalls).toBe(1);
    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it('skips update() when the worker script fetch is not a 200', async () => {
    fetchMock.mockResolvedValue({ status: 503 });
    const registration = makeRegistration();
    start(registration);
    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(registration.update).not.toHaveBeenCalled();
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it('skips a check while the registration is installing a worker', async () => {
    const registration = makeRegistration();
    registration.installing = {};
    start(registration);
    await advance(INTERVAL_MS);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(registration.update).not.toHaveBeenCalled();
  });

  it('skips a check while the previous one is still in flight', async () => {
    let finishFetch: () => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finishFetch = () => resolve({ status: 200 });
      }),
    );
    const registration = makeRegistration();
    start(registration);

    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    finishFetch();
    await advance(0);
    expect(registration.update).toHaveBeenCalledTimes(1);

    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does nothing and sets no timer when there is no registration', async () => {
    const addListener = vi.spyOn(document, 'addEventListener');
    const stop = startUpdateChecks(undefined, SW_URL);

    expect(addListener).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await advance(INTERVAL_MS);
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(() => stop()).not.toThrow();
  });
});

describe('startUpdateChecks and a worker that already waits', () => {
  it('marks a waiting worker whose update event was missed, at the next check', async () => {
    // workbox-window stops listening for updatefound after the first external
    // update, so a second deploy can leave a worker waiting with no event.
    const registration = makeRegistration();
    registration.waiting = {};
    start(registration);
    expect(getNeedsRefresh()).toBe(false);

    await advance(INTERVAL_MS);

    expect(getNeedsRefresh()).toBe(true);
  });

  it('marks it before the script fetch, so a failed fetch or a 503 cannot hide it', async () => {
    fetchMock.mockRejectedValue(new Error('unexpected'));
    const registration = makeRegistration();
    registration.waiting = {};
    start(registration);

    await advance(INTERVAL_MS);

    expect(getNeedsRefresh()).toBe(true);
  });

  it('marks it while the browser is offline too', async () => {
    onLine.mockReturnValue(false);
    const registration = makeRegistration();
    registration.waiting = {};
    start(registration);

    await advance(INTERVAL_MS);

    expect(getNeedsRefresh()).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('marks it on a tab-focus check as well', async () => {
    const registration = makeRegistration();
    registration.waiting = {};
    start(registration);

    changeVisibility('visible');
    await advance(0);

    expect(getNeedsRefresh()).toBe(true);
  });

  it('marks nothing when no worker waits', async () => {
    start(makeRegistration());

    await advance(2 * INTERVAL_MS);

    expect(getNeedsRefresh()).toBe(false);
  });

  it('keeps one waiting wait, however many checks find the worker', async () => {
    const registration = makeRegistration();
    registration.waiting = {};
    start(registration);

    await advance(3 * INTERVAL_MS);

    // The update-check timer plus the one safe-moment watch.
    expect(vi.getTimerCount()).toBe(2);
  });
});

describe('startUpdateChecks on visibilitychange', () => {
  it('checks when the tab becomes visible, then at most once a minute', async () => {
    const registration = makeRegistration();
    start(registration);

    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(registration.update).toHaveBeenCalledTimes(1);

    await advance(VISIBLE_THROTTLE_MS - 1);
    changeVisibility('hidden');
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await advance(1);
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not check when the tab becomes hidden', async () => {
    start(makeRegistration());
    changeVisibility('hidden');
    await advance(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('counts an interval check toward the one-minute throttle', async () => {
    start(makeRegistration());
    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await advance(VISIBLE_THROTTLE_MS - 1);
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still runs the interval check right after a visible check', async () => {
    start(makeRegistration());
    await advance(INTERVAL_MS - 1000);
    changeVisibility('visible');
    await advance(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('startUpdateChecks offline', () => {
  it('skips interval and visible checks while the browser is offline', async () => {
    onLine.mockReturnValue(false);
    const registration = makeRegistration();
    start(registration);

    await advance(INTERVAL_MS);
    changeVisibility('visible');
    await advance(0);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(registration.update).not.toHaveBeenCalled();
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it('does not start the throttle when a visible check was skipped offline', async () => {
    onLine.mockReturnValue(false);
    start(makeRegistration());
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).not.toHaveBeenCalled();

    onLine.mockReturnValue(true);
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('startUpdateChecks failures', () => {
  it('does not throw or report when the script fetch hits a network error', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const registration = makeRegistration();
    start(registration);

    await advance(INTERVAL_MS);

    expect(registration.update).not.toHaveBeenCalled();
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it('treats a timeout of the script fetch as routine and releases the guard', async () => {
    fetchMock
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockResolvedValue({ status: 200 });
    const registration = makeRegistration();
    start(registration);

    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(registration.update).not.toHaveBeenCalled();
    expect(captureUnlessAuth).not.toHaveBeenCalled();

    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(registration.update).toHaveBeenCalledTimes(1);
  });

  it('reports a TypeError from update() after a 200 as a warning', async () => {
    const failure = new TypeError('ServiceWorker script evaluation failed');
    const registration = makeRegistration();
    registration.update.mockRejectedValue(failure);
    start(registration);

    await advance(INTERVAL_MS);

    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledWith(failure, {
      level: 'warning',
      tags: { context: 'sw_update_check' },
    });
  });

  it('does not report the same update() failure again on the next tick', async () => {
    const registration = makeRegistration();
    registration.update.mockRejectedValue(new TypeError('evaluation failed'));
    start(registration);

    await advance(INTERVAL_MS);
    await advance(INTERVAL_MS);

    expect(registration.update).toHaveBeenCalledTimes(2);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
  });

  it('reports the same update() failure again after a successful check', async () => {
    const failure = new TypeError('evaluation failed');
    const registration = makeRegistration();
    registration.update
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(failure);
    start(registration);

    await advance(3 * INTERVAL_MS);

    expect(registration.update).toHaveBeenCalledTimes(3);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(2);
  });

  it('latches a failure that is not an object under its type, apart from an object whose name is not text', async () => {
    const odd = { name: 42 };
    const registration = makeRegistration();
    registration.update
      .mockRejectedValueOnce('script failed')
      .mockRejectedValueOnce('again')
      .mockRejectedValueOnce(odd)
      .mockRejectedValueOnce({});
    start(registration);
    const context = {
      level: 'warning',
      tags: { context: 'sw_update_check' },
    };

    // A rejected string has no `name`, so it is latched as 'string'.
    await advance(INTERVAL_MS);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenLastCalledWith(
      'script failed',
      context,
    );

    // Another string is the same failure and stays quiet.
    await advance(INTERVAL_MS);
    expect(registration.update).toHaveBeenCalledTimes(2);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);

    // An object whose `name` is not text falls back to its type, 'object': a
    // different key, so it reports.
    await advance(INTERVAL_MS);
    expect(registration.update).toHaveBeenCalledTimes(3);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(2);
    expect(captureUnlessAuth).toHaveBeenLastCalledWith(odd, context);

    // An object with no `name` at all has the same key, so it stays quiet.
    await advance(INTERVAL_MS);
    expect(registration.update).toHaveBeenCalledTimes(4);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(2);
  });

  it('reports a failure of a different kind while another is latched', async () => {
    const registration = makeRegistration();
    registration.update
      .mockRejectedValueOnce(new TypeError('evaluation failed'))
      .mockRejectedValue(new DOMException('gone', 'InvalidStateError'));
    start(registration);

    await advance(2 * INTERVAL_MS);

    expect(captureUnlessAuth).toHaveBeenCalledTimes(2);
  });

  it('drops the latch when the checks restart', async () => {
    const registration = makeRegistration();
    registration.update.mockRejectedValue(new TypeError('evaluation failed'));
    start(registration);
    await advance(INTERVAL_MS);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);

    start(registration);
    await advance(INTERVAL_MS);

    expect(captureUnlessAuth).toHaveBeenCalledTimes(2);
  });

  it('does not report any failure that lands while the browser is offline', async () => {
    const registration = makeRegistration();
    registration.update.mockImplementation(() => {
      onLine.mockReturnValue(false);
      return Promise.reject(new Error('connection dropped'));
    });
    start(registration);

    await advance(INTERVAL_MS);

    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it('reports a non-network update() failure as a warning', async () => {
    const failure = new DOMException(
      'registration is gone',
      'InvalidStateError',
    );
    const registration = makeRegistration();
    registration.update.mockRejectedValue(failure);
    start(registration);

    await advance(INTERVAL_MS);

    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledWith(failure, {
      level: 'warning',
      tags: { context: 'sw_update_check' },
    });
  });

  it('reports a non-network failure of the script fetch as a warning', async () => {
    const failure = new Error('unexpected');
    fetchMock.mockRejectedValue(failure);
    start(makeRegistration());

    await advance(INTERVAL_MS);

    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledWith(failure, {
      level: 'warning',
      tags: { context: 'sw_update_check' },
    });
  });

  it('checks again after a failed check', async () => {
    const registration = makeRegistration();
    registration.update
      .mockRejectedValueOnce(new Error('first check fails'))
      .mockResolvedValue(undefined);
    start(registration);

    await advance(INTERVAL_MS);
    await advance(INTERVAL_MS);

    expect(registration.update).toHaveBeenCalledTimes(2);
  });
});

describe('startUpdateChecks cleanup', () => {
  it('stop clears the interval and removes the listener', async () => {
    const addListener = vi.spyOn(document, 'addEventListener');
    const removeListener = vi.spyOn(document, 'removeEventListener');
    const stop = start(makeRegistration());
    expect(vi.getTimerCount()).toBe(1);

    stop();

    const added = addListener.mock.calls.find(
      ([type]) => type === 'visibilitychange',
    );
    expect(added).toBeDefined();
    expect(removeListener).toHaveBeenCalledWith('visibilitychange', added?.[1]);
    expect(vi.getTimerCount()).toBe(0);

    await advance(2 * INTERVAL_MS);
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stop is safe to call twice', () => {
    const stop = start(makeRegistration());
    stop();
    expect(() => stop()).not.toThrow();
  });

  it('resetUpdateState stops the checks', async () => {
    start(makeRegistration());
    resetUpdateState();

    expect(vi.getTimerCount()).toBe(0);
    await advance(2 * INTERVAL_MS);
    changeVisibility('visible');
    await advance(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a second start replaces the first instead of stacking a timer', async () => {
    const first = makeRegistration();
    const second = makeRegistration();
    start(first);
    start(second);

    expect(vi.getTimerCount()).toBe(1);
    await advance(INTERVAL_MS);

    expect(first.update).not.toHaveBeenCalled();
    expect(second.update).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('the visible listener is replaced too, so one event checks once', async () => {
    start(makeRegistration());
    const second = makeRegistration();
    start(second);

    changeVisibility('visible');
    await advance(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.update).toHaveBeenCalledTimes(1);
  });

  it('the stop function of a replaced start leaves the newer checks running', async () => {
    const stopFirst = start(makeRegistration());
    const second = makeRegistration();
    start(second);

    stopFirst();
    await advance(INTERVAL_MS);

    expect(second.update).toHaveBeenCalledTimes(1);
  });

  it('resetUpdateState still stops the newer checks after a replaced stop ran', async () => {
    const stopFirst = start(makeRegistration());
    const second = makeRegistration();
    start(second);

    stopFirst();
    resetUpdateState();

    expect(vi.getTimerCount()).toBe(0);
    await advance(INTERVAL_MS);
    expect(second.update).not.toHaveBeenCalled();
  });
});

// Wednesday 2026-12-02 at 10:00 CST, in the cash session, and Saturday
// 2026-12-05 at 10:00 CST, outside it. The policy itself is table-tested in
// sw-update-policy.test.ts; these tests drive it through the real clock.
const IN_SESSION = new Date('2026-12-02T16:00:00Z');
const OUT_OF_SESSION = new Date('2026-12-05T16:00:00Z');

describe('a waiting update applies at a safe moment', () => {
  let updateSW: UpdateSWMock;

  beforeEach(() => {
    vi.setSystemTime(IN_SESSION);
    updateSW = vi.fn<UpdateSWFn>().mockResolvedValue(undefined);
    setUpdateFn(updateSW);
  });

  it('does nothing while no update waits', async () => {
    const addListener = vi.spyOn(document, 'addEventListener');
    changeVisibility('hidden');
    await advance(10 * SAFE_MOMENT_INTERVAL_MS);

    expect(updateSW).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(addListener).not.toHaveBeenCalled();
  });

  it('applies a hidden tab at the next 60 second tick, once', async () => {
    changeVisibility('hidden');
    markNeedsRefresh();
    expect(updateSW).not.toHaveBeenCalled();

    await advance(SAFE_MOMENT_INTERVAL_MS - 1);
    expect(updateSW).not.toHaveBeenCalled();

    await advance(1);
    expect(updateSW).toHaveBeenCalledTimes(1);
    expect(updateSW).toHaveBeenCalledWith(true);
  });

  it('leaves the first evaluation to the next tick, so an immediate Reload is the only apply', async () => {
    // The banner's own test marks an update with the real clock and then
    // clicks Reload; an apply inside markNeedsRefresh would run twice
    // whenever the clock is outside the session.
    vi.setSystemTime(OUT_OF_SESSION);
    markNeedsRefresh();
    applyUpdate();

    expect(updateSW).toHaveBeenCalledTimes(1);
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('holds a visible tab in the session, then applies when it is hidden', async () => {
    markNeedsRefresh();

    await advance(15 * SAFE_MOMENT_INTERVAL_MS);
    changeVisibility('visible');
    await advance(0);
    expect(updateSW).not.toHaveBeenCalled();

    changeVisibility('hidden');
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('applies a visible tab at the first tick after the session closes', async () => {
    // 14:58:30 CT; the ticks land on 14:59:30 (still open) and 15:00:30.
    vi.setSystemTime(new Date('2026-12-02T20:58:30Z'));
    markNeedsRefresh();

    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).not.toHaveBeenCalled();

    await advance(SAFE_MOMENT_INTERVAL_MS - 1);
    expect(updateSW).not.toHaveBeenCalled();

    await advance(1);
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('holds a visible tab in the last minute before the open, since the reload could land after it', async () => {
    // 08:28:30 CT; the first tick lands on 08:29:30, 30 s before the open, and
    // the next one is inside the session.
    vi.setSystemTime(new Date('2026-12-02T14:28:30Z'));
    markNeedsRefresh();

    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).not.toHaveBeenCalled();

    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).not.toHaveBeenCalled();
  });

  it('applies a visible tab outside the session at the next tick', async () => {
    vi.setSystemTime(OUT_OF_SESSION);
    markNeedsRefresh();
    expect(updateSW).not.toHaveBeenCalled();

    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('re-evaluates on a visibility change without waiting for the tick', () => {
    vi.setSystemTime(OUT_OF_SESSION);
    markNeedsRefresh();

    changeVisibility('visible');

    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('applies at most once however many safe moments follow', async () => {
    changeVisibility('hidden');
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);

    changeVisibility('visible');
    changeVisibility('hidden');
    markNeedsRefresh();
    await advance(10 * SAFE_MOMENT_INTERVAL_MS);

    expect(updateSW).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops waiting once the banner Reload applies the update', async () => {
    markNeedsRefresh();

    applyUpdate();
    expect(updateSW).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    changeVisibility('hidden');
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('lets the banner Reload repeat an apply that already ran', async () => {
    // The banner stays up until the page reloads, so a click can land after
    // the automatic apply. It re-sends the idempotent updateSW(true), breaks
    // nothing and reports nothing; there is no "applied" flag, so a manual
    // retry after a failed updateSW still works.
    changeVisibility('hidden');
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);

    expect(() => applyUpdate()).not.toThrow();
    await advance(0);

    expect(updateSW).toHaveBeenCalledTimes(2);
    expect(updateSW).toHaveBeenLastCalledWith(true);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps waiting when no update function is registered yet', async () => {
    resetUpdateState();
    changeVisibility('hidden');
    markNeedsRefresh();

    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(vi.getTimerCount()).toBe(1);

    setUpdateFn(updateSW);
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('reports a rejected updateSW once and does not try again', async () => {
    // The installed plugin's updateSW(true) doesn't reject (it posts
    // SKIP_WAITING without waiting), so this pins the defensive .catch only.
    // No service worker container here, so no stall timeout is armed.
    const failure = new Error('postMessage failed');
    updateSW.mockRejectedValue(failure);
    changeVisibility('hidden');
    markNeedsRefresh();

    await advance(SAFE_MOMENT_INTERVAL_MS);
    await advance(10 * SAFE_MOMENT_INTERVAL_MS);

    expect(updateSW).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledWith(failure, {
      level: 'warning',
      tags: { context: 'sw_update_apply' },
    });
  });
});

describe('holdAutoUpdate', () => {
  let updateSW: UpdateSWMock;

  beforeEach(() => {
    vi.setSystemTime(IN_SESSION);
    updateSW = vi.fn<UpdateSWFn>().mockResolvedValue(undefined);
    setUpdateFn(updateSW);
    changeVisibility('hidden');
  });

  it('blocks a safe moment until released, then applies at the next tick', async () => {
    const release = holdAutoUpdate();
    markNeedsRefresh();

    await advance(10 * SAFE_MOMENT_INTERVAL_MS);
    changeVisibility('visible');
    changeVisibility('hidden');
    expect(updateSW).not.toHaveBeenCalled();

    release();
    expect(updateSW).not.toHaveBeenCalled();
    await advance(0);
    expect(updateSW).not.toHaveBeenCalled();

    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('blocks a hold taken while the update already waits', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS / 2);

    const release = holdAutoUpdate();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).not.toHaveBeenCalled();

    release();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('applies on a visibility change after the release without waiting for the tick', () => {
    const release = holdAutoUpdate();
    markNeedsRefresh();
    release();

    changeVisibility('hidden');

    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('stays blocked until every hold is released', async () => {
    const releaseFirst = holdAutoUpdate();
    const releaseSecond = holdAutoUpdate();
    markNeedsRefresh();

    releaseFirst();
    await advance(2 * SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).not.toHaveBeenCalled();

    releaseSecond();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('counts a release once however often it is called', async () => {
    const releaseFirst = holdAutoUpdate();
    holdAutoUpdate();
    markNeedsRefresh();

    releaseFirst();
    releaseFirst();
    releaseFirst();
    await advance(2 * SAFE_MOMENT_INTERVAL_MS);

    expect(updateSW).not.toHaveBeenCalled();
  });

  it('ignores a release from before resetUpdateState', async () => {
    const staleRelease = holdAutoUpdate();
    resetUpdateState();
    setUpdateFn(updateSW);
    changeVisibility('hidden');
    holdAutoUpdate();
    markNeedsRefresh();

    staleRelease();
    await advance(2 * SAFE_MOMENT_INTERVAL_MS);

    expect(updateSW).not.toHaveBeenCalled();
  });

  it('is cleared by resetUpdateState', async () => {
    holdAutoUpdate();
    resetUpdateState();
    setUpdateFn(updateSW);
    changeVisibility('hidden');
    markNeedsRefresh();

    await advance(SAFE_MOMENT_INTERVAL_MS);

    expect(updateSW).toHaveBeenCalledTimes(1);
  });
});

describe('the safe-moment wait cleans up', () => {
  beforeEach(() => {
    vi.setSystemTime(IN_SESSION);
    setUpdateFn(vi.fn().mockResolvedValue(undefined));
  });

  it('adds one interval and one listener when an update waits, and removes both on apply', () => {
    const addListener = vi.spyOn(document, 'addEventListener');
    const removeListener = vi.spyOn(document, 'removeEventListener');

    markNeedsRefresh();

    expect(vi.getTimerCount()).toBe(1);
    const added = addListener.mock.calls.filter(
      ([type]) => type === 'visibilitychange',
    );
    expect(added).toHaveLength(1);

    changeVisibility('hidden');

    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith(
      'visibilitychange',
      added[0]?.[1],
    );
  });

  it('is torn down by resetUpdateState while an update still waits', () => {
    const removeListener = vi.spyOn(document, 'removeEventListener');
    markNeedsRefresh();
    expect(getNeedsRefresh()).toBe(true);

    resetUpdateState();

    expect(getNeedsRefresh()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith(
      'visibilitychange',
      expect.any(Function),
    );
  });

  it('runs apart from the update checks, which carry on after an apply', async () => {
    start(makeRegistration());
    expect(vi.getTimerCount()).toBe(1);
    markNeedsRefresh();
    expect(vi.getTimerCount()).toBe(2);

    changeVisibility('hidden');
    expect(vi.getTimerCount()).toBe(1);

    await advance(INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resetUpdateState();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('an automatic apply waits for the new worker to take control', () => {
  const STALL_MS = 30 * 1000;
  let updateSW: UpdateSWMock;
  let serviceWorker: EventTarget;
  let reload: Mock;
  let realLocation: Location;

  beforeEach(() => {
    vi.setSystemTime(IN_SESSION);
    updateSW = vi.fn<UpdateSWFn>().mockResolvedValue(undefined);
    setUpdateFn(updateSW);
    changeVisibility('hidden');
    serviceWorker = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
    reload = vi.fn();
    realLocation = globalThis.location;
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: { ...realLocation, reload },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: realLocation,
    });
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('reloads on the controllerchange the apply waits for', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);

    serviceWorker.dispatchEvent(new Event('controllerchange'));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps one controllerchange listener across stalled applies, so one change reloads once', async () => {
    const add = vi.spyOn(serviceWorker, 'addEventListener');
    markNeedsRefresh();

    // Applies at 60 s and 150 s; the first stalls at 90 s without a change.
    await advance(150 * 1000);
    expect(updateSW).toHaveBeenCalledTimes(2);

    serviceWorker.dispatchEvent(new Event('controllerchange'));

    expect(reload).toHaveBeenCalledTimes(1);
    const listeners = add.mock.calls
      .filter(([type]) => type === 'controllerchange')
      .map(([, listener]) => listener);
    expect(listeners).toHaveLength(2);
    expect(new Set(listeners).size).toBe(1);
  });

  it('keeps one controllerchange listener when a Reload click follows an automatic apply', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    applyUpdate();
    expect(updateSW).toHaveBeenCalledTimes(2);

    serviceWorker.dispatchEvent(new Event('controllerchange'));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads once per controllerchange wait, and a later apply waits again', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);

    serviceWorker.dispatchEvent(new Event('controllerchange'));
    serviceWorker.dispatchEvent(new Event('controllerchange'));
    expect(reload).toHaveBeenCalledTimes(1);

    applyUpdate();
    serviceWorker.dispatchEvent(new Event('controllerchange'));
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('detaches the controllerchange listener on a reset', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);

    resetUpdateState();
    serviceWorker.dispatchEvent(new Event('controllerchange'));

    expect(reload).not.toHaveBeenCalled();
  });

  it('reports one warning, and applies again at the next safe tick, when no controllerchange comes within 30 s', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(1);

    await advance(STALL_MS - 1);
    expect(captureUnlessAuth).not.toHaveBeenCalled();

    await advance(1);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { context: 'sw_update_apply_stalled' },
    });
    expect(updateSW).toHaveBeenCalledTimes(1);

    // The wait is back, with a fresh tick (t = 90 s + 60 s) that applies again.
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(updateSW).toHaveBeenCalledTimes(2);
  });

  it('reports a repeated stall only once per page', async () => {
    markNeedsRefresh();

    // Applies at 60 s, 150 s and 240 s; stalls at 90 s, 180 s and 270 s.
    await advance(270 * 1000);

    expect(updateSW).toHaveBeenCalledTimes(3);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
  });

  it('reports again after a reset, which starts the page afresh', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS + STALL_MS);
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);

    resetUpdateState();
    setUpdateFn(updateSW);
    changeVisibility('hidden');
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS + STALL_MS);

    expect(captureUnlessAuth).toHaveBeenCalledTimes(2);
  });

  it('clears the timeout when the controllerchange arrives, so nothing is reported', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    await advance(STALL_MS - 1000);
    expect(vi.getTimerCount()).toBe(1);

    serviceWorker.dispatchEvent(new Event('controllerchange'));
    expect(vi.getTimerCount()).toBe(0);

    await advance(10 * SAFE_MOMENT_INTERVAL_MS);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('arms no timeout for the banner Reload, which the user can click again', async () => {
    markNeedsRefresh();

    applyUpdate();
    expect(vi.getTimerCount()).toBe(0);

    await advance(10 * SAFE_MOMENT_INTERVAL_MS);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
    expect(updateSW).toHaveBeenCalledTimes(1);
  });

  it('is taken over by a Reload click, which retries by hand', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(vi.getTimerCount()).toBe(1);

    applyUpdate();
    expect(vi.getTimerCount()).toBe(0);

    await advance(10 * SAFE_MOMENT_INTERVAL_MS);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
    expect(updateSW).toHaveBeenCalledTimes(2);
  });

  it('is cleared by resetUpdateState', async () => {
    markNeedsRefresh();
    await advance(SAFE_MOMENT_INTERVAL_MS);
    expect(vi.getTimerCount()).toBe(1);

    resetUpdateState();
    expect(vi.getTimerCount()).toBe(0);

    await advance(10 * SAFE_MOMENT_INTERVAL_MS);
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });
});
