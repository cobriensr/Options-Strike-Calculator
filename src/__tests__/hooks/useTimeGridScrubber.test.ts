import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  TIME_GRID,
  slotAt,
  useTimeGridScrubber,
} from '../../hooks/useTimeGridScrubber';

describe('TIME_GRID constant', () => {
  it('has 79 5-minute slots from 08:30 to 15:00 CT', () => {
    // (15:00 - 08:30) / 5min = 78 intervals → 79 slots (inclusive)
    expect(TIME_GRID).toHaveLength(79);
    expect(TIME_GRID[0]).toBe('08:30');
    expect(TIME_GRID.at(-1)).toBe('15:00');
  });

  it('has every slot at a 5-min increment in HH:MM format', () => {
    for (const slot of TIME_GRID) {
      expect(slot).toMatch(/^\d{2}:\d{2}$/);
      const [h, m] = slot.split(':').map(Number);
      expect(m! % 5).toBe(0);
      expect(h! * 60 + m!).toBeGreaterThanOrEqual(8 * 60 + 30);
      expect(h! * 60 + m!).toBeLessThanOrEqual(15 * 60);
    }
  });
});

describe('useTimeGridScrubber', () => {
  beforeEach(() => {
    // Pin the clock to 11:42 CT (= 12:42 ET = 16:42 UTC during EDT, 17:42 UTC during EST)
    // so `lastGridTimeBeforeNow` is deterministic. Use a date during EDT.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-17T16:42:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts in live mode', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    expect(result.current.scrubTime).toBeNull();
    expect(result.current.isScrubbed).toBe(false);
    expect(result.current.canScrubPrev).toBe(true);
    expect(result.current.canScrubNext).toBe(false);
  });

  it('exposes the full TIME_GRID', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    expect(result.current.timeGrid).toBe(TIME_GRID);
  });

  it('scrubPrev from live anchors at the slot at-or-before now (CT)', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubPrev());
    // Mocked clock = 11:42 CT → last slot at-or-before is 11:40
    expect(result.current.scrubTime).toBe('11:40');
    expect(result.current.isScrubbed).toBe(true);
  });

  it('scrubPrev from scrubbed steps one slot earlier', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubTo('10:30'));
    expect(result.current.scrubTime).toBe('10:30');
    act(() => result.current.scrubPrev());
    expect(result.current.scrubTime).toBe('10:25');
  });

  it('scrubPrev clamps at the first slot', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubTo('08:30'));
    expect(result.current.canScrubPrev).toBe(false);
    act(() => result.current.scrubPrev());
    expect(result.current.scrubTime).toBe('08:30');
  });

  it('scrubNext from scrubbed steps one slot later', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubTo('10:30'));
    act(() => result.current.scrubNext());
    expect(result.current.scrubTime).toBe('10:35');
  });

  it('scrubNext is a no-op in live mode', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubNext());
    expect(result.current.scrubTime).toBeNull();
  });

  it('scrubNext clamps at the last slot', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubTo('14:55'));
    act(() => result.current.scrubNext());
    expect(result.current.scrubTime).toBe('15:00');
    expect(result.current.canScrubNext).toBe(false);
    act(() => result.current.scrubNext());
    expect(result.current.scrubTime).toBe('15:00');
  });

  it('scrubTo(lastSlot) resumes live mode', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubTo('10:30'));
    expect(result.current.isScrubbed).toBe(true);
    act(() => result.current.scrubTo('15:00'));
    expect(result.current.scrubTime).toBeNull();
    expect(result.current.isScrubbed).toBe(false);
  });

  it('scrubTo ignores values not in the grid', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubTo('10:00'));
    expect(result.current.scrubTime).toBe('10:00');
    act(() => result.current.scrubTo('not-a-slot'));
    expect(result.current.scrubTime).toBe('10:00');
    act(() => result.current.scrubTo('07:00'));
    expect(result.current.scrubTime).toBe('10:00');
  });

  it('scrubLive returns to null', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    act(() => result.current.scrubTo('10:30'));
    act(() => result.current.scrubLive());
    expect(result.current.scrubTime).toBeNull();
    expect(result.current.isScrubbed).toBe(false);
  });

  it('canScrubPrev: true from live, false at first slot, true otherwise', () => {
    const { result } = renderHook(() => useTimeGridScrubber('test'));
    expect(result.current.canScrubPrev).toBe(true); // live
    act(() => result.current.scrubTo('08:30'));
    expect(result.current.canScrubPrev).toBe(false); // first slot
    act(() => result.current.scrubTo('10:00'));
    expect(result.current.canScrubPrev).toBe(true);
  });

  // A scrub belongs to the scope (a date and a symbol) it was set in. When
  // the scope changes the scrub is dropped during render, so no render pairs
  // the new scope with the old time, and it cannot come back if the scope
  // returns.
  describe('scope', () => {
    function setup(initial: string) {
      const seen: Array<{ scope: string; scrubTime: string | null }> = [];
      const hook = renderHook(
        ({ scope }) => {
          const scrubber = useTimeGridScrubber(scope);
          seen.push({ scope, scrubTime: scrubber.scrubTime });
          return scrubber;
        },
        { initialProps: { scope: initial } },
      );
      return { ...hook, seen };
    }

    it('keeps a scrub while the scope is unchanged', () => {
      const { result, rerender } = setup('a');
      act(() => result.current.scrubTo('10:00'));

      rerender({ scope: 'a' });

      expect(result.current.scrubTime).toBe('10:00');
    });

    it('drops the scrub when the scope changes, in every render', () => {
      const { result, rerender, seen } = setup('a');
      act(() => result.current.scrubTo('10:00'));

      rerender({ scope: 'b' });

      expect(result.current.scrubTime).toBeNull();
      expect(result.current.isScrubbed).toBe(false);
      // No render, committed or not, paired scope b with the time set in a.
      expect(
        seen.filter((s) => s.scope === 'b' && s.scrubTime !== null),
      ).toEqual([]);
    });

    it('does not bring the scrub back when the scope returns', () => {
      const { result, rerender } = setup('a');
      act(() => result.current.scrubTo('10:00'));

      rerender({ scope: 'b' });
      rerender({ scope: 'a' });

      expect(result.current.scrubTime).toBeNull();
    });

    it('scrubs again in the new scope', () => {
      const { result, rerender } = setup('a');
      act(() => result.current.scrubTo('10:00'));
      rerender({ scope: 'b' });

      act(() => result.current.scrubTo('11:00'));
      expect(result.current.scrubTime).toBe('11:00');
      act(() => result.current.scrubPrev());

      expect(result.current.scrubTime).toBe('10:55');
    });
  });
});

describe('useTimeGridScrubber: the CT clock as the platform formats it', () => {
  // Real timers: fake ones wrap Intl.DateTimeFormat, and the stub below is on
  // its prototype.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const part = (type: 'hour' | 'minute', value: string) => ({ type, value });

  it.each([
    // Some engines render midnight as 24 under hour12: false. That is before
    // the session, so the anchor is the first slot, not the last.
    [
      'an hour of 24 as midnight',
      [part('hour', '24'), part('minute', '10')],
      '08:30',
    ],
    // A missing minute reads as :00, so 10:07 is not lost to NaN.
    ['a missing minute as :00', [part('hour', '10')], '10:00'],
    ['an ordinary 10:07', [part('hour', '10'), part('minute', '07')], '10:05'],
  ])('anchors a scrub from live on %s', (_label, parts, expected) => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockReturnValue(
      parts as Intl.DateTimeFormatPart[],
    );
    const { result } = renderHook(() => useTimeGridScrubber('test'));

    act(() => result.current.scrubPrev());

    expect(result.current.scrubTime).toBe(expected);
  });
});

describe('slotAt', () => {
  it('returns the slot at an index on the grid', () => {
    expect(slotAt(0, 'fallback')).toBe('08:30');
    expect(slotAt(TIME_GRID.length - 1, 'fallback')).toBe('15:00');
  });

  it.each([-1, TIME_GRID.length])(
    'returns the fallback for the off-grid index %s',
    (index) => {
      expect(slotAt(index, 'fallback')).toBe('fallback');
    },
  );
});
