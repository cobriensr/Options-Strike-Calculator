/**
 * `usePanelPrefs`: storage that is missing or damaged, a GET that is
 * superseded or fails, the visibility flush, and the two order resets.
 *
 * `usePanelPrefs.test.tsx` runs over 10 s because every PUT assertion sleeps
 * through a real 600 ms debounce. This file uses fake timers and steps the
 * 500 ms `DEBOUNCE_MS` by hand, so it stays fast.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

vi.mock('../../utils/auth.js', () => ({
  getAccessMode: vi.fn(),
}));

import { usePanelPrefs } from '../usePanelPrefs';
import { getAccessMode } from '../../utils/auth.js';

const fetchMock = vi.fn();

const STORAGE_KEY = 'sc-panel-prefs-v1';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

/** Let resolved promises run their `.then` chains, without moving the clock. */
async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

/** Move the clock, long enough for one debounced PUT. */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const putCalls = () =>
  fetchMock.mock.calls.filter((c) => c[1]?.method === 'PUT');

function putBody(call: unknown[] | undefined): Record<string, unknown> {
  return JSON.parse((call?.[1] as RequestInit).body as string) as Record<
    string,
    unknown
  >;
}

const originalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');

function removeStorage() {
  Object.defineProperty(window, 'localStorage', {
    value: undefined,
    configurable: true,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  // A PUT resolves ok; a GET that no test queued never answers.
  fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
    init?.method === 'PUT'
      ? Promise.resolve(jsonResponse({}))
      : new Promise<Response>(() => undefined),
  );
  vi.stubGlobal('fetch', fetchMock);
  window.localStorage.clear();
});

afterEach(() => {
  if (originalStorage) {
    Object.defineProperty(window, 'localStorage', originalStorage);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Mount as owner and let the first GET answer `body`. */
async function mountOwner(body: unknown = { hiddenPanels: [] }) {
  vi.mocked(getAccessMode).mockReturnValue('owner');
  fetchMock.mockResolvedValueOnce(jsonResponse(body));
  const rendered = renderHook(() => usePanelPrefs());
  await flush();
  expect(rendered.result.current.isLoaded).toBe(true);
  return rendered;
}

describe('usePanelPrefs: no usable localStorage', () => {
  it('starts empty and keeps edits in memory when localStorage is missing', () => {
    removeStorage();
    vi.mocked(getAccessMode).mockReturnValue('public');

    const { result } = renderHook(() => usePanelPrefs());

    expect(result.current.hidden.size).toBe(0);
    expect(result.current.order).toEqual([]);
    expect(result.current.groupOrder).toEqual([]);

    act(() => {
      result.current.toggle('sec-iv');
    });

    expect(result.current.isHidden('sec-iv')).toBe(true);
    // A public visitor sends nothing.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['null', 'null'],
    ['a number', '5'],
    ['a string', '"x"'],
  ])(
    'starts empty when the stored JSON is %s, not an object',
    (_label, raw) => {
      window.localStorage.setItem(STORAGE_KEY, raw);
      vi.mocked(getAccessMode).mockReturnValue('public');

      const { result } = renderHook(() => usePanelPrefs());

      expect(result.current.hidden.size).toBe(0);
      expect(result.current.order).toEqual([]);
      expect(result.current.groupOrder).toEqual([]);
    },
  );

  it('falls back to empty for each axis that is not an array, and keeps the good one', () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        hiddenPanels: 'x',
        panelOrder: ['a'],
        groupOrder: 5,
      }),
    );
    vi.mocked(getAccessMode).mockReturnValue('public');

    const { result } = renderHook(() => usePanelPrefs());

    expect(result.current.hidden.size).toBe(0);
    expect(result.current.order).toEqual(['a']);
    expect(result.current.groupOrder).toEqual([]);
  });

  it('starts empty when the stored JSON is corrupt', () => {
    window.localStorage.setItem(STORAGE_KEY, '{not json');
    vi.mocked(getAccessMode).mockReturnValue('public');

    const { result } = renderHook(() => usePanelPrefs());

    expect(result.current.hidden.size).toBe(0);
    expect(result.current.order).toEqual([]);
  });
});

describe('usePanelPrefs: the GET reply', () => {
  it('ignores a reply whose body finishes after the mode moved on', async () => {
    vi.mocked(getAccessMode).mockReturnValue('owner');
    // The owner's response head arrives, but its body is still out.
    let resolveOwnerBody!: (body: unknown) => void;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        new Promise<unknown>((resolve) => {
          resolveOwnerBody = resolve;
        }),
    } as unknown as Response);
    const { result, rerender } = renderHook(() => usePanelPrefs());
    await flush();
    expect(result.current.isLoaded).toBe(false);

    // The visitor becomes a guest: the owner run is aborted, the guest GET goes.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ hiddenPanels: ['guest-only'] }),
    );
    vi.mocked(getAccessMode).mockReturnValue('guest');
    rerender();
    await flush();
    expect(result.current.isHidden('guest-only')).toBe(true);

    // The owner's body lands late.
    resolveOwnerBody({ hiddenPanels: ['owner-only'] });
    await flush();

    expect(result.current.isHidden('owner-only')).toBe(false);
    expect(result.current.isHidden('guest-only')).toBe(true);
    expect(result.current.isLoaded).toBe(true);
  });

  it('does not count an aborted GET as loaded', async () => {
    vi.mocked(getAccessMode).mockReturnValue('owner');
    fetchMock.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));

    const { result } = renderHook(() => usePanelPrefs());
    await flush();

    expect(result.current.isLoaded).toBe(false);
  });

  it('writes nothing for a run whose GET fails after the mode moved on', async () => {
    vi.mocked(getAccessMode).mockReturnValue('owner');
    let rejectOwnerGet!: (err: Error) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectOwnerGet = reject;
        }),
    );
    const { result, rerender } = renderHook(() => usePanelPrefs());
    await flush();

    // A guest takes over; their GET never answers.
    vi.mocked(getAccessMode).mockReturnValue('guest');
    rerender();
    await flush();

    // The owner's request now fails with a plain network error.
    rejectOwnerGet(new Error('net'));
    await flush();

    // Back to owner, whose new GET has not answered: the earlier failure must
    // not have marked the owner as loaded.
    vi.mocked(getAccessMode).mockReturnValue('owner');
    rerender();
    await flush();
    expect(result.current.isLoaded).toBe(false);
  });

  it('gives up on the server after a plain GET failure and keeps the local layout', async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        hiddenPanels: ['sec-seeded'],
        panelOrder: [],
        groupOrder: [],
      }),
    );
    vi.mocked(getAccessMode).mockReturnValue('owner');
    fetchMock.mockRejectedValueOnce(new Error('net'));

    const { result } = renderHook(() => usePanelPrefs());
    await flush();

    expect(result.current.isLoaded).toBe(true);
    expect([...result.current.hidden]).toEqual(['sec-seeded']);
  });
});

describe('usePanelPrefs: flushing a queued edit', () => {
  const visibility = (state: DocumentVisibilityState) =>
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);

  it('flushes at once when the page is hidden, and waits for the debounce when it is visible', async () => {
    const { result } = await mountOwner();
    const state = visibility('visible');

    act(() => {
      result.current.toggle('sec-iv');
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // Becoming visible sends nothing: the edit is still queued.
    expect(putCalls()).toHaveLength(0);

    await advance(500);
    expect(putCalls()).toHaveLength(1);
    expect(putBody(putCalls()[0])).toEqual({ hiddenPanels: ['sec-iv'] });
    expect((putCalls()[0]![1] as RequestInit).keepalive).toBe(false);

    // Contrast: hidden flushes immediately, as a keepalive request.
    state.mockReturnValue('hidden');
    act(() => {
      result.current.toggle('sec-flow');
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(putCalls()).toHaveLength(2);
    expect((putCalls()[1]![1] as RequestInit).keepalive).toBe(true);
  });
});

describe('usePanelPrefs: order resets', () => {
  it('resetPanelOrder clears the order and sends an empty panelOrder', async () => {
    const { result } = await mountOwner();
    act(() => {
      result.current.setOrder(['a', 'b']);
    });
    await advance(500);
    expect(putBody(putCalls().at(-1))).toEqual({ panelOrder: ['a', 'b'] });

    act(() => {
      result.current.resetPanelOrder();
    });
    expect(result.current.order).toEqual([]);
    await advance(500);

    expect(putCalls()).toHaveLength(2);
    expect(putBody(putCalls().at(-1))).toEqual({ panelOrder: [] });
    expect((putCalls().at(-1)![1] as RequestInit).method).toBe('PUT');
  });

  it('resetGroupOrder clears the group order and sends an empty groupOrder', async () => {
    const { result } = await mountOwner();
    act(() => {
      result.current.setGroupOrder(['g']);
    });
    await advance(500);
    expect(putBody(putCalls().at(-1))).toEqual({ groupOrder: ['g'] });

    act(() => {
      result.current.resetGroupOrder();
    });
    expect(result.current.groupOrder).toEqual([]);
    await advance(500);

    expect(putCalls()).toHaveLength(2);
    expect(putBody(putCalls().at(-1))).toEqual({ groupOrder: [] });
  });
});
