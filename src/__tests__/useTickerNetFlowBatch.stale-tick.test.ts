/**
 * useTickerNetFlowBatch — a poll tick that lands after the ticker set has
 * emptied.
 *
 * `usePolling` swaps its callback during render and clears the interval in a
 * passive-effect cleanup, so a tick can land between a commit and that cleanup
 * and run the newest `doFetch` with the new, empty key. A real `usePolling`
 * with fake timers cannot reach that (the cleanup always wins), so this file
 * mocks it and calls the tick by hand. It is its own file because the mock
 * covers the whole module and the cadence test in the sibling file needs the
 * real one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const polling = vi.hoisted(() => ({
  latest: null as (() => void) | null,
}));

vi.mock('../hooks/usePolling', () => ({
  usePolling: (fn: () => void) => {
    polling.latest = fn;
  },
}));

import { useTickerNetFlowBatch } from '../hooks/useTickerNetFlowBatch';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  polling.latest = null;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

describe('useTickerNetFlowBatch: a tick after the ticker set emptied', () => {
  it('makes no request and leaves loading and error alone', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        date: '2026-05-07',
        requestedTickers: ['SPY'],
        count: 1,
        snapshots: [
          {
            ticker: 'SPY',
            asOfTs: '2026-05-07T19:00:00.000Z',
            cumNcp: 1,
            cumNpp: 2,
          },
        ],
      }),
    });
    const { result, rerender } = renderHook(
      (props: { tickers: string[] }) =>
        useTickerNetFlowBatch({
          tickers: props.tickers,
          date: '2026-05-07',
          marketOpen: true,
        }),
      { initialProps: { tickers: ['SPY'] } },
    );
    await waitFor(() => expect(result.current.data.size).toBe(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender({ tickers: [] });
    act(() => {
      polling.latest!();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });
});
