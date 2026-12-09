/**
 * `useNowMinute`: a wall-clock ms value that republishes once a minute.
 *
 * Consumers mock the hook, so this file runs the real one with the real
 * `usePolling` (its gate list is empty, so the interval is always on).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNowMinute } from '../../hooks/useNowMinute';

const START = new Date('2026-12-07T15:00:00Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useNowMinute', () => {
  it('starts at the current wall clock', () => {
    const { result } = renderHook(() => useNowMinute());
    expect(result.current).toBe(START.getTime());
  });

  it('republishes Date.now() each minute, and not before', () => {
    const { result } = renderHook(() => useNowMinute());

    act(() => {
      vi.advanceTimersByTime(59_999);
    });
    expect(result.current).toBe(START.getTime());

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(START.getTime() + 60_000);

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current).toBe(START.getTime() + 120_000);
  });

  it('stops ticking after unmount', () => {
    const { result, unmount } = renderHook(() => useNowMinute());
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      vi.advanceTimersByTime(180_000);
    });
    expect(result.current).toBe(START.getTime());
  });
});
