// @vitest-environment node

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import { cronHealthEvent, mockRequest, mockResponse } from './helpers';

// Use vi.hoisted so mocks are available when vi.mock factories run (hoisted above imports)
const mockSaveOutcome = vi.hoisted(() => vi.fn());
const mockInsertOutcomeIfMissing = vi.hoisted(() => vi.fn());
const mockRedisGet = vi.hoisted(() => vi.fn());

vi.mock('../_lib/api-helpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/api-helpers.js')>();
  return {
    ...actual,
    schwabFetch: vi.fn(),
    // Use passthrough withRetry to avoid fake-timer delays
    withRetry: vi.fn((fn: () => unknown) => fn()),
  };
});

const mockSql = vi.hoisted(() =>
  vi.fn().mockResolvedValue([{ settlement: 5700 }]),
);
vi.mock('../_lib/db.js', () => ({
  saveOutcome: mockSaveOutcome,
  insertOutcomeIfMissing: mockInsertOutcomeIfMissing,
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

// The backfill reads the CBOE VIX1D daily map the refresh-vix1d cron keeps in
// Redis. The rest of the module stays real.
vi.mock('../_lib/redis.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/redis.js')>();
  return { ...actual, redis: { get: mockRedisGet } };
});

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// The post-settlement re-embed calls OpenAI through generateEmbedding. Only
// that call is replaced; the real buildAnalysisSummary stays, so the summary
// text the embedding is asked for can be asserted. Nothing builds the real
// OpenAI client.
const mockGenerateEmbedding = vi.hoisted(() => vi.fn());
vi.mock('../_lib/embeddings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/embeddings.js')>()),
  generateEmbedding: mockGenerateEmbedding,
}));

// Spy on captureException and captureMessage only (the missing-$VIX3M
// warning); the rest of the Sentry surface stays real.
const mockCaptureException = vi.hoisted(() => vi.fn());
const mockCaptureMessage = vi.hoisted(() => vi.fn());
vi.mock('../_lib/sentry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/sentry.js')>();
  return {
    ...actual,
    Sentry: {
      ...actual.Sentry,
      captureException: mockCaptureException,
      captureMessage: mockCaptureMessage,
    },
  };
});

import handler from '../cron/fetch-outcomes.js';
import { schwabFetch } from '../_lib/api-helpers.js';
import logger from '../_lib/logger.js';
import { metrics } from '../_lib/sentry.js';

const mockedSchwabFetch = schwabFetch as ReturnType<typeof vi.fn>;

// Fixed times for deterministic tests
// Tuesday 2026-03-24 at 5:00 PM ET = 21:00 UTC (inside post-close window)
const CLOSE_WINDOW_TIME = new Date('2026-03-24T21:00:00.000Z');
// Tuesday 2026-03-24 at 10:00 AM ET = 14:00 UTC (outside post-close window)
const OUTSIDE_WINDOW_TIME = new Date('2026-03-24T14:00:00.000Z');
// Saturday 2026-03-28 at 5:00 PM ET
const WEEKEND_TIME = new Date('2026-03-28T21:00:00.000Z');
// MLK Day 2026 (Monday 2026-01-19) at 5:00 PM ET = 22:00 UTC
// — full NYSE holiday, inside the post-close window, to exercise the
// trading-day gate AFTER the isAfterClose() time window passes.
const HOLIDAY_CLOSE_WINDOW_TIME = new Date('2026-01-19T22:00:00.000Z');

// Candle timestamps for 2026-03-24, starting 9:30 AM ET = 14:30 UTC
function makeCandles() {
  const base = new Date('2026-03-24T14:30:00.000Z').getTime();
  return [
    {
      open: 5700,
      high: 5720,
      low: 5695,
      close: 5710,
      volume: 100,
      datetime: base,
    },
    {
      open: 5710,
      high: 5730,
      low: 5700,
      close: 5725,
      volume: 200,
      datetime: base + 5 * 60_000,
    },
    {
      open: 5725,
      high: 5735,
      low: 5715,
      close: 5730,
      volume: 150,
      datetime: base + 10 * 60_000,
    },
  ];
}

function makeIntradayResponse(candles = makeCandles()) {
  return { ok: true as const, data: { candles, symbol: '$SPX', empty: false } };
}

function makeQuotesResponse(vix = 18, vix1d = 15) {
  return {
    ok: true as const,
    data: {
      $VIX: { quote: { lastPrice: vix } },
      $VIX1D: { quote: { lastPrice: vix1d } },
    },
  };
}

const VIX3M_PATH = '/quotes?symbols=$VIX3M&fields=quote';
const VIX_PATH = '/quotes?symbols=$VIX,$VIX1D&fields=quote';

/**
 * The $VIX3M quote call's answer. Its trade time is 45 minutes before the
 * (fake) clock, which is 4:15 PM ET at the 5:00 PM ET runs here: the last print
 * of an index, on today's ET date.
 */
function makeVix3mResponse(lastPrice: unknown = 21.5, tradeTime?: unknown) {
  return {
    ok: true as const,
    data: {
      $VIX3M: {
        quote: {
          lastPrice,
          tradeTime:
            tradeTime === undefined ? Date.now() - 45 * 60_000 : tradeTime,
        },
      },
    },
  };
}

describe('fetch-outcomes handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    // Restore the mockSql default (resetAllMocks clears it): the day has no
    // analyses to re-embed, and the data-quality SELECT reads a row with a
    // settlement. A test that wants analyses queues them with
    // mockResolvedValueOnce, which takes precedence over this.
    mockSql.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('FROM analyses') ? [] : [{ settlement: 5700 }],
    );
    // No embedding by default: a row that the re-embed reads gets none and is
    // counted as failed.
    mockGenerateEmbedding.mockResolvedValue(null);
    // The $VIX3M call is the third Schwab call of a main run, after the
    // intraday history and the VIX/VIX1D quotes that each test queues. A call
    // past the queue gets a good $VIX3M quote (and undefined for any other).
    mockedSchwabFetch.mockImplementation((path: string) =>
      path === VIX3M_PATH ? makeVix3mResponse() : undefined,
    );
    // The row as saved: it holds a $VIX3M close.
    mockSaveOutcome.mockResolvedValue({ vix3mClose: 21.5 });
    process.env = { ...originalEnv };
    vi.setSystemTime(CLOSE_WINDOW_TIME);
    process.env.CRON_SECRET = 'test-secret';
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Method guard ──────────────────────────────────────────

  it('returns 405 for non-GET requests', async () => {
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'GET only' });
  });

  // ── Auth ──────────────────────────────────────────────────

  it('returns 401 when CRON_SECRET is set and auth header does not match', async () => {
    process.env.CRON_SECRET = 'correct-secret';
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer wrong-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(res._json).toEqual({ error: 'Unauthorized' });
  });

  it('allows request when CRON_SECRET matches', async () => {
    process.env.CRON_SECRET = 'my-secret';
    mockedSchwabFetch.mockResolvedValueOnce(makeIntradayResponse());
    mockedSchwabFetch.mockResolvedValueOnce(makeQuotesResponse());

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer my-secret' },
      query: { force: 'true' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toHaveProperty('settlement');
  });

  // ── Time window ───────────────────────────────────────────

  it('skips when outside post-close window and force is not set', async () => {
    vi.setSystemTime(OUTSIDE_WINDOW_TIME);
    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Outside time window',
    });
    expect(mockedSchwabFetch).not.toHaveBeenCalled();
  });

  it('skips on weekends even during the right time', async () => {
    vi.setSystemTime(WEEKEND_TIME);
    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toHaveProperty('skipped', true);
  });

  it('runs when force=true even outside the post-close window', async () => {
    vi.setSystemTime(OUTSIDE_WINDOW_TIME);
    mockedSchwabFetch.mockResolvedValueOnce(makeIntradayResponse());
    mockedSchwabFetch.mockResolvedValueOnce(makeQuotesResponse());

    const req = mockRequest({
      method: 'GET',
      query: { force: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toHaveProperty('settlement');
    // Intraday history, VIX/VIX1D quotes and the $VIX3M quote.
    expect(mockedSchwabFetch).toHaveBeenCalledTimes(3);
  });

  // ── Trading-day gate (BE-CRON-009) ────────────────────────

  it('skips with not_trading_day reason on a NYSE holiday (MLK Day 2026)', async () => {
    vi.setSystemTime(HOLIDAY_CLOSE_WINDOW_TIME);
    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Wrapper-emitted skipped body. The `date` key was dropped from the
    // body when the holiday gate moved into dynamicTimeCheck (which
    // doesn't have access to the cron's `today` formatter); the per-cron
    // metadata is now keyed under `reason`. The Axiom-side dashboard is
    // unaffected — `reportCronRun` still receives the date via the
    // wrapper's startTimeMs/durationMs envelope.
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'not_trading_day',
    });
    expect(mockedSchwabFetch).not.toHaveBeenCalled();
    expect(mockSaveOutcome).not.toHaveBeenCalled();
  });

  it('force=true bypasses the trading-day gate and runs on a holiday', async () => {
    vi.setSystemTime(HOLIDAY_CLOSE_WINDOW_TIME);
    // Simulate Schwab returning candles dated for MLK Day (even though in
    // reality Schwab wouldn't) — the point of this test is that the handler
    // makes the call rather than short-circuiting.
    const mlkBase = new Date('2026-01-19T14:30:00.000Z').getTime();
    const mlkCandles = [
      {
        open: 5800,
        high: 5810,
        low: 5795,
        close: 5805,
        volume: 10,
        datetime: mlkBase,
      },
    ];
    mockedSchwabFetch.mockResolvedValueOnce(makeIntradayResponse(mlkCandles));
    mockedSchwabFetch.mockResolvedValueOnce(makeQuotesResponse());

    const req = mockRequest({
      method: 'GET',
      query: { force: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(mockedSchwabFetch).toHaveBeenCalledTimes(3);
    expect(res._json).toMatchObject({ date: '2026-01-19' });
  });

  // ── Successful fetch and save ─────────────────────────────

  it('fetches intraday candles and VIX quotes, saves outcome, returns 200', async () => {
    mockedSchwabFetch.mockResolvedValueOnce(makeIntradayResponse());
    mockedSchwabFetch.mockResolvedValueOnce(makeQuotesResponse(20, 16));

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      date: '2026-03-24',
      settlement: 5730,
      dayOpen: 5700,
      dayHigh: 5735,
      dayLow: 5695,
      rangePts: 40,
      vixClose: 20,
      vix1dClose: 16,
      vix3mClose: 21.5,
    });

    expect(mockSaveOutcome).toHaveBeenCalledOnce();
    expect(mockSaveOutcome).toHaveBeenCalledWith({
      date: '2026-03-24',
      settlement: 5730,
      dayOpen: 5700,
      dayHigh: 5735,
      dayLow: 5695,
      vixClose: 20,
      vix1dClose: 16,
      vix3mClose: 21.5,
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  // ── The $VIX3M close ──────────────────────────────────────

  describe('$VIX3M close', () => {
    /** A main run with these answers; each Schwab path answers on its own. */
    function mockSchwab(
      vix3m: unknown,
      quotes: unknown = makeQuotesResponse(20, 16),
      intraday: unknown = makeIntradayResponse(),
    ) {
      mockedSchwabFetch.mockImplementation(async (path: string) => {
        if (path.startsWith('/pricehistory')) return intraday;
        if (path === VIX_PATH) return quotes;
        if (path === VIX3M_PATH) {
          if (vix3m instanceof Error) throw vix3m;
          return vix3m;
        }
        throw new Error(`unexpected Schwab path ${path}`);
      });
    }

    async function run(query: Record<string, string> = {}) {
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query,
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      return res;
    }

    const WARNING = 'fetch-outcomes: no $VIX3M close';

    it('asks for $VIX3M in a call of its own, and leaves the VIX/VIX1D call as it was', async () => {
      mockSchwab(makeVix3mResponse());

      await run();

      expect(mockedSchwabFetch).toHaveBeenCalledTimes(3);
      expect(mockedSchwabFetch).toHaveBeenCalledWith(VIX_PATH);
      expect(mockedSchwabFetch).toHaveBeenCalledWith(VIX3M_PATH);
      expect(VIX_PATH).toBe('/quotes?symbols=$VIX,$VIX1D&fields=quote');
      expect(VIX3M_PATH).toBe('/quotes?symbols=$VIX3M&fields=quote');
    });

    it('starts both quote calls before either answers: a hung $VIX3M call cannot hold up the VIX call, nor the reverse', async () => {
      const release: Array<() => void> = [];
      const hold = (answer: unknown) =>
        new Promise((resolve) => {
          release.push(() => resolve(answer));
        });
      mockedSchwabFetch.mockImplementation((path: string) => {
        if (path.startsWith('/pricehistory')) {
          return Promise.resolve(makeIntradayResponse());
        }
        if (path === VIX_PATH) return hold(makeQuotesResponse(20, 16));
        return hold(makeVix3mResponse());
      });

      const res = mockResponse();
      const done = handler(
        mockRequest({
          method: 'GET',
          query: {},
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );

      // Neither quote call has answered, and both are on the wire.
      await vi.waitFor(() => expect(release).toHaveLength(2));
      expect(mockSaveOutcome).not.toHaveBeenCalled();
      for (const answer of release) answer();
      await done;

      expect(res._status).toBe(200);
      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ vixClose: 20, vix3mClose: 21.5 }),
      );
    });

    it('writes the close when it is finite, above zero and stamped on today’s ET date', async () => {
      mockSchwab(makeVix3mResponse(25.47));
      mockSaveOutcome.mockResolvedValue({ vix3mClose: 25.47 });

      const res = await run();

      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ vix3mClose: 25.47 }),
      );
      expect(res._json).toMatchObject({ status: 'success', vix3mClose: 25.47 });
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    });

    it('saves VIX and VIX1D, warns once, and reports partial when $VIX3M is absent from a 200 that names it under errors', async () => {
      mockSchwab({
        ok: true,
        data: { errors: { invalidSymbols: ['$VIX3M'] } },
      });
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(res._status).toBe(200);
      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          vixClose: 20,
          vix1dClose: 16,
          vix3mClose: undefined,
        }),
      );
      expect(res._json).toMatchObject({
        status: 'partial',
        reason: 'vix3m_missing',
        vixClose: 20,
        vix1dClose: 16,
        vix3mClose: null,
      });
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        WARNING,
        expect.objectContaining({
          level: 'warning',
          fingerprint: ['fetch-outcomes-vix3m-missing'],
          extra: expect.objectContaining({
            date: '2026-03-24',
            why: 'no_quote',
            errors: { invalidSymbols: ['$VIX3M'] },
            keys: ['errors'],
          }),
        }),
      );
    });

    it('does the same when the $VIX3M call fails: the status and the error text go to the warning', async () => {
      mockSchwab({
        ok: false,
        error: '[SCHWAB_API_400] Schwab API error (400): invalid symbol',
        status: 400,
        code: 'SCHWAB_API_400',
      });
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ vixClose: 20, vix3mClose: undefined }),
      );
      expect(res._json).toMatchObject({
        status: 'partial',
        reason: 'vix3m_missing',
      });
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        WARNING,
        expect.objectContaining({
          extra: expect.objectContaining({
            why: 'call_failed',
            status: 400,
            code: 'SCHWAB_API_400',
            error: '[SCHWAB_API_400] Schwab API error (400): invalid symbol',
          }),
        }),
      );
      expect(logger.warn).toHaveBeenCalled();
    });

    it('does the same when the $VIX3M call rejects, and still saves the rest of the row', async () => {
      // schwabFetch returns ok:false for every expected failure (a token-store
      // outage is SCHWAB_TOKEN_ERROR, a non-JSON 2xx body SCHWAB_API_BAD_BODY).
      // This guards an unexpected reject, a bug inside the helper.
      mockSchwab(new Error('schwabFetch crashed'));
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(res._status).toBe(200);
      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          settlement: 5730,
          vixClose: 20,
          vix3mClose: undefined,
        }),
      );
      expect(res._json).toMatchObject({ status: 'partial' });
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        WARNING,
        expect.objectContaining({
          extra: expect.objectContaining({
            why: 'call_threw',
            thrown: 'schwabFetch crashed',
          }),
        }),
      );
    });

    it('names a rejection that is not an Error by its text, and still saves the rest of the row', async () => {
      // The queue is in call order: the intraday history, then the VIX/VIX1D
      // quotes, then the $VIX3M quote (the two quote calls start together).
      mockedSchwabFetch
        .mockResolvedValueOnce(makeIntradayResponse())
        .mockResolvedValueOnce(makeQuotesResponse(20, 16))
        .mockRejectedValueOnce('socket hang up');
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({ status: 'partial' });
      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          settlement: 5730,
          vixClose: 20,
          vix3mClose: undefined,
        }),
      );
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        WARNING,
        expect.objectContaining({
          extra: expect.objectContaining({
            why: 'call_threw',
            thrown: 'socket hang up',
          }),
        }),
      );
    });

    it.each([
      ['zero', 0],
      ['negative', -1.5],
      ['NaN', Number.NaN],
      ['infinite', Number.POSITIVE_INFINITY],
      ['a string', '21.5'],
      ['null', null],
      ['too big for the DECIMAL(6,2) column', 10_000],
    ])('stores no close from a %s lastPrice', async (_name, lastPrice) => {
      mockSchwab(makeVix3mResponse(lastPrice));
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ vix3mClose: undefined }),
      );
      expect(res._json).toMatchObject({ status: 'partial' });
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        WARNING,
        expect.objectContaining({
          extra: expect.objectContaining({ why: 'unusable_price' }),
        }),
      );
    });

    it.each([
      // 4:15 PM ET the session before.
      ['an earlier ET date', new Date('2026-03-23T20:15:00.000Z').getTime()],
      // 9:00 AM ET the next day.
      ['a later ET date', new Date('2026-03-25T13:00:00.000Z').getTime()],
      ['no trade time', undefined],
      ['a trade time that is a string', '1774383300000'],
      ['a trade time that is NaN', Number.NaN],
      ['a zero trade time', 0],
      ['a trade time past the Date range', 9e15],
    ])('stores no close from a quote with %s', async (_name, tradeTime) => {
      mockSchwab({
        ok: true,
        data: { $VIX3M: { quote: { lastPrice: 21.5, tradeTime } } },
      });
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ vix3mClose: undefined }),
      );
      expect(res._json).toMatchObject({ status: 'partial' });
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        WARNING,
        expect.objectContaining({
          extra: expect.objectContaining({ why: 'stale_quote', tradeTime }),
        }),
      );
    });

    it('compares the quote’s date in ET, not UTC: 8:00 PM ET is 03-25 in UTC and still 03-24 for a run at 8:15 PM ET', async () => {
      vi.setSystemTime(new Date('2026-03-25T00:15:00.000Z'));
      mockSchwab(
        makeVix3mResponse(21.5, new Date('2026-03-25T00:00:00.000Z').getTime()),
      );

      await run({ force: 'true' });

      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ date: '2026-03-24', vix3mClose: 21.5 }),
      );
    });

    // The ET date of a quote moves with the clock: EST is UTC-5 and EDT is
    // UTC-4, so midnight ET is 05:00Z in winter and 04:00Z in summer. A UTC
    // comparison, or a fixed offset, gets one season's evenings or midnights
    // wrong. The run is forced, since it is not in the 4:15-5:30 PM ET window.
    it.each([
      // 7:30 PM EST on 01-20 is 00:30Z on 01-21.
      [
        'EST evening, already the next day in UTC',
        '2026-01-21T01:15:00Z',
        '2026-01-21T00:30:00Z',
        '2026-01-20',
        true,
      ],
      // 8:30 PM EDT on 07-20 is 00:30Z on 07-21.
      [
        'EDT evening, already the next day in UTC',
        '2026-07-21T01:15:00Z',
        '2026-07-21T00:30:00Z',
        '2026-07-20',
        true,
      ],
      // 11:59 PM EST on 01-20, the evening before the run's date.
      [
        'EST, one minute before midnight',
        '2026-01-21T14:00:00Z',
        '2026-01-21T04:59:00Z',
        '2026-01-21',
        false,
      ],
      [
        'EST, at midnight',
        '2026-01-21T14:00:00Z',
        '2026-01-21T05:00:00Z',
        '2026-01-21',
        true,
      ],
      // 11:59 PM EDT on 07-20.
      [
        'EDT, one minute before midnight',
        '2026-07-21T14:00:00Z',
        '2026-07-21T03:59:00Z',
        '2026-07-21',
        false,
      ],
      [
        'EDT, at midnight',
        '2026-07-21T14:00:00Z',
        '2026-07-21T04:00:00Z',
        '2026-07-21',
        true,
      ],
    ])(
      'compares a quote’s date in ET: %s',
      async (_name, now, quotedAt, date, accepted) => {
        vi.setSystemTime(new Date(now));
        mockSchwab(
          makeVix3mResponse(21.5, new Date(quotedAt).getTime()),
          undefined,
          makeIntradayResponse([
            {
              open: 5700,
              high: 5720,
              low: 5695,
              close: 5710,
              volume: 100,
              datetime: new Date(`${date}T15:00:00.000Z`).getTime(),
            },
          ]),
        );
        mockSaveOutcome.mockResolvedValue({
          vix3mClose: accepted ? 21.5 : null,
        });

        await run({ force: 'true' });

        expect(mockSaveOutcome).toHaveBeenCalledWith(
          expect.objectContaining({
            date,
            vix3mClose: accepted ? 21.5 : undefined,
          }),
        );
        expect(mockCaptureMessage).toHaveBeenCalledTimes(accepted ? 0 : 1);
      },
    );

    it('reads a 200 whose body is null as no quote, not as a thrown error', async () => {
      mockSchwab({ ok: true, data: null });
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(res._json).toMatchObject({ status: 'partial' });
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        WARNING,
        expect.objectContaining({
          extra: expect.objectContaining({ why: 'no_quote', body: 'null' }),
        }),
      );
    });

    it('stays quiet and reports success when the call misses but the row still holds an earlier run’s close', async () => {
      mockSchwab({ ok: true, data: {} });
      mockSaveOutcome.mockResolvedValue({ vix3mClose: 21.5 });

      const res = await run();

      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ vix3mClose: undefined }),
      );
      expect(res._json).toMatchObject({ status: 'success', vix3mClose: 21.5 });
      expect(res._json).not.toHaveProperty('reason');
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    });

    it('warns when the call read a close but the saved row holds none', async () => {
      mockSchwab(makeVix3mResponse());
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(res._json).toMatchObject({
        status: 'partial',
        reason: 'vix3m_missing',
      });
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        WARNING,
        expect.objectContaining({
          extra: expect.objectContaining({ why: 'not_stored' }),
        }),
      );
    });

    it('leaves the VIX/VIX1D failure path as it was: VIX and VIX1D NULL, the $VIX3M close saved, status success', async () => {
      mockSchwab(makeVix3mResponse(), {
        ok: false,
        error: 'VIX unavailable',
        status: 502,
      });

      const res = await run();

      expect(res._status).toBe(200);
      expect(mockSaveOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          vixClose: undefined,
          vix1dClose: undefined,
          vix3mClose: 21.5,
        }),
      );
      expect(res._json).toMatchObject({
        status: 'success',
        vixClose: null,
        vix1dClose: null,
        vix3mClose: 21.5,
      });
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    });

    it('still warns about $VIX3M when both quote calls fail', async () => {
      mockSchwab(
        { ok: false, error: 'down', status: 502 },
        { ok: false, error: 'down', status: 502 },
      );
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });

      const res = await run();

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({ status: 'partial' });
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    });

    it('does not report success, and sends no $VIX3M warning, when the save itself fails', async () => {
      mockSchwab({ ok: true, data: {} });
      mockSaveOutcome.mockRejectedValue(new Error('DB connection lost'));

      const res = await run();

      expect(res._status).toBe(500);
      expect(res._json).toMatchObject({ error: 'Internal error' });
      // The wrapper captures the failure: that is the run's surfacing.
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'DB connection lost' }),
      );
      // No $VIX3M warning: the only message is the wrapper's cron_health
      // event for the throw.
      expect(mockCaptureMessage.mock.calls).toEqual([
        [
          'Cron fetch-outcomes threw Error',
          cronHealthEvent('fetch-outcomes', 'cron-exception'),
        ],
      ]);
    });
  });

  // ── Post-settlement re-embed of the day's analyses ─────────

  describe('analysis embedding enrichment', () => {
    // An analyses row as Neon returns it: the DECIMAL(10,2) and DECIMAL(6,2)
    // columns (spx, vix, vix1d) arrive as strings with their trailing zeros,
    // hence the Number(...) in the handler, and the summary must read 18.5,
    // not 18.50. suggested_delta is an INTEGER column, so a number.
    const ENTRY_ROW = {
      id: 7,
      mode: 'entry',
      structure: 'IC',
      confidence: 'HIGH',
      suggested_delta: 8,
      spx: '5700.00',
      vix: '18.50',
      vix1d: '15.00',
      hedge: null,
      vix_term_signal: null,
      regime_zone: null,
      dow_label: null,
      was_correct: false,
    };
    // The opposite mix: no numbers and no review, every snapshot field set.
    const MIDDAY_ROW = {
      id: 8,
      mode: 'midday',
      structure: 'CCS',
      confidence: 'MEDIUM',
      suggested_delta: null,
      spx: null,
      vix: null,
      vix1d: null,
      hedge: 'Long put',
      vix_term_signal: 'backwardation',
      regime_zone: 'negative',
      dow_label: 'Tue',
      was_correct: null,
    };

    const ENTRY_SUMMARY =
      'date:2026-03-24 | mode:entry | VIX:18.5 | VIX1D:15 | SPX:5700 | structure:IC | delta:8 | confidence:HIGH | settlement:5730 | correct:no';
    const MIDDAY_SUMMARY =
      'date:2026-03-24 | mode:midday | term:backwardation | GEX:negative | dow:Tue | structure:CCS | confidence:MEDIUM | hedge:Long put | settlement:5730';

    const INFO_MESSAGE =
      'fetch-outcomes: enriched analysis embeddings with settlement';
    const ERROR_METRIC = 'fetch_outcomes.embedding_enrich_error';

    let incrementSpy: MockInstance<typeof metrics.increment>;

    beforeEach(() => {
      incrementSpy = vi.spyOn(metrics, 'increment');
      mockedSchwabFetch
        .mockResolvedValueOnce(makeIntradayResponse())
        .mockResolvedValueOnce(makeQuotesResponse());
    });

    afterEach(() => {
      incrementSpy.mockRestore();
    });

    async function runMain() {
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: {},
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      return res;
    }

    /** The first template string of every mockSql call, joined. */
    function sqlTexts(): string[] {
      return mockSql.mock.calls.map(([strings]) => strings.join('?'));
    }

    /** The calls that wrote an analysis embedding. */
    function updateCalls() {
      return mockSql.mock.calls.filter(([strings]) =>
        strings.join('?').includes('UPDATE analyses'),
      );
    }

    it('re-embeds an entry analysis with the day’s settlement, writes the vector, and logs the counts', async () => {
      mockGenerateEmbedding.mockResolvedValue([0.1, 0.2]);
      // The analyses SELECT, the UPDATE, then the data-quality SELECT.
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      const res = await runMain();

      expect(res._status).toBe(200);
      // A clean run: success, no message, the counts in the body.
      expect(res._json).toMatchObject({
        status: 'success',
        embeddingRows: 1,
        embeddingUpdated: 1,
        embeddingFailed: 0,
        embeddingSelectFailed: false,
      });
      expect(res._json).not.toHaveProperty('message');
      expect(mockGenerateEmbedding).toHaveBeenCalledTimes(1);
      expect(mockGenerateEmbedding).toHaveBeenCalledWith(ENTRY_SUMMARY);
      const updates = updateCalls();
      expect(updates).toHaveLength(1);
      expect(updates[0]!.slice(1)).toEqual(['[0.1,0.2]', 7]);
      expect(logger.info).toHaveBeenCalledWith(
        {
          date: '2026-03-24',
          count: 1,
          updated: 1,
          rowErrors: 0,
          noEmbedding: 0,
        },
        INFO_MESSAGE,
      );
      expect(incrementSpy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      // The re-embed finishes before the data-quality check reads the row.
      const texts = sqlTexts();
      expect(texts).toHaveLength(3);
      expect(texts[0]).toContain('FROM analyses');
      expect(texts[1]).toContain('UPDATE analyses');
      expect(texts[2]).toContain('SELECT settlement FROM outcomes');
    });

    it('leaves out what a row does not carry and keeps what it does, one embedding and one UPDATE per row', async () => {
      mockGenerateEmbedding
        .mockResolvedValueOnce([0.1, 0.2])
        .mockResolvedValueOnce([0.3]);
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW, MIDDAY_ROW])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      await runMain();

      expect(mockGenerateEmbedding.mock.calls).toEqual([
        [ENTRY_SUMMARY],
        [MIDDAY_SUMMARY],
      ]);
      expect(updateCalls().map((call) => call.slice(1))).toEqual([
        ['[0.1,0.2]', 7],
        ['[0.3]', 8],
      ]);
      expect(logger.info).toHaveBeenCalledWith(
        {
          date: '2026-03-24',
          count: 2,
          updated: 2,
          rowErrors: 0,
          noEmbedding: 0,
        },
        INFO_MESSAGE,
      );
    });

    it('waits for the re-embed before it responds, so a frozen instance cannot skip the last analyses', async () => {
      // The embedding comes back after a real delay. A handler that does not
      // wait returns first, and the UPDATE has not been issued by then.
      mockGenerateEmbedding.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve([0.1, 0.2]), 25);
          }),
      );
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      const res = await runMain();

      expect(res._status).toBe(200);
      expect(updateCalls()).toHaveLength(1);
      expect(logger.info).toHaveBeenCalledWith(
        {
          date: '2026-03-24',
          count: 1,
          updated: 1,
          rowErrors: 0,
          noEmbedding: 0,
        },
        INFO_MESSAGE,
      );
    });

    it('counts a row it gets no embedding for as failed, writes nothing for it, and reports partial', async () => {
      // mockGenerateEmbedding answers null by default: OpenAI failed. The real
      // generateEmbedding has already sent that to Sentry itself, and it never
      // throws, so the null is the only sign the handler gets.
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      const res = await runMain();

      expect(res._status).toBe(200);
      expect(mockGenerateEmbedding).toHaveBeenCalledTimes(1);
      expect(updateCalls()).toHaveLength(0);
      expect(logger.info).toHaveBeenCalledWith(
        {
          date: '2026-03-24',
          count: 1,
          updated: 0,
          rowErrors: 0,
          noEmbedding: 1,
        },
        INFO_MESSAGE,
      );
      expect(res._json).toMatchObject({
        status: 'partial',
        message: '1 of 1 analysis embeddings failed',
        embeddingRows: 1,
        embeddingUpdated: 0,
        embeddingFailed: 1,
        embeddingSelectFailed: false,
      });
      // The outcome row is saved before the re-embed runs.
      expect(mockSaveOutcome).toHaveBeenCalledTimes(1);
      expect(incrementSpy).not.toHaveBeenCalled();
    });

    it('reports partial with a count of the rows that failed, and keeps the rows that were written', async () => {
      // One row embeds and is written, the next gets no embedding.
      mockGenerateEmbedding
        .mockResolvedValueOnce([0.1])
        .mockResolvedValueOnce(null);
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW, MIDDAY_ROW])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      const res = await runMain();

      expect(updateCalls().map((call) => call.slice(1))).toEqual([
        ['[0.1]', 7],
      ]);
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        message: '1 of 2 analysis embeddings failed',
        embeddingRows: 2,
        embeddingUpdated: 1,
        embeddingFailed: 1,
      });
    });

    it('names both causes when the $VIX3M close is missing and the embeddings fail too', async () => {
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      const res = await runMain();

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        message: 'No $VIX3M close saved; 1 of 1 analysis embeddings failed',
        reason: 'vix3m_missing',
        embeddingFailed: 1,
      });
    });

    it('names only the $VIX3M cause when the embeddings are fine', async () => {
      mockSaveOutcome.mockResolvedValue({ vix3mClose: null });
      mockGenerateEmbedding.mockResolvedValue([0.1]);
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      const res = await runMain();

      expect(res._json).toMatchObject({
        status: 'partial',
        message: 'No $VIX3M close saved',
        embeddingFailed: 0,
      });
    });

    it('logs no count when the day has no analyses', async () => {
      mockSql
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      await runMain();

      expect(mockGenerateEmbedding).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalledWith(
        expect.anything(),
        INFO_MESSAGE,
      );
    });

    it('reports a failed analyses SELECT by name, embeds nothing, and still saves and answers', async () => {
      const selectError = new Error('select failed');
      mockSql.mockRejectedValueOnce(selectError);

      const res = await runMain();

      expect(logger.error).toHaveBeenCalledWith(
        { err: selectError, date: '2026-03-24' },
        'fetch-outcomes: analysis embedding SELECT failed',
      );
      expect(incrementSpy).toHaveBeenCalledWith(ERROR_METRIC);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(selectError);
      expect(mockGenerateEmbedding).not.toHaveBeenCalled();
      // The outcome is saved and the run still answers 200: the re-embed is
      // an enrichment, so its failure is partial, not a failed run.
      expect(mockSaveOutcome).toHaveBeenCalledTimes(1);
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        message: 'analysis embeddings SELECT failed',
        embeddingRows: 0,
        embeddingUpdated: 0,
        embeddingFailed: 0,
        embeddingSelectFailed: true,
      });
    });

    it('reports a failed UPDATE by name with the analysis id, counts it, and still answers', async () => {
      const updateError = new Error('update failed');
      mockGenerateEmbedding.mockResolvedValue([0.1]);
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW])
        .mockRejectedValueOnce(updateError)
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      const res = await runMain();

      expect(logger.error).toHaveBeenCalledWith(
        { err: updateError, date: '2026-03-24', analysisId: 7 },
        'fetch-outcomes: analysis embedding row failed',
      );
      expect(incrementSpy).toHaveBeenCalledWith(ERROR_METRIC);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(updateError);
      expect(logger.info).toHaveBeenCalledWith(
        {
          date: '2026-03-24',
          count: 1,
          updated: 0,
          rowErrors: 1,
          noEmbedding: 0,
        },
        INFO_MESSAGE,
      );
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        message: '1 of 1 analysis embeddings failed',
        embeddingRows: 1,
        embeddingUpdated: 0,
        embeddingFailed: 1,
      });
    });

    it('keeps embedding the other rows after one row’s UPDATE fails', async () => {
      const updateError = new Error('update failed');
      mockGenerateEmbedding.mockResolvedValue([0.1]);
      mockSql
        .mockResolvedValueOnce([ENTRY_ROW, MIDDAY_ROW])
        .mockRejectedValueOnce(updateError)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ settlement: 5730 }]);

      const res = await runMain();

      expect(mockGenerateEmbedding).toHaveBeenCalledTimes(2);
      expect(updateCalls()).toHaveLength(2);
      expect(logger.info).toHaveBeenCalledWith(
        {
          date: '2026-03-24',
          count: 2,
          updated: 1,
          rowErrors: 1,
          noEmbedding: 0,
        },
        INFO_MESSAGE,
      );
      expect(res._json).toMatchObject({
        status: 'partial',
        message: '1 of 2 analysis embeddings failed',
      });
    });
  });

  // ── Data-quality check on the saved row ───────────────────

  it('warns when the saved outcomes row holds no settlement', async () => {
    // A malformed last candle: Schwab sent a null close. The row is saved
    // with it, and the stored settlement then reads back NULL.
    const candles = makeCandles();
    candles[2] = { ...candles[2]!, close: null as never };
    mockedSchwabFetch.mockResolvedValueOnce(makeIntradayResponse(candles));
    mockedSchwabFetch.mockResolvedValueOnce(makeQuotesResponse());
    // The analyses SELECT (none today), then the data-quality SELECT.
    mockSql
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ settlement: null }]);

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Data quality alert: outcomes has 1 rows but ALL values are zero/null for 2026-03-24',
      'warning',
    );
  });

  // ── Error scenarios ───────────────────────────────────────

  it('returns 502 when intraday schwabFetch fails', async () => {
    mockedSchwabFetch.mockResolvedValueOnce({
      ok: false,
      error: 'Schwab API down',
      status: 502,
    });

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(502);
    expect(res._json).toEqual({ error: 'Schwab API down' });
    expect(mockSaveOutcome).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Cron fetch-outcomes threw UpstreamFetchError',
      cronHealthEvent('fetch-outcomes', 'cron-exception'),
    );
  });

  it('skips quietly (200, skipped, no capture) when Schwab is logged out', async () => {
    mockedSchwabFetch.mockResolvedValueOnce({
      ok: false,
      error: '[SCHWAB_TOKEN_EXPIRED] No tokens found.',
      status: 401,
      code: 'SCHWAB_TOKEN_EXPIRED',
    });

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'skipped',
      skipped: true,
      reason: 'schwab_logged_out',
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockSaveOutcome).not.toHaveBeenCalled();
    // No follow-up VIX fetch once we know we're logged out.
    expect(mockedSchwabFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['SCHWAB_TOKEN_ERROR', 500],
    ['SCHWAB_API_REJECTED', 401],
    ['SCHWAB_API_NETWORK', 504],
  ] as const)('stays a captured 502 on %s', async (code, status) => {
    mockedSchwabFetch.mockResolvedValueOnce({
      ok: false,
      error: `[${code}] boom`,
      status,
      code,
    });

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(502);
    expect(res._json).toEqual({ error: `[${code}] boom` });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Cron fetch-outcomes threw UpstreamFetchError',
      cronHealthEvent('fetch-outcomes', 'cron-exception'),
    );
  });

  it('returns 200 with skipped when no candles found for today', async () => {
    // Return candles with a different date (yesterday) so they get filtered out
    const yesterday = new Date('2026-03-23T14:30:00.000Z').getTime();
    const staleCandles = [
      {
        open: 5700,
        high: 5720,
        low: 5695,
        close: 5710,
        volume: 100,
        datetime: yesterday,
      },
    ];
    mockedSchwabFetch.mockResolvedValueOnce(makeIntradayResponse(staleCandles));

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true, reason: 'No candles' });
    expect(mockSaveOutcome).not.toHaveBeenCalled();
  });

  it('still saves SPX data when VIX quotes fail (warns but does not error)', async () => {
    mockedSchwabFetch.mockResolvedValueOnce(makeIntradayResponse());
    mockedSchwabFetch.mockResolvedValueOnce({
      ok: false,
      error: 'VIX unavailable',
      status: 502,
    });

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      settlement: 5730,
      vixClose: null,
      vix1dClose: null,
    });

    expect(mockSaveOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        settlement: 5730,
        vixClose: undefined,
        vix1dClose: undefined,
      }),
    );
  });

  it('returns 500 when saveOutcome throws unexpectedly', async () => {
    mockedSchwabFetch.mockResolvedValueOnce(makeIntradayResponse());
    mockedSchwabFetch.mockResolvedValueOnce(makeQuotesResponse());
    mockSaveOutcome.mockRejectedValueOnce(new Error('DB connection lost'));

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Cron fetch-outcomes threw Error',
      cronHealthEvent('fetch-outcomes', 'cron-exception'),
    );
  });

  // ── Backfill mode ─────────────────────────────────────────

  describe('backfill mode', () => {
    // Helper: daily candles spanning several days (stamped at a midnight in
    // CT/ET, 05:00Z, as Schwab stamps them)
    function makeDailyCandles() {
      // Use dates that are clearly in the past relative to 2026-03-24
      return [
        {
          open: 5600,
          high: 5650,
          low: 5580,
          close: 5640,
          volume: 1000,
          datetime: new Date('2026-03-20T05:00:00.000Z').getTime(),
        },
        {
          open: 5640,
          high: 5700,
          low: 5630,
          close: 5690,
          volume: 1100,
          datetime: new Date('2026-03-21T05:00:00.000Z').getTime(),
        },
        {
          open: 5690,
          high: 5710,
          low: 5670,
          close: 5700,
          volume: 900,
          datetime: new Date('2026-03-22T05:00:00.000Z').getTime(),
        },
        {
          open: 5700,
          high: 5730,
          low: 5695,
          close: 5725,
          volume: 950,
          datetime: new Date('2026-03-23T05:00:00.000Z').getTime(),
        },
        // Today's candle should be excluded
        {
          open: 5725,
          high: 5750,
          low: 5720,
          close: 5740,
          volume: 800,
          datetime: new Date('2026-03-24T05:00:00.000Z').getTime(),
        },
      ];
    }

    function makeVixDailyCandles() {
      return [
        {
          open: 17,
          high: 19,
          low: 16,
          close: 18,
          volume: 500,
          datetime: new Date('2026-03-20T05:00:00.000Z').getTime(),
        },
        {
          open: 18,
          high: 20,
          low: 17,
          close: 19,
          volume: 600,
          datetime: new Date('2026-03-21T05:00:00.000Z').getTime(),
        },
        {
          open: 19,
          high: 21,
          low: 18,
          close: 20,
          volume: 550,
          datetime: new Date('2026-03-22T05:00:00.000Z').getTime(),
        },
        {
          open: 20,
          high: 22,
          low: 19,
          close: 21,
          volume: 570,
          datetime: new Date('2026-03-23T05:00:00.000Z').getTime(),
        },
      ];
    }

    // The CBOE VIX1D daily map that refresh-vix1d keeps in Redis, keyed by
    // trading day. 03-22 is left out to cover a day the map does not hold.
    const VIX1D_MAP = {
      '2026-03-20': { o: 14, h: 16, l: 13, c: 15.1 },
      '2026-03-21': { o: 15, h: 16, l: 14, c: 15.2 },
      '2026-03-23': { o: 15, h: 18, l: 14, c: 15.4 },
    };

    const ALL_DAYS = ['2026-03-20', '2026-03-21', '2026-03-22', '2026-03-23'];

    beforeEach(() => {
      // resetAllMocks cleared every default: by default the map is there and
      // every day is new.
      mockRedisGet.mockResolvedValue(VIX1D_MAP);
      mockInsertOutcomeIfMissing.mockResolvedValue(true);
    });

    it('fetches daily candles and fills each completed day that has no row', async () => {
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: { candles: makeDailyCandles(), symbol: '$SPX', empty: false },
      });
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: { candles: makeVixDailyCandles(), symbol: '$VIX', empty: false },
      });

      const req = mockRequest({
        method: 'GET',
        query: { backfill: 'true' },
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = mockResponse();
      await handler(req, res);

      expect(res._status).toBe(200);
      // Today (2026-03-24) should be excluded, so 4 days inserted
      expect(res._json).toEqual({
        backfill: true,
        status: 'success',
        saved: 4,
        present: 0,
        skipped: 0,
        insertedDates: ALL_DAYS,
        // The map holds no close for 03-22.
        vix1dMissingDates: ['2026-03-22'],
      });
      expect(mockInsertOutcomeIfMissing).toHaveBeenCalledTimes(4);

      // One of the days carries the daily bar, the VIX close joined by date
      // and the VIX1D close from the CBOE map.
      expect(mockInsertOutcomeIfMissing).toHaveBeenCalledWith({
        date: '2026-03-20',
        settlement: 5640,
        dayOpen: 5600,
        dayHigh: 5650,
        dayLow: 5580,
        vixClose: 18,
        vix1dClose: 15.1,
      });
    });

    it('never calls saveOutcome: its DO UPDATE would overwrite a stored day', async () => {
      mockDailyHistory();

      await handler(backfillReq(), mockResponse());

      expect(mockInsertOutcomeIfMissing).toHaveBeenCalled();
      expect(mockSaveOutcome).not.toHaveBeenCalled();
    });

    it('counts a day that already has a row as present, and the run is a success', async () => {
      mockDailyHistory();
      mockInsertOutcomeIfMissing.mockResolvedValue(false);

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        backfill: true,
        status: 'success',
        saved: 0,
        present: 4,
        skipped: 0,
        insertedDates: [],
        vix1dMissingDates: [],
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('takes vix1dClose from the CBOE map by date, and leaves it undefined for a day the map lacks', async () => {
      mockDailyHistory();

      await handler(backfillReq(), mockResponse());

      const byDate = Object.fromEntries(
        mockInsertOutcomeIfMissing.mock.calls.map(([input]) => [
          input.date,
          input.vix1dClose,
        ]),
      );
      expect(byDate).toEqual({
        '2026-03-20': 15.1,
        '2026-03-21': 15.2,
        '2026-03-22': undefined,
        '2026-03-23': 15.4,
      });
    });

    it('reads the VIX1D map once per run, from the key the refresh cron writes', async () => {
      mockDailyHistory();

      await handler(backfillReq(), mockResponse());

      expect(mockRedisGet).toHaveBeenCalledTimes(1);
      expect(mockRedisGet).toHaveBeenCalledWith('vix1d:daily-map');
    });

    it.each([
      ['is missing from Redis', null],
      ['is empty', {}],
    ])(
      'saves NULL vix1d and warns, without failing, when the VIX1D map %s',
      async (_label, map) => {
        mockDailyHistory();
        mockRedisGet.mockResolvedValue(map);

        const res = mockResponse();
        await handler(backfillReq(), res);

        expect(res._status).toBe(200);
        expect(res._json).toEqual({
          backfill: true,
          status: 'success',
          saved: 4,
          present: 0,
          skipped: 0,
          insertedDates: ALL_DAYS,
          vix1dMissingDates: ALL_DAYS,
        });
        for (const [input] of mockInsertOutcomeIfMissing.mock.calls) {
          expect(input.vix1dClose).toBeUndefined();
        }
        expect(logger.warn).toHaveBeenCalledWith(
          { key: 'vix1d:daily-map' },
          expect.stringContaining('VIX1D map missing'),
        );
        // ...and one more warn naming every day that was stored without one.
        expect(logger.warn).toHaveBeenCalledWith(
          { dates: ALL_DAYS },
          expect.stringContaining('no VIX1D close'),
        );
        expect(mockCaptureException).not.toHaveBeenCalled();
      },
    );

    it('saves NULL vix1d and warns with the cause, without failing, when the Redis read throws', async () => {
      mockDailyHistory();
      const redisDown = new Error('Redis: connect ETIMEDOUT');
      mockRedisGet.mockRejectedValue(redisDown);

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        backfill: true,
        status: 'success',
        saved: 4,
        present: 0,
        skipped: 0,
        insertedDates: ALL_DAYS,
        vix1dMissingDates: ALL_DAYS,
      });
      for (const [input] of mockInsertOutcomeIfMissing.mock.calls) {
        expect(input.vix1dClose).toBeUndefined();
      }
      expect(logger.warn).toHaveBeenCalledWith(
        { err: redisDown, key: 'vix1d:daily-map' },
        expect.stringContaining('VIX1D map read failed'),
      );
    });

    it('logs the inserted dates and leaves the days that were present out of them', async () => {
      mockDailyHistory();
      mockInsertOutcomeIfMissing
        .mockResolvedValueOnce(false) // 03-20 already stored
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      await handler(backfillReq(), mockResponse());

      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          insertedDates: ['2026-03-21', '2026-03-23'],
          saved: 2,
          present: 2,
          skipped: 0,
        }),
        'fetch-outcomes: backfill complete',
      );
    });

    // A day stored with a NULL vix1d_close can never be repaired by a re-run
    // (DO NOTHING), so the run names it: one warn, and the response lists it.
    function noCloseWarns() {
      const warn = logger.warn as ReturnType<typeof vi.fn>;
      return warn.mock.calls.filter(([, message]) =>
        String(message).includes('no VIX1D close'),
      );
    }

    it('lists an inserted day the map has no close for, with one warn naming it', async () => {
      mockDailyHistory(); // the default map holds no close for 03-22

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._json).toMatchObject({
        insertedDates: ALL_DAYS,
        vix1dMissingDates: ['2026-03-22'],
      });
      expect(noCloseWarns()).toEqual([
        [{ dates: ['2026-03-22'] }, expect.stringContaining('no VIX1D close')],
      ]);
      // The map itself is fine, so no whole-map warning.
      expect(logger.warn).not.toHaveBeenCalledWith(
        { key: 'vix1d:daily-map' },
        expect.anything(),
      );
    });

    it('keeps a present day and a failed day out of vix1dMissingDates, even when the map lacks them', async () => {
      mockDailyHistory();
      // The map lacks 03-20 (present below) and 03-22 (its insert fails).
      mockRedisGet.mockResolvedValue({
        '2026-03-21': { o: 15, h: 16, l: 14, c: 15.2 },
        '2026-03-23': { o: 15, h: 18, l: 14, c: 15.4 },
      });
      mockInsertOutcomeIfMissing
        .mockResolvedValueOnce(false) // 03-20 already stored
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('connection lost'))
        .mockResolvedValueOnce(true);

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._json).toMatchObject({
        insertedDates: ['2026-03-21', '2026-03-23'],
        vix1dMissingDates: [],
      });
      expect(noCloseWarns()).toEqual([]);
    });

    it('lists no missing dates and does not warn when every inserted day has a close', async () => {
      mockDailyHistory();
      mockRedisGet.mockResolvedValue({
        ...VIX1D_MAP,
        '2026-03-22': { o: 15, h: 17, l: 14, c: 15.3 },
      });

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._json).toMatchObject({
        insertedDates: ALL_DAYS,
        vix1dMissingDates: [],
      });
      expect(noCloseWarns()).toEqual([]);
    });

    it('treats a VIX1D close of 0 as a real close: not listed, not warned about, stored as 0', async () => {
      mockDailyHistory();
      mockRedisGet.mockResolvedValue({
        '2026-03-20': { o: 0, h: 0, l: 0, c: 0 },
        '2026-03-21': { o: 15, h: 16, l: 14, c: 15.2 },
        '2026-03-22': { o: 15, h: 17, l: 14, c: 15.3 },
        '2026-03-23': { o: 15, h: 18, l: 14, c: 15.4 },
      });

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._json).toMatchObject({
        insertedDates: ALL_DAYS,
        vix1dMissingDates: [],
      });
      expect(noCloseWarns()).toEqual([]);
      expect(mockInsertOutcomeIfMissing).toHaveBeenCalledWith(
        expect.objectContaining({ date: '2026-03-20', vix1dClose: 0 }),
      );
    });

    it('adds up a mixed run: inserted, already present and failed days', async () => {
      mockDailyHistory();
      mockInsertOutcomeIfMissing
        .mockResolvedValueOnce(true) // 03-20 inserted
        .mockResolvedValueOnce(false) // 03-21 already stored
        .mockRejectedValueOnce(new Error('connection lost')) // 03-22 fails
        .mockResolvedValueOnce(true); // 03-23 inserted

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        backfill: true,
        status: 'partial',
        saved: 2,
        present: 1,
        skipped: 1,
        // Neither the present day (03-21) nor the failed one (03-22) is listed.
        insertedDates: ['2026-03-20', '2026-03-23'],
        vix1dMissingDates: [],
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'connection lost' }),
        {
          tags: { 'cron.job': 'fetch-outcomes', mode: 'backfill' },
          extra: {
            saved: 2,
            skipped: 1,
            total: 4,
            failedDates: ['2026-03-22'],
          },
        },
      );
    });

    it('returns 502 when SPX fetch fails in backfill', async () => {
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: false,
        error: 'SPX history unavailable',
        status: 502,
      });

      const req = mockRequest({
        method: 'GET',
        query: { backfill: 'true' },
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = mockResponse();
      await handler(req, res);

      expect(res._status).toBe(502);
      expect(res._json).toEqual({ error: 'SPX history unavailable' });
    });

    it('returns 502 and inserts nothing when the VIX history call fails: a day saved without its VIX close cannot be filled on a re-run', async () => {
      // The SPX history is good, so a run that went on would insert all four
      // days with a NULL vix_close, and the insert is DO NOTHING.
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: { candles: makeDailyCandles(), symbol: '$SPX', empty: false },
      });
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: false,
        error: 'VIX history unavailable',
        status: 502,
      });

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._status).toBe(502);
      expect(res._json).toEqual({ error: 'VIX history unavailable' });
      expect(mockInsertOutcomeIfMissing).not.toHaveBeenCalled();
      expect(mockSaveOutcome).not.toHaveBeenCalled();
      // It stops where the SPX failure stops: before the VIX1D map is read.
      expect(mockRedisGet).not.toHaveBeenCalled();
    });

    it('returns 401 and runs nothing when the secret is wrong', async () => {
      process.env.CRON_SECRET = 'correct-secret';

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { backfill: 'true' },
          headers: { authorization: 'Bearer wrong-secret' },
        }),
        res,
      );

      expect(res._status).toBe(401);
      expect(res._json).toEqual({ error: 'Unauthorized' });
      expect(mockedSchwabFetch).not.toHaveBeenCalled();
      expect(mockInsertOutcomeIfMissing).not.toHaveBeenCalled();
    });

    it('skips days where the insert throws and counts them in skipped', async () => {
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: { candles: makeDailyCandles(), symbol: '$SPX', empty: false },
      });
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: { candles: makeVixDailyCandles(), symbol: '$VIX', empty: false },
      });

      // First two inserts succeed, third and fourth fail
      mockInsertOutcomeIfMissing
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('duplicate key'))
        .mockRejectedValueOnce(new Error('duplicate key'));

      const req = mockRequest({
        method: 'GET',
        query: { backfill: 'true' },
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = mockResponse();
      await handler(req, res);

      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        backfill: true,
        status: 'partial',
        saved: 2,
        present: 0,
        skipped: 2,
        insertedDates: ['2026-03-20', '2026-03-21'],
        vix1dMissingDates: [],
      });
      // One Sentry event per run (not per day), naming the failed days.
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'duplicate key' }),
        {
          tags: { 'cron.job': 'fetch-outcomes', mode: 'backfill' },
          extra: {
            saved: 2,
            skipped: 2,
            total: 4,
            failedDates: ['2026-03-22', '2026-03-23'],
          },
        },
      );
    });

    function backfillReq() {
      return mockRequest({
        method: 'GET',
        query: { backfill: 'true' },
        headers: { authorization: 'Bearer test-secret' },
      });
    }

    function mockDailyHistory() {
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: { candles: makeDailyCandles(), symbol: '$SPX', empty: false },
      });
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: { candles: makeVixDailyCandles(), symbol: '$VIX', empty: false },
      });
    }

    it('reports status success and sends nothing to Sentry when every day saves', async () => {
      mockDailyHistory();

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        backfill: true,
        status: 'success',
        saved: 4,
        present: 0,
        skipped: 0,
        insertedDates: ALL_DAYS,
        vix1dMissingDates: ['2026-03-22'],
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('every insert fails → 500, status error, one Sentry event with the first error', async () => {
      mockDailyHistory();
      const neonDown = new Error('Neon: connection terminated');
      mockInsertOutcomeIfMissing.mockRejectedValue(neonDown);

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._status).toBe(500);
      expect(res._json).toEqual({
        backfill: true,
        status: 'error',
        saved: 0,
        present: 0,
        skipped: 4,
        insertedDates: [],
        vix1dMissingDates: [],
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(neonDown, {
        tags: { 'cron.job': 'fetch-outcomes', mode: 'backfill' },
        extra: {
          saved: 0,
          skipped: 4,
          total: 4,
          failedDates: ['2026-03-20', '2026-03-21', '2026-03-22', '2026-03-23'],
        },
      });
    });

    it('no completed daily candles → 500 and a Sentry event, not a quiet success', async () => {
      // Two months of daily history always holds completed sessions, so an
      // empty set (here: only today's candle) means Schwab returned nothing
      // usable.
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: {
          candles: [makeDailyCandles().at(-1)],
          symbol: '$SPX',
          empty: false,
        },
      });
      mockedSchwabFetch.mockResolvedValueOnce({
        ok: true,
        data: { candles: [], symbol: '$VIX', empty: true },
      });

      const res = mockResponse();
      await handler(backfillReq(), res);

      expect(res._status).toBe(500);
      expect(res._json).toEqual({ error: 'Internal error' });
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            'fetch-outcomes backfill: Schwab returned no completed daily SPX candles',
        }),
      );
      expect(mockInsertOutcomeIfMissing).not.toHaveBeenCalled();
      expect(mockSaveOutcome).not.toHaveBeenCalled();
    });
  });
});
