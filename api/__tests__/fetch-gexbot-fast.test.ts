// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  cronHealthEvent,
  isCronHealthCall,
  mockRequest,
  mockResponse,
} from './helpers';

const { mockSql, mockSentryCapture, mockSentryMessage } = vi.hoisted(() => ({
  mockSql: vi.fn().mockResolvedValue([]),
  mockSentryCapture: vi.fn(),
  mockSentryMessage: vi.fn(),
}));

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// cronGuard reports a failed secret check through this module; its own
// test covers what it reports.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: mockSentryCapture,
    captureMessage: mockSentryMessage,
  },
  metrics: { uwRateLimit: vi.fn(), gexbotRateLimit: vi.fn() },
}));

import handler, { config } from '../cron/fetch-gexbot-fast.js';
import {
  GEXBOT_TICKERS,
  MAXCHANGE_CATEGORIES,
  STATE_MAXCHANGE_CATEGORIES,
} from '../_lib/gexbot-client.js';

/**
 * An all-failed run sends the cron's one suppression summary, plus the
 * wrapper's one cron_health event for the returned error.
 */
function expectSummaryAndHealthEvent() {
  const calls = mockSentryMessage.mock.calls;
  expect(calls.filter((c) => !isCronHealthCall(c))).toHaveLength(1);
  expect(calls.filter(isCronHealthCall)).toEqual([
    [
      'Cron fetch-gexbot-fast returned status error',
      cronHealthEvent('fetch-gexbot-fast', 'cron-status-error'),
    ],
  ]);
}

// Fixed "market hours" date: Tuesday 10:00 AM ET (14:00 UTC during DST)
const MARKET_TIME = new Date('2026-03-24T14:00:00.000Z');
// Fixed weekend date: Saturday
const WEEKEND_TIME = new Date('2026-03-28T14:00:00.000Z');
// 15:55 ET (EDT) — last minutes before the 16:00 ET cash close.
const PRE_CLOSE_TIME = new Date('2026-03-24T19:55:00.000Z');
// 16:30 ET (EDT) — GexBot's snapshot is frozen at the close by now.
const POST_CLOSE_TIME = new Date('2026-03-24T20:30:00.000Z');

const CLASSIC_BASIC_COUNT = GEXBOT_TICKERS.length;
const CLASSIC_MAXCHANGE_COUNT =
  GEXBOT_TICKERS.length * MAXCHANGE_CATEGORIES.length;
const STATE_MAXCHANGE_COUNT =
  GEXBOT_TICKERS.length * STATE_MAXCHANGE_CATEGORIES.length;
const CAPTURE_COUNT = CLASSIC_MAXCHANGE_COUNT + STATE_MAXCHANGE_COUNT;
// Stored DB rows = orderflow snapshots + captures. The classic-basic calls
// enrich the snapshot rows (merged in) rather than creating rows of their own.
const STORED_ROWS = GEXBOT_TICKERS.length + CAPTURE_COUNT;
// Total outbound HTTP calls per tick (includes the 16 classic-basic merges).
const FETCH_TASKS = STORED_ROWS + CLASSIC_BASIC_COUNT;

// Distinctive classic-basic zero_gamma so the merge test can assert the value
// flows from the classic call (and is NOT sourced from orderflow).
const CLASSIC_ZERO_GAMMA = 4242;

// The state major call and put level prices the orderflow payload carries.
// Distinct from each other and from every classic value, so a test can tell
// which call a stored level came from.
const ORDERFLOW_ZERO_MCALL = 6010.5;
const ORDERFLOW_ZERO_MPUT = 5950.25;

// Realistic orderflow body — the LIVE payload omits zero_gamma / sum_gex_* /
// major_* / delta_risk_reversal / min_dte / sec_min_dte (spec-vs-live drift).
function makeOrderflowBody(ticker: string) {
  return {
    timestamp: 1_700_000_000,
    ticker,
    spot: 100.5,
    z_mlgamma: 102,
    z_msgamma: 98,
    zero_mcall: ORDERFLOW_ZERO_MCALL,
    zero_mput: ORDERFLOW_ZERO_MPUT,
    zcvr: 1.25,
    zgr: 0.83,
    dexoflow: 1234.5,
    gexoflow: 567.8,
    cvroflow: 0.12,
  };
}

// classic gex_zero basic_response — the live source of the 10 aggregate fields.
function makeClassicBasicBody(ticker: string) {
  return {
    timestamp: 1_700_000_000,
    ticker,
    spot: 100.5,
    zero_gamma: CLASSIC_ZERO_GAMMA,
    sum_gex_vol: 111,
    sum_gex_oi: 222,
    major_pos_vol: 1,
    major_pos_oi: 2,
    major_neg_vol: 3,
    major_neg_oi: 4,
    delta_risk_reversal: 0.05,
    min_dte: 0,
    sec_min_dte: 1,
    strikes: [[100, 50]],
  };
}

function makeMaxchangeBody(ticker: string) {
  return {
    timestamp: 1_700_000_000,
    ticker,
    spot: 100.5,
    current: [100, 50],
    one: [100, 40],
    five: [101, 100],
  };
}

// /SPX/classic/gex_zero (basic) — but NOT /SPX/classic/gex_zero/maxchange.
const CLASSIC_BASIC_RE = /\/classic\/(gex_zero|gex_one|gex_full)$/;

/**
 * Stub fetch to return per-URL bodies. Each (ticker, endpoint) pair
 * gets the appropriate shape so happy-path inserts pick up both
 * snapshot and capture rows, and the classic-basic merge has real fields.
 */
function happyResponse(url: string): Response {
  const ticker =
    url.split('/').find((seg) => GEXBOT_TICKERS.includes(seg as never)) ??
    'SPX';
  let body: Record<string, unknown>;
  if (url.includes('/orderflow/orderflow')) {
    body = makeOrderflowBody(ticker);
  } else if (CLASSIC_BASIC_RE.test(url)) {
    body = makeClassicBasicBody(ticker);
  } else {
    body = makeMaxchangeBody(ticker);
  }
  return { ok: true, status: 200, json: async () => body } as Response;
}

function stubFetchHappyPath() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => happyResponse(String(input))),
  );
}

/**
 * Default sql double: a capture INSERT (RETURNING 1) echoes one row per
 * input row, as Postgres does when nothing conflicts; anything else is [].
 */
const insertEcho = async (strings: unknown, ...args: unknown[]) =>
  Array.isArray(strings) && strings.join('').includes('RETURNING 1')
    ? Array.from({ length: (args[0] as unknown[]).length }, () => ({}))
    : [];

/**
 * The value a snapshot INSERT bound to `column`. The INSERT is a tagged
 * template: call[0] holds the SQL pieces and call[1..] the bound values, in
 * the order of the column list (one value per column), so the position comes
 * from the SQL's own column list rather than a hard-coded index.
 */
function snapshotValue(call: readonly unknown[], column: string): unknown {
  const sqlText = (call[0] as string[]).join('');
  const list = /INSERT INTO gexbot_snapshots \(([^)]*)\)/.exec(sqlText)?.[1];
  const columns = (list ?? '').split(',').map((c) => c.trim());
  const at = columns.indexOf(column);
  expect(
    at,
    `${column} is in the snapshot INSERT's column list`,
  ).toBeGreaterThan(-1);
  return call[at + 1];
}

describe('fetch-gexbot-fast handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockImplementation(insertEcho);
    process.env = { ...originalEnv };
    vi.setSystemTime(MARKET_TIME);
    process.env.CRON_SECRET = 'test-secret';
    process.env.GEXBOT_API_KEY = 'gxk_test_123';
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // ── Auth guard ────────────────────────────────────────────

  it('returns 401 when CRON_SECRET header is missing', async () => {
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(res._json).toMatchObject({ error: 'Unauthorized' });
  });

  it('returns 401 when CRON_SECRET header is wrong', async () => {
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer wrong' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
  });

  // ── Market hours guard ────────────────────────────────────

  it('skips on weekends', async () => {
    vi.setSystemTime(WEEKEND_TIME);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('skips after the cash close without fetching (GexBot snapshot is frozen)', async () => {
    vi.setSystemTime(POST_CLOSE_TIME);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockSql).not.toHaveBeenCalled();
    expect(mockSentryCapture).not.toHaveBeenCalled();
  });

  // ── Missing API key ───────────────────────────────────────

  it('returns 500 when GEXBOT_API_KEY is not set', async () => {
    delete process.env.GEXBOT_API_KEY;
    stubFetchHappyPath();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(500);
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'Cron fetch-gexbot-fast threw Error',
      cronHealthEvent('fetch-gexbot-fast', 'cron-exception'),
    );
  });

  // ── Happy path ────────────────────────────────────────────

  it('stores orderflow snapshots + classic-maxchange + state-maxchange captures', async () => {
    stubFetchHappyPath();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: STORED_ROWS,
      snapshots: GEXBOT_TICKERS.length,
      captures: CAPTURE_COUNT,
      enriched: GEXBOT_TICKERS.length,
      failed: 0,
    });
    // GEXBOT_TICKERS.length per-row snapshot INSERTs + 1 batched UNNEST
    // captures INSERT. The classic-basic calls add no INSERTs (merged into
    // the snapshot rows). Stays correct when the ticker list grows.
    expect(mockSql).toHaveBeenCalledTimes(GEXBOT_TICKERS.length + 1);
    expect(mockSentryCapture).not.toHaveBeenCalled();
  });

  it('reports rows actually written and the skipped duplicates in metadata', async () => {
    stubFetchHappyPath();
    const WRITTEN = CAPTURE_COUNT - 7;
    mockSql.mockImplementation(async (strings: unknown) =>
      Array.isArray(strings) && strings.join('').includes('RETURNING 1')
        ? Array.from({ length: WRITTEN }, () => ({}))
        : [],
    );
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: GEXBOT_TICKERS.length + WRITTEN,
      captures: CAPTURE_COUNT,
      skipped: 7,
    });
  });

  it('writes the snapshot INSERT without ON CONFLICT (no natural key for the merged row)', async () => {
    stubFetchHappyPath();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());
    const snapshotCalls = mockSql.mock.calls.filter((c) =>
      (c[0] as string[]).join('').includes('INSERT INTO gexbot_snapshots'),
    );
    expect(snapshotCalls).toHaveLength(GEXBOT_TICKERS.length);
    for (const c of snapshotCalls) {
      expect((c[0] as string[]).join('')).not.toContain('ON CONFLICT');
    }
  });

  it('writes the capture INSERT with ON CONFLICT DO NOTHING', async () => {
    stubFetchHappyPath();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());
    const captureCall = mockSql.mock.calls.find((c) =>
      (c[0] as string[]).join('').includes('INSERT INTO gexbot_api_capture'),
    );
    expect((captureCall?.[0] as string[]).join('')).toContain(
      'ON CONFLICT DO NOTHING',
    );
  });

  // ── Classic-basic merge ───────────────────────────────────

  it('merges classic gex_zero aggregate fields into the orderflow snapshot row', async () => {
    // The 10 fields orderflow omits (zero_gamma, sum_gex_*, major_*,
    // delta_risk_reversal, min_dte/sec_min_dte) must be sourced from the
    // classic gex_zero basic call and land in the same snapshot INSERT.
    stubFetchHappyPath();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    // Snapshot INSERTs are tagged-template calls; arg[1] is the ticker and
    // the VALUES order is (ticker, source_timestamp, spot, zero_gamma, …),
    // so zero_gamma is arg[4]. Find SPX's snapshot insert.
    const spxSnapshot = mockSql.mock.calls.find((c) => c[1] === 'SPX');
    expect(spxSnapshot).toBeDefined();
    expect(spxSnapshot?.[4]).toBe(CLASSIC_ZERO_GAMMA);
    // The same lookup the fail-open test uses to read NULLs: here it must find
    // the classic majors' values (so a NULL there is not a wrong position) and
    // the orderflow call's own levels, unchanged by the merge.
    expect(snapshotValue(spxSnapshot!, 'zero_gamma')).toBe(CLASSIC_ZERO_GAMMA);
    expect(snapshotValue(spxSnapshot!, 'major_pos_vol')).toBe(1);
    expect(snapshotValue(spxSnapshot!, 'major_pos_oi')).toBe(2);
    expect(snapshotValue(spxSnapshot!, 'major_neg_vol')).toBe(3);
    expect(snapshotValue(spxSnapshot!, 'major_neg_oi')).toBe(4);
    expect(snapshotValue(spxSnapshot!, 'zero_mcall')).toBe(
      ORDERFLOW_ZERO_MCALL,
    );
    expect(snapshotValue(spxSnapshot!, 'zero_mput')).toBe(ORDERFLOW_ZERO_MPUT);
  });

  it('fails open: classic-basic failure for a ticker still stores its snapshot with NULL aggregates', async () => {
    // SPX/classic/gex_zero fails (400, non-retryable), but SPX/orderflow
    // succeeds. The SPX snapshot must still be stored — with zero_gamma NULL
    // (orderflow omits it) — and `enriched` must drop to 15, not 16.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/classic/gex_zero')) {
          return {
            ok: false,
            status: 400,
            text: async () => 'bad request',
          } as Response;
        }
        const ticker =
          url.split('/').find((seg) => GEXBOT_TICKERS.includes(seg as never)) ??
          'SPX';
        let body: Record<string, unknown>;
        if (url.includes('/orderflow/orderflow')) {
          body = makeOrderflowBody(ticker);
        } else if (CLASSIC_BASIC_RE.test(url)) {
          body = makeClassicBasicBody(ticker);
        } else {
          body = makeMaxchangeBody(ticker);
        }
        return { ok: true, status: 200, json: async () => body } as Response;
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      snapshots: GEXBOT_TICKERS.length, // orderflow still succeeded for all 16
      enriched: GEXBOT_TICKERS.length - 1, // SPX classic missing
      failed: 1,
    });
    // SPX snapshot stored, but zero_gamma is NULL (orderflow omits it and the
    // classic merge never happened for SPX).
    const spxSnapshot = mockSql.mock.calls.find((c) => c[1] === 'SPX');
    expect(spxSnapshot).toBeDefined();
    expect(spxSnapshot?.[4]).toBeNull();
    // The four classic majors come only from the classic call, so they are
    // NULL too. The state major call and put come from the orderflow call and
    // keep their values.
    expect(snapshotValue(spxSnapshot!, 'zero_gamma')).toBeNull();
    for (const column of [
      'major_pos_vol',
      'major_pos_oi',
      'major_neg_vol',
      'major_neg_oi',
    ]) {
      expect(snapshotValue(spxSnapshot!, column), column).toBeNull();
    }
    expect(snapshotValue(spxSnapshot!, 'zero_mcall')).toBe(
      ORDERFLOW_ZERO_MCALL,
    );
    expect(snapshotValue(spxSnapshot!, 'zero_mput')).toBe(ORDERFLOW_ZERO_MPUT);
  });

  // ── Partial failure ───────────────────────────────────────

  it('continues on per-ticker fetch failures and reports partial', async () => {
    // Fetch fails for SPX/orderflow only; everyone else succeeds.
    // Uses 400 (non-retryable) so withRetry exits on the first attempt —
    // 5xx would trigger backoff and stall under fake timers.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/orderflow/orderflow')) {
          return {
            ok: false,
            status: 400,
            text: async () => 'bad request',
          } as Response;
        }
        const ticker =
          url.split('/').find((seg) => GEXBOT_TICKERS.includes(seg as never)) ??
          'SPX';
        const body = url.includes('/orderflow/orderflow')
          ? makeOrderflowBody(ticker)
          : makeMaxchangeBody(ticker);
        return { ok: true, status: 200, json: async () => body } as Response;
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      rows: STORED_ROWS - 1,
      failed: 1,
    });
    // One Sentry capture for the SPX/orderflow 500
    expect(mockSentryCapture).toHaveBeenCalledTimes(1);
  });

  it('hits all 3 endpoint families in a single tick', async () => {
    // Verifies fetch is called with at least one URL from each of:
    //   /orderflow/orderflow
    //   /classic/{gex_zero|gex_one|gex_full}/maxchange
    //   /state/{gex_zero|gex_one|gex_full}/maxchange
    // Regression guard for the wave-3c expansion where state-maxchange
    // routes were added and could be silently dropped.
    stubFetchHappyPath();
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    const urls = (
      globalThis.fetch as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.map((c) => String(c[0]));

    const hasOrderflow = urls.some((u) => u.includes('/orderflow/orderflow'));
    const hasClassicBasic = urls.some((u) => CLASSIC_BASIC_RE.test(u));
    const hasClassicMax = urls.some((u) =>
      /\/classic\/(gex_zero|gex_one|gex_full)\/maxchange/.test(u),
    );
    const hasStateMax = urls.some((u) =>
      /\/state\/(gex_zero|gex_one|gex_full)\/maxchange/.test(u),
    );
    expect(hasOrderflow).toBe(true);
    expect(hasClassicBasic).toBe(true);
    expect(hasClassicMax).toBe(true);
    expect(hasStateMax).toBe(true);
    // 16 orderflow + 16 classic-basic + 48 classic-max + 48 state-max = 128
    expect(urls).toHaveLength(FETCH_TASKS);
  });

  it('tags Sentry with full per-failure context (ticker + endpoint + category)', async () => {
    // When SPX/state/gex_zero/maxchange fails, the captured Sentry
    // event must carry tags identifying which ticker + endpoint +
    // category exploded — needed for "is this a GEXBot-wide outage or
    // a single-symbol issue" triage during the trial. Uses 401
    // (non-retryable, auth class) so withRetry exits on first attempt.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/state/gex_zero/maxchange')) {
          return {
            ok: false,
            status: 401,
            text: async () => 'unauthorized',
          } as Response;
        }
        const ticker =
          url.split('/').find((seg) => GEXBOT_TICKERS.includes(seg as never)) ??
          'SPX';
        const body = url.includes('/orderflow/orderflow')
          ? makeOrderflowBody(ticker)
          : makeMaxchangeBody(ticker);
        return { ok: true, status: 200, json: async () => body } as Response;
      }),
    );
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    expect(mockSentryCapture).toHaveBeenCalledTimes(1);
    const opts = mockSentryCapture.mock.calls[0]?.[1] as {
      tags: Record<string, string>;
    };
    expect(opts.tags['gexbot.cron']).toBe('fast');
    expect(opts.tags['gexbot.ticker']).toBe('SPX');
    expect(opts.tags['gexbot.endpoint']).toBe('state-maxchange');
    expect(opts.tags['gexbot.category']).toBe('gex_zero');
    expect(opts.tags['gexbot.status']).toBe('401');
  });

  // ── Retry on transient 5xx ────────────────────────────────

  it('retries on transient 503 and reports success without Sentry capture', async () => {
    // SPX/orderflow returns 503 on the first call, succeeds on the
    // retry. Validates the `withRetry` wrap suppresses single-fault
    // transient GEXBot timeouts (SENTRY-EMERALD-DESERT-8F regression).
    vi.useFakeTimers();
    vi.setSystemTime(MARKET_TIME);

    const callsByPath = new Map<string, number>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        const path = new URL(url).pathname;
        const calls = (callsByPath.get(path) ?? 0) + 1;
        callsByPath.set(path, calls);
        if (path === '/v2/SPX/orderflow/orderflow' && calls === 1) {
          return {
            ok: false,
            status: 503,
            text: async () => 'transient',
          } as Response;
        }
        const ticker =
          url.split('/').find((seg) => GEXBOT_TICKERS.includes(seg as never)) ??
          'SPX';
        const body = url.includes('/orderflow/orderflow')
          ? makeOrderflowBody(ticker)
          : makeMaxchangeBody(ticker);
        return { ok: true, status: 200, json: async () => body } as Response;
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    const pending = handler(req, res);
    // withRetry's first-attempt backoff is 1000 × (0 + 1) = 1000ms;
    // advance past it so the retry fires.
    await vi.advanceTimersByTimeAsync(1500);
    await pending;

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'success', failed: 0 });
    expect(mockSentryCapture).not.toHaveBeenCalled();
    expect(callsByPath.get('/v2/SPX/orderflow/orderflow')).toBe(2);
  });

  // ── Retry on a body cut off mid-stream ────────────────────

  // undici rejects `res.json()` with `TypeError: terminated` (cause
  // `read ECONNRESET`) when GEXBot resets the connection after the headers.
  // gexbotFetch names it, and the leg's `withRetry` retries it.
  const cutBody = () =>
    ({
      ok: true,
      status: 200,
      json: async () => {
        throw new TypeError('terminated', {
          cause: Object.assign(new Error('read ECONNRESET'), {
            code: 'ECONNRESET',
          }),
        });
      },
    }) as unknown as Response;

  it('retries a leg whose first body is cut off mid-stream and reports success without Sentry capture', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(MARKET_TIME);
    const callsByPath = new Map<string, number>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        const path = new URL(url).pathname;
        const calls = (callsByPath.get(path) ?? 0) + 1;
        callsByPath.set(path, calls);
        if (path === '/v2/SPX/orderflow/orderflow' && calls === 1) {
          return cutBody();
        }
        return happyResponse(url);
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    const pending = handler(req, res);
    // The first-attempt backoff is 1000 × (0 + 1) ms.
    await vi.advanceTimersByTimeAsync(1500);
    await pending;

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: STORED_ROWS,
      failed: 0,
    });
    expect(mockSentryCapture).not.toHaveBeenCalled();
    expect(callsByPath.get('/v2/SPX/orderflow/orderflow')).toBe(2);
  });

  it('files a body cut that persists through every retry as one `other` failure, naming the route and not the ticker', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(MARKET_TIME);
    let cutCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/orderflow/orderflow')) {
          cutCalls += 1;
          return cutBody();
        }
        return happyResponse(url);
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    const pending = handler(req, res);
    await vi.advanceTimersByTimeAsync(3500);
    await pending;

    expect(cutCalls).toBe(3);
    expect(res._json).toMatchObject({ status: 'partial', failed: 1 });
    expect(mockSentryCapture).toHaveBeenCalledTimes(1);
    expect(mockSentryCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'GEXBot body read failed (/{ticker}/orderflow/orderflow): terminated',
      }),
      expect.objectContaining({
        level: 'error',
        fingerprint: ['gexbot-fetch-failure', 'fetch-gexbot-fast', 'other'],
        tags: expect.objectContaining({
          'gexbot.ticker': 'SPX',
          'gexbot.endpoint': 'orderflow',
          'gexbot.status': 'other',
        }),
      }),
    );
  });

  // ── Sentry grouping + failure modes ───────────────────────

  it('reports a pre-close timeout to Sentry under the stable gexbot-fetch-failure fingerprint', async () => {
    // AbortSignal.timeout surfaces as a DOMException named TimeoutError.
    // withRetry retries it twice (1s + 2s backoff), then the failure must
    // still reach Sentry — grouped by (cron, err.name), not by stack/message.
    vi.useFakeTimers();
    vi.setSystemTime(PRE_CLOSE_TIME);
    let timeoutCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/orderflow/orderflow')) {
          timeoutCalls += 1;
          throw new DOMException(
            'The operation was aborted due to timeout',
            'TimeoutError',
          );
        }
        return happyResponse(url);
      }),
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    const pending = handler(req, res);
    await vi.advanceTimersByTimeAsync(3500);
    await pending;

    expect(timeoutCalls).toBe(3);
    expect(res._json).toMatchObject({ status: 'partial', failed: 1 });
    expect(mockSentryCapture).toHaveBeenCalledTimes(1);
    expect(mockSentryCapture).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'TimeoutError' }),
      expect.objectContaining({
        fingerprint: ['gexbot-fetch-failure', 'fetch-gexbot-fast', 'timeout'],
        tags: expect.objectContaining({
          'gexbot.cron': 'fast',
          'gexbot.ticker': 'SPX',
          'gexbot.endpoint': 'orderflow',
          'gexbot.status': 'timeout',
        }),
      }),
    );
  });

  it('captures a malformed 2xx body (res.json() rejects) as a fetch failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/QQQ/classic/gex_one/maxchange')) {
          return {
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError('Unexpected token < in JSON');
            },
          } as unknown as Response;
        }
        return happyResponse(url);
      }),
    );
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'partial',
      rows: STORED_ROWS - 1,
      failed: 1,
    });
    expect(mockSentryCapture).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'SyntaxError' }),
      expect.objectContaining({
        fingerprint: ['gexbot-fetch-failure', 'fetch-gexbot-fast', 'other'],
      }),
    );
  });

  it('caps Sentry exceptions at 10 and emits one fingerprinted summary during a full outage', async () => {
    // 400 (non-retryable) so withRetry exits on the first attempt.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: false,
            status: 400,
            text: async () => 'bad request',
          }) as Response,
      ),
    );
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({ rows: 0, failed: FETCH_TASKS });
    expect(mockSentryCapture).toHaveBeenCalledTimes(10);
    expectSummaryAndHealthEvent();
    expect(mockSentryMessage).toHaveBeenCalledWith(
      `fetch-gexbot-fast: ${FETCH_TASKS - 10} additional failures suppressed (cap=10)`,
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['gexbot-failures-suppressed', 'fetch-gexbot-fast'],
      }),
    );
  });

  it('reports status error (not partial) when every fetch fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: false,
            status: 400,
            text: async () => 'bad request',
          }) as Response,
      ),
    );
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({ status: 'error', failed: FETCH_TASKS });
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'Cron fetch-gexbot-fast returned status error',
      cronHealthEvent('fetch-gexbot-fast', 'cron-status-error'),
    );
  });

  describe('Sentry fingerprint carries the failure status class', () => {
    /** SPX/orderflow fails with `status`; every other call succeeds. */
    function stubSpxOrderflowFailure(status: number) {
      const fetchMock = vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/orderflow/orderflow')) {
          return {
            ok: false,
            status,
            text: async () => 'upstream said no',
          } as Response;
        }
        return happyResponse(url);
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    function spxCalls(fetchMock: ReturnType<typeof vi.fn>): number {
      return fetchMock.mock.calls.filter((c) =>
        String(c[0]).endsWith('/SPX/orderflow/orderflow'),
      ).length;
    }

    it('http-429: a persistent 429 is retried, then reported as a warning, and the run is partial', async () => {
      // 3 attempts on a 1 s then 2 s backoff, then the one failure is filed
      // under the stable fingerprint at level warning. The run still says it
      // failed (R4). This stub sends no Retry-After, so the tag says `none`
      // (consistent with a quota, not proof of one), and the vendor's body
      // stays in the message.
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const fetchMock = stubSpxOrderflowFailure(429);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = mockResponse();
      const pending = handler(req, res);
      await vi.advanceTimersByTimeAsync(3500);
      await pending;

      expect(spxCalls(fetchMock)).toBe(3);
      expect(res._json).toMatchObject({
        status: 'partial',
        failed: 1,
        rows: STORED_ROWS - 1,
      });
      expect(mockSentryCapture).toHaveBeenCalledTimes(1);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'GexbotHttpError',
          status: 429,
          message: expect.stringContaining('upstream said no'),
        }),
        expect.objectContaining({
          level: 'warning',
          fingerprint: [
            'gexbot-fetch-failure',
            'fetch-gexbot-fast',
            'http-429',
          ],
          tags: expect.objectContaining({
            'gexbot.status': '429',
            'gexbot.retry_after_ms': 'none',
          }),
        }),
      );
    });

    it('http-429: the exhausted event carries the Retry-After the vendor sent, in ms', async () => {
      // Short-window limit versus pool quota is the question the next 429 has
      // to answer; the tag carries the evidence (the docs put Retry-After on
      // the short-window limit). A 2 s ask is waited out (twice), so all 3
      // attempts run.
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const fetchMock = vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/orderflow/orderflow')) {
          return {
            ok: false,
            status: 429,
            headers: { get: (h: string) => (h === 'retry-after' ? '2' : null) },
            text: async () => '{"error": "Rate limit exceeded."}',
          } as unknown as Response;
        }
        return happyResponse(url);
      });
      vi.stubGlobal('fetch', fetchMock);
      const pending = handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        mockResponse(),
      );
      await vi.advanceTimersByTimeAsync(5000);
      await pending;

      expect(spxCalls(fetchMock)).toBe(3);
      expect(mockSentryCapture).toHaveBeenCalledTimes(1);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 429,
          retryAfterMs: 2000,
          message: expect.stringContaining('Rate limit exceeded.'),
        }),
        expect.objectContaining({
          tags: expect.objectContaining({ 'gexbot.retry_after_ms': '2000' }),
        }),
      );
    });

    it('http-429: a 429 that the retry clears reports nothing and the run succeeds', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      let spxCallCount = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          const url = String(input);
          if (url.endsWith('/SPX/orderflow/orderflow')) {
            spxCallCount += 1;
            if (spxCallCount === 1) {
              return {
                ok: false,
                status: 429,
                text: async () => '{"error": "Rate limit exceeded."}',
              } as Response;
            }
          }
          return happyResponse(url);
        }),
      );
      const res = mockResponse();
      const pending = handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      await vi.advanceTimersByTimeAsync(3500);
      await pending;

      expect(spxCallCount).toBe(2);
      expect(res._json).toMatchObject({
        status: 'success',
        rows: STORED_ROWS,
        failed: 0,
      });
      expect(mockSentryCapture).not.toHaveBeenCalled();
      expect(mockSentryMessage).not.toHaveBeenCalled();
    });

    it('http-429: every call rate limited ends the run as an error, never a success', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            ({
              ok: false,
              status: 429,
              text: async () => '{"error": "Rate limit exceeded."}',
            }) as Response,
        ),
      );
      const res = mockResponse();
      const pending = handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      // 144 calls in waves of 32, each wave 1 s + 2 s of backoff.
      await vi.advanceTimersByTimeAsync(20_000);
      await pending;

      expect(res._json).toMatchObject({
        status: 'error',
        rows: 0,
        failed: FETCH_TASKS,
      });
      // Capped at 10 events a tick, all warnings, one summary message.
      expect(mockSentryCapture).toHaveBeenCalledTimes(10);
      for (const call of mockSentryCapture.mock.calls) {
        expect(call[1]).toMatchObject({ level: 'warning' });
      }
      expectSummaryAndHealthEvent();
    });

    it('http-4xx: a 403 is tagged 403', async () => {
      stubSpxOrderflowFailure(403);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      await handler(req, mockResponse());

      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ status: 403 }),
        expect.objectContaining({
          fingerprint: [
            'gexbot-fetch-failure',
            'fetch-gexbot-fast',
            'http-4xx',
          ],
          tags: expect.objectContaining({ 'gexbot.status': '403' }),
        }),
      );
      // The Retry-After tag answers the 429 question only.
      const tags = mockSentryCapture.mock.calls[0]?.[1]?.tags ?? {};
      expect(Object.keys(tags)).not.toContain('gexbot.retry_after_ms');
    });

    it('no-data: orderflow 500 "null or zero length" is not retried and gets its own class', async () => {
      const fetchMock = vi.fn(async (input: string) => {
        const url = String(input);
        if (url.endsWith('/SPX/orderflow/orderflow')) {
          return {
            ok: false,
            status: 500,
            text: async () =>
              'Failed to get redis chart data: null or zero length',
          } as Response;
        }
        return happyResponse(url);
      });
      vi.stubGlobal('fetch', fetchMock);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      await handler(req, mockResponse());

      expect(spxCalls(fetchMock)).toBe(1);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ status: 500 }),
        expect.objectContaining({
          fingerprint: ['gexbot-fetch-failure', 'fetch-gexbot-fast', 'no-data'],
          tags: expect.objectContaining({ 'gexbot.status': '500' }),
        }),
      );
    });

    it('no-data: a maxchange 404 gets its own class, distinct from a real 4xx', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          const url = String(input);
          if (url.endsWith('/SPX/classic/gex_zero/maxchange')) {
            return {
              ok: false,
              status: 404,
              text: async () => '',
            } as Response;
          }
          return happyResponse(url);
        }),
      );
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      await handler(req, mockResponse());

      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ status: 404 }),
        expect.objectContaining({
          fingerprint: ['gexbot-fetch-failure', 'fetch-gexbot-fast', 'no-data'],
          tags: expect.objectContaining({ 'gexbot.status': '404' }),
        }),
      );
    });

    it('http-5xx: a persistent 503 is retried, then tagged 503', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(MARKET_TIME);
      const fetchMock = stubSpxOrderflowFailure(503);
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      const pending = handler(req, mockResponse());
      await vi.advanceTimersByTimeAsync(3500);
      await pending;

      expect(spxCalls(fetchMock)).toBe(3);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ status: 503 }),
        expect.objectContaining({
          fingerprint: [
            'gexbot-fetch-failure',
            'fetch-gexbot-fast',
            'http-5xx',
          ],
          tags: expect.objectContaining({ 'gexbot.status': '503' }),
        }),
      );
    });
  });

  // ── DB legs are independent ───────────────────────────────

  describe('snapshot and capture legs are written independently', () => {
    const isCaptureInsert = (strings: unknown): boolean =>
      Array.isArray(strings) && strings.join('').includes('gexbot_api_capture');

    async function run() {
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = mockResponse();
      await handler(req, res);
      return res;
    }

    it('capture INSERT fails: snapshots are still written and the run surfaces the failure', async () => {
      stubFetchHappyPath();
      mockSql.mockImplementation(async (strings: unknown) => {
        if (isCaptureInsert(strings)) {
          throw new Error('neon: capture insert failed');
        }
        return [];
      });
      const res = await run();

      const snapshotInserts = mockSql.mock.calls.filter(
        (c) => !isCaptureInsert(c[0]),
      );
      expect(snapshotInserts).toHaveLength(GEXBOT_TICKERS.length);
      expect(res._status).toBe(500);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'neon: capture insert failed' }),
      );
      expect(mockSentryMessage).toHaveBeenCalledWith(
        'Cron fetch-gexbot-fast threw Error',
        cronHealthEvent('fetch-gexbot-fast', 'cron-exception'),
      );
    });

    it('snapshot INSERT fails: the capture INSERT is still attempted and the run surfaces the failure', async () => {
      stubFetchHappyPath();
      mockSql.mockImplementation(async (strings: unknown) => {
        if (!isCaptureInsert(strings)) {
          throw new Error('neon: snapshot insert failed');
        }
        return [];
      });
      const res = await run();

      const captureInserts = mockSql.mock.calls.filter((c) =>
        isCaptureInsert(c[0]),
      );
      expect(captureInserts).toHaveLength(1);
      expect(res._status).toBe(500);
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'neon: snapshot insert failed' }),
      );
      expect(mockSentryMessage).toHaveBeenCalledWith(
        'Cron fetch-gexbot-fast threw Error',
        cronHealthEvent('fetch-gexbot-fast', 'cron-exception'),
      );
    });

    it('both legs fail: both are attempted, the run reports 500 and each error is captured', async () => {
      stubFetchHappyPath();
      mockSql.mockImplementation(async (strings: unknown) => {
        throw new Error(
          isCaptureInsert(strings)
            ? 'neon: capture down'
            : 'neon: snapshot down',
        );
      });
      const res = await run();

      expect(res._status).toBe(500);
      expect(mockSql.mock.calls.some((c) => isCaptureInsert(c[0]))).toBe(true);
      // The capture leg's error is reported by the cron, with its leg tag...
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'neon: capture down' }),
        expect.objectContaining({
          tags: expect.objectContaining({ 'gexbot.leg': 'capture' }),
        }),
      );
      // ...and the snapshot leg's error is the one thrown to the wrapper.
      expect(mockSentryCapture).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'neon: snapshot down' }),
      );
      expect(mockSentryMessage).toHaveBeenCalledWith(
        'Cron fetch-gexbot-fast threw Error',
        cronHealthEvent('fetch-gexbot-fast', 'cron-exception'),
      );
    });
  });

  it('returns 500 and reports to Sentry when the snapshot INSERT rejects', async () => {
    stubFetchHappyPath();
    mockSql.mockRejectedValueOnce(new Error('neon: connection terminated'));
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(mockSentryCapture).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'neon: connection terminated' }),
    );
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'Cron fetch-gexbot-fast threw Error',
      cronHealthEvent('fetch-gexbot-fast', 'cron-exception'),
    );
  });
});

describe('fetch-gexbot-fast config', () => {
  it('matches the maxDuration vercel.json grants the function', () => {
    // Vercel enforces vercel.json; a drift would make the in-code budget plan
    // against a limit the platform does not grant.
    const vercel = JSON.parse(
      readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8'),
    ) as { functions: Record<string, { maxDuration?: number }> };
    expect(vercel.functions['api/cron/fetch-gexbot-fast.ts']?.maxDuration).toBe(
      config.maxDuration,
    );
  });
});
