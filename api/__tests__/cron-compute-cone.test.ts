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

// cronGuard reports a failed secret check through this module; its own
// test covers what it reports.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
  metrics: {
    increment: vi.fn(),
    cronDeadlineBudget: vi.fn(),
    cronDeadlineMissing: vi.fn(),
  },
}));

// In production the wrappers write each run's state to Upstash (Phase 1c,
// docs/superpowers/specs/2026-12-12-cron-monitor-trim.md), and this file
// stubs production for the check-ins. A null streak tags an event open.
vi.mock('../_lib/cron-state.js', () => ({
  startCronRun: vi.fn(async (): Promise<void> => undefined),
  endCronRun: vi.fn(async (): Promise<number | null> => null),
  countCronFailure: vi.fn(async (): Promise<number | null> => null),
}));

// The real cronGuard runs (it applies the handler's timeCheck, which the
// DST tests below exercise); only the Schwab call is stubbed.
vi.mock('../_lib/api-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/api-helpers.js')>()),
  schwabFetch: vi.fn(),
}));

import handler, { extractAtmMarks } from '../cron/compute-cone.js';
import { schwabFetch } from '../_lib/api-helpers.js';
import { _resetDsnCacheForTest } from '../_lib/cron-instrumentation.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';

// ── Fixtures ──────────────────────────────────────────────────

// 2026-05-08 = Friday; 13:32Z = 9:32 EDT (1 min after compute-cone's
// scheduled fire). Inside the 09:30–09:45 ET window the handler's timeCheck
// requires.
const MARKET_TIME = new Date('2026-05-08T13:32:00.000Z');
const TODAY = '2026-05-08';

/** The cron's own captureMessage calls, without the wrapper's cron_health event. */
const ownMessages = () =>
  vi
    .mocked(Sentry.captureMessage)
    .mock.calls.filter((c) => !isCronHealthCall(c));

/** The cron_health events the wrapper filed for this run. */
const healthEvents = () =>
  vi.mocked(Sentry.captureMessage).mock.calls.filter(isCronHealthCall);

/** A returned `error` gets one cron_health event from the wrapper. */
function expectStatusErrorEvent() {
  expect(healthEvents()).toEqual([
    [
      'Cron compute-cone returned status error',
      cronHealthEvent('compute-cone', 'cron-status-error'),
    ],
  ]);
}

function makeSPXWContract(
  putCall: 'PUT' | 'CALL',
  strike: number,
  mark: number,
) {
  return {
    putCall,
    // OSI-format with SPXW root (whitespace-padded) so the cron's
    // first-token root filter accepts it.
    symbol: `SPXW  260508${putCall === 'PUT' ? 'P' : 'C'}${String(Math.round(strike * 1000)).padStart(8, '0')}`,
    bid: mark - 0.25,
    ask: mark + 0.25,
    mark,
    strikePrice: strike,
    expirationDate: '2026-05-08T21:00:00.000Z',
  };
}

interface ChainOpts {
  spot?: number;
  callStrikes?: Array<[number, number]>; // [strike, mark]
  putStrikes?: Array<[number, number]>;
  expiry?: string;
}

function makeChain(opts: ChainOpts = {}) {
  const spot = opts.spot ?? 5800;
  const expiry = opts.expiry ?? TODAY;
  const expKey = `${expiry}:0`;
  const callExpDateMap: Record<string, Record<string, unknown[]>> = {
    [expKey]: {},
  };
  const putExpDateMap: Record<string, Record<string, unknown[]>> = {
    [expKey]: {},
  };
  for (const [strike, mark] of opts.callStrikes ?? []) {
    callExpDateMap[expKey]![String(strike)] = [
      makeSPXWContract('CALL', strike, mark),
    ];
  }
  for (const [strike, mark] of opts.putStrikes ?? []) {
    putExpDateMap[expKey]![String(strike)] = [
      makeSPXWContract('PUT', strike, mark),
    ];
  }
  return {
    symbol: '$SPX',
    status: 'SUCCESS',
    underlying: { symbol: '$SPX', last: spot, close: spot },
    callExpDateMap,
    putExpDateMap,
  };
}

function authedReq() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

describe('compute-cone handler', () => {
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

  // ── DST: one of the two UTC slots runs in each regime ─────
  //
  // vercel.json fires `32 13,14 * * 1-5`. The 09:30–09:45 ET timeCheck
  // admits 13:32 UTC in EDT and 14:32 UTC in EST, and nothing on a holiday.

  function symmetricChain(expiry: string) {
    return {
      ok: true as const,
      data: makeChain({
        spot: 5800,
        callStrikes: [[5800, 10.0]],
        putStrikes: [[5800, 10.0]],
        expiry,
      }),
    };
  }

  it.each([
    // EDT (UTC-4): Fri 2026-10-30, the last weekday before DST ends.
    ['EDT 13:32 UTC = 09:32 ET', '2026-10-30T13:32:00.000Z', '2026-10-30'],
    // EST (UTC-5): Mon 2026-11-02, the first weekday after.
    ['EST 14:32 UTC = 09:32 ET', '2026-11-02T14:32:00.000Z', '2026-11-02'],
    // Black Friday closes at 13:00 ET; 09:32 is still in session.
    ['early-close day, 14:32 UTC', '2026-11-27T14:32:00.000Z', '2026-11-27'],
  ])('runs at %s and writes the cone', async (_label, instant, date) => {
    vi.setSystemTime(new Date(instant));
    vi.mocked(schwabFetch).mockResolvedValueOnce(symmetricChain(date));

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._json).toMatchObject({ job: 'compute-cone', status: 'success' });
    expect(schwabFetch).toHaveBeenCalledOnce();
    expect(String(vi.mocked(schwabFetch).mock.calls[0]![0])).toContain(
      `fromDate=${date}&toDate=${date}`,
    );
    expect(mockSql).toHaveBeenCalledOnce();
    expect((mockSql.mock.calls[0]!.slice(1) as unknown[])[0]).toBe(date);
  });

  it.each([
    ['EDT 14:32 UTC = 10:32 ET', '2026-10-30T14:32:00.000Z'],
    ['EST 13:32 UTC = 08:32 ET', '2026-11-02T13:32:00.000Z'],
    ['Thanksgiving 13:32 UTC', '2026-11-26T13:32:00.000Z'],
    ['Thanksgiving 14:32 UTC = 09:32 ET', '2026-11-26T14:32:00.000Z'],
  ])('skips at %s without calling Schwab', async (_label, instant) => {
    vi.setSystemTime(new Date(instant));

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toEqual({
      skipped: true,
      reason: 'Outside time window',
    });
    expect(schwabFetch).not.toHaveBeenCalled();
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('answers the skipped slot with a paired in_progress → ok check-in', async () => {
    // The off-regime slot must not turn the Sentry monitor red.
    process.env.SENTRY_DSN = 'https://pubkey@o1.ingest.us.sentry.io/42';
    // Check-ins go out only in production.
    vi.stubEnv('VERCEL_ENV', 'production');
    _resetDsnCacheForTest();
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 202 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      vi.setSystemTime(new Date('2026-11-02T13:32:00.000Z')); // 08:32 EST

      const res = mockResponse();
      await handler(authedReq(), res);

      expect(res._json).toMatchObject({ skipped: true });
      const bodies = fetchMock.mock.calls.map(
        ([, init]) =>
          JSON.parse(String(init?.body)) as {
            monitor_slug: string;
            status: string;
            check_in_id: string;
          },
      );
      expect(bodies.map((b) => [b.monitor_slug, b.status])).toEqual([
        ['compute-cone', 'in_progress'],
        ['compute-cone', 'ok'],
      ]);
      expect(bodies[1]!.check_in_id).toBe(bodies[0]!.check_in_id);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      _resetDsnCacheForTest();
    }
  });

  // ── Happy path ────────────────────────────────────────────

  it('persists a symmetric cone when call mark = put mark', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5800,
        callStrikes: [
          [5795, 8.0],
          [5800, 10.0], // ATM
          [5805, 8.5],
        ],
        putStrikes: [
          [5795, 8.5],
          [5800, 10.0], // ATM, same mark as ATM call
          [5805, 8.0],
        ],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    // Single INSERT into cone_levels — verify the SQL tagged template was
    // called with the right interpolated values.
    expect(mockSql).toHaveBeenCalledTimes(1);
    const callArgs = mockSql.mock.calls[0]!;
    // strings are at index 0, interpolated values follow at 1+. Just verify
    // the values landed in the expected cone math.
    const values = callArgs.slice(1) as unknown[];
    // Order matches the INSERT VALUES (...) tuple in compute-cone.ts:
    //   today, NOW(), spot, atm_strike,
    //   call_premium, put_premium,
    //   cone_upper, cone_lower, cone_width, asymmetry
    expect(values[0]).toBe(TODAY); // date
    // NOW() is literal SQL, not interpolated, so the spot value lands at index 1.
    expect(values[1]).toBe(5800); // spot_at_calc
    expect(values[2]).toBe(5800); // atm_strike
    expect(values[3]).toBe(10); // call_premium
    expect(values[4]).toBe(10); // put_premium
    expect(values[5]).toBe(5820); // cone_upper = 5800 + (10 + 10)
    expect(values[6]).toBe(5780); // cone_lower = 5800 - (10 + 10)
    expect(values[7]).toBe(40); // cone_width = 2 x the straddle
    expect(values[8]).toBe(0); // asymmetry = put - call = 0
  });

  it('stores the full-width cone for the 2026-11-27 marks', async () => {
    // K 7265, C 24.90, P 25.75: straddle 50.65. The old K + C / K - P
    // formula stored 7239.25 / 7289.90.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 7264.4,
        callStrikes: [[7265, 24.9]],
        putStrikes: [[7265, 25.75]],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[2]).toBe(7265); // atm_strike
    expect(values[5]).toBe(7315.65); // cone_upper
    expect(values[6]).toBe(7214.35); // cone_lower
    expect(values[7]).toBe(101.3); // cone_width
    expect(values[8]).toBe(0.85); // asymmetry = put - call
    expect(res._json).toMatchObject({
      status: 'success',
      coneUpper: 7315.65,
      coneLower: 7214.35,
      coneWidth: 101.3,
    });
  });

  it('rounds a tie half away from zero on the decimal, as the repair does: K 5800, C = P = 10.0025', async () => {
    // The straddle is 20.005, so the bounds are 5820.005 and 5779.995, both
    // ties. scripts/_lib/cone-levels-repair.test.ts pins the same three
    // values, 5820.01 / 5780.00 / 40.01, from the same stored premiums.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5800,
        callStrikes: [[5800, 10.0025]],
        putStrikes: [[5800, 10.0025]],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[3]).toBe(10.0025); // call_premium
    expect(values[4]).toBe(10.0025); // put_premium
    expect(values[5]).toBe(5820.01); // cone_upper
    expect(values[6]).toBe(5780); // cone_lower
    expect(values[7]).toBe(40.01); // cone_width
  });

  it('keeps the tie right above SPX 8192, where Math.round(n * 100) / 100 stops being: K 8500, C = P = 10.0025', async () => {
    // 8500 + 20.005 is 8520.005. Float rounding of it gives 8520.00; the
    // decimal rounds up to 8520.01, which is what Postgres and the repair
    // store. The lower bound, 8479.995, rounds up to 8480.00 either way.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 8500,
        callStrikes: [[8500, 10.0025]],
        putStrikes: [[8500, 10.0025]],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[5]).toBe(8520.01); // cone_upper
    expect(values[6]).toBe(8480); // cone_lower
    expect(values[7]).toBe(40.01); // cone_width
  });

  it('computes the cone from the premiums it stores, not from the raw marks', async () => {
    // 10.002499 each is stored as 10.0025 (4 dp). Computed from the raw marks
    // the upper bound would be 5820.004998 and round to 5820.00, while the
    // repair, recomputing from the stored 10.0025, writes 5820.01. The cron
    // must store what the repair would, so the repaired history and the cron's
    // rows are the same rows.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5800,
        callStrikes: [[5800, 10.002499]],
        putStrikes: [[5800, 10.002499]],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[3]).toBe(10.0025);
    expect(values[5]).toBe(5820.01);
    expect(values[6]).toBe(5780);
    expect(values[7]).toBe(40.01);
  });

  it('records positive asymmetry when put mark > call mark', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5800,
        callStrikes: [[5800, 8.0]],
        putStrikes: [[5800, 12.0]],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[5]).toBe(5820); // cone_upper = 5800 + (8 + 12)
    expect(values[6]).toBe(5780); // cone_lower = 5800 - (8 + 12)
    expect(values[7]).toBe(40); // cone_width
    expect(values[8]).toBe(4); // asymmetry = put - call = +4
  });

  it('falls back to the put at the call ATM strike when sides disagree', async () => {
    // Asymmetric chain: calls have a 5pt gap on the upper side, puts have
    // a 5pt gap on the lower side, so pickAtmContract picks DIFFERENT ATM
    // strikes per side. The fallback in extractAtmMarks should re-look-up
    // the put at the call's ATM strike (5800) and use that mark.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5803,
        callStrikes: [
          [5800, 10.0], // call ATM (3 away)
          [5810, 4.0],
        ],
        putStrikes: [
          [5800, 12.0], // present at call's ATM strike — fallback should use this
          [5805, 8.0], // put picker would pick this (2 away) — disagrees
        ],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(1);
    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[2]).toBe(5800); // atm_strike pinned to the call's pick
    expect(values[3]).toBe(10); // call_premium
    expect(values[4]).toBe(12); // put_premium re-looked-up at 5800, NOT 8.0
  });

  it('rejects non-SPXW contracts at the same strike (OSI root filter)', async () => {
    // Build a chain where strike 5800 has BOTH an SPXW contract (mark 10)
    // and an SPX monthly contract (mark 25) at the same strike. The cron's
    // root filter must pick the SPXW one — a regression to a substring or
    // missing filter would silently use the SPX monthly's mark and break
    // the cone math.
    const spxwCall = makeSPXWContract('CALL', 5800, 10);
    const spxMonthlyCall = {
      putCall: 'CALL' as const,
      symbol: `SPX   261218C${String(Math.round(5800 * 1000)).padStart(8, '0')}`,
      bid: 24.5,
      ask: 25.5,
      mark: 25, // very different from the SPXW mark
      strikePrice: 5800,
      expirationDate: '2026-12-18T21:00:00.000Z',
    };
    const spxwPut = makeSPXWContract('PUT', 5800, 10);
    const spxMonthlyPut = {
      putCall: 'PUT' as const,
      symbol: `SPX   261218P${String(Math.round(5800 * 1000)).padStart(8, '0')}`,
      bid: 19.5,
      ask: 20.5,
      mark: 20,
      strikePrice: 5800,
      expirationDate: '2026-12-18T21:00:00.000Z',
    };

    const expKey = `${TODAY}:0`;
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        symbol: '$SPX',
        status: 'SUCCESS',
        underlying: { symbol: '$SPX', last: 5800, close: 5800 },
        callExpDateMap: { [expKey]: { '5800': [spxMonthlyCall, spxwCall] } },
        putExpDateMap: { [expKey]: { '5800': [spxMonthlyPut, spxwPut] } },
      },
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).toHaveBeenCalledTimes(1);
    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    // The 'SPX  ' monthly contracts (mark 25/20) appear FIRST in the
    // contracts array; if the root filter is broken the cron picks them
    // and call_premium = 25, put_premium = 20. With the filter intact,
    // it picks the SPXW contracts and call/put premium = 10 each.
    expect(values[3]).toBe(10); // call_premium = SPXW mark, NOT SPX monthly
    expect(values[4]).toBe(10); // put_premium = SPXW mark, NOT SPX monthly
  });

  it('picks the strike closest to spot as ATM', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5803,
        callStrikes: [
          [5795, 12.0],
          [5800, 9.0], // closer (3 away)
          [5805, 6.0], // closer still (2 away) → ATM
          [5810, 4.0],
        ],
        putStrikes: [
          [5795, 4.0],
          [5800, 6.0],
          [5805, 9.0], // ATM
          [5810, 12.0],
        ],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[2]).toBe(5805); // atm_strike picked as closest to 5803
  });

  it('reads the expiry date from a key that has no DTE suffix', async () => {
    // Schwab keys are `YYYY-MM-DD:DTE`; a bare date must still match today.
    const chain = makeChain({
      spot: 5800,
      callStrikes: [[5800, 10]],
      putStrikes: [[5800, 10]],
    });
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        ...chain,
        callExpDateMap: { [TODAY]: chain.callExpDateMap[`${TODAY}:0`]! },
        putExpDateMap: { [TODAY]: chain.putExpDateMap[`${TODAY}:0`]! },
      },
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._json).toMatchObject({ status: 'success' });
    expect(mockSql).toHaveBeenCalledTimes(1);
    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[2]).toBe(5800);
  });

  // The picker takes the nearest SPXW contract that has a usable mark. A
  // nearer strike whose contract is not SPXW, or whose mark is not a number,
  // is skipped; it is never the ATM leg.
  it.each([
    ['has no symbol', undefined],
    ['has an empty symbol', ''],
    ['has a root that only starts with SPXW', 'SPXWX 260508C05800000'],
    ['is an SPX monthly, not an SPXW', 'SPX   261218C05800000'],
  ])(
    'skips a nearer call contract that %s and takes the next SPXW strike',
    async (_label, symbol) => {
      const chain = makeChain({
        spot: 5803,
        callStrikes: [[5805, 6]], // 2 away: the SPXW call that must win
        putStrikes: [[5805, 9]],
      });
      // 3 away from spot, but not a usable SPXW contract.
      chain.callExpDateMap[`${TODAY}:0`]!['5800'] = [
        { ...makeSPXWContract('CALL', 5800, 10), symbol },
      ];
      // Nearer than 5805 only if the filter lets it through: put it first.
      chain.callExpDateMap[`${TODAY}:0`]!['5803'] = [
        { ...makeSPXWContract('CALL', 5803, 7), symbol },
      ];
      vi.mocked(schwabFetch).mockResolvedValueOnce({ ok: true, data: chain });

      const res = mockResponse();
      await handler(authedReq(), res);

      expect(res._json).toMatchObject({ status: 'success' });
      expect(mockSql).toHaveBeenCalledTimes(1);
      const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
      expect(values[2]).toBe(5805); // atm_strike: the unusable strikes lost
      expect(values[3]).toBe(6); // call_premium
      expect(values[4]).toBe(9); // put_premium
    },
  );

  it('skips a nearer call strike whose mark is not a number', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5803,
        callStrikes: [
          [5803, Number.NaN], // nearest, but unpriced
          [5805, 6],
        ],
        putStrikes: [[5805, 9]],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._json).toMatchObject({ status: 'success' });
    expect(mockSql).toHaveBeenCalledTimes(1);
    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[2]).toBe(5805);
    expect(values[3]).toBe(6);
  });

  // ── Failure paths ─────────────────────────────────────────

  it('does not INSERT when Schwab fetch fails', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: false,
      status: 500,
      error: 'upstream',
      code: 'SCHWAB_TOKEN_ERROR',
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(mockSql).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron compute-cone returned status error',
      cronHealthEvent('compute-cone', 'cron-status-error'),
    );
  });

  it('skips quietly when Schwab is logged out (SCHWAB_TOKEN_EXPIRED)', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: false,
      status: 401,
      error: '[SCHWAB_TOKEN_EXPIRED] No tokens found.',
      code: 'SCHWAB_TOKEN_EXPIRED',
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'compute-cone',
      status: 'skipped',
      reason: 'schwab_logged_out',
    });
    expect(mockSql).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['SCHWAB_TOKEN_ERROR', 500],
    ['SCHWAB_API_REJECTED', 401],
    ['SCHWAB_API_502', 502],
    ['SCHWAB_API_NETWORK', 504],
  ] as const)(
    'still reports error (red check-in) on %s, with a Sentry warning',
    async (code, status) => {
      vi.mocked(schwabFetch).mockResolvedValueOnce({
        ok: false,
        status,
        error: `[${code}] boom`,
        code,
      });

      const res = mockResponse();
      await handler(authedReq(), res);

      expect(res._json).toMatchObject({
        status: 'error',
        reason: 'schwab_fetch_failed',
      });
      expect(mockSql).not.toHaveBeenCalled();
      // schwabFetch captures none of these, so this warning is the cron's one
      // Sentry event (R4), beside the wrapper's cron_health event.
      expect(ownMessages()).toHaveLength(1);
      expectStatusErrorEvent();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'compute-cone: Schwab chain fetch failed',
        expect.objectContaining({
          level: 'warning',
          fingerprint: ['compute-cone', 'schwab-fetch-failed'],
          tags: expect.objectContaining({ 'schwab.code': code }),
          extra: { status, error: `[${code}] boom` },
        }),
      );
    },
  );

  it('passes the Schwab error through as schwabFetch redacted it, without capping it again', async () => {
    // schwabFetch masks token-like runs and caps the body to 200 characters
    // once (api/_lib/schwab-fetch.ts), so `error` is already safe for
    // Sentry, pino and the Axiom event. This one is 255 characters: a second
    // redactUpstreamBody here would cut it to 200 and swap the original body
    // length in "… (N chars)" for its own.
    const error = `[SCHWAB_API_502] Schwab API error (502): ${'y '.repeat(100)}… (4031 chars)`;
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: false,
      status: 502,
      error,
      code: 'SCHWAB_API_502',
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    const [, context] = vi.mocked(Sentry.captureMessage).mock.calls[0]!;
    expect((context as { extra: { error: string } }).extra.error).toBe(error);
    // The same string is in the response (the wrapper merges `metadata`
    // into both the body and the Axiom event) and the log line.
    expect(res._json).toMatchObject({ status: 'error', error });
    expect(logger.warn).toHaveBeenCalledWith(
      { status: 502, error },
      'compute-cone: Schwab chain fetch failed',
    );
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron compute-cone returned status error',
      cronHealthEvent('compute-cone', 'cron-status-error'),
    );
  });

  it('surfaces a failed cone_levels INSERT as a 500 with a captured exception', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5800,
        callStrikes: [[5800, 10.0]],
        putStrikes: [[5800, 10.0]],
      }),
    });
    const insertError = new Error('insert failed');
    mockSql.mockRejectedValueOnce(insertError);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ job: 'compute-cone', error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledWith(insertError);
    expect(healthEvents()).toEqual([
      [
        'Cron compute-cone threw Error',
        cronHealthEvent('compute-cone', 'cron-exception'),
      ],
    ]);
  });

  // ── Put-call parity guard: stale chain marks ──────────────

  it('writes no row, returns error and warns Sentry when the marks break parity (2026-10-19)', async () => {
    // C 10.70, P 55.50 at K 7705 with spot 7705.52: C - P is -44.80 against
    // spot - K of 0.52, a 45.32 pt parity error, so the put mark is stale.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 7705.52,
        callStrikes: [[7705, 10.7]],
        putStrikes: [[7705, 55.5]],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    // `error`, not `partial`: partial maps to an ok check-in, and a day with
    // no cone would go unnoticed.
    expect(res._json).toMatchObject({
      job: 'compute-cone',
      status: 'error',
      reason: 'stale_chain_marks',
      parityErrPts: 45.32,
    });
    expect(mockSql).not.toHaveBeenCalled();
    // This warning is the cron's one Sentry event (R4), beside the wrapper's
    // cron_health event.
    expect(ownMessages()).toHaveLength(1);
    expectStatusErrorEvent();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'compute-cone: chain marks fail put-call parity, no cone written',
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['compute-cone', 'stale-chain-marks'],
        tags: { 'cron.anomaly': 'stale-chain-marks' },
        extra: {
          today: TODAY,
          spot: 7705.52,
          atmStrike: 7705,
          callMark: 10.7,
          putMark: 55.5,
          parityErrPts: 45.32,
          maxErrPts: 10,
        },
      }),
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('writes the row at a parity error of exactly 10 and none at 10.01', async () => {
    // K = spot, so the error is |C - P|.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5800,
        callStrikes: [[5800, 20]],
        putStrikes: [[5800, 10]],
      }),
    });
    const atLine = mockResponse();
    await handler(authedReq(), atLine);
    expect(atLine._json).toMatchObject({ status: 'success' });
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();

    mockSql.mockClear();
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5800,
        callStrikes: [[5800, 20.01]],
        putStrikes: [[5800, 10]],
      }),
    });
    const pastLine = mockResponse();
    await handler(authedReq(), pastLine);
    expect(pastLine._json).toMatchObject({
      status: 'error',
      reason: 'stale_chain_marks',
    });
    expect(mockSql).not.toHaveBeenCalled();
    expect(ownMessages()).toHaveLength(1);
    expectStatusErrorEvent();
  });

  it('judges parity on the spot it stores, the 2-dp one, as the repair does', async () => {
    // K 5800, C 20, P 10, spot 5799.996. On the raw spot the error is
    // |10 - (5799.996 - 5800)| = 10.004, past the line. The row stores spot
    // 5800.00, whose error is exactly 10.00, and the repair recomputes from the
    // stored row, so it would call this row right. The cron must write it.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: makeChain({
        spot: 5799.996,
        callStrikes: [[5800, 20]],
        putStrikes: [[5800, 10]],
      }),
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._json).toMatchObject({ status: 'success' });
    expect(mockSql).toHaveBeenCalledTimes(1);
    const values = mockSql.mock.calls[0]!.slice(1) as unknown[];
    expect(values[1]).toBe(5800);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  // A trading day with no cone must not look green (R4): the wrapper answers a
  // returned `error` with a red check-in and one cron_health event, and each
  // of these warnings is the cron's own one Sentry event.

  it.each([
    ['zero', 0],
    ['negative', -5],
    ['NaN', Number.NaN],
  ])(
    'writes no row, returns error and warns Sentry when underlying.last is %s',
    async (_label, last) => {
      vi.mocked(schwabFetch).mockResolvedValueOnce({
        ok: true,
        data: {
          symbol: '$SPX',
          status: 'SUCCESS',
          underlying: { symbol: '$SPX', last, close: 0 },
          callExpDateMap: {},
          putExpDateMap: {},
        },
      });

      const res = mockResponse();
      await handler(authedReq(), res);

      expect(res._json).toMatchObject({
        job: 'compute-cone',
        status: 'error',
        reason: 'invalid_spot',
      });
      expect(mockSql).not.toHaveBeenCalled();
      expect(ownMessages()).toHaveLength(1);
      expectStatusErrorEvent();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'compute-cone: invalid underlying.last, no cone written',
        expect.objectContaining({
          level: 'warning',
          fingerprint: ['compute-cone', 'invalid-spot'],
          tags: { 'cron.anomaly': 'invalid-spot' },
          extra: { today: TODAY, spot: last },
        }),
      );
    },
  );

  it.each([
    [
      'the chain has no ATM strikes',
      () => makeChain({ spot: 5800, callStrikes: [], putStrikes: [] }),
    ],
    [
      "the chain has no expiry for today's date",
      () =>
        makeChain({
          spot: 5800,
          callStrikes: [[5800, 10]],
          putStrikes: [[5800, 10]],
          expiry: '2026-05-09',
        }),
    ],
    [
      'Schwab omitted the call side of the chain',
      () => ({
        ...makeChain({
          spot: 5800,
          callStrikes: [[5800, 10]],
          putStrikes: [[5800, 10]],
        }),
        callExpDateMap: undefined,
      }),
    ],
    [
      'Schwab omitted the put side of the chain',
      () => ({
        ...makeChain({
          spot: 5800,
          callStrikes: [[5800, 10]],
          putStrikes: [[5800, 10]],
        }),
        putExpDateMap: undefined,
      }),
    ],
    [
      'the put side has no contract at the call ATM strike',
      // Call ATM is 5800, the only put is 5805: the sides disagree and the
      // put re-lookup at 5800 finds nothing.
      () =>
        makeChain({
          spot: 5800,
          callStrikes: [
            [5800, 10],
            [5810, 4],
          ],
          putStrikes: [[5805, 8]],
        }),
    ],
    [
      'the put at the call ATM strike has no usable mark',
      // The put picker skips the NaN mark at 5800 and takes 5805, so the
      // sides disagree; the re-lookup at 5800 then finds the NaN mark.
      () =>
        makeChain({
          spot: 5800,
          callStrikes: [[5800, 10]],
          putStrikes: [
            [5800, Number.NaN],
            [5805, 8],
          ],
        }),
    ],
  ])(
    'writes no row, returns error and warns Sentry when %s',
    async (_label, build) => {
      vi.mocked(schwabFetch).mockResolvedValueOnce({
        ok: true,
        data: build(),
      });

      const res = mockResponse();
      await handler(authedReq(), res);

      expect(res._json).toMatchObject({
        job: 'compute-cone',
        status: 'error',
        reason: 'atm_extraction_failed',
        spot: 5800,
      });
      expect(mockSql).not.toHaveBeenCalled();
      expect(ownMessages()).toHaveLength(1);
      expectStatusErrorEvent();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'compute-cone: could not extract ATM call+put marks, no cone written',
        expect.objectContaining({
          level: 'warning',
          fingerprint: ['compute-cone', 'atm-extraction-failed'],
          tags: { 'cron.anomaly': 'atm-extraction-failed' },
          extra: { today: TODAY, spot: 5800 },
        }),
      );
    },
  );
});

// extractAtmMarks is exported for this table test (a pure private helper, see
// the comment on it). The handler checks `underlying.last` before it calls
// the helper, so only a direct call reaches the helper's own spot guard.
describe('extractAtmMarks', () => {
  const expKey = `${TODAY}:0`;

  function chainWithSpot(last: number) {
    return {
      symbol: '$SPX',
      status: 'SUCCESS',
      underlying: { symbol: '$SPX', last, close: last },
      callExpDateMap: {
        [expKey]: { '5800': [makeSPXWContract('CALL', 5800, 10)] },
      },
      putExpDateMap: {
        [expKey]: { '5800': [makeSPXWContract('PUT', 5800, 12)] },
      },
    };
  }

  it('returns the ATM strike and both marks for a usable chain', () => {
    expect(extractAtmMarks(chainWithSpot(5800), TODAY)).toEqual({
      atmStrike: 5800,
      callMark: 10,
      putMark: 12,
    });
  });

  it.each([
    ['zero', 0],
    ['negative', -5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('returns null when the spot is %s', (_label, last) => {
    expect(extractAtmMarks(chainWithSpot(last), TODAY)).toBeNull();
  });
});
