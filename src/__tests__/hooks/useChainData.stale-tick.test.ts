/**
 * `useChainData` guard for a stale polling tick.
 *
 * `usePolling` swaps its callback ref during render but clears the interval
 * in a passive-effect cleanup, which React runs in a later task for non-sync
 * updates. A tick that lands in that gap runs the previous render's closure
 * (`enabled === true` after the hook was disabled). A real interval plus fake
 * timers cannot land a tick in that gap, so this file replaces `usePolling`
 * at the module boundary with a stub that keeps the latest callback and lets
 * the test call it by hand. The existing file keeps the real hook for its
 * cadence tests.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const polling = vi.hoisted(() => ({ latest: null as (() => void) | null }));

vi.mock('../../hooks/usePolling', () => ({
  usePolling: (fn: () => void) => {
    polling.latest = fn;
  },
}));

import { useChainData } from '../../hooks/useChainData';

const fetchMock = vi.fn();

beforeEach(() => {
  polling.latest = null;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ puts: [], calls: [] }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

describe('useChainData: stale polling tick', () => {
  it('does not fetch or flag loading when a tick runs after the hook was disabled', async () => {
    const { result, rerender } = renderHook(
      ({ enabled }) => useChainData(enabled, true),
      { initialProps: { enabled: true } },
    );
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);

    rerender({ enabled: false });
    // The tick the real hook would have cleared: the closure of the render
    // that disabled the hook.
    act(() => {
      polling.latest!();
    });
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
  });

  it('fetches on a tick while the hook is enabled', async () => {
    const { result } = renderHook(() => useChainData(true, true));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      polling.latest!();
    });
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(false);
  });
});
