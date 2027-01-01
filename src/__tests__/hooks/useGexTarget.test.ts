import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useGexTarget } from '../../hooks/useGexTarget';
import type { SPXCandle } from '../../hooks/useGexTarget';
import { POLL_INTERVALS } from '../../constants';
import type {
  StrikeScore,
  TargetScore,
  MagnetFeatures,
  ComponentScores,
} from '../../utils/gex-target';

// -- Mocks

vi.mock('../../utils/auth', () => ({
  checkIsOwner: vi.fn(() => true),
}));

import { checkIsOwner } from '../../utils/auth';

const emptyResponse = {
  availableDates: [],
  date: null,
  timestamps: [],
  timestamp: null,
  spot: null,
  oi: null,
  vol: null,
  dir: null,
  candles: [],
  previousClose: null,
  snapshots: [],
};

const mockFetch = vi.fn().mockResolvedValue({
  ok: true,
  json: async () => emptyResponse,
});
vi.stubGlobal('fetch', mockFetch);

// -- Helpers

function makeFeatures(overrides: Partial<MagnetFeatures> = {}): MagnetFeatures {
  return {
    strike: 5800,
    spot: 5795,
    distFromSpot: 5,
    gexDollars: 1_000_000_000,
    callGexDollars: 600_000_000,
    putGexDollars: 400_000_000,
    callDelta: null,
    putDelta: null,
    deltaGex_1m: 10_000_000,
    deltaGex_5m: 50_000_000,
    deltaGex_20m: 150_000_000,
    deltaGex_60m: 300_000_000,
    prevGexDollars_1m: 990_000_000,
    prevGexDollars_5m: 950_000_000,
    prevGexDollars_10m: 930_000_000,
    prevGexDollars_15m: 900_000_000,
    prevGexDollars_20m: 850_000_000,
    prevGexDollars_60m: 700_000_000,
    deltaPct_1m: 0.01,
    deltaPct_5m: 0.053,
    deltaPct_20m: 0.18,
    deltaPct_60m: 0.43,
    callRatio: 0.2,
    charmNet: 1e7,
    deltaNet: 5e8,
    vannaNet: 1e7,
    minutesAfterNoonCT: 60,
    ...overrides,
  };
}

function makeComponents(
  overrides: Partial<ComponentScores> = {},
): ComponentScores {
  return {
    flowConfluence: 0.6,
    priceConfirm: 0.4,
    charmScore: 0.3,
    dominance: 0.7,
    clarity: 0.8,
    proximity: 0.9,
    ...overrides,
  };
}

function makeStrike(overrides: Partial<StrikeScore> = {}): StrikeScore {
  return {
    strike: 5800,
    features: makeFeatures(),
    components: makeComponents(),
    finalScore: 0.55,
    tier: 'HIGH',
    wallSide: 'CALL',
    rankByScore: 1,
    rankBySize: 2,
    isTarget: true,
    ...overrides,
  };
}

function makeTargetScore(overrides: Partial<TargetScore> = {}): TargetScore {
  const target = makeStrike();
  return {
    target,
    leaderboard: [target],
    ...overrides,
  };
}

function makeCandle(overrides: Partial<SPXCandle> = {}): SPXCandle {
  return {
    open: 5790,
    high: 5800,
    low: 5785,
    close: 5795,
    volume: 12_000,
    datetime: 1_743_609_600_000,
    ...overrides,
  };
}

interface SnapshotOptions {
  timestamp: string;
  timestamps: string[];
  availableDates?: string[];
  oi?: TargetScore | null;
  vol?: TargetScore | null;
  dir?: TargetScore | null;
  candles?: SPXCandle[];
  previousClose?: number | null;
  spot?: number | null;
  date?: string;
}

/** Local copy for mockBulkSnapshot helper. */
interface BulkSnapshot {
  timestamp: string;
  spot: number | null;
  oi: TargetScore | null;
  vol: TargetScore | null;
  dir: TargetScore | null;
}

function mockBulkSnapshot(
  opts: SnapshotOptions & {
    extraSnapshots?: Array<{
      timestamp: string;
      oi?: TargetScore;
      vol?: TargetScore;
      dir?: TargetScore;
    }>;
  },
) {
  const date = opts.date ?? opts.timestamp.slice(0, 10);
  const snapshots: BulkSnapshot[] = [
    ...(opts.extraSnapshots ?? []).map((s) => ({
      timestamp: s.timestamp,
      spot: 5795,
      oi: s.oi ?? null,
      vol: s.vol ?? null,
      dir: s.dir ?? null,
    })),
    {
      timestamp: opts.timestamp,
      spot: opts.spot ?? 5795,
      oi:
        opts.oi ??
        makeTargetScore({
          target: makeStrike(),
          leaderboard: [makeStrike()],
        }),
      vol:
        opts.vol ??
        makeTargetScore({
          target: makeStrike({ strike: 5810 }),
          leaderboard: [makeStrike({ strike: 5810 })],
        }),
      dir:
        opts.dir ??
        makeTargetScore({
          target: makeStrike({ strike: 5820 }),
          leaderboard: [makeStrike({ strike: 5820 })],
        }),
    },
  ];
  return {
    ok: true,
    json: async () => ({
      availableDates: opts.availableDates ?? [date],
      date,
      timestamps: opts.timestamps,
      candles: opts.candles ?? [makeCandle()],
      previousClose: opts.previousClose ?? 5780,
      snapshots,
    }),
  };
}

// -- Lifecycle

// Fixed wall-clock anchor for the suite. Most snapshot mocks use timestamps
// in the 19:58-20:00 UTC range, so anchoring `Date.now()` at 20:00:00 keeps
// them within the hook's 2-minute freshness threshold and makes `isLive`
// assertions deterministic. Tests that exercise staleness can advance the
// clock past this anchor.
const TEST_NOW = new Date('2026-04-02T20:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(TEST_NOW);
  mockFetch.mockReset().mockResolvedValue({
    ok: true,
    json: async () => emptyResponse,
  });
  vi.mocked(checkIsOwner).mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();

  vi.stubGlobal('fetch', mockFetch);
});

// ============================================================
// INITIAL STATE
// ============================================================

describe('useGexTarget: initial state', () => {
  it('returns empty payload initially', async () => {
    const { result } = renderHook(() => useGexTarget(true));

    await act(async () => {});

    expect(result.current.oi).toBeNull();
    expect(result.current.vol).toBeNull();
    expect(result.current.dir).toBeNull();
    expect(result.current.candles).toEqual([]);
    expect(result.current.availableDates).toEqual([]);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('starts in loading state', () => {
    const { result } = renderHook(() => useGexTarget(true));
    expect(result.current.loading).toBe(true);
  });
});

// ============================================================
// FETCHING
// ============================================================

describe('useGexTarget: fetching', () => {
  it('fetches on mount with the seeded date', async () => {
    renderHook(() => useGexTarget(true));

    await act(async () => {});

    expect(mockFetch).toHaveBeenCalledTimes(1);
    // TEST_NOW = 2026-04-02T20:00:00Z -> todayET = 2026-04-02.
    // Initial fetch is now a bulk request (?all=true).
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/gex-target-history?date=2026-04-02&all=true',
      {
        credentials: 'same-origin',
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('populates the three-mode payload from the response', async () => {
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:59:00Z'],
        oi: makeTargetScore({
          target: makeStrike({ strike: 5700, finalScore: 0.6 }),
          leaderboard: [makeStrike({ strike: 5700, finalScore: 0.6 })],
        }),
        vol: makeTargetScore({
          target: makeStrike({ strike: 5800, finalScore: 0.5 }),
          leaderboard: [makeStrike({ strike: 5800, finalScore: 0.5 })],
        }),
        dir: makeTargetScore({
          target: makeStrike({ strike: 5900, finalScore: 0.4 }),
          leaderboard: [makeStrike({ strike: 5900, finalScore: 0.4 })],
        }),
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.oi).not.toBeNull());

    expect(result.current.oi?.target?.strike).toBe(5700);
    expect(result.current.vol?.target?.strike).toBe(5800);
    expect(result.current.dir?.target?.strike).toBe(5900);
    // The three modes are independent -- a good sanity check that the hook
    // isn't accidentally mirroring one slot into another.
    expect(result.current.oi?.target?.strike).not.toBe(
      result.current.vol?.target?.strike,
    );
  });

  it('populates candles, previousClose, spot, and availableDates', async () => {
    const candles = [makeCandle(), makeCandle({ close: 5800 })];
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:59:00Z'],
        candles,
        previousClose: 5755,
        spot: 5799.5,
        availableDates: ['2026-04-01', '2026-04-02'],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.candles).toHaveLength(2));

    expect(result.current.previousClose).toBe(5755);
    expect(result.current.spot).toBe(5799.5);
    expect(result.current.availableDates).toEqual(['2026-04-01', '2026-04-02']);
  });

  it('sets timestamp from the API response', async () => {
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:59:00Z'],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() =>
      expect(result.current.timestamp).toBe('2026-04-02T19:59:00Z'),
    );
  });
});

// ============================================================
// EMPTY RESPONSE
// ============================================================

describe('useGexTarget: empty response', () => {
  it('handles an empty-database response without errors', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => emptyResponse,
    });

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.oi).toBeNull();
    expect(result.current.vol).toBeNull();
    expect(result.current.dir).toBeNull();
    expect(result.current.candles).toEqual([]);
    expect(result.current.timestamps).toEqual([]);
    expect(result.current.availableDates).toEqual([]);
    expect(result.current.error).toBeNull();
  });
});

// ============================================================
// POLLING
// ============================================================

describe('useGexTarget: polling', () => {
  it('polls at POLL_INTERVALS.GEX_TARGET interval', async () => {
    renderHook(() => useGexTarget(true));

    await act(async () => {});

    const initialCalls = mockFetch.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET);
    });

    expect(mockFetch.mock.calls.length).toBeGreaterThan(initialCalls);
  });

  it('cleans up interval on unmount', async () => {
    const { unmount } = renderHook(() => useGexTarget(true));

    await act(async () => {});

    const callsAfterMount = mockFetch.mock.calls.length;
    unmount();

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET * 3);
    });

    expect(mockFetch.mock.calls).toHaveLength(callsAfterMount);
  });
});

// ============================================================
// GATING
// ============================================================

describe('useGexTarget: gating', () => {
  it('does not fetch when not owner', async () => {
    vi.mocked(checkIsOwner).mockReturnValue(false);

    renderHook(() => useGexTarget(true));

    await act(async () => {});

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sets loading to false when not owner', async () => {
    vi.mocked(checkIsOwner).mockReturnValue(false);

    const { result } = renderHook(() => useGexTarget(true));

    await act(async () => {});

    expect(result.current.loading).toBe(false);
  });

  it('bulk-loads once but does not poll when market is closed for today', async () => {
    // Today + market closed (weekend, pre-market, post-session): post-session
    // still has the day's snapshots that the user can scrub through, so the
    // bulk load fires on mount. Live polling stays gated separately on
    // marketOpen and never starts ticking. Pre-market / weekend dates return
    // empty snapshot lists from the server and degrade gracefully.
    renderHook(() => useGexTarget(false));

    await act(async () => {});
    const callsAfterMount = mockFetch.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET * 5);
    });

    expect(mockFetch.mock.calls).toHaveLength(callsAfterMount);
  });

  it('sets loading to false when market closed', async () => {
    const { result } = renderHook(() => useGexTarget(false));

    await act(async () => {});

    expect(result.current.loading).toBe(false);
  });
});

// ============================================================
// ERROR HANDLING
// ============================================================

describe('useGexTarget: error handling', () => {
  it('sets error on non-ok response (not 401)', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Internal error' }),
    });

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() =>
      expect(result.current.error).toBe('Failed to load GexTarget data'),
    );
  });

  it('does not set error on 401 response', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Not authenticated' }),
    });

    const { result } = renderHook(() => useGexTarget(true));

    await act(async () => {});

    expect(result.current.error).toBeNull();
  });

  it('sets error on network failure', async () => {
    mockFetch.mockRejectedValue(new Error('Network error'));

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.error).toBe('Network error'));
  });
});

// ============================================================
// BACKTEST MODE (a picked past date)
// ============================================================

describe('useGexTarget: backtest mode', () => {
  it('fetches with date param when a past date is picked and does not poll', async () => {
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-03-28T15:00:00Z',
        timestamps: ['2026-03-28T15:00:00Z'],
        date: '2026-03-28',
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    // Mounting fetched today. Count from the pick.
    mockFetch.mockClear();
    act(() => {
      result.current.setSelectedDate('2026-03-28');
    });

    await act(async () => {});

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const url = mockFetch.mock.calls[0]?.[0] as string;
    expect(url).toContain('?date=2026-03-28');
    expect(url).toContain('&all=true');

    // No polling on a past date.
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET * 3);
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('returns strikes from the backtest date and reports isLive=false', async () => {
    // Mounting fetches today and gets the default empty response, so the 5750
    // strike can only come from the picked date's own fetch.
    const { result } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-03-28T15:00:00Z',
        timestamps: ['2026-03-28T15:00:00Z'],
        date: '2026-03-28',
        oi: makeTargetScore({
          target: makeStrike({ strike: 5750 }),
          leaderboard: [makeStrike({ strike: 5750 })],
        }),
      }),
    );
    act(() => {
      result.current.setSelectedDate('2026-03-28');
    });

    await waitFor(() => expect(result.current.oi?.target?.strike).toBe(5750));

    expect(result.current.loading).toBe(false);
    expect(result.current.isLive).toBe(false);
  });
});

// ============================================================
// SCRUB CONTROLS
// ============================================================

describe('useGexTarget: scrub controls', () => {
  it('exposes timestamps from the API response', async () => {
    const ts = ['2026-04-02T19:58:00Z', '2026-04-02T19:59:00Z'];
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({ timestamp: '2026-04-02T19:59:00Z', timestamps: ts }),
    );

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.timestamps).toEqual(ts));
    expect(result.current.isLive).toBe(true);
  });

  it('canScrubPrev is true when at least one earlier snapshot exists', async () => {
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:58:00Z', '2026-04-02T19:59:00Z'],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.canScrubPrev).toBe(true));
    // canScrubNext is false on live with no scrub set.
    expect(result.current.canScrubNext).toBe(false);
  });

  it('scrubPrev updates state from cache without fetching', async () => {
    // The bulk response includes TWO snapshots: an earlier one at 19:57 and
    // the latest at 19:59. After mount, scrubbing back should serve the
    // 19:58 timestamp instantly from the in-memory cache -- no extra fetch.
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: [
          '2026-04-02T19:57:00Z',
          '2026-04-02T19:58:00Z',
          '2026-04-02T19:59:00Z',
        ],
        oi: makeTargetScore({
          target: makeStrike({ strike: 5800 }),
          leaderboard: [makeStrike({ strike: 5800 })],
        }),
        extraSnapshots: [
          {
            timestamp: '2026-04-02T19:57:00Z',
            oi: makeTargetScore({
              target: makeStrike({ strike: 5750 }),
              leaderboard: [makeStrike({ strike: 5750 })],
            }),
          },
          {
            timestamp: '2026-04-02T19:58:00Z',
            oi: makeTargetScore({
              target: makeStrike({ strike: 5750 }),
              leaderboard: [makeStrike({ strike: 5750 })],
            }),
          },
        ],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.oi?.target?.strike).toBe(5800));

    const fetchCalls = mockFetch.mock.calls.length;

    act(() => {
      result.current.scrubPrev();
    });

    // State should flip to the cached 19:58 snapshot's oi (strike 5750)
    await waitFor(() => expect(result.current.oi?.target?.strike).toBe(5750));

    // No new fetch should have fired -- served from cache
    expect(mockFetch.mock.calls).toHaveLength(fetchCalls);
    expect(result.current.isLive).toBe(false);
    expect(result.current.isScrubbed).toBe(true);
  });

  it('scrubPrev falls back to fetch on cache miss', async () => {
    // Bulk response only has ONE snapshot (19:59). The timestamp list
    // includes 19:58 but no bulk snapshot for it -- cache miss forces a fetch.
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:58:00Z', '2026-04-02T19:59:00Z'],
        extraSnapshots: [],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.loading).toBe(false));

    const fetchCalls = mockFetch.mock.calls.length;

    act(() => {
      result.current.scrubPrev();
    });

    // A new fetch should fire for the missing timestamp
    await waitFor(() =>
      expect(mockFetch.mock.calls).toHaveLength(fetchCalls + 1),
    );
    const scrubUrl = mockFetch.mock.calls[fetchCalls]?.[0] as string;
    expect(scrubUrl).toContain('ts=2026-04-02T19%3A58%3A00Z');
  });

  it('scrubNext from a scrubbed position resumes live at the end', async () => {
    const ts = ['2026-04-02T19:58:00Z', '2026-04-02T19:59:00Z'];
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({ timestamp: '2026-04-02T19:59:00Z', timestamps: ts }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.timestamps).toEqual(ts));

    act(() => {
      result.current.scrubPrev();
    });
    await waitFor(() => expect(result.current.isLive).toBe(false));

    act(() => {
      result.current.scrubNext();
    });
    await waitFor(() => expect(result.current.isLive).toBe(true));
  });

  it('scrubPrev is a no-op when no history exists', async () => {
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({ timestamp: '2026-04-02T19:59:00Z', timestamps: [] }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.timestamps).toEqual([]));

    const callsBefore = mockFetch.mock.calls.length;
    act(() => {
      result.current.scrubPrev();
    });
    await act(async () => {});
    expect(result.current.isScrubbed).toBe(false);
    expect(mockFetch.mock.calls).toHaveLength(callsBefore);
  });

  it('visibleCandles filters candles to the scrub timestamp', async () => {
    // Three candles at 1-minute intervals. Two snapshots in the bulk cache:
    // one at candle-2's time, one at candle-3's time (latest).
    const dt1 = 1_743_606_000_000;
    const dt2 = 1_743_606_060_000;
    const dt3 = 1_743_606_120_000;
    const ts1 = new Date(dt1).toISOString();
    const ts2 = new Date(dt2).toISOString();
    const ts3 = new Date(dt3).toISOString();

    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: ts3,
        timestamps: [ts1, ts2, ts3],
        candles: [
          makeCandle({ datetime: dt1 }),
          makeCandle({ datetime: dt2 }),
          makeCandle({ datetime: dt3 }),
        ],
        extraSnapshots: [{ timestamp: ts2 }],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.loading).toBe(false));

    // In live mode all three candles are visible
    expect(result.current.visibleCandles).toHaveLength(3);

    // Scrub back to ts2 -- only candles 1 and 2 should be visible
    act(() => {
      result.current.scrubPrev();
    });
    await waitFor(() => expect(result.current.isScrubbed).toBe(true));

    expect(result.current.visibleCandles).toHaveLength(2);
    expect(result.current.visibleCandles.every((c) => c.datetime <= dt2)).toBe(
      true,
    );
  });
});

// ============================================================
// SCRUB LIVE
// ============================================================

describe('useGexTarget: scrubLive', () => {
  it('scrubLive clears scrub state and resumes polling', async () => {
    const ts = ['2026-04-02T19:58:00Z', '2026-04-02T19:59:00Z'];
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({ timestamp: '2026-04-02T19:59:00Z', timestamps: ts }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.timestamps).toEqual(ts));

    act(() => {
      result.current.scrubPrev();
    });
    await waitFor(() => expect(result.current.isLive).toBe(false));

    act(() => {
      result.current.scrubLive();
    });
    await waitFor(() => expect(result.current.isLive).toBe(true));

    const callsAfterResume = mockFetch.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET);
    });
    expect(mockFetch.mock.calls.length).toBeGreaterThan(callsAfterResume);
  });

  it('scrubLive resets selectedDate back to today when viewing a past date', async () => {
    // Mounting fetches today and gets the default empty response, so the one
    // timestamp can only come from the picked date's own fetch.
    const { result } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2020-01-02T15:00:00Z',
        timestamps: ['2020-01-02T15:00:00Z'],
        date: '2020-01-02',
      }),
    );
    act(() => {
      result.current.setSelectedDate('2020-01-02');
    });
    await waitFor(() => expect(result.current.timestamps).toHaveLength(1));
    expect(result.current.selectedDate).toBe('2020-01-02');
    expect(result.current.isLive).toBe(false);

    // Click "Live" -- date should snap back to today (2026-04-02 per
    // TEST_NOW) and polling should resume.
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:30Z',
        timestamps: ['2026-04-02T19:59:30Z'],
      }),
    );
    act(() => {
      result.current.scrubLive();
    });

    await waitFor(() => expect(result.current.selectedDate).toBe('2026-04-02'));
    await waitFor(() => expect(result.current.isLive).toBe(true));
  });
});

// ============================================================
// LIVE POLLING + WALL-CLOCK FRESHNESS
// ============================================================

describe('useGexTarget: live polling and freshness', () => {
  it('isLive=true when displayed snapshot is within freshness threshold', async () => {
    // Snapshot is 30s old at TEST_NOW (20:00:00) -- within 2-min threshold.
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:30Z',
        timestamps: ['2026-04-02T19:59:30Z'],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.isLive).toBe(true));
  });

  it('isLive=false when displayed snapshot is older than freshness threshold', async () => {
    // Snapshot is 5 minutes old at TEST_NOW -- beyond 2-min threshold. This
    // covers the defense-in-depth path where polling silently fails and
    // the badge must still correctly report BACKTEST instead of lying.
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:55:00Z',
        timestamps: ['2026-04-02T19:55:00Z'],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.timestamps).toHaveLength(1));

    expect(result.current.isLive).toBe(false);
    expect(result.current.isScrubbed).toBe(false);
  });

  it('isLive flips from true to false as the wall clock advances past staleness', async () => {
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:30Z',
        timestamps: ['2026-04-02T19:59:30Z'],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.isLive).toBe(true));

    // Advance 3 minutes. Polling fires (refetches the same stale snapshot)
    // and the wall-clock ticker fires (re-snapping `nowMs`). The freshness
    // check should now flip to false because (now - timestamp) > 2 min.
    await act(async () => {
      vi.advanceTimersByTime(3 * 60 * 1000);
    });

    await waitFor(() => expect(result.current.isLive).toBe(false));
    expect(result.current.isScrubbed).toBe(false);
  });

  it('does not poll on a past date (backtest mode)', async () => {
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2020-01-02T15:00:00Z',
        timestamps: ['2020-01-02T15:00:00Z'],
        date: '2020-01-02',
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    // Mounting fetched today. Count from the pick.
    mockFetch.mockClear();
    act(() => {
      result.current.setSelectedDate('2020-01-02');
    });

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET * 5);
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

// ============================================================
// REFRESH
// ============================================================

describe('useGexTarget: refresh', () => {
  it('refresh() triggers a new fetch', async () => {
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:59:00Z'],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    const callsBefore = mockFetch.mock.calls.length;
    act(() => {
      result.current.refresh();
    });

    await waitFor(() =>
      expect(mockFetch.mock.calls.length).toBeGreaterThan(callsBefore),
    );
  });

  it('refresh() when scrubbed sends the scrub timestamp', async () => {
    const ts = ['2026-04-02T19:58:00Z', '2026-04-02T19:59:00Z'];
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ts,
        extraSnapshots: [{ timestamp: '2026-04-02T19:58:00Z' }],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.timestamps).toEqual(ts));

    act(() => {
      result.current.scrubPrev();
    });
    await waitFor(() => expect(result.current.isScrubbed).toBe(true));

    const callsBefore = mockFetch.mock.calls.length;
    act(() => {
      result.current.refresh();
    });

    await waitFor(() =>
      expect(mockFetch.mock.calls.length).toBeGreaterThan(callsBefore),
    );
    const refreshUrl = mockFetch.mock.calls.at(-1)![0] as string;
    expect(refreshUrl).toContain('all=true');
  });
});

// ============================================================
// OPENING STRIKES
// ============================================================

describe('useGexTarget: opening strikes', () => {
  it('derives openingCallStrike and openingPutStrike from first snapshot leaderboard', async () => {
    // Largest |callGexDollars| → Call Wall; largest |putGexDollars| → Put Wall.
    const callDominantStrike = makeStrike({
      strike: 5900,
      features: makeFeatures({
        callGexDollars: 900_000_000,
        putGexDollars: 100_000_000,
      }),
    });
    const putDominantStrike = makeStrike({
      strike: 5600,
      features: makeFeatures({
        callGexDollars: 50_000_000,
        putGexDollars: 800_000_000,
      }),
    });
    const neutralStrike = makeStrike({
      strike: 5750,
      features: makeFeatures({
        callGexDollars: 200_000_000,
        putGexDollars: 200_000_000,
      }),
    });

    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        availableDates: ['2026-04-02'],
        date: '2026-04-02',
        timestamps: ['2026-04-02T19:59:00Z'],
        candles: [],
        previousClose: null,
        snapshots: [
          {
            timestamp: '2026-04-02T19:59:00Z',
            spot: 5795,
            oi: {
              target: callDominantStrike,
              leaderboard: [
                callDominantStrike,
                neutralStrike,
                putDominantStrike,
              ],
            },
            vol: null,
            dir: null,
          },
        ],
      }),
    });

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.openingCallStrike).toBe(5900));
    expect(result.current.openingPutStrike).toBe(5600);
  });

  it('sets openingCallStrike and openingPutStrike to null when first snapshot has no oi leaderboard', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        availableDates: ['2026-04-02'],
        date: '2026-04-02',
        timestamps: ['2026-04-02T19:59:00Z'],
        candles: [],
        previousClose: null,
        snapshots: [
          {
            timestamp: '2026-04-02T19:59:00Z',
            spot: 5795,
            oi: null,
            vol: null,
            dir: null,
          },
        ],
      }),
    });

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.openingCallStrike).toBeNull();
    expect(result.current.openingPutStrike).toBeNull();
  });

  it('sets openingCallStrike and openingPutStrike to null when snapshots list is empty', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        availableDates: ['2026-04-02'],
        date: '2026-04-02',
        timestamps: [],
        candles: [],
        previousClose: null,
        snapshots: [],
      }),
    });

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.openingCallStrike).toBeNull();
    expect(result.current.openingPutStrike).toBeNull();
  });

  it('sets openingCallStrike and openingPutStrike to null when first snapshot oi leaderboard is empty', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        availableDates: ['2026-04-02'],
        date: '2026-04-02',
        timestamps: ['2026-04-02T19:59:00Z'],
        candles: [],
        previousClose: null,
        snapshots: [
          {
            timestamp: '2026-04-02T19:59:00Z',
            spot: 5795,
            oi: { target: makeStrike(), leaderboard: [] },
            vol: null,
            dir: null,
          },
        ],
      }),
    });

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.openingCallStrike).toBeNull();
    expect(result.current.openingPutStrike).toBeNull();
  });
});

// ============================================================
// SCRUB NEXT — additional branches
// ============================================================

describe('useGexTarget: scrubNext branches', () => {
  it('scrubNext steps forward one position from a mid-list scrub', async () => {
    const ts = [
      '2026-04-02T19:57:00Z',
      '2026-04-02T19:58:00Z',
      '2026-04-02T19:59:00Z',
    ];
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ts,
        extraSnapshots: [
          { timestamp: '2026-04-02T19:57:00Z' },
          { timestamp: '2026-04-02T19:58:00Z' },
        ],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.timestamps).toEqual(ts));

    // Go back 2 steps to 19:57
    act(() => {
      result.current.scrubPrev();
    });
    await waitFor(() => expect(result.current.isScrubbed).toBe(true));

    act(() => {
      result.current.scrubPrev();
    });
    await waitFor(() =>
      expect(result.current.timestamp).toBe('2026-04-02T19:57:00Z'),
    );

    // Step forward one — should land on 19:58, not clear scrub
    act(() => {
      result.current.scrubNext();
    });
    await waitFor(() =>
      expect(result.current.timestamp).toBe('2026-04-02T19:58:00Z'),
    );
    expect(result.current.isScrubbed).toBe(true);
  });

  it('scrubNext clears scrub when at second-to-last or beyond', async () => {
    const ts = ['2026-04-02T19:58:00Z', '2026-04-02T19:59:00Z'];
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ts,
        extraSnapshots: [{ timestamp: '2026-04-02T19:58:00Z' }],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.timestamps).toEqual(ts));

    // Scrub back to 19:58 (idx=0, second-to-last when list has 2 entries)
    act(() => {
      result.current.scrubPrev();
    });
    await waitFor(() => expect(result.current.isScrubbed).toBe(true));

    // scrubNext: idx=0, timestamps.length-2=0, so 0 >= 0 → clears scrub
    act(() => {
      result.current.scrubNext();
    });
    await waitFor(() => expect(result.current.isScrubbed).toBe(false));
    expect(result.current.isLive).toBe(true);
  });
});

// ============================================================
// STALE-RESPONSE RACE (AUD-M15)
// ============================================================

describe('useGexTarget: stale-response supersede guard', () => {
  it('a slow superseded response does not overwrite a newer selection', async () => {
    // Scenario: the initial (today) bulk request hangs in flight. The user
    // then scrubs to a past date, which issues a NEW bulk request that
    // resolves first with the past date's data. When the slow today-request
    // finally resolves, its data must be DROPPED — not clobber the past
    // date already on screen.
    const TODAY = '2026-04-02';
    const PAST = '2026-03-28';

    // Deferred control for the first (today) request.
    let resolveToday!: (value: ReturnType<typeof mockBulkSnapshot>) => void;
    const todayPromise = new Promise<ReturnType<typeof mockBulkSnapshot>>(
      (resolve) => {
        resolveToday = resolve;
      },
    );

    const todayResponse = mockBulkSnapshot({
      timestamp: `${TODAY}T19:59:00Z`,
      timestamps: [`${TODAY}T19:59:00Z`],
      date: TODAY,
      oi: makeTargetScore({
        target: makeStrike({ strike: 9999 }),
        leaderboard: [makeStrike({ strike: 9999 })],
      }),
    });
    const pastResponse = mockBulkSnapshot({
      timestamp: `${PAST}T15:00:00Z`,
      timestamps: [`${PAST}T15:00:00Z`],
      date: PAST,
      oi: makeTargetScore({
        target: makeStrike({ strike: 5750 }),
        leaderboard: [makeStrike({ strike: 5750 })],
      }),
    });

    // 1st call (today, on mount) -> hangs. 2nd call (past, on date change)
    // -> resolves immediately.
    mockFetch
      .mockReset()
      .mockReturnValueOnce(todayPromise)
      .mockResolvedValue(pastResponse);

    const { result } = renderHook(() => useGexTarget(true));

    // Initial today request is in flight (not yet resolved).
    await act(async () => {});
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // User scrubs to a past date -> supersedes the today request.
    act(() => {
      result.current.setSelectedDate(PAST);
    });

    // The past-date request resolves and paints the screen.
    await waitFor(() => expect(result.current.oi?.target?.strike).toBe(5750));
    expect(result.current.selectedDate).toBe(PAST);

    // NOW the slow today-request finally resolves. Its data is superseded.
    await act(async () => {
      resolveToday(todayResponse);
      await todayPromise;
    });

    // The stale today-response must NOT have clobbered the past date's data.
    expect(result.current.oi?.target?.strike).toBe(5750);
    expect(result.current.oi?.target?.strike).not.toBe(9999);
    expect(result.current.selectedDate).toBe(PAST);
  });
});

// ============================================================
// CT FORMATTER HOIST (AUD-M22)
// ============================================================

describe('useGexTarget: hoisted CT session formatter', () => {
  it('does not construct a new Intl.DateTimeFormat per candle', async () => {
    // The session-filter formatter is built once at module scope. Processing
    // a full response of candles must therefore trigger ZERO new
    // `Intl.DateTimeFormat` constructions — the regression we are pinning is
    // a fresh formatter per candle (~390/response, every 60s poll).
    const ctorSpy = vi.spyOn(globalThis.Intl, 'DateTimeFormat');

    // Many candles across the CT session and outside it (some filtered out),
    // so the filter loop runs over every one.
    const baseDt = new Date('2026-04-02T14:00:00Z').getTime(); // 9:00 AM CT
    const candles = Array.from({ length: 50 }, (_, i) =>
      makeCandle({ datetime: baseDt + i * 60_000 }),
    );

    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:59:00Z'],
        candles,
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() =>
      expect(result.current.candles.length).toBeGreaterThan(0),
    );

    // Filtering 50 candles created no new formatters (it reuses the hoisted
    // module-scope instance built before this spy was installed).
    expect(ctorSpy).not.toHaveBeenCalled();

    ctorSpy.mockRestore();
  });

  it('hoisted formatter filters candles to the 8:30 AM–3:00 PM CT session', async () => {
    // Correctness of the shared formatter: bars before 8:30 AM CT and at/after
    // 3:00 PM CT are dropped; in-session bars are kept. On 2026-04-02 (CDT,
    // UTC-5): 8:00 AM CT = 13:00Z (drop), 8:30 AM CT = 13:30Z (keep),
    // 2:59 PM CT = 19:59Z (keep), 3:00 PM CT = 20:00Z (drop).
    const at = (utc: string) => new Date(utc).getTime();
    const candles = [
      makeCandle({ datetime: at('2026-04-02T13:00:00Z'), close: 1 }), // 8:00 CT drop
      makeCandle({ datetime: at('2026-04-02T13:30:00Z'), close: 2 }), // 8:30 CT keep
      makeCandle({ datetime: at('2026-04-02T19:59:00Z'), close: 3 }), // 2:59 CT keep
      makeCandle({ datetime: at('2026-04-02T20:00:00Z'), close: 4 }), // 3:00 CT drop
    ];

    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:59:00Z'],
        candles,
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.candles).toHaveLength(2));

    expect(result.current.candles.map((c) => c.close)).toEqual([2, 3]);
  });
});

// ============================================================
// ET MIDNIGHT WHILE THE APP IS OPEN
//
// The panel follows today unless the owner picked another date. Every case
// starts 30 s before an ET midnight; the shared clock's timer is armed for
// 1 s past it, so 31 s lands just after. Owner decision 2026-11-14.
// ============================================================

describe.each([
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
])('useGexTarget: across the $zone midnight', (m) => {
  beforeEach(() => {
    vi.setSystemTime(new Date(m.start));
  });

  async function crossMidnight() {
    await act(async () => {
      vi.advanceTimersByTime(31_000);
    });
  }

  const fetchedUrls = () => mockFetch.mock.calls.map((c) => c[0] as string);

  it('follows the new date and stays today', async () => {
    const { result } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    expect(result.current.selectedDate).toBe(m.night);
    expect(result.current.isToday).toBe(true);
    mockFetch.mockClear();

    await crossMidnight();

    expect(result.current.selectedDate).toBe(m.morning);
    expect(result.current.isToday).toBe(true);
    // The roll bulk-loaded the new date.
    expect(fetchedUrls().at(-1)).toContain(`date=${m.morning}&all=true`);
  });

  it('polls the new date after the roll', async () => {
    renderHook(() => useGexTarget(true));
    await act(async () => {});
    await crossMidnight();
    mockFetch.mockClear();

    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET);
    });

    expect(fetchedUrls()).toHaveLength(1);
    expect(fetchedUrls()[0]).toContain(`date=${m.morning}`);
    expect(fetchedUrls()[0]).not.toContain('all=true');
  });

  it('judges the date today in a render just past midnight, before the clock ticks', async () => {
    const { result, rerender } = renderHook(() => useGexTarget(true));
    await act(async () => {});

    // The wall clock is 0.5 s past midnight; the shared clock's timer (armed
    // for 1 s past it) has not fired, so the date is still the night's. A
    // render now must judge it today by the same clock, not by the wall clock.
    act(() => {
      vi.setSystemTime(new Date(Date.parse(m.start) + 30_500));
    });
    rerender();

    expect(result.current.selectedDate).toBe(m.night);
    expect(result.current.isToday).toBe(true);
  });

  it('keeps a picked past date, and does not refetch or poll it', async () => {
    const { result } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });
    await act(async () => {});
    expect(result.current.selectedDate).toBe('2026-03-11');
    mockFetch.mockClear();

    await crossMidnight();
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET * 3);
    });

    expect(result.current.selectedDate).toBe('2026-03-11');
    expect(result.current.isToday).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('LIVE from a past date goes back to following today', async () => {
    const { result } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });
    await act(async () => {});
    expect(result.current.isToday).toBe(false);

    act(() => {
      result.current.scrubLive();
    });
    await act(async () => {});

    expect(result.current.selectedDate).toBe(m.night);
    expect(result.current.isToday).toBe(true);
    expect(fetchedUrls().at(-1)).toContain(`date=${m.night}&all=true`);

    // It is following, not pinned to the night's string.
    await crossMidnight();
    expect(result.current.selectedDate).toBe(m.morning);
    expect(result.current.isToday).toBe(true);
  });

  it('keeps the same scrubLive function across renders', async () => {
    const { result, rerender } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    const before = result.current.scrubLive;

    rerender();
    await crossMidnight();

    expect(result.current.scrubLive).toBe(before);
  });

  // -- A scrub pin from another date.
  // When the date changes while a snapshot is pinned, the commit that carries
  // the new date still holds the old pin and an emptied cache. The scrub
  // effect must not fetch that pin for the new date: the request aborts the
  // new date's bulk load, which nothing restarts, leaving the cache empty and
  // the opening walls on the old day.

  /** Each day has a distinct call wall, so a stale day shows in the walls. */
  const WALLS: Record<string, number> = {
    [m.night]: 5800,
    [m.morning]: 5900,
    '2026-03-11': 5700,
  };

  function mockDays() {
    mockFetch.mockImplementation(async (url: string) => {
      const date = new URL(url, 'http://localhost').searchParams.get('date');
      const callWall = WALLS[date ?? ''] ?? 5000;
      const first = `${date}T15:00:00Z`;
      const last = `${date}T15:01:00Z`;
      const walls = makeTargetScore({
        leaderboard: [
          makeStrike({
            strike: callWall,
            features: makeFeatures({
              callGexDollars: 900_000_000,
              putGexDollars: 10_000_000,
            }),
          }),
          makeStrike({
            strike: callWall - 100,
            features: makeFeatures({
              callGexDollars: 10_000_000,
              putGexDollars: 900_000_000,
            }),
          }),
        ],
      });
      return mockBulkSnapshot({
        timestamp: last,
        timestamps: [first, last],
        date: date ?? '',
        extraSnapshots: [{ timestamp: first, oi: walls }],
      });
    });
  }

  /** Mount on the night, load it, and pin the earlier of its two snapshots. */
  async function mountScrubbed() {
    mockDays();
    const hook = renderHook(() => useGexTarget(true));
    await act(async () => {});
    expect(hook.result.current.openingCallStrike).toBe(5800);
    act(() => {
      hook.result.current.scrubPrev();
    });
    await act(async () => {});
    expect(hook.result.current.isScrubbed).toBe(true);
    mockFetch.mockClear();
    return hook;
  }

  const tsFetches = () => fetchedUrls().filter((u) => u.includes('ts='));

  it('rolling while scrubbed bulk-loads the new day and asks for no time from the old one', async () => {
    const { result } = await mountScrubbed();

    await crossMidnight();

    expect(tsFetches()).toEqual([]);
    expect(fetchedUrls().at(-1)).toContain(`date=${m.morning}&all=true`);
    expect(result.current.openingCallStrike).toBe(5900);
    expect(result.current.timestamps).toEqual([
      `${m.morning}T15:00:00Z`,
      `${m.morning}T15:01:00Z`,
    ]);

    // The cache filled, so scrubbing the new day is served from it.
    mockFetch.mockClear();
    act(() => {
      result.current.scrubPrev();
    });
    await act(async () => {});
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.current.timestamp).toBe(`${m.morning}T15:00:00Z`);
  });

  it('picking a date while scrubbed bulk-loads it and asks for no time from the old one', async () => {
    const { result } = await mountScrubbed();

    act(() => {
      result.current.setSelectedDate('2026-03-11');
    });
    await act(async () => {});

    expect(tsFetches()).toEqual([]);
    expect(fetchedUrls().at(-1)).toContain('date=2026-03-11&all=true');
    expect(result.current.openingCallStrike).toBe(5700);
    expect(result.current.timestamps).toEqual([
      '2026-03-11T15:00:00Z',
      '2026-03-11T15:01:00Z',
    ]);
  });

  it('clears a scrub in progress when the date rolls, and polls the new day', async () => {
    const { result } = await mountScrubbed();

    await crossMidnight();

    expect(result.current.isScrubbed).toBe(false);
    expect(result.current.selectedDate).toBe(m.morning);
    expect(result.current.canScrubNext).toBe(false);

    // Polling is gated on not being scrubbed, so a poll proves the pin went.
    mockFetch.mockClear();
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVALS.GEX_TARGET);
    });
    expect(fetchedUrls()).toHaveLength(1);
    expect(fetchedUrls()[0]).toContain(`date=${m.morning}`);
    expect(fetchedUrls()[0]).not.toContain('all=true');
  });
});

// ============================================================
// SINGLE-SNAPSHOT POLL TICKS (fetchData)
//
// The mount answers the bulk request; every later poll tick is one
// single-snapshot request. Each test queues the bulk answer first, then the
// answers of the ticks it fires.
// ============================================================

describe('useGexTarget: single-snapshot poll ticks', () => {
  const TS = '2026-04-02T19:59:00Z';

  async function mountWithBulk() {
    mockFetch.mockResolvedValueOnce(
      mockBulkSnapshot({ timestamp: TS, timestamps: [TS] }),
    );
    const hook = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(hook.result.current.timestamp).toBe(TS));
    expect(hook.result.current.loading).toBe(false);
    return hook;
  }

  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVALS.GEX_TARGET);
    });

  const httpFailure = (status: number) => ({
    ok: false,
    status,
    json: async () => ({ error: 'x' }),
  });

  const tickAnswer = (overrides: Record<string, unknown> = {}) => ({
    ok: true,
    json: async () => ({
      oi: null,
      vol: null,
      dir: null,
      spot: 5801,
      timestamp: TS,
      previousClose: 5780,
      ...overrides,
    }),
  });

  it('does not count a 401 tick toward the failure streak', async () => {
    const { result } = await mountWithBulk();
    mockFetch
      .mockResolvedValueOnce(httpFailure(500))
      .mockResolvedValueOnce(httpFailure(401))
      .mockResolvedValueOnce(httpFailure(500));

    await tick();
    expect(result.current.error).toBeNull();
    await tick();
    expect(result.current.error).toBeNull();
    // The 401 reset the streak, so this 500 is a first miss again. Had the
    // 401 not reset it, this would be the second and surface the error.
    await tick();
    expect(result.current.error).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(4);
    // The snapshot on screen was left alone throughout.
    expect(result.current.timestamp).toBe(TS);
  });

  it('surfaces the load error after two consecutive failed ticks and clears it on a good one', async () => {
    const { result } = await mountWithBulk();
    mockFetch
      .mockResolvedValueOnce(httpFailure(500))
      .mockResolvedValueOnce(httpFailure(500))
      .mockResolvedValueOnce(tickAnswer());

    await tick();
    expect(result.current.error).toBeNull();
    await tick();
    expect(result.current.error).toBe('Failed to load GexTarget data');
    await tick();
    expect(result.current.error).toBeNull();
  });

  it('treats one rejected tick as a blip and surfaces the second consecutive one', async () => {
    const { result } = await mountWithBulk();
    mockFetch
      .mockRejectedValueOnce(new Error('net'))
      .mockRejectedValueOnce(new Error('net'));

    await tick();
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
    // The last good snapshot stays on screen through the blip.
    expect(result.current.timestamp).toBe(TS);

    await tick();
    expect(result.current.error).toBe('net');
  });

  it('drops a rejection from a tick that a refresh superseded, without counting it', async () => {
    const { result } = await mountWithBulk();
    let rejectTick!: (err: Error) => void;
    const hungTick = new Promise<never>((_resolve, reject) => {
      rejectTick = reject;
    });
    mockFetch
      .mockReturnValueOnce(hungTick)
      .mockResolvedValueOnce(
        mockBulkSnapshot({ timestamp: TS, timestamps: [TS] }),
      )
      .mockRejectedValueOnce(new Error('net'));

    await tick();
    act(() => {
      result.current.refresh();
    });
    await act(async () => {});
    await act(async () => {
      rejectTick(new Error('net'));
    });
    expect(result.current.error).toBeNull();

    // One real miss after the dropped one. Had the dropped rejection counted,
    // this would be the second miss and surface 'net'.
    await tick();
    expect(result.current.error).toBeNull();
  });

  it('empties the optional lists when a tick answers without them', async () => {
    const { result } = await mountWithBulk();
    expect(result.current.timestamps).toEqual([TS]);
    expect(result.current.candles).toHaveLength(1);
    expect(result.current.availableDates).toEqual(['2026-04-02']);
    mockFetch.mockResolvedValueOnce(tickAnswer());

    await tick();

    await waitFor(() => expect(result.current.spot).toBe(5801));
    expect(result.current.timestamps).toEqual([]);
    expect(result.current.candles).toEqual([]);
    expect(result.current.availableDates).toEqual([]);
    expect(result.current.previousClose).toBe(5780);
    expect(result.current.error).toBeNull();
  });

  it('drops a tick whose body arrives after a refresh superseded it', async () => {
    const { result } = await mountWithBulk();
    let resolveBody!: (body: unknown) => void;
    const pendingBody = new Promise<unknown>((resolve) => {
      resolveBody = resolve;
    });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: () => pendingBody })
      .mockResolvedValueOnce(
        mockBulkSnapshot({ timestamp: TS, timestamps: [TS], spot: 5810 }),
      );

    await tick();
    act(() => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.spot).toBe(5810));

    await act(async () => {
      resolveBody({ oi: null, vol: null, dir: null, spot: 9999 });
      await pendingBody;
    });

    expect(result.current.spot).toBe(5810);
    expect(result.current.error).toBeNull();
  });
});

// ============================================================
// BULK LOAD EDGES (fetchAllSnapshots)
// ============================================================

describe('useGexTarget: bulk load edges', () => {
  const TODAY = '2026-04-02';
  const PAST = '2026-03-28';

  const pastResponse = () =>
    mockBulkSnapshot({
      timestamp: `${PAST}T15:00:00Z`,
      timestamps: [`${PAST}T15:00:00Z`],
      date: PAST,
      oi: makeTargetScore({
        target: makeStrike({ strike: 5750 }),
        leaderboard: [makeStrike({ strike: 5750 })],
      }),
    });

  it('leaves empty lists and no opening walls when the answer omits every optional field', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ previousClose: 5780 }),
    });

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.previousClose).toBe(5780));

    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.candles).toEqual([]);
    expect(result.current.timestamps).toEqual([]);
    expect(result.current.availableDates).toEqual([]);
    expect(result.current.oi).toBeNull();
    expect(result.current.vol).toBeNull();
    expect(result.current.dir).toBeNull();
    expect(result.current.spot).toBeNull();
    expect(result.current.timestamp).toBeNull();
    expect(result.current.openingCallStrike).toBeNull();
    expect(result.current.openingPutStrike).toBeNull();
  });

  it('drops a bulk body that arrives after the date changed', async () => {
    let resolveBody!: (body: unknown) => void;
    const pendingBody = new Promise<unknown>((resolve) => {
      resolveBody = resolve;
    });
    const staleToday = mockBulkSnapshot({
      timestamp: `${TODAY}T19:59:00Z`,
      timestamps: [`${TODAY}T19:59:00Z`],
      date: TODAY,
      oi: makeTargetScore({
        target: makeStrike({ strike: 9999 }),
        leaderboard: [makeStrike({ strike: 9999 })],
      }),
    });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: () => pendingBody })
      .mockResolvedValue(pastResponse());

    const { result } = renderHook(() => useGexTarget(true));
    // Today's request has answered; its body is still on the way.
    await act(async () => {});
    act(() => {
      result.current.setSelectedDate(PAST);
    });
    await waitFor(() => expect(result.current.oi?.target?.strike).toBe(5750));

    await act(async () => {
      resolveBody(await staleToday.json());
      await pendingBody;
    });

    expect(result.current.oi?.target?.strike).toBe(5750);
    expect(result.current.selectedDate).toBe(PAST);
    expect(result.current.timestamps).toEqual([`${PAST}T15:00:00Z`]);
  });

  it('drops a bulk rejection that arrives after the date changed', async () => {
    let rejectBulk!: (err: Error) => void;
    const hungBulk = new Promise<never>((_resolve, reject) => {
      rejectBulk = reject;
    });
    mockFetch.mockReturnValueOnce(hungBulk).mockResolvedValue(pastResponse());

    const { result } = renderHook(() => useGexTarget(true));
    await act(async () => {});
    act(() => {
      result.current.setSelectedDate(PAST);
    });
    await waitFor(() => expect(result.current.oi?.target?.strike).toBe(5750));

    await act(async () => {
      rejectBulk(new Error('net'));
    });

    expect(result.current.error).toBeNull();
    expect(result.current.oi?.target?.strike).toBe(5750);
    expect(result.current.loading).toBe(false);
  });

  it('keeps the put wall on the first strike when a later row has less put exposure', async () => {
    const bigPut = makeStrike({
      strike: 5800,
      features: makeFeatures({
        callGexDollars: 600_000_000,
        putGexDollars: 5_000_000_000,
      }),
    });
    const smallPut = makeStrike({
      strike: 5850,
      features: makeFeatures({
        callGexDollars: 900_000_000,
        putGexDollars: 1_000_000_000,
      }),
    });
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: `${TODAY}T19:59:00Z`,
        timestamps: [`${TODAY}T19:59:00Z`],
        oi: makeTargetScore({
          target: bigPut,
          leaderboard: [bigPut, smallPut],
        }),
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));

    await waitFor(() => expect(result.current.openingCallStrike).toBe(5850));
    expect(result.current.openingPutStrike).toBe(5800);
  });
});

// ============================================================
// SESSION FILTER: a formatter that omits a part
// ============================================================

describe('useGexTarget: session filter with a partial formatter answer', () => {
  it('reads a missing hour or minute part as 0 instead of throwing', async () => {
    // `Intl.DateTimeFormat` always emits both parts for the formatter this
    // hook builds, so a missing part cannot come from real input. The filter's
    // `?? 0` is the guard for a platform answer that omits one; stubbing the
    // platform call is the only way to reach it. Asserted by outcome: a missing
    // minute leaves the bar on its hour (kept), a missing hour leaves it
    // 0:45 CT (dropped), no parts at all is midnight CT (dropped).
    const at = (utc: string) => new Date(utc).getTime();
    const noHour = at('2026-04-02T15:00:00Z');
    const noMinute = at('2026-04-02T16:00:00Z');
    const noParts = at('2026-04-02T17:00:00Z');
    // The fake clock replaces the global `Intl` with a wrapper whose prototype
    // is not the one the hook's module-scope formatter uses, so a spy on it
    // would never be called. Real timers put the native `Intl` back.
    vi.useRealTimers();
    const original = Intl.DateTimeFormat.prototype.formatToParts;
    vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(
      function (this: Intl.DateTimeFormat, date?: Date | number) {
        const time = date instanceof Date ? date.getTime() : date;
        if (time === noHour) return [{ type: 'minute', value: '45' }];
        if (time === noMinute) return [{ type: 'hour', value: '10' }];
        if (time === noParts) return [];
        return original.call(this, date);
      },
    );
    mockFetch.mockResolvedValue(
      mockBulkSnapshot({
        timestamp: '2026-04-02T19:59:00Z',
        timestamps: ['2026-04-02T19:59:00Z'],
        candles: [
          makeCandle({ datetime: noHour, close: 1 }),
          makeCandle({ datetime: noMinute, close: 2 }),
          makeCandle({ datetime: noParts, close: 3 }),
        ],
      }),
    );

    const { result } = renderHook(() => useGexTarget(true));
    await waitFor(() => expect(result.current.candles).toHaveLength(1));

    expect(result.current.candles.map((c) => c.close)).toEqual([2]);
    expect(result.current.error).toBeNull();
  });
});
