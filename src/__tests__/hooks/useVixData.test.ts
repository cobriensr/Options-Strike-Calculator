import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useVixData } from '../../hooks/useVixData';
import { getETToday, isPastETDate } from '../../utils/timezone';
import type { VIXDataMap } from '../../types';

// ============================================================
// MOCKS
// ============================================================

const mockVixMap: VIXDataMap = {
  '2026-03-11': { open: 18.5, high: 20.1, low: 17.8, close: 19.2 },
  '2026-03-10': { open: 17.0, high: 18.0, low: 16.5, close: 17.5 },
};

vi.mock('../../utils/vixStorage', () => ({
  cacheVixData: vi.fn(),
  loadCachedVixData: vi.fn(() => null),
  loadStaticVixData: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('../../utils/csvParser', () => ({
  parseVixCSV: vi.fn(() => mockVixMap),
}));

vi.mock('../../lib/sentry-helpers', () => ({ captureUnlessAuth: vi.fn() }));

// Re-import after mock registration so we can control return values
import {
  loadCachedVixData,
  loadStaticVixData,
  cacheVixData,
} from '../../utils/vixStorage';

import { captureUnlessAuth } from '../../lib/sentry-helpers';
import { parseVixCSV } from '../../utils/csvParser';

const mockedCapture = vi.mocked(captureUnlessAuth);
const mockedLoadCached = vi.mocked(loadCachedVixData);
const mockedLoadStatic = vi.mocked(loadStaticVixData);
const mockedCache = vi.mocked(cacheVixData);

beforeEach(() => {
  vi.clearAllMocks();
  mockedLoadCached.mockReturnValue(null);
  mockedLoadStatic.mockResolvedValue(null);
});

// ============================================================
// TESTS
// ============================================================

describe('useVixData', () => {
  interface RenderOpts {
    ivMode: 'vix' | 'direct';
    timeHour: string;
    timeAmPm: 'AM' | 'PM';
    timezone: 'ET' | 'CT';
    setVixInput: (v: string) => void;
  }

  const defaults: RenderOpts = {
    ivMode: 'vix',
    timeHour: '10',
    timeAmPm: 'AM',
    timezone: 'ET',
    setVixInput: vi.fn(),
  };

  function renderWith(overrides: Partial<RenderOpts> = {}) {
    const opts = { ...defaults, ...overrides };
    return renderHook(() =>
      useVixData(
        opts.ivMode,
        opts.timeHour,
        opts.timeAmPm,
        opts.timezone,
        opts.setVixInput,
      ),
    );
  }

  // --------------------------------------------------------
  // Default date: the ET date, the rule isPastETDate and the rest of the app
  // judge "today" by. A CT seed read 23:00-24:00 CT as yesterday, so the
  // calculator treated the night's own date as a past one.
  // --------------------------------------------------------
  describe('default selected date', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      [
        '00:01 ET, 23:01 CT the night before (the CI failure)',
        '2026-11-14T05:01:00Z',
        '2026-11-14',
      ],
      ['ET midnight exactly (EST)', '2026-11-14T05:00:00Z', '2026-11-14'],
      [
        'one minute before ET midnight (EST)',
        '2026-11-14T04:59:00Z',
        '2026-11-13',
      ],
      [
        '00:30 ET, 23:30 CT the night before (EDT)',
        '2026-07-15T04:30:00Z',
        '2026-07-15',
      ],
      [
        'mid-session, where ET and CT agree',
        '2026-11-18T15:00:00Z',
        '2026-11-18',
      ],
    ])('is the ET date at %s', (_label, now, etDate) => {
      // Fake only Date: waitFor-style timers elsewhere keep running.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));

      const { result } = renderWith();

      expect(result.current.selectedDate).toBe(etDate);
      expect(isPastETDate(result.current.selectedDate)).toBe(false);
    });
  });

  // --------------------------------------------------------
  // ET midnight while the app is open. The date follows today unless the
  // owner picked another one, and the selected date and `etToday` (the one
  // clock App judges "past" by) flip in the same render. Owner decision
  // 2026-11-14.
  // --------------------------------------------------------
  describe('selected date across ET midnight', () => {
    // The hook's clock ticks on setTimeout, so fake that as well as Date.
    // Every case starts 30 s before an ET midnight; its timer is armed for
    // 1 s past it, so 31 s lands just after.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const midnights = [
      {
        zone: 'EST (winter)',
        start: '2026-11-10T04:59:30Z',
        night: '2026-11-09',
        morning: '2026-11-10',
      },
      {
        zone: 'EDT (summer)',
        start: '2026-07-15T03:59:30Z',
        night: '2026-07-14',
        morning: '2026-07-15',
      },
    ];

    function crossMidnight() {
      act(() => {
        vi.advanceTimersByTime(31_000);
      });
    }

    describe.each(midnights)('at the $zone midnight', (m) => {
      beforeEach(() => {
        vi.setSystemTime(new Date(m.start));
      });

      it('the default date follows to the new ET date', () => {
        const { result } = renderWith();
        expect(result.current.selectedDate).toBe(m.night);

        crossMidnight();

        expect(result.current.selectedDate).toBe(m.morning);
        expect(isPastETDate(result.current.selectedDate)).toBe(false);
      });

      it('a picked past date stays put', () => {
        const { result } = renderWith();
        act(() => {
          result.current.setSelectedDate('2026-03-11');
        });

        crossMidnight();

        expect(result.current.selectedDate).toBe('2026-03-11');
      });

      it('a picked future date stays put', () => {
        const { result } = renderWith();
        act(() => {
          result.current.setSelectedDate('2026-12-25');
        });

        crossMidnight();

        expect(result.current.selectedDate).toBe('2026-12-25');
      });

      it("picking today's date follows the next midnight", () => {
        const { result } = renderWith();
        act(() => {
          result.current.setSelectedDate(m.night);
        });
        expect(result.current.selectedDate).toBe(m.night);

        crossMidnight();

        expect(result.current.selectedDate).toBe(m.morning);
      });

      it("picking today's date after a past one follows again", () => {
        const { result } = renderWith();
        act(() => {
          result.current.setSelectedDate('2026-03-11');
        });
        act(() => {
          result.current.setSelectedDate(m.night);
        });

        crossMidnight();

        expect(result.current.selectedDate).toBe(m.morning);
      });

      it('flips the selected date and etToday in the same render', () => {
        const seen: Array<{ selectedDate: string; etToday: string }> = [];
        renderHook(() => {
          const vix = useVixData('vix', '10', 'AM', 'ET', vi.fn());
          seen.push({ selectedDate: vix.selectedDate, etToday: vix.etToday });
          return vix;
        });
        expect(seen.at(-1)).toEqual({
          selectedDate: m.night,
          etToday: m.night,
        });

        crossMidnight();

        expect(seen.at(-1)).toEqual({
          selectedDate: m.morning,
          etToday: m.morning,
        });
        // No render in between showed the two apart.
        expect(seen.filter((s) => s.selectedDate !== s.etToday)).toEqual([]);
      });

      it('keeps setSelectedDate the same function across the rollover', () => {
        const { result } = renderWith();
        const before = result.current.setSelectedDate;

        crossMidnight();

        expect(result.current.setSelectedDate).toBe(before);
      });

      it("fills the new date's daily VIX as a manual pick would, never the last date's", () => {
        const setVixInput = vi.fn();
        mockedLoadCached.mockReturnValue({
          data: {
            [m.night]: { open: 15.0, high: 16.0, low: 14.5, close: 15.5 },
            [m.morning]: { open: 22.0, high: 23.0, low: 21.5, close: 22.5 },
          },
          source: 'test',
        });
        const { result } = renderWith({ setVixInput });
        expect(result.current.selectedDate).toBe(m.night);
        expect(result.current.vixOHLC?.open).toBe(15.0);
        expect(setVixInput).toHaveBeenLastCalledWith('15.00');
        setVixInput.mockClear();

        crossMidnight();

        expect(result.current.vixOHLC?.open).toBe(22.0);
        expect(setVixInput).toHaveBeenCalledWith('22.00');
        // The commit that moved the date still held the last date's OHLC.
        // The re-apply effect must not write it onto the new date.
        expect(setVixInput).not.toHaveBeenCalledWith('15.00');
      });
    });

    it('keeps an emptied date field empty instead of snapping it to today', () => {
      vi.setSystemTime(new Date('2026-11-10T15:00:00Z'));
      const { result } = renderWith();

      act(() => {
        result.current.setSelectedDate('');
      });

      expect(result.current.selectedDate).toBe('');
    });

    it('follows a pick of the new today made before the clock ticks', () => {
      vi.setSystemTime(new Date('2026-11-10T04:59:30Z'));
      const { result } = renderWith();
      expect(result.current.selectedDate).toBe('2026-11-09');

      // Past ET midnight on the wall clock, but the hook's timer (armed for
      // 1 s past it) has not fired, so its etToday still says the 9th.
      act(() => {
        vi.setSystemTime(new Date('2026-11-10T05:00:00.500Z'));
      });
      act(() => {
        result.current.setSelectedDate('2026-11-10');
      });
      act(() => {
        vi.advanceTimersByTime(31_000);
      });
      expect(result.current.selectedDate).toBe('2026-11-10');

      // The pick was "today", not the 10th: the next midnight carries it on.
      // An hour is the longest wait between the clock's checks.
      act(() => {
        vi.setSystemTime(new Date('2026-11-11T04:59:30Z'));
      });
      act(() => {
        vi.advanceTimersByTime(60 * 60 * 1000);
      });
      expect(result.current.selectedDate).toBe('2026-11-11');
    });
  });

  // --------------------------------------------------------
  // Mount: cached data path
  // --------------------------------------------------------
  it('loads from localStorage cache when available', async () => {
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'cached-upload',
    });

    const { result } = renderWith();

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });
    expect(result.current.vixDataSource).toBe('cached-upload');
    expect(result.current.vixData).toEqual(mockVixMap);
    // Should NOT fall through to static load
    expect(mockedLoadStatic).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------
  // Mount: static fallback path (lines 53-58)
  // --------------------------------------------------------
  it('falls back to static VIX JSON when no cache exists', async () => {
    mockedLoadCached.mockReturnValue(null);
    mockedLoadStatic.mockResolvedValue({
      data: mockVixMap,
      source: '2 days',
    });

    const { result } = renderWith();

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });
    expect(result.current.vixDataSource).toBe('2 days');
    expect(result.current.vixData).toEqual(mockVixMap);
    expect(mockedCache).toHaveBeenCalledWith(mockVixMap, '2 days');
  });

  it('stays unloaded when static also returns null', async () => {
    mockedLoadCached.mockReturnValue(null);
    mockedLoadStatic.mockResolvedValue(null);

    const { result } = renderWith();

    // Give the effect time to resolve
    await waitFor(() => {
      expect(mockedLoadStatic).toHaveBeenCalled();
    });
    expect(result.current.vixDataLoaded).toBe(false);
    expect(result.current.vixDataSource).toBe('');
  });

  // --------------------------------------------------------
  // Date selection / OHLC lookup
  // --------------------------------------------------------
  it('sets vixOHLC when a valid date is selected', async () => {
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'test',
    });

    const { result } = renderWith();

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });

    await waitFor(() => {
      expect(result.current.vixOHLC).toEqual(mockVixMap['2026-03-11']);
    });
  });

  it('sets vixOHLC to null for a date not in the data', async () => {
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'test',
    });

    const { result } = renderWith();

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate('2099-01-01');
    });

    await waitFor(() => {
      expect(result.current.vixOHLC).toBeNull();
    });
  });

  // --------------------------------------------------------
  // Smart OHLC: morning → open, afternoon → close
  // --------------------------------------------------------
  it('uses open for morning (ET) in smart mode', async () => {
    const setVixInput = vi.fn();
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'test',
    });

    const { result } = renderWith({
      setVixInput,
      timeHour: '10',
      timeAmPm: 'AM',
      timezone: 'ET',
    });

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });

    await waitFor(() => {
      expect(setVixInput).toHaveBeenCalledWith('18.50');
    });
  });

  it('uses close for afternoon (ET) in smart mode', async () => {
    const setVixInput = vi.fn();
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'test',
    });

    const { result } = renderWith({
      setVixInput,
      timeHour: '2',
      timeAmPm: 'PM',
      timezone: 'ET',
    });

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });

    await waitFor(() => {
      expect(setVixInput).toHaveBeenCalledWith('19.20');
    });
  });

  it('converts CT to ET via DST-safe helper for smart OHLC', async () => {
    // At steady state (outside the spring-forward DST window), the
    // CT→ET offset is +60 minutes. 12 PM CT → 1 PM ET → etH >= 13 →
    // pick close. The hook now uses `convertCTToET` from
    // src/utils/timezone instead of a hardcoded `+1`, so this test
    // exercises the steady-state path through the shared helper.
    const setVixInput = vi.fn();
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'test',
    });

    const { result } = renderWith({
      setVixInput,
      timeHour: '12',
      timeAmPm: 'PM',
      timezone: 'CT',
    });

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });

    await waitFor(() => {
      expect(setVixInput).toHaveBeenCalledWith('19.20');
    });
  });

  // NOTE: DST-window behavior is exercised directly in
  // src/__tests__/utils/timezone.test.ts against the `convertCTToET`
  // helper. useVixData just consumes that helper, so a DST test here
  // would be redundant AND hard to write without `vi.useFakeTimers`
  // interfering with React Testing Library's `waitFor`. The fix for
  // FE-STATE-004 follow-up in useVixData is the swap from `+ 1` to
  // `convertCTToET(ctH24, 0).hour` at both effect sites — verified
  // by the steady-state CT→ET test above and the helper's own tests.

  // --------------------------------------------------------
  // Explicit OHLC field selection
  // --------------------------------------------------------
  it('applies explicit OHLC field (high) via setVixOHLCField', async () => {
    const setVixInput = vi.fn();
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'test',
    });

    const { result } = renderWith({ setVixInput });

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });

    await waitFor(() => {
      expect(result.current.vixOHLC).toBeTruthy();
    });

    act(() => {
      result.current.setVixOHLCField('high');
    });

    await waitFor(() => {
      expect(setVixInput).toHaveBeenCalledWith('20.10');
    });
  });

  // --------------------------------------------------------
  // File upload
  // --------------------------------------------------------
  it('merges uploaded CSV data and updates source', async () => {
    mockedLoadCached.mockReturnValue(null);
    mockedLoadStatic.mockResolvedValue(null);

    const { result } = renderWith();

    const csvText = 'Date,Open,High,Low,Close\n2026-03-11,18.5,20.1,17.8,19.2';
    const file = new File([csvText], 'vix-history.csv', { type: 'text/csv' });

    const event = {
      target: { files: [file] },
    } as unknown as React.ChangeEvent<HTMLInputElement>;

    await act(async () => {
      await result.current.handleFileUpload(event);
    });

    expect(result.current.vixDataLoaded).toBe(true);
    expect(result.current.vixDataSource).toMatch(/\d+ days/);
    expect(mockedCache).toHaveBeenCalled();
  });

  it('ignores upload when no file is selected', async () => {
    const { result } = renderWith();

    const event = {
      target: { files: [] },
    } as unknown as React.ChangeEvent<HTMLInputElement>;

    await act(async () => {
      await result.current.handleFileUpload(event);
    });

    // Should remain in initial state
    expect(result.current.vixDataLoaded).toBe(false);
  });

  // --------------------------------------------------------
  // API fallback for dates not in static data
  // --------------------------------------------------------
  describe('API fallback for dates not in static data', () => {
    beforeEach(() => {
      mockedLoadCached.mockReturnValue({
        data: mockVixMap, // only has 2026-03-11 and 2026-03-10
        source: 'test',
      });
    });

    it('fetches /api/vix-ohlc when selected date is absent from static data', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          open: 20.0,
          high: 21.5,
          low: 19.5,
          close: 21.0,
          count: 2,
        }),
      } as Response);

      const { result } = renderWith();

      await waitFor(() => expect(result.current.vixDataLoaded).toBe(true));

      act(() => {
        result.current.setSelectedDate('2026-03-26'); // not in mockVixMap
      });

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith(
          '/api/vix-ohlc?date=2026-03-26',
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
      });

      await waitFor(() => {
        expect(result.current.vixOHLC).toEqual({
          open: 20.0,
          high: 21.5,
          low: 19.5,
          close: 21.0,
        });
      });

      fetchSpy.mockRestore();
    });

    it('leaves vixOHLC null when API returns count 0', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          open: null,
          high: null,
          low: null,
          close: null,
          count: 0,
        }),
      } as Response);

      const { result } = renderWith();

      await waitFor(() => expect(result.current.vixDataLoaded).toBe(true));

      act(() => {
        result.current.setSelectedDate('2099-01-01');
      });

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalled();
      });

      await waitFor(() => {
        expect(result.current.vixOHLC).toBeNull();
      });

      fetchSpy.mockRestore();
    });

    it('leaves vixOHLC null when API fetch fails', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: false,
        status: 401,
      } as Response);

      const { result } = renderWith();

      await waitFor(() => expect(result.current.vixDataLoaded).toBe(true));

      act(() => {
        result.current.setSelectedDate('2026-03-26');
      });

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalled();
      });
      // Let the response chain finish, so "not captured" means something.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(result.current.vixOHLC).toBeNull();
      // A non-2xx reply returns null; it is not an error to report.
      expect(mockedCapture).not.toHaveBeenCalled();

      fetchSpy.mockRestore();
    });

    it('reports a thrown error whose message contains "401" instead of swallowing it', async () => {
      // A truncated 200 body fails JSON parsing with the offset in the
      // message. It is a real failure, not an HTTP status.
      const parseError = new SyntaxError(
        'Unterminated string in JSON at position 401',
      );
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => {
          throw parseError;
        },
      } as unknown as Response);

      const { result } = renderWith();

      await waitFor(() => expect(result.current.vixDataLoaded).toBe(true));

      act(() => {
        result.current.setSelectedDate('2026-03-26');
      });

      await waitFor(() => {
        expect(mockedCapture).toHaveBeenCalledWith(
          parseError,
          expect.objectContaining({
            tags: { context: 'vix_ohlc_fetch' },
          }),
        );
      });
      expect(result.current.vixOHLC).toBeNull();

      fetchSpy.mockRestore();
    });

    // /api/vix-ohlc samples the snapshots saved that day. The date's own
    // candles (written through setVixOHLC by App's history fallback) cover
    // the session, so the API's late answer must not replace them, today's
    // included. It only fills an empty slot.
    describe('an OHLC already set while the API answer is in flight', () => {
      const candleOHLC = { open: 19, high: 22, low: 18, close: 20 };
      const apiOHLC = { open: 20.0, high: 21.5, low: 19.5, close: 21.0 };

      /** Select `date`, set `candleOHLC` mid-flight, then let the API answer. */
      async function answerAfterCandles(date: string) {
        let answer: (r: Response) => void = () => {};
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValue(
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
        );
        const view = renderWith();
        await waitFor(() =>
          expect(view.result.current.vixDataLoaded).toBe(true),
        );
        act(() => {
          view.result.current.setSelectedDate(date);
        });
        await waitFor(() => {
          expect(fetchSpy).toHaveBeenCalledWith(
            `/api/vix-ohlc?date=${date}`,
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
          );
        });
        act(() => {
          view.result.current.setVixOHLC(candleOHLC);
        });
        await act(async () => {
          answer({
            ok: true,
            json: async () => ({ ...apiOHLC, count: 2 }),
          } as Response);
        });
        fetchSpy.mockRestore();
        return view.result.current.vixOHLC;
      }

      it.each([
        ['a past date', '2026-03-26'],
        ['today', getETToday()],
      ])("keeps %s's candles", async (_label, date) => {
        expect(await answerAfterCandles(date)).toBe(candleOHLC);
      });
    });

    it('does NOT fetch when date IS in static data', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('network'));

      const { result } = renderWith();

      await waitFor(() => expect(result.current.vixDataLoaded).toBe(true));

      // Clear any fetch calls made for the initial selectedDate (today's date,
      // which may not be in mockVixMap) before testing our assertion.
      fetchSpy.mockClear();

      act(() => {
        result.current.setSelectedDate('2026-03-11'); // IS in mockVixMap
      });

      await waitFor(() => {
        expect(result.current.vixOHLC).toEqual(mockVixMap['2026-03-11']);
      });

      expect(fetchSpy).not.toHaveBeenCalled();

      fetchSpy.mockRestore();
    });
  });

  // --------------------------------------------------------
  // Direct IV mode: today's VIX field is the live quote's (useAutoFill);
  // a past date's is the date's own daily VIX, for regime analysis
  // --------------------------------------------------------
  it('does not call setVixInput in direct IV mode on today', async () => {
    const today = getETToday();
    const todayOHLC = { open: 15, high: 16, low: 14, close: 15.5 };
    const setVixInput = vi.fn();
    mockedLoadCached.mockReturnValue({
      data: { ...mockVixMap, [today]: todayOHLC },
      source: 'test',
    });

    const { result } = renderWith({ setVixInput, ivMode: 'direct' });

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate(today);
    });

    await waitFor(() => {
      expect(result.current.vixOHLC).toEqual(todayOHLC);
    });

    expect(setVixInput).not.toHaveBeenCalled();
  });

  it("fills a past date's daily VIX in direct IV mode", async () => {
    const setVixInput = vi.fn();
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'test',
    });

    const { result } = renderWith({ setVixInput, ivMode: 'direct' });

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });

    // 10 AM ET: the open.
    await waitFor(() => {
      expect(setVixInput).toHaveBeenCalledWith('18.50');
    });
  });

  it("fills a past date's daily VIX in direct IV mode once the API answers for it", async () => {
    const setVixInput = vi.fn();
    mockedLoadCached.mockReturnValue({
      data: mockVixMap,
      source: 'test',
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        open: 20.0,
        high: 21.5,
        low: 19.5,
        close: 21.0,
        count: 2,
      }),
    } as Response);

    const { result } = renderWith({ setVixInput, ivMode: 'direct' });

    await waitFor(() => {
      expect(result.current.vixDataLoaded).toBe(true);
    });

    act(() => {
      result.current.setSelectedDate('2026-03-26'); // not in mockVixMap
    });

    await waitFor(() => {
      expect(setVixInput).toHaveBeenCalledWith('20.00');
    });

    fetchSpy.mockRestore();
  });

  // --------------------------------------------------------
  // A day whose open or close is null still publishes its OHLC, but fills no
  // VIX input from the missing field
  // --------------------------------------------------------
  describe('null open or close', () => {
    /** Pick `date`, then let every effect (and the API answer) settle. */
    async function pickAndSettle(
      view: ReturnType<typeof renderWith>,
      date: string,
    ) {
      await waitFor(() => expect(view.result.current.vixDataLoaded).toBe(true));
      act(() => {
        view.result.current.setSelectedDate(date);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    it('a static entry with no open (before 1 PM ET) publishes the OHLC and fills nothing', async () => {
      const entry = { open: null, high: 20.1, low: 17.8, close: 19.2 };
      mockedLoadCached.mockReturnValue({
        data: { '2026-03-11': entry },
        source: 't',
      });
      // Today is not in the map, so the hook asks the API for it first.
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue({ ok: false, status: 500 } as Response);
      const setVixInput = vi.fn();

      const view = renderWith({ setVixInput });
      await pickAndSettle(view, '2026-03-11');

      expect(view.result.current.vixOHLC).toEqual(entry);
      expect(setVixInput).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it('an API answer with no open or close publishes the OHLC and fills nothing (smart field)', async () => {
      mockedLoadCached.mockReturnValue({ data: mockVixMap, source: 'test' });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          open: null,
          high: 21.5,
          low: 19.5,
          close: null,
          count: 2,
        }),
      } as Response);
      const setVixInput = vi.fn();

      const view = renderWith({ setVixInput });
      await pickAndSettle(view, '2026-03-26');

      expect(view.result.current.vixOHLC).toEqual({
        open: null,
        high: 21.5,
        low: 19.5,
        close: null,
      });
      expect(setVixInput).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it('an explicit field that is null fills nothing, and the smart fill before it stands', async () => {
      mockedLoadCached.mockReturnValue({ data: mockVixMap, source: 'test' });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          open: 20,
          high: null,
          low: 19.5,
          close: 21,
          count: 2,
        }),
      } as Response);
      const setVixInput = vi.fn();

      const view = renderWith({ setVixInput });
      await pickAndSettle(view, '2026-03-26');
      // The smart pick (10 AM ET: the open) filled the input. The mocked
      // answer also lands for today's date first, so count rather than assume.
      const callsBeforeSwitch = setVixInput.mock.calls.length;
      expect(callsBeforeSwitch).toBeGreaterThan(0);
      expect(setVixInput.mock.calls.every(([v]) => v === '20.00')).toBe(true);

      act(() => {
        view.result.current.setVixOHLCField('high');
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      // The high is null, so the switch writes nothing.
      expect(view.result.current.vixOHLCField).toBe('high');
      expect(setVixInput).toHaveBeenCalledTimes(callsBeforeSwitch);
      fetchSpy.mockRestore();
    });
  });

  // --------------------------------------------------------
  // API failures that must not reach Sentry
  // --------------------------------------------------------
  describe('API fallback: aborted and superseded requests', () => {
    beforeEach(() => {
      mockedLoadCached.mockReturnValue({ data: mockVixMap, source: 'test' });
    });

    it('does not capture an AbortError rejection that arrives while the request is still current', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new DOMException('aborted', 'AbortError'));

      const { result } = renderWith();
      await waitFor(() => expect(result.current.vixDataLoaded).toBe(true));
      act(() => {
        result.current.setSelectedDate('2026-03-26');
      });
      await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(mockedCapture).not.toHaveBeenCalled();
      expect(result.current.vixOHLC).toBeNull();
      fetchSpy.mockRestore();
    });

    it('drops the failure of a request superseded by a date change', async () => {
      let rejectFirst: (e: unknown) => void = () => {};
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockReturnValueOnce(
          new Promise<Response>((_resolve, reject) => {
            rejectFirst = reject;
          }),
        )
        .mockResolvedValue({ ok: false, status: 500 } as Response);

      const { result } = renderWith();
      await waitFor(() => expect(result.current.vixDataLoaded).toBe(true));
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      // The date change aborts request 1 and starts request 2.
      act(() => {
        result.current.setSelectedDate('2026-03-27');
      });
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));

      await act(async () => {
        rejectFirst(new Error('late'));
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(mockedCapture).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });
  });

  // --------------------------------------------------------
  // Upload guards
  // --------------------------------------------------------
  describe('file upload guards', () => {
    function uploadEvent(file: File) {
      return {
        target: { files: [file] },
      } as unknown as React.ChangeEvent<HTMLInputElement>;
    }

    it('ignores a file over 10 MB without reading or parsing it', async () => {
      const { result } = renderWith();
      const file = new File(['x'], 'big.csv');
      Object.defineProperty(file, 'size', { value: 10 * 1024 * 1024 + 1 });
      const textSpy = vi.spyOn(file, 'text');

      await act(async () => {
        await result.current.handleFileUpload(uploadEvent(file));
      });

      expect(textSpy).not.toHaveBeenCalled();
      expect(parseVixCSV).not.toHaveBeenCalled();
      expect(mockedCache).not.toHaveBeenCalled();
      expect(result.current.vixDataLoaded).toBe(false);
    });

    it('a file that parses to no rows changes nothing', async () => {
      vi.mocked(parseVixCSV).mockReturnValueOnce({});
      const { result } = renderWith();
      const file = new File(['Date,Open,High,Low,Close\n'], 'empty.csv');

      await act(async () => {
        await result.current.handleFileUpload(uploadEvent(file));
      });

      expect(parseVixCSV).toHaveBeenCalledTimes(1);
      expect(mockedCache).not.toHaveBeenCalled();
      expect(result.current.vixDataSource).toBe('');
      expect(result.current.vixDataLoaded).toBe(false);
    });

    it('counts, merges and caches only the rows with a valid date', async () => {
      // Real parser for this one call: the label counts the parser's keys, so
      // a footer or malformed date row must never reach it.
      const actual = await vi.importActual<
        typeof import('../../utils/csvParser')
      >('../../utils/csvParser');
      vi.mocked(parseVixCSV).mockImplementationOnce(actual.parseVixCSV);
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue({ ok: false, status: 404 } as Response);
      const { result } = renderWith();
      const csv = [
        'Date,Open,High,Low,Close',
        '2026-03-11,18.5,20.1,17.8,19.2',
        '03/11,1,2,3,4',
        'Total,,,,',
      ].join('\n');

      await act(async () => {
        await result.current.handleFileUpload(
          uploadEvent(new File([csv], 'vix.csv')),
        );
      });

      const valid = { open: 18.5, high: 20.1, low: 17.8, close: 19.2 };
      expect(result.current.vixDataSource).toBe('1 days');
      expect(result.current.vixData).toEqual({ '2026-03-11': valid });
      expect(mockedCache).toHaveBeenCalledWith(
        { '2026-03-11': valid },
        '1 days',
      );
      fetchSpy.mockRestore();
    });
  });
});
