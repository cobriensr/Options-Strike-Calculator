/**
 * useFlowRegime — Flow Regime recognition badge data hook. Wraps
 * useFetchedData → GET /api/flow-regime: single eager fetch on mount,
 * then polls POLL_INTERVALS.FLOW_REGIME (60s) only while marketOpen.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import {
  useFlowRegime,
  parseFlowRegime,
  parseSnapshot,
  type FlowRegimeResponse,
} from '../hooks/useFlowRegime';

vi.mock('../utils/auth', () => ({
  getAccessMode: vi.fn(() => 'owner'),
}));

import { getAccessMode } from '../utils/auth';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  vi.mocked(getAccessMode).mockReturnValue('owner');
});

afterEach(() => {
  vi.useRealTimers();
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function sampleResponse(): FlowRegimeResponse {
  const latest = {
    date: '2026-06-06',
    slot: 2,
    computedAt: '2026-06-06T14:35:00Z',
    ndTilt: -0.42,
    idx0dtePutShare: 0.61,
    ndPercentile: 8,
    idxputPercentile: 94,
    regime: 'bearish' as const,
    color: 'red' as const,
    nTrades: 1200,
    baselineVersion: 1,
  };
  return { date: '2026-06-06', latest };
}

describe('parseFlowRegime', () => {
  it('coerces a well-formed envelope', () => {
    const parsed = parseFlowRegime(sampleResponse());
    expect(parsed.date).toBe('2026-06-06');
    expect(parsed.latest?.regime).toBe('bearish');
    expect(parsed.latest?.idxputPercentile).toBe(94);
    expect(parsed.latest?.baselineVersion).toBe(1);
  });

  it('returns null latest on a malformed payload', () => {
    const parsed = parseFlowRegime({});
    expect(parsed.latest).toBeNull();
    expect(parsed.date).toBe('');
  });

  it('defaults unknown regime/color to normal/gray and null metrics', () => {
    const parsed = parseFlowRegime({
      date: '2026-06-06',
      latest: {
        slot: 0,
        regime: 'wat',
        color: 'purple',
        ndPercentile: 'nope',
        idxputPercentile: null,
      },
    });
    expect(parsed.latest?.regime).toBe('normal');
    expect(parsed.latest?.color).toBe('gray');
    expect(parsed.latest?.ndPercentile).toBeNull();
    expect(parsed.latest?.idxputPercentile).toBeNull();
    expect(parsed.latest?.baselineVersion).toBeNull();
  });
});

describe('parseFlowRegime: edge payloads', () => {
  it.each([
    ['a string', '5'],
    ['missing', undefined],
    ['null', null],
  ])('reads a slot that is %s as 0', (_label, slot) => {
    const parsed = parseFlowRegime({
      date: '2026-06-06',
      latest: { ...sampleResponse().latest, slot },
    });
    expect(parsed.latest?.slot).toBe(0);
  });

  it('keeps a numeric slot', () => {
    expect(parseFlowRegime(sampleResponse()).latest?.slot).toBe(2);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('returns an empty envelope for a %s payload', (_label, raw) => {
    expect(parseFlowRegime(raw)).toEqual({ date: '', latest: null });
  });
});

describe('parseSnapshot', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('falls back to the defaults for a %s snapshot', (_label, raw) => {
    expect(parseSnapshot(raw)).toEqual({
      date: '',
      slot: 0,
      computedAt: '',
      ndTilt: null,
      idx0dtePutShare: null,
      ndPercentile: null,
      idxputPercentile: null,
      regime: 'normal',
      color: 'gray',
      nTrades: 0,
      baselineVersion: null,
    });
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a string', '0.4'],
  ])(
    'reads a metric that is %s as missing, and keeps a finite one',
    (_label, bad) => {
      const parsed = parseSnapshot({ ndTilt: bad, ndPercentile: 0.4 });
      expect(parsed.ndTilt).toBeNull();
      expect(parsed.ndPercentile).toBe(0.4);
    },
  );
});

describe('useFlowRegime', () => {
  it('fetches /api/flow-regime and exposes latest + slots', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(sampleResponse()));
    const { result } = renderHook(() => useFlowRegime({ marketOpen: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toBe('/api/flow-regime');
    expect(result.current.latest?.regime).toBe('bearish');
    expect(result.current.date).toBe('2026-06-06');
    expect(result.current.error).toBeNull();
  });

  it('surfaces an HTTP error and leaves latest null', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, 500));
    const { result } = renderHook(() => useFlowRegime({ marketOpen: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toContain('500');
    expect(result.current.latest).toBeNull();
  });

  it('polls every 60s while marketOpen is true', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(sampleResponse()));
    renderHook(() => useFlowRegime({ marketOpen: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // /api/flow-regime is owner-or-guest: a public visitor's mount fetch is a 401
  // that the badge would show as a red "HTTP 401" alert, so the hook never asks.
  it('does not fetch or poll for a public visitor, even with the market open', async () => {
    vi.mocked(getAccessMode).mockReturnValue('public');
    vi.useFakeTimers();
    const { result } = renderHook(() => useFlowRegime({ marketOpen: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      latest: null,
      date: null,
      loading: false,
      error: null,
    });
  });

  it('fetches and polls for a guest, as for an owner', async () => {
    vi.mocked(getAccessMode).mockReturnValue('guest');
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(sampleResponse()));
    renderHook(() => useFlowRegime({ marketOpen: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does NOT poll when marketOpen is false (gate)', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(sampleResponse()));
    renderHook(() => useFlowRegime({ marketOpen: false }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // One eager mount fetch only.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
