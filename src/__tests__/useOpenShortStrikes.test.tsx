// @vitest-environment jsdom

/**
 * useOpenShortStrikes: the level ladder's open short strikes, from
 * `GET /api/positions?readonly=1`. Spec: docs/superpowers/specs/
 * gexbot-level-ladder-2026-11-22.md, "Open positions (phase 4)".
 */

import { act, renderHook } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LADDER_POSITIONS_POLL_MS,
  REFRESH_CONFIRM_MS,
  useOpenShortStrikes,
} from '../hooks/useOpenShortStrikes';
import { captureUnlessAuth } from '../lib/sentry-helpers';

vi.mock('../lib/sentry-helpers', () => ({ captureUnlessAuth: vi.fn() }));
const mockCapture = vi.mocked(captureUnlessAuth);

const fetchMock = vi.fn();

// Mon 2026-11-30 11:00 ET (16:00Z), mid-session. The hook compares a leg's
// expiration with today's ET date, so every test starts from a fixed instant.
const MIDSESSION = '2026-11-30T16:00:00Z';
const TODAY = '2026-11-30';
const YESTERDAY = '2026-11-27';
// 00:30 ET on the next calendar day (EST, UTC-5).
const AFTER_ET_MIDNIGHT = '2026-12-01T05:30:00Z';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(MIDSESSION) });
  fetchMock.mockReset();
  mockCapture.mockClear();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
});

// ── Fixtures ────────────────────────────────────────────────

interface LegFixture {
  putCall: 'PUT' | 'CALL';
  symbol: string;
  strike: number;
  expiration: string;
  quantity: number;
  averagePrice: number;
  marketValue: number;
}

function leg(
  putCall: 'PUT' | 'CALL',
  strike: number,
  quantity: number,
  expiration: string = TODAY,
): LegFixture {
  return {
    putCall,
    symbol: `SPXW  261130${putCall === 'CALL' ? 'C' : 'P'}0${strike}000`,
    strike,
    expiration,
    quantity,
    averagePrice: 1.5,
    marketValue: quantity * 100,
  };
}

/** The body `GET /api/positions?readonly=1` answers with. */
function body(
  legs: LegFixture[],
  source: 'paperMoney' | 'schwab' = 'schwab',
  fetchTime = '10:31',
) {
  return {
    positions: {
      summary: 'summary text',
      legs,
      spreads: [],
      stats: { totalSpreads: 0, netDelta: 0 },
    },
    saved: false,
    fetchTime,
    source,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as Response;
}

/** A request the test settles by hand. */
function pendingFetch() {
  let resolve!: (r: Response) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Let promises settle and the state updates they cause render.
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const flush = () => advance(0);

/** The `AbortSignal` the nth request (0-based) was sent with. */
function signalOf(n: number): AbortSignal {
  return (fetchMock.mock.calls[n]![1] as RequestInit).signal as AbortSignal;
}

function renderEnabled(initial = true) {
  return renderHook(({ enabled }) => useOpenShortStrikes({ enabled }), {
    initialProps: { enabled: initial },
  });
}

const SHORT_CALL_7620 = { side: 'call', strike: 7620 };
const SHORT_PUT_7550 = { side: 'put', strike: 7550 };

describe('useOpenShortStrikes', () => {
  describe('request', () => {
    it('sends readonly=1 with credentials and no spx', async () => {
      fetchMock.mockResolvedValue(jsonResponse(body([])));
      renderEnabled();
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe('/api/positions?readonly=1');
      expect(url).not.toContain('spx');
      expect((init as RequestInit).credentials).toBe('include');
    });

    it('makes no request while not enabled, whatever the clock does', async () => {
      const { result } = renderEnabled(false);
      await advance(LADDER_POSITIONS_POLL_MS * 3);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.current.strikes).toEqual([]);
      expect(result.current.source).toBeNull();
      expect(result.current.fetchTime).toBeNull();
      expect(result.current.unavailable).toBe(false);
    });

    it('refresh does nothing while not enabled', async () => {
      const { result } = renderEnabled(false);
      act(() => result.current.refresh());
      await flush();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.current.refreshed).toBe(false);
    });

    it('refresh asks again at once while enabled', async () => {
      fetchMock.mockResolvedValue(jsonResponse(body([])));
      const { result } = renderEnabled();
      await flush();
      act(() => result.current.refresh());
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('answer', () => {
    it('turns short legs into call and put strikes and ignores long legs', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(
          body([
            leg('CALL', 7620, -2),
            leg('PUT', 7550, -1),
            leg('CALL', 7625, 1),
            leg('PUT', 7545, 3),
          ]),
        ),
      );
      const { result } = renderEnabled();
      await flush();
      expect(result.current.strikes).toEqual([SHORT_CALL_7620, SHORT_PUT_7550]);
      expect(result.current.unavailable).toBe(false);
    });

    it.each([
      ['paperMoney', '10:15'],
      ['schwab', '10:31'],
    ] as const)(
      'passes the %s source and its time through',
      async (source, time) => {
        fetchMock.mockResolvedValue(
          jsonResponse(body([leg('CALL', 7620, -1)], source, time)),
        );
        const { result } = renderEnabled();
        await flush();
        expect(result.current.source).toBe(source);
        expect(result.current.fetchTime).toBe(time);
      },
    );

    it('reads a CSV with no open legs as no strikes, not an error', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(body([], 'paperMoney', '10:15')),
      );
      const { result } = renderEnabled();
      await flush();
      expect(result.current.strikes).toEqual([]);
      expect(result.current.unavailable).toBe(false);
      expect(result.current.source).toBe('paperMoney');
      expect(result.current.fetchTime).toBe('10:15');
    });

    it('does not return a leg whose expiration is not today', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(
          body([leg('CALL', 7620, -1, YESTERDAY), leg('PUT', 7550, -1)]),
        ),
      );
      const { result } = renderEnabled();
      await flush();
      expect(result.current.strikes).toEqual([SHORT_PUT_7550]);
    });

    it('drops a held leg once the ET date moves past its expiration', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(body([leg('CALL', 7620, -1), leg('PUT', 7550, -1)])),
      );
      const { result, rerender } = renderEnabled();
      await flush();
      expect(result.current.strikes).toHaveLength(2);

      // No new answer: the tab was left open and a render came after midnight.
      vi.setSystemTime(new Date(AFTER_ET_MIDNIGHT));
      rerender({ enabled: true });
      expect(result.current.strikes).toEqual([]);
    });

    it('keeps a leg whose expiration is a datetime on today', async () => {
      // The server slices Schwab's expirationDate to the date, but a datetime
      // must still match: a direct compare would drop every leg and the ladder
      // would show the candidates instead of the open spread.
      fetchMock.mockResolvedValue(
        jsonResponse(
          body([
            leg('CALL', 7620, -1, `${TODAY}T00:00:00.000+0000`),
            leg('PUT', 7550, -1, `${YESTERDAY}T00:00:00.000+0000`),
          ]),
        ),
      );
      const { result } = renderEnabled();
      await flush();
      expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
    });

    it('shows no source or time from an answer that landed on an earlier ET date', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(body([leg('CALL', 7620, -1)], 'schwab', '14:59')),
      );
      const { result, rerender } = renderEnabled();
      await flush();
      // The market closed, the hook held its answer, and the tab stayed open.
      rerender({ enabled: false });
      expect(result.current.source).toBe('schwab');
      expect(result.current.fetchTime).toBe('14:59');

      vi.setSystemTime(new Date(AFTER_ET_MIDNIGHT));
      rerender({ enabled: false });
      expect(result.current.strikes).toEqual([]);
      expect(result.current.source).toBeNull();
      expect(result.current.fetchTime).toBeNull();
    });

    it('does not carry a failure past the ET date it happened on', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(body([leg('CALL', 7620, -1)])),
      );
      const { result, rerender } = renderEnabled();
      await flush();
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
      await advance(LADDER_POSITIONS_POLL_MS);
      expect(result.current.unavailable).toBe(true);

      rerender({ enabled: false });
      vi.setSystemTime(new Date(AFTER_ET_MIDNIGHT));
      rerender({ enabled: false });
      expect(result.current.unavailable).toBe(false);
    });

    it('shows a fresh answer that lands after the ET date moved on', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(body([leg('CALL', 7620, -1)])),
      );
      const { result, rerender } = renderEnabled();
      await flush();

      vi.setSystemTime(new Date(AFTER_ET_MIDNIGHT));
      rerender({ enabled: true });
      expect(result.current.source).toBeNull();

      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          body([leg('PUT', 7550, -1, '2026-12-01')], 'schwab', '08:31'),
        ),
      );
      act(() => result.current.refresh());
      await flush();
      expect(result.current.strikes).toEqual([SHORT_PUT_7550]);
      expect(result.current.source).toBe('schwab');
      expect(result.current.fetchTime).toBe('08:31');
    });

    it('keeps the same strikes array between renders that change nothing', async () => {
      fetchMock.mockResolvedValue(jsonResponse(body([leg('CALL', 7620, -1)])));
      const { result, rerender } = renderEnabled();
      await flush();
      const first = result.current;
      rerender({ enabled: true });
      expect(result.current).toBe(first);
    });
  });

  describe('polling and the enable edge', () => {
    it('fetches on mount while enabled, without waiting for the first poll', async () => {
      fetchMock.mockResolvedValue(jsonResponse(body([])));
      renderEnabled();
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fetches every LADDER_POSITIONS_POLL_MS and not before', async () => {
      expect(LADDER_POSITIONS_POLL_MS).toBe(60_000);
      fetchMock.mockResolvedValue(jsonResponse(body([])));
      renderEnabled();
      await flush();
      await advance(LADDER_POSITIONS_POLL_MS - 1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await advance(LADDER_POSITIONS_POLL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('fetches at once when enabled turns true', async () => {
      fetchMock.mockResolvedValue(jsonResponse(body([])));
      const { rerender } = renderEnabled(false);
      await flush();
      expect(fetchMock).not.toHaveBeenCalled();
      rerender({ enabled: true });
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('stops polling when enabled turns false', async () => {
      fetchMock.mockResolvedValue(jsonResponse(body([])));
      const { rerender } = renderEnabled();
      await flush();
      expect(vi.getTimerCount()).toBe(1);
      rerender({ enabled: false });
      // No interval is left ticking, not merely one that does nothing.
      expect(vi.getTimerCount()).toBe(0);
      await advance(LADDER_POSITIONS_POLL_MS * 3);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('holds the last answer while disabled, then drops it on the next enable edge', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(body([leg('CALL', 7620, -1)], 'paperMoney', '10:15')),
      );
      const { result, rerender } = renderEnabled();
      await flush();
      expect(result.current.strikes).toEqual([SHORT_CALL_7620]);

      rerender({ enabled: false });
      expect(result.current.strikes).toEqual([SHORT_CALL_7620]);

      // The second read is still out when the edge lands.
      fetchMock.mockReturnValueOnce(pendingFetch().promise);
      rerender({ enabled: true });
      expect(result.current.strikes).toEqual([]);
      expect(result.current.source).toBeNull();
      expect(result.current.fetchTime).toBeNull();
      expect(result.current.unavailable).toBe(false);
    });

    it('clears an unavailable flag at the enable edge', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'down' }, 500));
      const { result, rerender } = renderEnabled();
      await flush();
      expect(result.current.unavailable).toBe(true);

      rerender({ enabled: false });
      fetchMock.mockReturnValueOnce(pendingFetch().promise);
      rerender({ enabled: true });
      expect(result.current.unavailable).toBe(false);
    });

    it('leaves no held legs when the first answer after the edge is a 401', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(body([leg('CALL', 7620, -1)])),
      );
      const { result, rerender } = renderEnabled();
      await flush();
      expect(result.current.strikes).toHaveLength(1);

      rerender({ enabled: false });
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: 'Schwab login expired' }, 401),
      );
      rerender({ enabled: true });
      await flush();
      expect(result.current.strikes).toEqual([]);
      expect(result.current.source).toBeNull();
      expect(result.current.unavailable).toBe(true);
    });
  });

  describe('failures keep the last good answer', () => {
    async function holdOneShort() {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(body([leg('CALL', 7620, -1)], 'paperMoney', '10:15')),
      );
      const rendered = renderEnabled();
      await flush();
      expect(rendered.result.current.strikes).toEqual([SHORT_CALL_7620]);
      return rendered;
    }

    async function nextPoll() {
      await advance(LADDER_POSITIONS_POLL_MS);
    }

    it.each([
      [
        'a 500',
        () => jsonResponse({ error: 'Failed to fetch positions' }, 500),
      ],
      ['a 503', () => jsonResponse({ error: 'try again' }, 503)],
      [
        'a 401, Schwab logged out',
        () => jsonResponse({ error: 'expired' }, 401),
      ],
      ['a 429', () => jsonResponse({ error: 'slow down' }, 429)],
    ])(
      '%s reads unavailable and keeps the last strikes',
      async (_name, make) => {
        const { result } = await holdOneShort();
        fetchMock.mockResolvedValueOnce(make());
        await nextPoll();
        expect(result.current.unavailable).toBe(true);
        expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
        expect(result.current.source).toBe('paperMoney');
        expect(result.current.fetchTime).toBe('10:15');
        // A failed status is not a malformed payload: nothing goes to Sentry.
        expect(mockCapture).not.toHaveBeenCalled();
      },
    );

    it('reads a rejected fetch (no response) as unavailable', async () => {
      const { result } = await holdOneShort();
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await nextPoll();
      expect(result.current.unavailable).toBe(true);
      expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
      expect(mockCapture).not.toHaveBeenCalled();
    });

    it('keeps an empty good answer too, so candidates stay when a poll fails', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(body([], 'paperMoney')));
      const { result } = renderEnabled();
      await flush();
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
      await nextPoll();
      expect(result.current.unavailable).toBe(true);
      expect(result.current.strikes).toEqual([]);
      expect(result.current.source).toBe('paperMoney');
    });

    it('clears the unavailable flag on the next good answer and takes its strikes', async () => {
      const { result } = await holdOneShort();
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
      await nextPoll();
      expect(result.current.unavailable).toBe(true);

      fetchMock.mockResolvedValueOnce(
        jsonResponse(body([leg('PUT', 7550, -1)], 'schwab', '10:33')),
      );
      await nextPoll();
      expect(result.current.unavailable).toBe(false);
      expect(result.current.strikes).toEqual([SHORT_PUT_7550]);
      expect(result.current.source).toBe('schwab');
      expect(result.current.fetchTime).toBe('10:33');
    });

    it.each([
      ['legs that are not an array', { positions: { legs: 'none' } }],
      ['no positions object', { saved: false }],
      ['an unknown source', { ...body([]), source: 'ibkr' }],
      ['a missing fetchTime', { ...body([]), fetchTime: undefined }],
      [
        'a leg with a string quantity',
        body([
          { ...leg('CALL', 7620, -1), quantity: '-1' as unknown as number },
        ]),
      ],
      [
        'a leg with an unknown putCall',
        body([{ ...leg('CALL', 7620, -1), putCall: 'STRADDLE' as 'CALL' }]),
      ],
    ])(
      'a malformed payload (%s) reads unavailable, keeps the strikes and is reported',
      async (_name, payload) => {
        const { result } = await holdOneShort();
        fetchMock.mockResolvedValueOnce(jsonResponse(payload));
        await nextPoll();
        expect(result.current.unavailable).toBe(true);
        expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
        expect(result.current.source).toBe('paperMoney');
        expect(mockCapture).toHaveBeenCalledTimes(1);
        const [error, options] = mockCapture.mock.calls[0]!;
        expect((error as Error).message).toBe(
          'positions response failed schema validation',
        );
        const context = (
          options as {
            contexts: {
              openShortStrikes: { issues: string[]; issueCount: number };
            };
          }
        ).contexts.openShortStrikes;
        expect(context.issueCount).toBeGreaterThan(0);
        expect(context.issues.length).toBeGreaterThan(0);
      },
    );

    it('a 200 that is not JSON reads unavailable, keeps the strikes and is reported', async () => {
      const { result } = await holdOneShort();
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      } as Response);
      await nextPoll();
      expect(result.current.unavailable).toBe(true);
      expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect((mockCapture.mock.calls[0]![0] as Error).message).toBe(
        'positions response was not JSON',
      );
    });

    it('reports a body that keeps failing once, and again after a good answer', async () => {
      await holdOneShort();
      fetchMock.mockResolvedValue(jsonResponse({ positions: 'bad' }));
      await nextPoll();
      await nextPoll();
      await nextPoll();
      expect(mockCapture).toHaveBeenCalledTimes(1);

      fetchMock.mockResolvedValueOnce(jsonResponse(body([])));
      await nextPoll();
      fetchMock.mockResolvedValue(jsonResponse({ positions: 'bad' }));
      await nextPoll();
      expect(mockCapture).toHaveBeenCalledTimes(2);
    });
  });

  describe('overlapping requests', () => {
    it('aborts the request in flight when a new one starts', async () => {
      const first = pendingFetch();
      fetchMock.mockReturnValueOnce(first.promise);
      const { result } = renderEnabled();
      await flush();
      expect(signalOf(0).aborted).toBe(false);

      fetchMock.mockResolvedValueOnce(jsonResponse(body([])));
      act(() => result.current.refresh());
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(signalOf(0).aborted).toBe(true);
      expect(signalOf(1).aborted).toBe(false);
    });

    it('aborts the request in flight on unmount', async () => {
      fetchMock.mockReturnValueOnce(pendingFetch().promise);
      const { unmount } = renderEnabled();
      await flush();
      expect(signalOf(0).aborted).toBe(false);
      unmount();
      expect(signalOf(0).aborted).toBe(true);
    });

    it('aborts the request in flight when enabled turns false', async () => {
      fetchMock.mockReturnValueOnce(pendingFetch().promise);
      const { rerender } = renderEnabled();
      await flush();
      rerender({ enabled: false });
      expect(signalOf(0).aborted).toBe(true);
    });

    it('ignores an older answer that lands after a newer one', async () => {
      const older = pendingFetch();
      fetchMock.mockReturnValueOnce(older.promise);
      const { result } = renderEnabled();
      await flush();

      // The trader closed the call and pressed refresh: the newer answer has
      // only the put.
      fetchMock.mockResolvedValueOnce(
        jsonResponse(body([leg('PUT', 7550, -1)], 'schwab', '10:32')),
      );
      act(() => result.current.refresh());
      await flush();
      expect(result.current.strikes).toEqual([SHORT_PUT_7550]);

      // The older poll lands anyway, with the call still open.
      older.resolve(
        jsonResponse(
          body(
            [leg('CALL', 7620, -1), leg('PUT', 7550, -1)],
            'schwab',
            '10:30',
          ),
        ),
      );
      await flush();
      expect(result.current.strikes).toEqual([SHORT_PUT_7550]);
      expect(result.current.fetchTime).toBe('10:32');
    });

    it('ignores an older failure that lands after a newer good answer', async () => {
      const older = pendingFetch();
      fetchMock.mockReturnValueOnce(older.promise);
      const { result } = renderEnabled();
      await flush();

      fetchMock.mockResolvedValueOnce(
        jsonResponse(body([leg('PUT', 7550, -1)])),
      );
      act(() => result.current.refresh());
      await flush();

      older.resolve(jsonResponse({ error: 'late' }, 500));
      await flush();
      expect(result.current.unavailable).toBe(false);
      expect(result.current.strikes).toEqual([SHORT_PUT_7550]);
    });

    // The response headers are in; the body is still arriving when a newer
    // read takes over.
    describe('a body still arriving when a newer read takes over', () => {
      function slowBody() {
        let resolve!: (v: unknown) => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise<unknown>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        fetchMock.mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => promise,
        } as Response);
        return { resolve, reject };
      }

      async function supersede(result: { current: { refresh: () => void } }) {
        fetchMock.mockResolvedValueOnce(
          jsonResponse(body([leg('PUT', 7550, -1)], 'schwab', '10:32')),
        );
        act(() => result.current.refresh());
        await flush();
      }

      it('is not applied once it lands', async () => {
        const slow = slowBody();
        const { result } = renderEnabled();
        await flush();
        await supersede(result);
        slow.resolve(body([leg('CALL', 7620, -1)], 'schwab', '10:30'));
        await flush();
        expect(result.current.strikes).toEqual([SHORT_PUT_7550]);
        expect(result.current.fetchTime).toBe('10:32');
      });

      it('is not reported when it is malformed', async () => {
        const slow = slowBody();
        const { result } = renderEnabled();
        await flush();
        await supersede(result);
        slow.resolve({ positions: 'bad' });
        await flush();
        expect(result.current.unavailable).toBe(false);
        expect(mockCapture).not.toHaveBeenCalled();
      });

      it('is not reported when it is not JSON', async () => {
        const slow = slowBody();
        const { result } = renderEnabled();
        await flush();
        await supersede(result);
        slow.reject(new SyntaxError('Unexpected end of JSON input'));
        await flush();
        expect(result.current.unavailable).toBe(false);
        expect(mockCapture).not.toHaveBeenCalled();
      });
    });

    it('does not read the abort of a superseded request as unavailable', async () => {
      const older = pendingFetch();
      fetchMock.mockReturnValueOnce(older.promise);
      const { result } = renderEnabled();
      await flush();

      fetchMock.mockResolvedValueOnce(jsonResponse(body([])));
      act(() => result.current.refresh());
      await flush();

      // What a real fetch does when its signal aborts.
      older.reject(
        new DOMException('The operation was aborted.', 'AbortError'),
      );
      await flush();
      expect(result.current.unavailable).toBe(false);
      expect(mockCapture).not.toHaveBeenCalled();
    });

    it('ignores an answer that lands after enabled turned false', async () => {
      const late = pendingFetch();
      fetchMock.mockReturnValueOnce(late.promise);
      const { result, rerender } = renderEnabled();
      await flush();
      rerender({ enabled: false });
      // The read was abandoned, but its answer arrives anyway.
      late.resolve(jsonResponse(body([leg('CALL', 7620, -1)])));
      await flush();
      expect(result.current.strikes).toEqual([]);
      expect(result.current.source).toBeNull();
    });
  });

  // `refreshed` is the "Positions checked" confirmation: true for
  // REFRESH_CONFIRM_MS after a good answer lands for a read the trader pressed
  // "Refresh positions" for, and for nothing else.
  describe('refreshed', () => {
    const SAME_LEGS = () =>
      jsonResponse(body([leg('CALL', 7620, -1)], 'paperMoney', '10:15'));
    const AFTER_ABORT = () =>
      new DOMException('The operation was aborted.', 'AbortError');

    /** One short held from the enable-edge read, which has landed. */
    async function holdOne() {
      fetchMock.mockResolvedValueOnce(SAME_LEGS());
      const rendered = renderEnabled();
      await flush();
      expect(rendered.result.current.strikes).toEqual([SHORT_CALL_7620]);
      return rendered;
    }

    type Hook = { current: { refresh: () => void; refreshed: boolean } };
    const press = (result: Hook) => act(() => result.current.refresh());

    /** Press, and let a good answer land. */
    async function pressAndConfirm(result: Hook) {
      fetchMock.mockResolvedValueOnce(SAME_LEGS());
      press(result);
      await flush();
      expect(result.current.refreshed).toBe(true);
    }

    /**
     * Press 2 s before the next minute poll and let the answer land, so the
     * confirmation outlives that poll by 3 s.
     */
    async function pressJustBeforeAPoll(result: Hook) {
      await advance(LADDER_POSITIONS_POLL_MS - 2_000);
      await pressAndConfirm(result);
    }

    it('lasts five seconds', () => {
      expect(REFRESH_CONFIRM_MS).toBe(5_000);
    });

    it('is false after the enable-edge read lands', async () => {
      const { result } = await holdOne();
      expect(result.current.refreshed).toBe(false);
    });

    it('is not set by the minute poll alone', async () => {
      const { result } = await holdOne();
      fetchMock.mockResolvedValue(SAME_LEGS());
      await advance(LADDER_POSITIONS_POLL_MS * 3);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(result.current.refreshed).toBe(false);
    });

    it('is not set by the read at the enable edge after the gate was off', async () => {
      const { result, rerender } = await holdOne();
      rerender({ enabled: false });
      fetchMock.mockResolvedValueOnce(SAME_LEGS());
      rerender({ enabled: true });
      await flush();
      expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
      expect(result.current.refreshed).toBe(false);
    });

    it('turns on when the answer to a press lands, not before, and off after five seconds', async () => {
      const { result } = await holdOne();
      const answer = pendingFetch();
      fetchMock.mockReturnValueOnce(answer.promise);
      press(result);
      await flush();
      // The read is still out: nothing to confirm yet.
      expect(result.current.refreshed).toBe(false);

      // The same legs again, as a CSV re-read usually finds.
      answer.resolve(SAME_LEGS());
      await flush();
      expect(result.current.refreshed).toBe(true);

      await advance(REFRESH_CONFIRM_MS - 1);
      expect(result.current.refreshed).toBe(true);
      await advance(1);
      expect(result.current.refreshed).toBe(false);
    });

    it('is confirmed by the poll that overtook the press, and the press read is aborted', async () => {
      const { result } = await holdOne();
      fetchMock.mockReturnValueOnce(pendingFetch().promise);
      press(result);
      await flush();
      expect(result.current.refreshed).toBe(false);

      fetchMock.mockResolvedValueOnce(SAME_LEGS());
      await advance(LADDER_POSITIONS_POLL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(signalOf(1).aborted).toBe(true);
      expect(result.current.refreshed).toBe(true);
    });

    it('is not confirmed by an abandoned read that answers late, only by the newest', async () => {
      const { result } = await holdOne();
      const pressRead = pendingFetch();
      const pollRead = pendingFetch();
      fetchMock
        .mockReturnValueOnce(pressRead.promise)
        .mockReturnValueOnce(pollRead.promise);
      press(result);
      await flush();
      await advance(LADDER_POSITIONS_POLL_MS);
      expect(signalOf(1).aborted).toBe(true);

      // The aborted press read answers well anyway.
      pressRead.resolve(SAME_LEGS());
      await flush();
      expect(result.current.refreshed).toBe(false);

      pollRead.resolve(SAME_LEGS());
      await flush();
      expect(result.current.refreshed).toBe(true);
    });

    it('keeps waiting when the abandoned read ends in an abort, and the newest read confirms', async () => {
      const { result } = await holdOne();
      const pressRead = pendingFetch();
      const pollRead = pendingFetch();
      fetchMock
        .mockReturnValueOnce(pressRead.promise)
        .mockReturnValueOnce(pollRead.promise);
      press(result);
      await flush();
      await advance(LADDER_POSITIONS_POLL_MS);

      pressRead.reject(AFTER_ABORT());
      await flush();
      expect(result.current.refreshed).toBe(false);
      expect(result.current.unavailable).toBe(false);

      pollRead.resolve(SAME_LEGS());
      await flush();
      expect(result.current.refreshed).toBe(true);
    });

    it('is confirmed by the second press when two presses overlap, not by the first', async () => {
      const { result } = await holdOne();
      const first = pendingFetch();
      const second = pendingFetch();
      fetchMock
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      press(result);
      press(result);
      await flush();
      expect(signalOf(1).aborted).toBe(true);

      first.resolve(SAME_LEGS());
      await flush();
      expect(result.current.refreshed).toBe(false);
      second.resolve(SAME_LEGS());
      await flush();
      expect(result.current.refreshed).toBe(true);
    });

    describe('a failed read never confirms', () => {
      const FAILURES: ReadonlyArray<readonly [string, () => void]> = [
        ['a 500', () => fetchMock.mockResolvedValueOnce(jsonResponse({}, 500))],
        [
          'a 401, Schwab logged out',
          () => fetchMock.mockResolvedValueOnce(jsonResponse({}, 401)),
        ],
        [
          'no response at all',
          () => fetchMock.mockRejectedValueOnce(new TypeError('Failed')),
        ],
        [
          'a malformed payload',
          () =>
            fetchMock.mockResolvedValueOnce(jsonResponse({ positions: 'bad' })),
        ],
        [
          'a 200 that is not JSON',
          () =>
            fetchMock.mockResolvedValueOnce({
              ok: true,
              status: 200,
              json: () => Promise.reject(new SyntaxError('Unexpected token <')),
            } as Response),
        ],
      ];

      it.each(FAILURES)(
        'a press whose read ends in %s does not confirm, and a good poll after it does not either',
        async (_name, queueFailure) => {
          const { result } = await holdOne();
          queueFailure();
          press(result);
          await flush();
          expect(result.current.unavailable).toBe(true);
          expect(result.current.refreshed).toBe(false);

          fetchMock.mockResolvedValueOnce(SAME_LEGS());
          await advance(LADDER_POSITIONS_POLL_MS);
          expect(fetchMock).toHaveBeenCalledTimes(3);
          expect(result.current.unavailable).toBe(false);
          expect(result.current.refreshed).toBe(false);
        },
      );

      it('a poll that overtook the press and then failed ends the wait, so a later good poll does not confirm', async () => {
        const { result } = await holdOne();
        fetchMock.mockReturnValueOnce(pendingFetch().promise);
        press(result);
        await flush();

        fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
        await advance(LADDER_POSITIONS_POLL_MS);
        expect(result.current.unavailable).toBe(true);
        expect(result.current.refreshed).toBe(false);

        fetchMock.mockResolvedValueOnce(SAME_LEGS());
        await advance(LADDER_POSITIONS_POLL_MS);
        expect(result.current.unavailable).toBe(false);
        expect(result.current.refreshed).toBe(false);
      });

      // "Open positions unavailable" is on screen from the failed read, so
      // "Positions checked" must not stay beside it.
      it.each(FAILURES)(
        'a poll that ends in %s inside the five seconds drops the confirmation, and leaves no timer of its own',
        async (_name, queueFailure) => {
          const { result } = await holdOne();
          await pressJustBeforeAPoll(result);

          queueFailure();
          await advance(2_000);
          expect(fetchMock).toHaveBeenCalledTimes(3);
          expect(result.current.unavailable).toBe(true);
          expect(result.current.refreshed).toBe(false);
          // The poll's own interval is all that is left: the confirmation's
          // timer is cleared, not left to fire on nothing.
          expect(vi.getTimerCount()).toBe(1);
        },
      );
    });

    it('is neither cleared nor extended by a good poll that lands inside it', async () => {
      const { result } = await holdOne();
      // The answer lands at 58 s, so the confirmation runs out at 63 s.
      await pressJustBeforeAPoll(result);

      fetchMock.mockResolvedValueOnce(SAME_LEGS());
      await advance(2_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(result.current.refreshed).toBe(true);

      await advance(REFRESH_CONFIRM_MS - 2_000 - 1);
      expect(result.current.refreshed).toBe(true);
      // Five seconds after the press's answer, not after the poll's.
      await advance(1);
      expect(result.current.refreshed).toBe(false);
    });

    it('a second press inside the five seconds drops it at once, and its answer gives a full five seconds', async () => {
      const { result } = await holdOne();
      await pressAndConfirm(result);
      await advance(3_000);
      expect(result.current.refreshed).toBe(true);

      const answer = pendingFetch();
      fetchMock.mockReturnValueOnce(answer.promise);
      press(result);
      // At once: before the second read has landed.
      expect(result.current.refreshed).toBe(false);
      await flush();
      expect(result.current.refreshed).toBe(false);

      answer.resolve(SAME_LEGS());
      await flush();
      expect(result.current.refreshed).toBe(true);

      // The first press's timer would have fired inside this span.
      await advance(REFRESH_CONFIRM_MS - 1);
      expect(result.current.refreshed).toBe(true);
      await advance(1);
      expect(result.current.refreshed).toBe(false);
    });

    it('belongs to its press: the polls after it ran out do not bring it back', async () => {
      const { result } = await holdOne();
      await pressAndConfirm(result);
      await advance(REFRESH_CONFIRM_MS);
      expect(result.current.refreshed).toBe(false);

      // The next poll lands and its good answer is read, not confirmed.
      fetchMock.mockResolvedValue(SAME_LEGS());
      await advance(LADDER_POSITIONS_POLL_MS - REFRESH_CONFIRM_MS);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(result.current.refreshed).toBe(false);
    });

    it('is confirmed again by a press made after it ran out', async () => {
      const { result } = await holdOne();
      await pressAndConfirm(result);
      await advance(REFRESH_CONFIRM_MS);
      expect(result.current.refreshed).toBe(false);
      await pressAndConfirm(result);
    });

    describe('when the gate turns off', () => {
      it('drops the wait of a press whose read is out, so its late answer and the next enable-edge read confirm nothing', async () => {
        const { result, rerender } = await holdOne();
        const late = pendingFetch();
        fetchMock.mockReturnValueOnce(late.promise);
        press(result);
        await flush();

        rerender({ enabled: false });
        late.resolve(SAME_LEGS());
        await flush();
        expect(result.current.refreshed).toBe(false);

        fetchMock.mockResolvedValueOnce(SAME_LEGS());
        rerender({ enabled: true });
        await flush();
        expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
        expect(result.current.refreshed).toBe(false);
      });

      it('drops a confirmation that is showing, at once, and leaves no timer behind', async () => {
        const { result, rerender } = await holdOne();
        await pressAndConfirm(result);

        rerender({ enabled: false });
        expect(result.current.refreshed).toBe(false);
        expect(vi.getTimerCount()).toBe(0);

        // And the enable edge does not bring it back.
        fetchMock.mockResolvedValueOnce(SAME_LEGS());
        rerender({ enabled: true });
        await flush();
        expect(result.current.refreshed).toBe(false);
      });

      it('leaves no confirmation timer when the hook unmounts while showing it', async () => {
        const { result, unmount } = await holdOne();
        await pressAndConfirm(result);
        unmount();
        expect(vi.getTimerCount()).toBe(0);
      });

      it('arms nothing for a press made while disabled', async () => {
        const { result, rerender } = renderEnabled(false);
        act(() => result.current.refresh());
        await flush();

        fetchMock.mockResolvedValueOnce(SAME_LEGS());
        rerender({ enabled: true });
        await flush();
        expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
        expect(result.current.refreshed).toBe(false);
      });
    });
  });

  describe('StrictMode', () => {
    it('aborts the first mount request and never shows its answer', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse(body([leg('CALL', 7600, -1)], 'schwab', '10:00')),
        )
        .mockResolvedValueOnce(
          jsonResponse(body([leg('CALL', 7620, -1)], 'schwab', '10:01')),
        );
      const seen: ReturnType<typeof useOpenShortStrikes>[] = [];
      const { result } = renderHook(
        () => {
          const value = useOpenShortStrikes({ enabled: true });
          seen.push(value);
          return value;
        },
        { wrapper: StrictMode },
      );
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(signalOf(0).aborted).toBe(true);
      expect(signalOf(1).aborted).toBe(false);
      expect(result.current.strikes).toEqual([SHORT_CALL_7620]);
      expect(seen.some((r) => r.strikes.some((s) => s.strike === 7600))).toBe(
        false,
      );
    });
  });
});
