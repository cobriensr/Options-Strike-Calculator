/**
 * `useNopeIntraday` guard for a stale polling tick.
 *
 * `usePolling` swaps its callback ref during render but clears the interval in
 * a passive-effect cleanup, so one tick can land between the render that
 * dropped ownership and that cleanup, and run the new closure where
 * `isOwner === false`. A real interval plus fake timers cannot land a tick in
 * that gap, so this file replaces `usePolling` at the module boundary with a
 * stub that keeps the latest callback and lets the test call it by hand. The
 * existing file keeps the real hook for its cadence tests.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const polling = vi.hoisted(() => ({ latest: null as (() => void) | null }));

vi.mock('../../hooks/usePolling', () => ({
  usePolling: (fn: () => void) => {
    polling.latest = fn;
  },
}));

vi.mock('../../utils/auth', () => ({
  checkIsOwner: vi.fn(() => true),
}));

import { useNopeIntraday } from '../../hooks/useNopeIntraday';
import { checkIsOwner } from '../../utils/auth';

const fetchMock = vi.fn();

beforeEach(() => {
  polling.latest = null;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ ticker: 'SPY', date: '2026-04-14', points: [] }),
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(checkIsOwner).mockReturnValue(true);
});

describe('useNopeIntraday: stale polling tick', () => {
  it('does not fetch or flag loading when a tick runs after ownership was lost', async () => {
    const { result, rerender } = renderHook(() =>
      useNopeIntraday({ marketOpen: true }),
    );
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);

    vi.mocked(checkIsOwner).mockReturnValue(false);
    rerender();
    // The tick the real hook would have cleared: the closure of the render
    // that dropped ownership.
    act(() => {
      polling.latest!();
    });
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('fetches on a tick while the visitor is the owner', async () => {
    const { result } = renderHook(() => useNopeIntraday({ marketOpen: true }));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      polling.latest!();
    });
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(false);
    expect(result.current.date).toBe('2026-04-14');
  });
});
