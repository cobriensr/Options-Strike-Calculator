// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cronHealthEvent,
  isCronHealthCall,
  mockRequest,
  mockResponse,
} from './helpers';

// ── Mocks ─────────────────────────────────────────────────────

const mockSql = Object.assign(vi.fn().mockResolvedValue([]), {
  transaction: vi.fn(),
});

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: vi.fn((req, res) => {
    if (req.method !== 'GET') {
      res.status(405).json({ error: 'GET only' });
      return null;
    }
    const secret = process.env.CRON_SECRET;
    const authHeader = req.headers.authorization ?? '';
    if (!secret || authHeader !== `Bearer ${secret}`) {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    }
    const now = new Date();
    const utcDay = now.getUTCDay();
    const utcHour = now.getUTCHours();
    const isMarketHours =
      utcDay >= 1 && utcDay <= 5 && utcHour >= 13 && utcHour <= 21;
    if (!isMarketHours) {
      res.status(200).json({ skipped: true, reason: 'Outside time window' });
      return null;
    }
    return {
      apiKey: '',
      today: now.toISOString().slice(0, 10),
    };
  }),
}));

import handler from '../cron/check-cone-breach.js';
import { Sentry } from '../_lib/sentry.js';

const JOB = 'check-cone-breach';

/** The cron_health events the wrapper filed for this run. */
const healthEvents = () =>
  vi.mocked(Sentry.captureMessage).mock.calls.filter(isCronHealthCall);

/**
 * A returned `error` carries one cron warning, plus the wrapper's one
 * cron_health event.
 */
function expectOneWarningAndHealthEvent() {
  expect(
    vi
      .mocked(Sentry.captureMessage)
      .mock.calls.filter((c) => !isCronHealthCall(c)),
  ).toHaveLength(1);
  expect(healthEvents()).toEqual([
    [
      `Cron ${JOB} returned status error`,
      cronHealthEvent(JOB, 'cron-status-error'),
    ],
  ]);
}

/** A throw gets one cron_health event from the wrapper. */
function expectExceptionEvent() {
  expect(healthEvents()).toEqual([
    [`Cron ${JOB} threw Error`, cronHealthEvent(JOB, 'cron-exception')],
  ]);
}

// ── Fixtures ──────────────────────────────────────────────────

const MARKET_TIME = new Date('2026-05-08T15:00:00.000Z');
const TODAY = '2026-05-08';
// compute-cone ran at 08:32:21 CT (13:32:21Z in CDT).
const CALC_TIME = '2026-05-08T13:32:21.000Z';

function authedReq() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

interface ConeFixture {
  // null: the column is NOT NULL today, but the handler reads outside data and
  // must treat a missing bound as unparseable, not as 0.
  cone_upper: number | string | null;
  cone_lower: number | string | null;
  calc_time: string | Date;
}

interface BarFixture {
  close: number | string;
  timestamp: string | Date;
  market_time: string;
}

const CONE: ConeFixture = {
  cone_upper: 5810,
  cone_lower: 5790,
  calc_time: CALC_TIME,
};

/** A regular-session bar, stamped with its start as the table stores it. */
function bar(
  start: string,
  close: number | string,
  marketTime = 'r',
): BarFixture {
  return { close, timestamp: start, market_time: marketTime };
}

/**
 * Queue the cone SELECT, then the SELECT of every SPX bar for today. The
 * handler issues these two in this order before any INSERT. Numeric fields
 * accept `number | string` because Neon returns NUMERIC as a string.
 */
function queueConeAndBars(cone: ConeFixture | null, bars: BarFixture[]): void {
  mockSql.mockResolvedValueOnce(cone == null ? [] : [cone]);
  mockSql.mockResolvedValueOnce(bars);
}

/** INSERT values: date, direction, breach_time, spot, bound, pts_past. */
function insertArgs(callIndex: number): unknown[] {
  return mockSql.mock.calls[callIndex]!.slice(1) as unknown[];
}

describe('check-cone-breach handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(MARKET_TIME);
    process.env = { ...originalEnv };
    process.env.CRON_SECRET = 'test-secret';
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Auth + method guards ──────────────────────────────────

  it('returns 405 for non-GET requests', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'POST' }), res);
    expect(res._status).toBe(405);
  });

  it('returns 401 without CRON_SECRET', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', headers: {} }), res);
    expect(res._status).toBe(401);
  });

  // ── Skip paths ────────────────────────────────────────────

  it('skips when no cone_levels row exists for today (pre-9:31)', async () => {
    queueConeAndBars(null, []);

    const res = mockResponse();
    await handler(authedReq(), res);

    // Only the cone SELECT runs; we exit before the bar read.
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(res._json).toMatchObject({
      status: 'skipped',
      reason: 'no_cone_for_today',
    });
  });

  it('skips when no SPX bar is stored for today', async () => {
    queueConeAndBars(CONE, []);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(2); // cone SELECT + bar SELECT
    expect(res._json).toMatchObject({
      status: 'skipped',
      reason: 'no_spx_bar_for_today',
    });
  });

  // ── Inside-cone (no breach) ───────────────────────────────

  it('does not INSERT when every regular close is inside the cone', async () => {
    queueConeAndBars(CONE, [
      bar('2026-05-08T14:00:00.000Z', 5800),
      bar('2026-05-08T14:01:00.000Z', 5810), // on the bound, not past it
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    // 2 SELECTs only — no INSERT
    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(res._json).toMatchObject({
      status: 'success',
      breaches: 0,
      recorded: 0,
    });
  });

  // ── Upper / lower breach ──────────────────────────────────

  it('INSERTs an upper breach stamped with the bar close time', async () => {
    queueConeAndBars(CONE, [bar('2026-05-08T15:00:00.000Z', 5815.5)]);
    // 3rd call = INSERT, returns the new row id
    mockSql.mockResolvedValueOnce([{ id: 42 }]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(3);
    const args = insertArgs(2);
    expect(args[0]).toBe(TODAY);
    expect(args[1]).toBe('upper');
    // The 15:00 bar closes at 15:01: breach_time is a close time.
    expect(args[2]).toBe('2026-05-08T15:01:00.000Z');
    expect(args[3]).toBe(5815.5); // spot_at_breach
    expect(args[4]).toBe(5810); // cone_bound_at_breach
    expect(args[5]).toBe(5.5); // pts_past_bound
    expect(res._json).toMatchObject({
      status: 'success',
      breaches: 1,
      recorded: 1,
    });
  });

  it('INSERTs a lower breach event when a close is below cone_lower', async () => {
    queueConeAndBars(CONE, [bar('2026-05-08T15:00:00.000Z', 5783.25)]);
    mockSql.mockResolvedValueOnce([{ id: 43 }]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(3);
    const args = insertArgs(2);
    expect(args[0]).toBe(TODAY);
    expect(args[1]).toBe('lower');
    expect(args[2]).toBe('2026-05-08T15:01:00.000Z');
    expect(args[3]).toBe(5783.25);
    expect(args[4]).toBe(5790);
    expect(args[5]).toBe(6.75);
  });

  it('INSERTs both sides, in the order they happened, when a session breaches both', async () => {
    queueConeAndBars(CONE, [
      bar('2026-05-08T14:00:00.000Z', 5785), // lower first
      bar('2026-05-08T16:00:00.000Z', 5820), // upper later
    ]);
    mockSql.mockResolvedValueOnce([{ id: 50 }]);
    mockSql.mockResolvedValueOnce([{ id: 51 }]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(4);
    expect(insertArgs(2)[1]).toBe('lower');
    expect(insertArgs(3)[1]).toBe('upper');
    expect(res._json).toMatchObject({ breaches: 2, recorded: 2 });
  });

  // ── The boundary is the rule's, not the SQL's ─────────────

  it('records the first breach of a batch the candle cron wrote in one go', async () => {
    // 10:01 CT (15:01Z) closed past the upper bound, 10:02 went further, and
    // 10:04 is back inside. The old cron read only the newest bar and
    // recorded nothing. The breach belongs at 10:02, the 10:01 bar's close.
    queueConeAndBars(CONE, [
      bar('2026-05-08T15:01:00.000Z', 5818),
      bar('2026-05-08T15:02:00.000Z', 5830),
      bar('2026-05-08T15:03:00.000Z', 5805),
      bar('2026-05-08T15:04:00.000Z', 5800),
    ]);
    mockSql.mockResolvedValueOnce([{ id: 60 }]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(3);
    const args = insertArgs(2);
    expect(args[1]).toBe('upper');
    expect(args[2]).toBe('2026-05-08T15:02:00.000Z');
    expect(args[3]).toBe(5818);
    expect(args[5]).toBe(8);
  });

  it('ignores a pre-market bar beyond the cone (2026-11-23)', async () => {
    queueConeAndBars(CONE, [bar('2026-05-08T13:25:00.000Z', 5700, 'pr')]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(2); // no INSERT
    expect(res._json).toMatchObject({ status: 'success', breaches: 0 });
  });

  it('ignores a post-market bar beyond the cone', async () => {
    // After calc_time, so only the regular-session filter keeps it out.
    queueConeAndBars(CONE, [
      bar('2026-05-08T14:00:00.000Z', 5800),
      bar('2026-05-08T20:00:00.000Z', 5700, 'po'),
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(res._json).toMatchObject({ status: 'success', breaches: 0 });
  });

  it('ignores a regular bar that closed before the cone was computed (2026-06-22)', async () => {
    // 08:31 CT bar: start 13:31:00Z, close 13:32:00Z, calc 13:32:21Z.
    queueConeAndBars(CONE, [bar('2026-05-08T13:31:00.000Z', 5700)]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(res._json).toMatchObject({ breaches: 0, recorded: 0 });
  });

  it('counts the 08:32 bar, which was still open at the calc', async () => {
    queueConeAndBars(CONE, [bar('2026-05-08T13:32:00.000Z', 5820)]);
    mockSql.mockResolvedValueOnce([{ id: 61 }]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(3);
    expect(insertArgs(2)[2]).toBe('2026-05-08T13:33:00.000Z');
  });

  // ── Failure modes ─────────────────────────────────────────

  it('surfaces a failed breach INSERT as a 500 with a captured exception', async () => {
    queueConeAndBars(CONE, [bar('2026-05-08T15:00:00.000Z', 5815.5)]);
    const insertError = new Error('insert failed');
    mockSql.mockRejectedValueOnce(insertError);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(3);
    expect(res._status).toBe(500);
    expect(res._json).toEqual({
      job: 'check-cone-breach',
      error: 'Internal error',
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(insertError);
    expectExceptionEvent();
  });

  it('surfaces a failed bar SELECT as a 500 with a captured exception', async () => {
    mockSql.mockResolvedValueOnce([CONE]);
    const readError = new Error('connection lost');
    mockSql.mockRejectedValueOnce(readError);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalledWith(readError);
    expectExceptionEvent();
  });

  // ── Idempotency ───────────────────────────────────────────

  it('does not double-record when the same direction has already breached', async () => {
    queueConeAndBars(CONE, [bar('2026-05-08T15:00:00.000Z', 5815)]);
    // ON CONFLICT DO NOTHING + RETURNING id → empty rows on duplicate
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(authedReq(), res);

    // The INSERT was attempted again (the rule is stateless, the unique key
    // keeps the first row), but nothing new was recorded.
    expect(mockSql).toHaveBeenCalledTimes(3);
    expect(res._json).toMatchObject({
      status: 'success',
      breaches: 1,
      recorded: 0,
    });
  });

  // ── String-typed Neon values ──────────────────────────────

  it('parses Neon numeric strings and Date timestamps', async () => {
    queueConeAndBars(
      {
        // Neon returns NUMERIC as strings; TIMESTAMPTZ can arrive as a Date.
        cone_upper: '5810.00',
        cone_lower: '5790.00',
        calc_time: new Date(CALC_TIME),
      },
      [
        {
          close: '5815.50',
          timestamp: new Date('2026-05-08T15:00:00.000Z'),
          market_time: 'r',
        },
      ],
    );
    mockSql.mockResolvedValueOnce([{ id: 44 }]);

    const res = mockResponse();
    await handler(authedReq(), res);

    const args = insertArgs(2);
    expect(args[1]).toBe('upper');
    expect(args[2]).toBe('2026-05-08T15:01:00.000Z');
    expect(args[5]).toBe(5.5); // pts_past, computed from parsed strings
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  // ── Error paths: returned `error` must still reach Sentry ──
  //
  // withCronInstrumentation captures only thrown errors; a returned
  // `status: 'error'` gets a red check-in and nothing else (R4).

  it('returns error and warns Sentry when a cone bound is unparseable', async () => {
    queueConeAndBars({ ...CONE, cone_upper: 'not-a-number' }, []);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'check-cone-breach',
      status: 'error',
      reason: 'cone_bounds_unparseable',
    });
    // Exits before the bar read; nothing is written.
    expect(mockSql).toHaveBeenCalledTimes(1);
    expectOneWarningAndHealthEvent();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'check-cone-breach: cone bounds unparseable',
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['check-cone-breach', 'cone-bounds-unparseable'],
        extra: expect.objectContaining({
          coneUpper: 'not-a-number',
          coneLower: 5790,
        }),
      }),
    );
  });

  it.each([
    ['cone_upper', { cone_upper: null }, { coneUpper: null, coneLower: 5790 }],
    ['cone_lower', { cone_lower: null }, { coneUpper: 5810, coneLower: null }],
  ])(
    'treats a null %s as an unparseable bound, not as 0',
    async (_column, override, extra) => {
      queueConeAndBars({ ...CONE, ...override }, [
        bar('2026-05-08T15:00:00.000Z', 5815.5),
      ]);

      const res = mockResponse();
      await handler(authedReq(), res);

      expect(res._json).toMatchObject({
        status: 'error',
        reason: 'cone_bounds_unparseable',
      });
      // Exits before the bar read; nothing is written.
      expect(mockSql).toHaveBeenCalledTimes(1);
      expectOneWarningAndHealthEvent();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'check-cone-breach: cone bounds unparseable',
        expect.objectContaining({
          fingerprint: ['check-cone-breach', 'cone-bounds-unparseable'],
          extra: expect.objectContaining(extra),
        }),
      );
    },
  );

  it('returns error and warns Sentry when the cone calc_time is unparseable', async () => {
    // Without calc_time the rule cannot tell a bar before the cone from one
    // after it, so it must not run.
    queueConeAndBars({ ...CONE, calc_time: 'garbage' }, [
      bar('2026-05-08T15:00:00.000Z', 5815.5),
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._json).toMatchObject({
      status: 'error',
      reason: 'calc_time_unparseable',
    });
    expect(mockSql).toHaveBeenCalledTimes(1);
    expectOneWarningAndHealthEvent();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'check-cone-breach: cone calc_time unparseable',
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['check-cone-breach', 'calc-time-unparseable'],
        tags: { 'cron.anomaly': 'calc-time-unparseable' },
        extra: { today: TODAY, calcTime: 'garbage' },
      }),
    );
  });

  it('reports a bad bound as a bound problem even when the calc_time is also bad', async () => {
    queueConeAndBars({ ...CONE, cone_lower: 'nope', calc_time: 'garbage' }, []);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._json).toMatchObject({
      status: 'error',
      reason: 'cone_bounds_unparseable',
    });
    expectOneWarningAndHealthEvent();
    // The reason alone would not show which warning went out.
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'check-cone-breach: cone bounds unparseable',
      expect.anything(),
    );
  });

  it('returns error and warns Sentry when a SPX close is unparseable', async () => {
    queueConeAndBars(CONE, [
      bar('2026-05-08T15:00:00.000Z', 5815.5),
      bar('2026-05-08T15:01:00.000Z', 'garbage'),
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._json).toMatchObject({
      status: 'error',
      reason: 'spx_close_unparseable',
    });
    // Cone + bar SELECTs only; no INSERT.
    expect(mockSql).toHaveBeenCalledTimes(2);
    expectOneWarningAndHealthEvent();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'check-cone-breach: SPX close unparseable',
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['check-cone-breach', 'spx-close-unparseable'],
        extra: expect.objectContaining({
          close: 'garbage',
          timestamp: '2026-05-08T15:01:00.000Z',
        }),
      }),
    );
  });
});
