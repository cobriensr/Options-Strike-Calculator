// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useIntervalBAMute } from '../useIntervalBAMute';

const STORAGE_KEY = 'sc-interval-ba-muted-v1';

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useIntervalBAMute', () => {
  it('defaults to unmuted when localStorage is empty', () => {
    const { result } = renderHook(() => useIntervalBAMute());
    expect(result.current.muted).toBe(false);
  });

  it('seeds from localStorage synchronously on first render', () => {
    window.localStorage.setItem(STORAGE_KEY, '1');
    const { result } = renderHook(() => useIntervalBAMute());
    expect(result.current.muted).toBe(true);
  });

  it('toggle flips the muted state', () => {
    const { result } = renderHook(() => useIntervalBAMute());
    act(() => result.current.toggle());
    expect(result.current.muted).toBe(true);
    act(() => result.current.toggle());
    expect(result.current.muted).toBe(false);
  });

  it('setMuted(true) persists to localStorage', () => {
    const { result } = renderHook(() => useIntervalBAMute());
    act(() => result.current.setMuted(true));
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('1');
  });

  it('setMuted(false) removes the localStorage entry', () => {
    window.localStorage.setItem(STORAGE_KEY, '1');
    const { result } = renderHook(() => useIntervalBAMute());
    act(() => result.current.setMuted(false));
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('ignores corrupt localStorage value (any non-"1" string is unmuted)', () => {
    window.localStorage.setItem(STORAGE_KEY, 'true');
    const { result } = renderHook(() => useIntervalBAMute());
    expect(result.current.muted).toBe(false);
  });

  // ── Storage that is missing or blocked ──

  it('reads as unmuted, and mutes in memory, when the browser has no localStorage', () => {
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue(
      undefined as unknown as Storage,
    );
    const { result } = renderHook(() => useIntervalBAMute());
    expect(result.current.muted).toBe(false);

    act(() => result.current.setMuted(true));
    expect(result.current.muted).toBe(true);
  });

  it('reads as unmuted when reading localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const { result } = renderHook(() => useIntervalBAMute());
    expect(result.current.muted).toBe(false);
  });

  it('still mutes in memory when writing localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    const { result } = renderHook(() => useIntervalBAMute());
    act(() => result.current.setMuted(true));
    expect(result.current.muted).toBe(true);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});
