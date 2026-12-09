/**
 * Hook tests for `useAccessSession`: the shared, cookie-driven access mode.
 *
 * Every consumer test mocks this hook, so these are the only tests that run
 * the real one. The module keeps one subscriber set for the whole page, so a
 * `refresh()` from one mount re-reads the mode in every mount.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

vi.mock('../../utils/auth', () => ({
  getAccessMode: vi.fn(() => 'public' as const),
}));

import { useAccessSession } from '../../hooks/useAccessSession';
import { getAccessMode } from '../../utils/auth';
import { AUTH_CLEARED_EVENT } from '../../utils/authInterceptor';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.mocked(getAccessMode).mockReset();
  vi.mocked(getAccessMode).mockReturnValue('public');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useAccessSession', () => {
  it('reads the access mode once on mount', () => {
    vi.mocked(getAccessMode).mockReturnValue('owner');
    const { result } = renderHook(() => useAccessSession());

    expect(result.current.mode).toBe('owner');
    expect(getAccessMode).toHaveBeenCalledTimes(1);
  });

  it('refresh() from one mount re-reads the mode in every mounted hook', () => {
    const a = renderHook(() => useAccessSession());
    const b = renderHook(() => useAccessSession());
    expect(a.result.current.mode).toBe('public');
    expect(b.result.current.mode).toBe('public');
    vi.mocked(getAccessMode).mockClear();

    vi.mocked(getAccessMode).mockReturnValue('guest');
    act(() => a.result.current.refresh());

    expect(a.result.current.mode).toBe('guest');
    expect(b.result.current.mode).toBe('guest');
    // One re-read per mounted hook, nothing more.
    expect(getAccessMode).toHaveBeenCalledTimes(2);
  });

  it('keeps refresh and logout referentially stable across rerenders', () => {
    const { result, rerender } = renderHook(() => useAccessSession());
    const { refresh, logout } = result.current;

    rerender();

    expect(result.current.refresh).toBe(refresh);
    expect(result.current.logout).toBe(logout);
  });

  it('logout() POSTs the guest-logout endpoint, then re-reads the mode', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    vi.mocked(getAccessMode).mockReturnValue('guest');
    const { result } = renderHook(() => useAccessSession());
    expect(result.current.mode).toBe('guest');

    vi.mocked(getAccessMode).mockReturnValue('public');
    await act(() => result.current.logout());

    expect(fetchMock).toHaveBeenCalledWith('/api/auth/guest-logout', {
      method: 'POST',
    });
    expect(result.current.mode).toBe('public');
  });

  it('logout() rejects with the network error and still notifies every mount', async () => {
    fetchMock.mockRejectedValue(new Error('net'));
    vi.mocked(getAccessMode).mockReturnValue('guest');
    const a = renderHook(() => useAccessSession());
    const b = renderHook(() => useAccessSession());

    vi.mocked(getAccessMode).mockReturnValue('public');
    let caught: unknown;
    await act(async () => {
      try {
        await a.result.current.logout();
      } catch (err) {
        caught = err;
      }
    });

    // The error reaches the caller: nothing swallows it.
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('net');
    // The finally block still ran notifyAll.
    expect(a.result.current.mode).toBe('public');
    expect(b.result.current.mode).toBe('public');
  });

  it('re-reads the mode when the auth interceptor clears the session', () => {
    vi.mocked(getAccessMode).mockReturnValue('owner');
    const { result } = renderHook(() => useAccessSession());
    expect(result.current.mode).toBe('owner');

    vi.mocked(getAccessMode).mockReturnValue('public');
    act(() => {
      window.dispatchEvent(new Event(AUTH_CLEARED_EVENT));
    });

    expect(result.current.mode).toBe('public');
  });

  it('stops listening on unmount: neither the event nor a refresh re-reads the mode', () => {
    const live = renderHook(() => useAccessSession());
    const gone = renderHook(() => useAccessSession());
    gone.unmount();
    vi.mocked(getAccessMode).mockClear();

    act(() => {
      window.dispatchEvent(new Event(AUTH_CLEARED_EVENT));
    });
    // Only the one still-mounted hook re-reads on the event.
    expect(getAccessMode).toHaveBeenCalledTimes(1);

    vi.mocked(getAccessMode).mockClear();
    act(() => live.result.current.refresh());
    // And only that one on a refresh (the subscriber was removed).
    expect(getAccessMode).toHaveBeenCalledTimes(1);

    live.unmount();
    vi.mocked(getAccessMode).mockClear();
    act(() => {
      window.dispatchEvent(new Event(AUTH_CLEARED_EVENT));
    });
    expect(getAccessMode).not.toHaveBeenCalled();
  });
});
