// @vitest-environment node

/**
 * scripts/_lib/strike-exposure-backfill.ts: the date and expiry plan, the
 * store-or-refuse rules, the row mapping and the day worker of
 * scripts/backfill-strike-exposure.ts. UW is a stubbed global `fetch` (uwFetch
 * and withRetry run for real); the database is a fake handle with one method,
 * `query`. logger, sentry and the two Redis limiters are mocked at their
 * module boundaries (R3).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api/_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../api/_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
  metrics: {
    increment: vi.fn(),
    uwRateLimit: vi.fn(),
    uwRateLimitExhausted: vi.fn(),
    uwBudget: vi.fn(),
  },
}));
vi.mock('../../api/_lib/uw-rate-limit.js', () => ({
  acquireUWSlot: vi.fn(async () => {}),
}));
vi.mock('../../api/_lib/uw-concurrency.js', () => ({
  acquireConcurrencySlot: vi.fn(async () => 'slot'),
  releaseConcurrencySlot: vi.fn(async () => {}),
}));

import type { StrikeAllRow as StrikeRow } from '../../api/_lib/strike-all-fetch.js';
import { runDays, storeRows } from './backfill-cli.mjs';
import {
  STRIKE_EXPOSURE_TARGET,
  planLadder,
  planSpot,
  planTasks,
  processStrikeExposureDay,
  summarizeStrikeExposureRun,
  toStrikeExposureRows,
  validateTickerPlan,
  type DayContext,
  type StorePlan,
} from './strike-exposure-backfill.js';

const DATE = '2026-07-23'; // a Thursday (EDT, UTC-4)
const NEXT = '2026-07-24';
// UW's end-of-day board: 16:15 ET.
const EOD = '2026-07-23T20:15:00Z';
const SPOT = { price: 6400.5, time: '2026-07-23T19:59:00Z' };

function row(overrides: Partial<StrikeRow> = {}): StrikeRow {
  return {
    strike: '6400',
    price: '6399',
    time: EOD,
    call_gamma_oi: '500000',
    put_gamma_oi: '-300000',
    call_gamma_ask: '1',
    call_gamma_bid: '2',
    put_gamma_ask: '3',
    put_gamma_bid: '4',
    call_charm_oi: '5',
    put_charm_oi: '6',
    call_charm_ask: '7',
    call_charm_bid: '8',
    put_charm_ask: '9',
    put_charm_bid: '10',
    call_delta_oi: '11',
    put_delta_oi: '12',
    call_vanna_oi: '13',
    put_vanna_oi: '14',
    ...overrides,
  };
}

describe('planTasks', () => {
  it('SPX 0DTE and next trading day, SPY and QQQ primary expiry, no NDX', () => {
    expect(planTasks(DATE)).toEqual([
      { ticker: 'SPX', expiry: DATE },
      { ticker: 'SPX', expiry: NEXT },
      { ticker: 'SPY', expiry: DATE },
      { ticker: 'QQQ', expiry: DATE },
    ]);
  });

  it.each([
    [
      'a Friday before a Monday holiday (Labor Day)',
      '2026-09-04',
      '2026-09-08',
    ],
    ['a Friday before MLK Day', '2026-01-16', '2026-01-20'],
    ['a Friday', '2026-07-31', '2026-08-03'],
  ])('%s: SPX 1DTE is the next trading day', (_name, date, next) => {
    const spx = planTasks(date).filter((t) => t.ticker === 'SPX');
    expect(spx.map((t) => t.expiry)).toEqual([date, next]);
  });
});

describe('planSpot', () => {
  it('uses a spot from the day asked for', () => {
    expect(planSpot(SPOT, 'SPX', DATE)).toEqual({
      action: 'use',
      price: 6400.5,
    });
  });

  it('reads the day in ET: an after-hours spot is still that day', () => {
    // 21:30 ET on 07-23 is 01:30Z on 07-24.
    expect(
      planSpot({ price: 6400.5, time: '2026-07-24T01:30:00Z' }, 'SPX', DATE),
    ).toEqual({ action: 'use', price: 6400.5 });
  });

  it('fails with no usable spot: no window is guessed', () => {
    const plan = planSpot(null, 'SPY', DATE);
    expect(plan.action).toBe('fail');
    expect(plan).toMatchObject({ message: expect.stringContaining('SPY') });
  });

  it.each([
    ['the day before', '2026-07-22T19:59:00Z', 'stale_spot'],
    ['the day after', '2026-07-24T14:00:00Z', 'wrong_day'],
  ])('skips a spot from %s', (_name, time, kind) => {
    const plan = planSpot({ price: 6400.5, time }, 'SPX', DATE);
    expect(plan).toMatchObject({ action: 'skip', kind });
    expect(plan).toMatchObject({ message: expect.stringContaining(DATE) });
  });
});

describe('planLadder', () => {
  it('stores the in-range rows at the helper spot and the 5-minute floor of the NEWEST row time', () => {
    const rows = [
      // rows[0] is not the newest, and is below spot - 200
      row({ strike: '6100', time: '2026-07-23T19:50:00Z' }),
      row({ strike: '6300', time: '2026-07-23T20:14:59Z' }),
      row({ strike: '6400', time: '2026-07-23T20:12:10Z' }),
      row({ strike: '6700', time: '2026-07-23T20:00:00Z' }), // above spot + 200
    ];

    const plan = planLadder(rows, SPOT.price, 'SPX', DATE, DATE);

    expect(plan).toEqual({
      action: 'store',
      rows: [rows[1], rows[2]],
      // 20:14:59 is the newest row time; it floors to 20:10.
      timestamp: '2026-07-23T20:10:00.000Z',
      // The helper spot, not the rows' own 6399.
      price: 6400.5,
    });
  });

  it('applies the ticker window: SPY is spot ± 20', () => {
    const rows = [row({ strike: '600' }), row({ strike: '625' })];
    const plan = planLadder(rows, 640.25, 'SPY', DATE, DATE);
    expect(plan).toMatchObject({ action: 'store', rows: [rows[1]] });
  });

  it('checks the day, not the expiry: SPX 1DTE is stored when its newest row is on the day asked for', () => {
    const plan = planLadder([row()], SPOT.price, 'SPX', NEXT, DATE);
    expect(plan.action).toBe('store');
  });

  it.each([
    ['0DTE', DATE],
    ['1DTE', NEXT],
  ])(
    'refuses a %s ladder whose newest row is from the day before (the F5 stray)',
    (_name, expiry) => {
      const plan = planLadder(
        [row({ time: '2026-07-22T20:15:00Z' })],
        SPOT.price,
        'SPX',
        expiry,
        DATE,
      );
      expect(plan).toMatchObject({ action: 'skip', kind: 'stale' });
      expect(plan).toMatchObject({
        message: expect.stringContaining('2026-07-22'),
      });
    },
  );

  it('refuses a ladder whose newest row is from the day after', () => {
    const plan = planLadder(
      [row({ time: '2026-07-24T20:15:00Z' })],
      SPOT.price,
      'SPX',
      DATE,
      DATE,
    );
    expect(plan).toMatchObject({ action: 'skip', kind: 'wrong_day' });
    expect(plan).toMatchObject({
      message: expect.stringContaining('2026-07-24'),
    });
  });

  it('reads the ladder day in ET: a newest row at 21:30 ET is still that day, stored at its own time', () => {
    // 21:30 ET on 07-23 is 01:30Z on 07-24, a different UTC date.
    const rows = [row({ time: '2026-07-24T01:30:00Z' })];
    const plan = planLadder(rows, SPOT.price, 'SPX', DATE, DATE);
    expect(plan).toEqual({
      action: 'store',
      rows,
      timestamp: '2026-07-24T01:30:00.000Z',
      price: 6400.5,
    });
  });

  it('reads the ladder day in ET: a newest row at 00:30 ET the next day is another day', () => {
    // 00:30 ET on 07-24 is 04:30Z on 07-24: after the ET midnight, so the day after.
    const plan = planLadder(
      [row({ time: '2026-07-24T04:30:00Z' })],
      SPOT.price,
      'SPX',
      DATE,
      DATE,
    );
    expect(plan).toMatchObject({ action: 'skip', kind: 'wrong_day' });
    expect(plan).toMatchObject({
      message: expect.stringContaining('2026-07-24'),
    });
  });

  it('one stray row among rows from the day does not matter: the newest row decides', () => {
    const plan = planLadder(
      [row({ time: '2026-07-22T20:15:00Z' }), row({ strike: '6401' })],
      SPOT.price,
      'SPX',
      DATE,
      DATE,
    );
    expect(plan.action).toBe('store');
  });

  it.each([
    ['empty', [] as StrikeRow[], 'skip', 'empty'],
    [
      'outside_window',
      [row({ strike: '5000' }), row({ strike: '9000' })],
      'skip',
      'outside_window',
    ],
    [
      'all_zero',
      [row({ call_gamma_oi: '0', put_gamma_oi: '0' })],
      'skip',
      'all_zero',
    ],
  ])(
    'skips %s, naming the ticker, expiry and date',
    (_n, rows, action, kind) => {
      const plan = planLadder(rows, SPOT.price, 'SPX', DATE, DATE);
      expect(plan).toMatchObject({ action, kind });
      expect(plan).toMatchObject({
        message: expect.stringMatching(/SPX 2026-07-23/),
      });
    },
  );

  it('fails when no row carries a parseable time', () => {
    const plan = planLadder(
      [row({ time: 'garbage' })],
      SPOT.price,
      'SPX',
      DATE,
      DATE,
    );
    expect(plan).toMatchObject({ action: 'fail', kind: 'malformed' });
  });

  it('fails on a full page: the ladder may be cut off, as in the live cron', () => {
    const full = Array.from({ length: 500 }, (_, i) =>
      row({ strike: String(6300 + (i % 100)) }),
    );
    const plan = planLadder(full, SPOT.price, 'SPX', DATE, DATE);
    expect(plan).toMatchObject({ action: 'fail', kind: 'malformed' });
    expect(plan).toMatchObject({
      message: expect.stringContaining('full page of 500'),
    });
  });

  it('accepts 499 rows: one short of a full page', () => {
    const rows = Array.from({ length: 499 }, (_, i) =>
      row({ strike: String(6300 + (i % 100)) }),
    );
    expect(planLadder(rows, SPOT.price, 'SPX', DATE, DATE).action).toBe(
      'store',
    );
  });
});

describe('toStrikeExposureRows', () => {
  const plan: StorePlan = {
    action: 'store',
    rows: [row({ strike: '6395', price: '6399' }), row({ strike: '6400' })],
    timestamp: '2026-07-23T20:10:00.000Z',
    price: 6400.5,
  };

  it('maps each row under the day, the ticker, the expiry and the plan timestamp, with the helper spot as price', () => {
    const rows = toStrikeExposureRows(plan, 'SPX', NEXT, DATE);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      date: DATE,
      timestamp: '2026-07-23T20:10:00.000Z',
      ticker: 'SPX',
      expiry: NEXT,
      strike: '6395',
      // The helper spot, not the row's own 6399.
      price: 6400.5,
      call_gamma_oi: '500000',
      put_gamma_oi: '-300000',
      call_gamma_ask: '1',
      call_gamma_bid: '2',
      put_gamma_ask: '3',
      put_gamma_bid: '4',
      call_charm_oi: '5',
      put_charm_oi: '6',
      call_charm_ask: '7',
      call_charm_bid: '8',
      put_charm_ask: '9',
      put_charm_bid: '10',
      call_delta_oi: '11',
      put_delta_oi: '12',
      call_vanna_oi: '13',
      put_vanna_oi: '14',
    });
  });

  it('has a value for every column of the write target', () => {
    const [first] = toStrikeExposureRows(plan, 'SPX', DATE, DATE);
    expect(Object.keys(first!).sort()).toEqual(
      [...STRIKE_EXPOSURE_TARGET.columns].sort(),
    );
  });
});

describe('STRIKE_EXPOSURE_TARGET', () => {
  it("conflicts on the table's unique key and never updates", () => {
    expect(STRIKE_EXPOSURE_TARGET.table).toBe('strike_exposures');
    expect(STRIKE_EXPOSURE_TARGET.conflictTarget).toBe(
      '(date, timestamp, ticker, strike, expiry)',
    );
  });

  it('writes in statements of 500 rows', async () => {
    const many: StorePlan = {
      action: 'store',
      rows: Array.from({ length: 1201 }, (_, i) => row({ strike: String(i) })),
      timestamp: '2026-07-23T20:10:00.000Z',
      price: 6400.5,
    };
    const sql = makeSql();

    const stored = await storeRows(
      sql,
      STRIKE_EXPOSURE_TARGET,
      toStrikeExposureRows(many, 'SPX', DATE, DATE),
      { dryRun: false },
    );

    expect(stored).toBe(1201);
    const sizes = sql.query.mock.calls.map(
      (c) => c[1].length / STRIKE_EXPOSURE_TARGET.columns.length,
    );
    expect(sizes).toEqual([500, 500, 201]);
    for (const [text] of sql.query.mock.calls) {
      expect(text).toContain(
        'ON CONFLICT (date, timestamp, ticker, strike, expiry) DO NOTHING',
      );
    }
  });
});

describe('validateTickerPlan', () => {
  it('accepts the shipped list at concurrency 1', () => {
    expect(validateTickerPlan(['SPX', 'SPY', 'QQQ'], 1)).toBeNull();
  });

  it.each([
    ['an empty ticker list', [] as string[], 1, /no tickers/],
    ['a ticker with no ATM range (NDX)', ['SPX', 'NDX'], 1, /NDX/],
    ['concurrency 0', ['SPX'], 0, /concurrency/],
    ['a fractional concurrency', ['SPX'], 1.5, /concurrency/],
  ])('refuses %s', (_name, tickers, concurrency, message) => {
    expect(validateTickerPlan(tickers, concurrency)).toMatch(message);
  });
});

// ── The day worker ─────────────────────────────────────────

const SPOTS: Record<string, number> = { SPX: 6400.5, SPY: 640.25, QQQ: 560.5 };
const STRIKES: Record<string, string[]> = {
  SPX: ['6300', '6400', '6500'],
  SPY: ['630', '640', '650'],
  QQQ: ['550', '560', '570'],
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ data }), { status });

/** UW's answer for `url` when nothing is wrong: spot rows, then a ladder. */
function healthyAnswer(url: URL): Response {
  const ticker = url.pathname.split('/')[3]!;
  if (url.pathname.endsWith('/spot-exposures')) {
    return json([
      // The newest row is not first.
      { price: '1', time: '2026-07-23T13:31:00Z' },
      { price: String(SPOTS[ticker]), time: '2026-07-23T19:59:00Z' },
    ]);
  }
  return json(
    STRIKES[ticker]!.map((strike, i) =>
      row({
        strike,
        // The first row is older than the rest.
        time: i === 0 ? '2026-07-23T19:50:00Z' : EOD,
      }),
    ),
  );
}

type Answer = (url: URL) => Response | Promise<Response>;

function stubUw(answer: Answer = healthyAnswer) {
  const fetchMock = vi.fn(async (input: string) => answer(new URL(input)));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const requested = (fetchMock: ReturnType<typeof stubUw>) =>
  (fetchMock.mock.calls as unknown[][]).map((c) => new URL(String(c[0])));

const ladderRequests = (fetchMock: ReturnType<typeof stubUw>) =>
  requested(fetchMock).filter((u) =>
    u.pathname.endsWith('/spot-exposures/expiry-strike'),
  );

function makeSql() {
  return {
    query: vi.fn(async (_text: string, values: unknown[]) =>
      Array.from(
        { length: values.length / STRIKE_EXPOSURE_TARGET.columns.length },
        (_, id) => ({ id }),
      ),
    ),
  };
}

function makeCtx(overrides: Partial<DayContext> = {}): DayContext & {
  sql: ReturnType<typeof makeSql>;
} {
  return {
    apiKey: 'test-key',
    sql: makeSql(),
    dryRun: false,
    waitForSlot: async () => {},
    skips: [],
    ...overrides,
  } as DayContext & { sql: ReturnType<typeof makeSql> };
}

const SECRETS = { uwKey: 'test-key', databaseUrl: undefined };

/** The day through runDays, as the script runs it: one result, ok or failed. */
async function runOneDay(ctx: DayContext) {
  const pending = runDays(
    [DATE],
    { allowMarketHours: true, secrets: SECRETS },
    (date) => processStrikeExposureDay(date, ctx),
  );
  // withRetry waits 1 s, 2 s between attempts: run those timers out.
  await vi.runAllTimersAsync();
  return (await pending).days[0]!;
}

describe('processStrikeExposureDay', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('asks UW for the day: each spot and each ladder carry date=D, the ladder its ticker window', async () => {
    const fetchMock = stubUw();
    const ctx = makeCtx();

    const day = await runOneDay(ctx);

    expect(day.ok).toBe(true);
    const urls = requested(fetchMock);
    // Three spots (SPX once for its two expiries), then four ladders.
    const spots = urls.filter((u) => u.pathname.endsWith('/spot-exposures'));
    expect(spots.map((u) => u.pathname.split('/')[3])).toEqual([
      'SPX',
      'SPY',
      'QQQ',
    ]);
    for (const u of spots) expect(u.searchParams.get('date')).toBe(DATE);

    const ladders = ladderRequests(fetchMock);
    expect(
      ladders.map((u) => [
        u.pathname.split('/')[3],
        u.searchParams.get('expirations[]'),
        u.searchParams.get('min_strike'),
        u.searchParams.get('max_strike'),
        u.searchParams.get('limit'),
        u.searchParams.get('date'),
      ]),
    ).toEqual([
      ['SPX', DATE, '6200', '6601', '500', DATE],
      ['SPX', NEXT, '6200', '6601', '500', DATE],
      ['SPY', DATE, '620', '661', '500', DATE],
      ['QQQ', DATE, '540', '581', '500', DATE],
    ]);
    expect(urls.some((u) => u.pathname.includes('NDX'))).toBe(false);
  });

  it('stores each ladder under the day, at the helper spot and the newest row time floored to 5 minutes', async () => {
    stubUw();
    const ctx = makeCtx();

    const day = await runOneDay(ctx);

    expect(day).toMatchObject({
      ok: true,
      value: { fetched: 12, stored: 12, kept: 12 },
    });
    expect(ctx.sql.query).toHaveBeenCalledTimes(4);
    const width = STRIKE_EXPOSURE_TARGET.columns.length;
    const firstRows = ctx.sql.query.mock.calls.map((c) => c[1].slice(0, width));
    // date, timestamp, ticker, expiry, strike, price: SPX/0DTE, SPX/1DTE, SPY, QQQ.
    expect(firstRows.map((v) => v.slice(0, 6))).toEqual([
      [DATE, '2026-07-23T20:15:00.000Z', 'SPX', DATE, '6300', 6400.5],
      [DATE, '2026-07-23T20:15:00.000Z', 'SPX', NEXT, '6300', 6400.5],
      [DATE, '2026-07-23T20:15:00.000Z', 'SPY', DATE, '630', 640.25],
      [DATE, '2026-07-23T20:15:00.000Z', 'QQQ', DATE, '550', 560.5],
    ]);
    expect(ctx.skips).toEqual([]);
  });

  it('a dry run fetches and plans but writes nothing: stored is 0, kept is what would go in', async () => {
    stubUw();
    const ctx = makeCtx({ dryRun: true });

    const day = await runOneDay(ctx);

    expect(day).toMatchObject({
      ok: true,
      value: { fetched: 12, stored: 0, kept: 12 },
    });
    expect(ctx.sql.query).not.toHaveBeenCalled();
  });

  it('a dry run needs no database handle at all', async () => {
    stubUw();

    const day = await runOneDay(makeCtx({ dryRun: true, sql: null }));

    expect(day).toMatchObject({ ok: true, value: { stored: 0, kept: 12 } });
  });

  it('stores nothing for a ladder whose newest row is on another ET day, counts it, and lets the others through', async () => {
    const fetchMock = stubUw((url) => {
      if (
        url.pathname.endsWith('/SPX/spot-exposures/expiry-strike') &&
        url.searchParams.get('expirations[]') === NEXT
      ) {
        // UW served the prior session's ladder for the 1DTE expiry.
        return json(
          STRIKES.SPX!.map((strike) =>
            row({ strike, time: '2026-07-22T20:15:00Z' }),
          ),
        );
      }
      return healthyAnswer(url);
    });
    const ctx = makeCtx();

    const day = await runOneDay(ctx);

    // A refusal is not a failure of the day.
    expect(day).toMatchObject({
      ok: true,
      value: { fetched: 12, stored: 9, kept: 9, skipped: 1, stray: 1 },
    });
    expect(ctx.sql.query).toHaveBeenCalledTimes(3);
    const written = ctx.sql.query.mock.calls.flatMap((c) => c[1]);
    expect(written).not.toContain(NEXT);
    expect(ctx.skips).toEqual([
      expect.objectContaining({
        date: DATE,
        ticker: 'SPX',
        expiry: NEXT,
        kind: 'stale',
      }),
    ]);
    expect(ladderRequests(fetchMock)).toHaveLength(4);
  });

  it('counts a ladder from the day after as a stray too', async () => {
    stubUw((url) =>
      url.pathname.endsWith('/QQQ/spot-exposures/expiry-strike')
        ? json(
            STRIKES.QQQ!.map((strike) =>
              row({ strike, time: '2026-07-24T14:30:00Z' }),
            ),
          )
        : healthyAnswer(url),
    );
    const ctx = makeCtx();

    const day = await runOneDay(ctx);

    expect(day).toMatchObject({ ok: true, value: { stored: 9, stray: 1 } });
    expect(ctx.skips).toEqual([
      expect.objectContaining({ ticker: 'QQQ', kind: 'wrong_day' }),
    ]);
  });

  it('a ticker whose spot is from the day before is skipped before any ladder is asked for', async () => {
    const fetchMock = stubUw((url) =>
      url.pathname.endsWith('/SPY/spot-exposures')
        ? json([{ price: '640', time: '2026-07-22T19:59:00Z' }])
        : healthyAnswer(url),
    );
    const ctx = makeCtx();

    const day = await runOneDay(ctx);

    expect(day).toMatchObject({
      ok: true,
      value: { stored: 9, skipped: 1, stray: 1 },
    });
    expect(
      ladderRequests(fetchMock).some((u) => u.pathname.includes('/SPY/')),
    ).toBe(false);
    expect(ctx.skips).toEqual([
      expect.objectContaining({ ticker: 'SPY', kind: 'stale_spot' }),
    ]);
  });

  it('an empty ladder is a skipped, empty item, not a failure', async () => {
    stubUw((url) =>
      url.pathname.endsWith('/SPY/spot-exposures/expiry-strike')
        ? json([])
        : healthyAnswer(url),
    );
    const ctx = makeCtx();

    const day = await runOneDay(ctx);

    expect(day).toMatchObject({
      ok: true,
      value: { fetched: 9, stored: 9, skipped: 1, emptyItems: 1 },
    });
    expect(ctx.skips).toEqual([
      expect.objectContaining({ ticker: 'SPY', kind: 'empty' }),
    ]);
  });

  it('retries a 503 and stores the ladder once UW answers', async () => {
    let qqqLadderCalls = 0;
    const fetchMock = stubUw((url) => {
      if (
        url.pathname.endsWith('/QQQ/spot-exposures/expiry-strike') &&
        qqqLadderCalls++ === 0
      ) {
        return new Response('unavailable', { status: 503 });
      }
      return healthyAnswer(url);
    });
    const ctx = makeCtx();

    const day = await runOneDay(ctx);

    expect(day).toMatchObject({ ok: true, value: { stored: 12 } });
    expect(
      ladderRequests(fetchMock).filter((u) => u.pathname.includes('/QQQ/')),
    ).toHaveLength(2);
  });

  describe('failures are counted against the day, by kind', () => {
    it('a 503 that does not clear: uw_http_503, after the retries; the other ladders are still written', async () => {
      const fetchMock = stubUw((url) =>
        url.pathname.endsWith('/QQQ/spot-exposures/expiry-strike')
          ? new Response('unavailable', { status: 503 })
          : healthyAnswer(url),
      );
      const ctx = makeCtx();

      const day = await runOneDay(ctx);

      expect(day.ok).toBe(false);
      if (day.ok) return;
      expect(day.failure.kind).toBe('uw_http_503');
      expect(day.failure.detail).toContain(
        '1 of 4 ticker-expiries failed; first (QQQ 2026-07-23): UW API 503',
      );
      // The first try and two retries.
      expect(
        ladderRequests(fetchMock).filter((u) => u.pathname.includes('/QQQ/')),
      ).toHaveLength(3);
      // Idempotent writes: the rest of the day was written; a re-run adds QQQ.
      expect(ctx.sql.query).toHaveBeenCalledTimes(3);
    });

    it('a 429 that does not clear: uw_http_429', async () => {
      stubUw((url) =>
        url.pathname.endsWith('/SPY/spot-exposures')
          ? new Response('Too many requests', { status: 429 })
          : healthyAnswer(url),
      );

      const day = await runOneDay(makeCtx());

      expect(day).toMatchObject({
        ok: false,
        failure: { kind: 'uw_http_429' },
      });
    });

    it('a 403 is final, not retried and not an empty day: uw_http_403', async () => {
      const fetchMock = stubUw((url) =>
        url.pathname.endsWith('/spot-exposures')
          ? new Response('historic_data_access_missing', { status: 403 })
          : healthyAnswer(url),
      );

      const day = await runOneDay(makeCtx());

      expect(day).toMatchObject({
        ok: false,
        failure: { kind: 'uw_http_403' },
      });
      // One request per ticker's spot, no retries; no ladder without a spot.
      expect(requested(fetchMock)).toHaveLength(3);
    });

    it('a body that is not JSON: malformed', async () => {
      stubUw((url) =>
        url.pathname.endsWith('/SPX/spot-exposures/expiry-strike')
          ? new Response('<html>bad gateway</html>', { status: 200 })
          : healthyAnswer(url),
      );

      const day = await runOneDay(makeCtx());

      expect(day).toMatchObject({
        ok: false,
        failure: { kind: 'malformed' },
      });
    });

    it('a network error on a spot request: network, after the retries', async () => {
      const fetchMock = stubUw((url) => {
        if (url.pathname.endsWith('/QQQ/spot-exposures')) {
          throw new TypeError('fetch failed');
        }
        return healthyAnswer(url);
      });

      const day = await runOneDay(makeCtx());

      expect(day).toMatchObject({ ok: false, failure: { kind: 'network' } });
      expect(
        requested(fetchMock).filter((u) => u.pathname.includes('/QQQ/')),
      ).toHaveLength(3);
    });

    it('a ladder body cut off mid-stream: network, after the retries', async () => {
      const fetchMock = stubUw((url) => {
        if (url.pathname.endsWith('/QQQ/spot-exposures/expiry-strike')) {
          // The headers arrived, then the connection dropped during the body.
          return Object.assign(
            new Response(JSON.stringify({ data: [] }), { status: 200 }),
            { json: () => Promise.reject(new TypeError('terminated')) },
          );
        }
        return healthyAnswer(url);
      });
      const ctx = makeCtx();

      const day = await runOneDay(ctx);

      expect(day).toMatchObject({ ok: false, failure: { kind: 'network' } });
      if (day.ok) return;
      expect(day.failure.detail).toContain('QQQ 2026-07-23');
      expect(day.failure.detail).toContain('UW API body read failed');
      // The first try and two retries; the other ladders are still written.
      expect(
        ladderRequests(fetchMock).filter((u) => u.pathname.includes('/QQQ/')),
      ).toHaveLength(3);
      expect(ctx.sql.query).toHaveBeenCalledTimes(3);
    });

    it('no usable spot (UW sent no spot rows): malformed, and no window is guessed', async () => {
      const fetchMock = stubUw((url) =>
        url.pathname.endsWith('/SPX/spot-exposures')
          ? json([])
          : healthyAnswer(url),
      );

      const day = await runOneDay(makeCtx());

      expect(day).toMatchObject({
        ok: false,
        failure: { kind: 'malformed' },
      });
      if (day.ok) return;
      // Both SPX expiries fail on the one missing spot.
      expect(day.failure.detail).toContain('2 of 4 ticker-expiries failed');
      expect(day.failure.detail).toContain('no usable SPX spot');
      expect(
        ladderRequests(fetchMock).some((u) => u.pathname.includes('/SPX/')),
      ).toBe(false);
    });

    it('a full page of 500 rows: malformed, and that ladder is not stored', async () => {
      stubUw((url) =>
        url.pathname.endsWith('/SPY/spot-exposures/expiry-strike')
          ? json(
              Array.from({ length: 500 }, (_, i) =>
                row({ strike: String(630 + (i % 20)) }),
              ),
            )
          : healthyAnswer(url),
      );
      const ctx = makeCtx();

      const day = await runOneDay(ctx);

      expect(day).toMatchObject({
        ok: false,
        failure: { kind: 'malformed' },
      });
      if (day.ok) return;
      expect(day.failure.detail).toContain('full page of 500');
      expect(ctx.sql.query).toHaveBeenCalledTimes(3);
      expect(ctx.sql.query.mock.calls.flatMap((c) => c[1])).not.toContain(
        'SPY',
      );
    });

    it('a rejected write: db, not a warning', async () => {
      stubUw();
      const sql = makeSql();
      sql.query.mockRejectedValue(new Error('relation does not exist'));

      const day = await runOneDay(makeCtx({ sql }));

      expect(day).toMatchObject({ ok: false, failure: { kind: 'db' } });
      if (day.ok) return;
      expect(day.failure.detail).toContain('relation does not exist');
      expect(day.failure.detail).toContain('4 of 4 ticker-expiries failed');
    });
  });
});

describe('summarizeStrikeExposureRun', () => {
  const okValue = {
    fetched: 12,
    stored: 12,
    kept: 12,
  };
  const day = (date: string, value: Record<string, number> = okValue) => ({
    date,
    ok: true as const,
    value: { fetched: 0, stored: 0, ...value },
  });
  const run = (days: ReturnType<typeof day>[]) => ({
    days,
    stoppedBy: null,
    notRun: [],
  });

  it('exits 0 for a clean run', () => {
    const report = summarizeStrikeExposureRun(run([day(DATE)]), [], 4, false);
    expect(report.exitCode).toBe(0);
    expect(report.lines.join('\n')).toContain('fetched 12  stored 12  kept 12');
  });

  it('lists skipped ladders by kind with their dates, and does not change the exit code', () => {
    const report = summarizeStrikeExposureRun(
      run([
        day(DATE, { fetched: 9, stored: 9, kept: 9, skipped: 1, stray: 1 }),
      ]),
      [
        {
          date: DATE,
          ticker: 'SPX',
          expiry: NEXT,
          kind: 'stale',
          message: `${DATE} SPX ${NEXT}: UW answered with a ladder from 2026-07-22`,
        },
      ],
      4,
      false,
    );

    expect(report.exitCode).toBe(0);
    const text = report.lines.join('\n');
    expect(text).toContain('skipped ladders (1; nothing stored for them');
    expect(text).toContain('stale: 1 (2026-07-23 SPX 2026-07-24)');
    expect(text).toContain('a ladder from 2026-07-22');
  });

  it('names a day where every ladder was skipped, so nothing is kept', () => {
    const report = summarizeStrikeExposureRun(
      run([
        day(DATE, { fetched: 12, stored: 0, kept: 0, skipped: 4, stray: 4 }),
      ]),
      [],
      4,
      false,
    );
    expect(report.lines.join('\n')).toContain(
      `days where nothing was kept: ${DATE}`,
    );
  });

  it('exits 1 when a day failed', () => {
    const report = summarizeStrikeExposureRun(
      {
        days: [
          {
            date: DATE,
            ok: false,
            failure: { kind: 'uw_http_503', detail: 'UW API 503' },
          },
        ],
        stoppedBy: null,
        notRun: [],
      },
      [],
      4,
      false,
    );
    expect(report.exitCode).toBe(1);
    expect(report.lines.join('\n')).toContain('uw_http_503');
  });

  it('exits 3 when the guard stopped the run and no day failed', () => {
    const report = summarizeStrikeExposureRun(
      { days: [day(DATE)], stoppedBy: 'Refusing to run', notRun: [NEXT] },
      [],
      4,
      false,
    );
    expect(report.exitCode).toBe(3);
  });

  it('says on a dry run that stored is 0 by design', () => {
    const report = summarizeStrikeExposureRun(run([day(DATE)]), [], 4, true);
    expect(report.lines.join('\n')).toContain('dry run');
  });
});
