// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse, cronHealthEvent } from './helpers';

const { mockSql, mockUwFetch, mockCronGuard } = vi.hoisted(() => ({
  mockSql: vi.fn().mockResolvedValue([]),
  mockUwFetch: vi.fn(),
  mockCronGuard: vi.fn(),
}));

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    setTag: vi.fn(),
  },
  metrics: {
    request: vi.fn(() => vi.fn()),
    uwRateLimit: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', async () => {
  const actual = await vi.importActual<typeof import('../_lib/api-helpers.js')>(
    '../_lib/api-helpers.js',
  );
  return {
    ...actual,
    cronGuard: mockCronGuard,
    cronJitter: vi.fn(async () => undefined),
    uwFetch: mockUwFetch,
    withRetry: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

import handler from '../cron/fetch-net-flow-history.js';
import { Sentry } from '../_lib/sentry.js';

const GUARD = { apiKey: 'test-key', today: '2026-05-02' };

const makeTick = (tape_time: string) => ({
  date: '2026-05-02',
  tape_time,
  net_call_premium: '500',
  net_call_volume: 10,
  net_put_premium: '-200',
  net_put_volume: 5,
  call_volume: 30,
  call_volume_ask_side: 18,
  call_volume_bid_side: 12,
  put_volume: 15,
  put_volume_ask_side: 7,
  put_volume_bid_side: 8,
});

describe('fetch-net-flow-history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations, so reset the two that tests set.
    mockUwFetch.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
    process.env.CRON_SECRET = 'test-secret';
    // cronGuard is sync — return the guard directly (not a Promise).
    mockCronGuard.mockReturnValue(GUARD);
  });

  it('fetches all tickers, filters to session, and inserts via UNNEST', async () => {
    // Each uwFetch call returns one in-session tick + one off-session tick
    // (02:00 UTC = 21:00 CT, dropped by isInSessionCT).
    mockUwFetch.mockResolvedValue([
      makeTick('2026-05-02T15:00:00.000Z'), // 10:00 CT, kept
      makeTick('2026-05-02T02:00:00.000Z'), // off hours, dropped
    ]);
    // UNNEST INSERT returns one row per kept tick.
    mockSql.mockResolvedValue([{ id: 1 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();

    await handler(req, res);

    expect(res._status).toBe(200);
    // withCronInstrumentation spreads metadata at the top level of the
    // response, not under a nested `metadata` key.
    expect(res._json).toMatchObject({
      status: 'success',
      tickers: expect.any(Number),
    });
    expect(mockUwFetch).toHaveBeenCalled();
    const firstCall = mockUwFetch.mock.calls[0]!;
    expect(firstCall[1]).toMatch(
      /^\/stock\/[A-Z]+\/net-prem-ticks\?date=2026-05-02$/,
    );
    const insertCalls = mockSql.mock.calls.length;
    expect(insertCalls).toBeGreaterThan(0);
  });

  it('reports empty fetches without throwing when UW returns no rows', async () => {
    mockUwFetch.mockResolvedValue([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();

    await handler(req, res);

    expect(res._status).toBe(200);
    const json = res._json as Record<string, number>;
    expect(json.totalStored).toBe(0);
    expect(json.totalFetched).toBe(0);
    expect(json.emptyTickers).toBeGreaterThan(0);
  });

  it('continues across tickers when a single fetch fails', async () => {
    mockUwFetch
      .mockRejectedValueOnce(new Error('UW API 502: bad gateway'))
      .mockResolvedValue([makeTick('2026-05-02T15:00:00.000Z')]);
    mockSql.mockResolvedValue([{ id: 1 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();

    await handler(req, res);

    expect(res._status).toBe(200);
    // The run carries on across the remaining tickers (a zero-stored row for
    // the failed one, never a throw), but one failed ticker of many is a
    // partial run, not a success (this assertion used to pin 'success').
    const json = res._json as {
      status: string;
      message: string;
      tickers: number;
      totalStored: number;
    };
    expect(json.status).toBe('partial');
    expect(json.message).toBe(`1 of ${json.tickers} tickers failed`);
    expect(json.totalStored).toBe(json.tickers - 1);
    // The swallowed UW failure is now visible in Sentry.
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ cron: 'fetch-net-flow-history' }),
      }),
    );
  });

  it('reports status error when every ticker fails, with one Sentry capture per ticker', async () => {
    mockUwFetch.mockRejectedValue(new Error('UW API 503: down'));

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    const json = res._json as {
      status: string;
      message: string;
      tickers: number;
      totalFetched: number;
      totalStored: number;
      emptyTickers: number;
    };
    expect(res._status).toBe(200);
    expect(json.status).toBe('error');
    expect(json.message).toBe(
      `${json.tickers} of ${json.tickers} tickers failed`,
    );
    expect(json).toMatchObject({
      totalFetched: 0,
      totalStored: 0,
      emptyTickers: json.tickers,
    });
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledTimes(
      json.tickers,
    );
    expect(mockSql).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-net-flow-history returned status error',
      cronHealthEvent('fetch-net-flow-history', 'cron-status-error'),
    );
  });

  it('reports success, with no failed-ticker message, when every ticker answers', async () => {
    mockUwFetch.mockResolvedValue([makeTick('2026-05-02T15:00:00.000Z')]);
    mockSql.mockResolvedValue([{ id: 1 }]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._json).toMatchObject({ status: 'success' });
    expect(res._json).not.toHaveProperty('message');
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  // ── A tick whose tape_time cannot be read ──────────────────

  /** The INSERT stub answers one row per unnested timestamp. */
  function answerOneRowPerTimestamp() {
    mockSql.mockImplementation(
      async (_strings: unknown, _ticker: unknown, _src: unknown, ts: unknown) =>
        (ts as string[]).map((_, id) => ({ id })),
    );
  }

  it('drops one tick with an unparseable tape_time and keeps the rest of the run', async () => {
    mockUwFetch.mockResolvedValue([
      makeTick('2026-05-02T15:00:00.000Z'),
      { ...makeTick('x'), tape_time: 'garbage' },
    ]);
    answerOneRowPerTimestamp();

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    const json = res._json as {
      status: string;
      tickers: number;
      totalFetched: number;
      totalStored: number;
    };
    // Without the drop, the bad tick made the formatter throw RangeError and
    // the whole run answered 500, losing every ticker's rows for the day.
    expect(res._status).toBe(200);
    expect(json.status).toBe('success');
    expect(json.totalFetched).toBe(2 * json.tickers);
    expect(json.totalStored).toBe(json.tickers);
    expect(mockSql).toHaveBeenCalledTimes(json.tickers);
    for (const call of mockSql.mock.calls) {
      expect(call[3]).toEqual(['2026-05-02T15:00:00.000Z']);
    }
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('drops a missing or null tape_time the same way', async () => {
    // `new Date(null)` is the epoch, a valid Date, so a null has to be
    // counted as unreadable on its own, not left to the NaN check.
    mockUwFetch.mockResolvedValue([
      makeTick('2026-05-02T15:00:00.000Z'),
      { ...makeTick('x'), tape_time: undefined },
      { ...makeTick('z'), tape_time: null },
    ]);
    answerOneRowPerTimestamp();

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'success' });
    for (const call of mockSql.mock.calls) {
      expect(call[3]).toEqual(['2026-05-02T15:00:00.000Z']);
    }
  });

  it('reports partial and raises one grouped Sentry warning when every fetched tick has an unparseable tape_time', async () => {
    mockUwFetch.mockResolvedValue([
      { ...makeTick('x'), tape_time: 'garbage' },
      { ...makeTick('y'), tape_time: undefined },
      { ...makeTick('z'), tape_time: null },
    ]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    const json = res._json as { tickers: number };
    // A UW format change that unreads every tick on every run: partial, not a
    // clean zero-row success, with one fixed-fingerprint warning. A payload
    // that sends `tape_time: null` on every tick is the same change.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      message: 'every UW tick had an unparseable tape_time',
      totalFetched: 3 * json.tickers,
      totalStored: 0,
    });
    expect(mockSql).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'fetch-net-flow-history: every UW tick had an unparseable tape_time',
      {
        level: 'warning',
        fingerprint: ['fetch-net-flow-history-all-ticks-malformed'],
        extra: { fetched: 3 * json.tickers, malformed: 3 * json.tickers },
      },
    );
  });

  it('keeps the failed-ticker message and status, and still raises the warning, when one ticker fails and every other tick is unparseable', async () => {
    mockUwFetch
      .mockRejectedValueOnce(new Error('UW API 502: bad gateway'))
      .mockResolvedValue([{ ...makeTick('x'), tape_time: 'garbage' }]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    const json = res._json as { tickers: number };
    expect(res._json).toMatchObject({
      status: 'partial',
      message: `1 of ${json.tickers} tickers failed`,
      totalFetched: json.tickers - 1,
    });
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
  });

  it('does not call a run with no ticks at all malformed', async () => {
    mockUwFetch.mockResolvedValue([]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._json).toMatchObject({ status: 'success', totalFetched: 0 });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  // ── Optional UW fields ─────────────────────────────────────

  it('stores 0 for the volume and premium fields UW leaves out or sends unparseable', async () => {
    // The first tick carries only tape_time (UW's volume fields are optional);
    // the second has unparseable premiums and every volume field.
    mockUwFetch.mockResolvedValue([
      { tape_time: '2026-05-02T15:00:00.000Z' } as never,
      {
        ...makeTick('2026-05-02T15:01:00.000Z'),
        net_call_premium: 'n/a',
        net_put_premium: '',
      },
    ]);
    answerOneRowPerTimestamp();

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._json).toMatchObject({ status: 'success' });
    const call = mockSql.mock.calls[0]!;
    // [strings, ticker, source, ts, ncp, ncv, npp, npv, cv, cva, cvb, pv, pva, pvb]
    expect(call[2]).toBe('rest');
    expect(call[3]).toEqual([
      '2026-05-02T15:00:00.000Z',
      '2026-05-02T15:01:00.000Z',
    ]);
    expect(call.slice(4)).toEqual([
      [0, 0], // net_call_prem
      [0, 10], // net_call_vol
      [0, 0], // net_put_prem
      [0, 5], // net_put_vol
      [0, 30], // call_volume
      [0, 18], // call_volume_ask_side
      [0, 12], // call_volume_bid_side
      [0, 15], // put_volume
      [0, 7], // put_volume_ask_side
      [0, 8], // put_volume_bid_side
    ]);
  });

  // ── The CT session window, with the formatter stubbed ──────

  it.each([
    [
      'no hour part',
      [{ type: 'minute', value: '30' }] as Intl.DateTimeFormatPart[],
    ],
    [
      'no minute part (10:xx would otherwise read as in session)',
      [{ type: 'hour', value: '10' }] as Intl.DateTimeFormatPart[],
    ],
    ['no parts at all', [] as Intl.DateTimeFormatPart[]],
    [
      'an hour of 24 (a midnight a formatter may print as 24:30)',
      [
        { type: 'hour', value: '24' },
        { type: 'literal', value: ':' },
        { type: 'minute', value: '30' },
      ] as Intl.DateTimeFormatPart[],
    ],
  ])('drops a tick whose formatted CT time has %s', async (_label, parts) => {
    const formatSpy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
      .mockReturnValue(parts);
    try {
      mockUwFetch.mockResolvedValue([makeTick('2026-05-02T15:00:00.000Z')]);
      answerOneRowPerTimestamp();

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );

      expect(formatSpy).toHaveBeenCalled();
      expect(res._status).toBe(200);
      // Every tick was read as out of session: nothing reaches the INSERT.
      // Out-of-session is not malformed, so no warning either.
      expect(res._json).toMatchObject({
        status: 'success',
        totalStored: 0,
      });
      expect(
        (res._json as { totalFetched: number }).totalFetched,
      ).toBeGreaterThan(0);
      expect(mockSql).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    } finally {
      formatSpy.mockRestore();
    }
  });
});
