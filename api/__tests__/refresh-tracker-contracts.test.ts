// @vitest-environment node

/**
 * Tests for api/cron/refresh-tracker-contracts.ts — the cron that refreshes
 * tracked option contracts every 5 min during market hours, inserts a new
 * tick row, and fires threshold alerts.
 *
 * Spec: docs/superpowers/specs/contract-tracker-2026-05-17.md
 *
 * Mocking strategy:
 *   - `db.js`           — shared `mockSql` queue; tests push DB results in
 *                         the order the handler consumes them.
 *   - `api-helpers.js`  — re-implemented `cronGuard` + programmable
 *                         `uwFetch`/`withRetry`. Matches the pattern in
 *                         cron-fetch-strike-iv.test.ts.
 *   - `sentry.js`       — capture mock so we can assert tag payloads.
 *   - `axiom.js`        — `reportCronRun` no-op; production already
 *                         tolerates failures internally.
 *
 * Coverage:
 *   1. 401 when CRON_SECRET wrong/missing
 *   2. Skip with `Outside time window` when isMarketHours()=false
 *   3. Happy path — 2 contracts → ticks inserted, no alerts
 *   4. Up_pct threshold fires at +52%
 *   5. Alert dedup — running again yields zero new inserts
 *   6. spot_level fires when underlying breaches >= operator
 *   7. dte_7 fires at exactly 7 days to expiry
 *   8. Partial UW failure → other contracts still get ticks + Sentry tag
 *   9. Auto-expiry — past-due row UPDATEs to status='expired'
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse, cronHealthEvent } from './helpers';

// ── Mocks ─────────────────────────────────────────────────────────
//
// vi.hoisted() lifts these refs above the vi.mock() factory hoist so they
// are initialized before the factories run. Required because vi.mock is
// hoisted to the very top of the file at transform time.
const {
  mockSql,
  mockUwFetch,
  mockSentryCapture,
  mockSentryMessage,
  mockSentryBreadcrumb,
} = vi.hoisted(() => ({
  mockSql: vi.fn(),
  mockUwFetch: vi.fn(),
  mockSentryCapture: vi.fn(),
  mockSentryMessage: vi.fn(),
  mockSentryBreadcrumb: vi.fn(),
}));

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
    captureException: mockSentryCapture,
    captureMessage: mockSentryMessage,
    addBreadcrumb: mockSentryBreadcrumb,
  },
  metrics: { uwRateLimit: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn().mockResolvedValue(undefined),
}));

// Programmable api-helpers — match the contract used by the handler and
// the wrapper. uwFetch is exposed as mockUwFetch; withRetry is identity
// (single-attempt for predictable test ordering); cronGuard mirrors prod.
vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: (...args: unknown[]) => mockUwFetch(...args),
  withRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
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
    // Faithful in-market-hours check matching the prod cronGuard
    // contract: weekday + 13–21 UTC. Inside-window tests use
    // MARKET_TIME; outside-window tests use OFF_HOURS_TIME.
    const now = new Date();
    const utcDay = now.getUTCDay();
    const utcHour = now.getUTCHours();
    const inWindow =
      utcDay >= 1 && utcDay <= 5 && utcHour >= 13 && utcHour <= 21;
    if (!inWindow) {
      res.status(200).json({ skipped: true, reason: 'Outside time window' });
      return null;
    }
    return {
      apiKey: 'test-api-key',
      today: now.toISOString().slice(0, 10),
    };
  }),
}));

import handler, { evaluateAlerts } from '../cron/refresh-tracker-contracts.js';
import logger from '../_lib/logger.js';
import { reportCronRun } from '../_lib/axiom.js';

// ── Fixtures ──────────────────────────────────────────────────────

// 2026-05-19 = Tuesday; 14:00 UTC = 10:00 ET → inside market hours.
const MARKET_TIME = new Date('2026-05-19T14:00:00.000Z');
const OFF_HOURS_TIME = new Date('2026-05-19T11:00:00.000Z');

function authedReq() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

/**
 * Build an active-contracts row in the shape returned by the SELECT.
 */
interface RowOpts {
  id: number;
  occ_symbol: string;
  ticker: string;
  // The Neon driver returns a DATE column as a `Date`; a string is the form
  // most fixtures use.
  expiry: string | Date;
  // NUMERIC arrives as a string ('4.3000') from the Neon driver.
  entry_price: number | string | null;
  // `numeric[]` arrives as an array of strings; JSONB `spot_alerts` as a
  // parsed value (or, defensively, a JSON string).
  up_thresholds?: unknown;
  down_thresholds?: unknown;
  spot_alerts?: unknown;
}
function row(opts: RowOpts): Record<string, unknown> {
  return {
    id: opts.id,
    occ_symbol: opts.occ_symbol,
    ticker: opts.ticker,
    expiry: opts.expiry,
    entry_price: opts.entry_price,
    up_thresholds: opts.up_thresholds ?? null,
    down_thresholds: opts.down_thresholds ?? null,
    spot_alerts: opts.spot_alerts ?? null,
  };
}

/**
 * Queue a programmed sequence of `uwFetch` responses. The handler issues:
 *   - one call per unique ticker  (stock-state)
 *   - one call per unique ticker  (/stock/{ticker}/option-contracts —
 *     batched across all OCC symbols held for that ticker)
 * in that order, both via Promise.allSettled. Each entry of `seq` is
 * either an array (resolved value) or a thrown Error (rejected).
 *
 * Option-contract responses use the live UW shape:
 *   [{ option_symbol, last_price, nbbo_bid, nbbo_ask, volume,
 *      open_interest }, …]
 *
 * uwFetch is mocked to always return an array (since the extract
 * callback shape is exercised by the production extract function — we
 * return the post-extract list directly).
 */
type FetchEntry = unknown[] | Error;
function programUwFetch(seq: FetchEntry[]): void {
  mockUwFetch.mockReset();
  for (const entry of seq) {
    if (entry instanceof Error) {
      mockUwFetch.mockRejectedValueOnce(entry);
    } else {
      mockUwFetch.mockResolvedValueOnce(entry);
    }
  }
}

/**
 * Build an option-contract response row in the live UW shape. Helper
 * keeps the test fixtures readable when only a few fields matter.
 *
 * `occSymbol` is normalized (space-stripped, uppercase) to match the
 * `option_symbol` field UW returns and the lookup key the handler
 * uses internally.
 */
function contractRow(
  occSymbol: string,
  fields: {
    last: number;
    bid: number;
    ask: number;
    volume: number;
    openInterest: number;
  },
): Record<string, unknown> {
  return {
    option_symbol: occSymbol.replace(/\s+/g, '').toUpperCase(),
    last_price: fields.last,
    nbbo_bid: fields.bid,
    nbbo_ask: fields.ask,
    volume: fields.volume,
    open_interest: fields.openInterest,
  };
}

// ── Helpers for the production-shape and branch tests ─────────────

const NVDA_OCC = 'NVDA  260522P00225000';

/** An NVDA put, 3 DTE at MARKET_TIME, so no dte_7 alert unless overridden. */
function nvdaRow(over: Partial<RowOpts> = {}): Record<string, unknown> {
  return row({
    id: 1,
    occ_symbol: NVDA_OCC,
    ticker: 'NVDA',
    expiry: '2026-05-22',
    entry_price: 4.3,
    ...over,
  });
}

/** A UW option-contracts row with only the fields a test names. */
function uwOption(
  occSymbol: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    option_symbol: occSymbol.replace(/\s+/g, '').toUpperCase(),
    ...fields,
  };
}

/**
 * Route `mockSql` by statement instead of by call order: the active-contracts
 * SELECT gets `rows`, an alert INSERT returns one new id (it fired) unless
 * `alertsFire` is false, and every other statement returns []. `rejectOn`
 * makes the statement whose text contains that fragment reject.
 */
function routeSql(
  rows: Record<string, unknown>[],
  opts: {
    alertsFire?: boolean;
    rejectOn?: { fragment: string; err: Error };
  } = {},
): void {
  mockSql.mockImplementation(async (strings: readonly string[]) => {
    const text = strings.join('?');
    if (opts.rejectOn && text.includes(opts.rejectOn.fragment)) {
      throw opts.rejectOn.err;
    }
    if (text.includes('SELECT id, occ_symbol')) return rows;
    if (text.includes('INSERT INTO tracker_alerts')) {
      return opts.alertsFire === false ? [] : [{ id: 1 }];
    }
    return [];
  });
}

/** Every tagged-template call whose SQL text contains `fragment`. */
function sqlCalls(fragment: string): Array<{ values: unknown[] }> {
  return mockSql.mock.calls
    .filter((c) => (c[0] as readonly string[]).join('?').includes(fragment))
    .map((c) => ({ values: c.slice(1) as unknown[] }));
}

/** Bound values of each alert INSERT: [contract_id, type, threshold, price, underlying]. */
function alertInserts(): unknown[][] {
  return sqlCalls('INSERT INTO tracker_alerts').map((c) => c.values);
}

/** Bound values of each expiry UPDATE: [id, entryPrice, id]. */
function expiryUpdates(): unknown[][] {
  return sqlCalls('UPDATE tracker_contracts').map((c) => c.values);
}

/** The columns of the one tick INSERT, by name. */
function tickColumns(): Record<string, unknown> {
  const calls = sqlCalls('INSERT INTO tracker_contract_ticks');
  expect(calls).toHaveLength(1);
  const v = calls[0]!.values;
  return {
    contractIds: v[0],
    fetchedAts: v[1],
    lasts: v[2],
    bids: v[3],
    asks: v[4],
    volumes: v[5],
    openInts: v[6],
    underlyings: v[7],
  };
}

interface CronBody {
  status: string;
  processed: number;
  expired: number;
  ticks_inserted: number;
  alerts_fired: number;
  missing_contracts: number;
  spot_missing: number;
  failed_batches: number;
}

/**
 * The one warning a run sends when UW leaves a tracked contract or a ticker's
 * spot out of its answer (R4: an empty upstream answer is surfaced, not a
 * clean success). One fixed fingerprint groups every run into one issue.
 */
function expectMissingReported(extra: {
  missing: string[];
  missingCount: number;
  spotMissing: string[];
  spotMissingCount: number;
}): void {
  expect(mockSentryMessage).toHaveBeenCalledTimes(1);
  expect(mockSentryMessage).toHaveBeenCalledWith(
    'tracker contracts missing from UW response',
    {
      level: 'warning',
      fingerprint: ['refresh-tracker-contracts', 'missing-contract'],
      extra,
    },
  );
}

async function runCron(): Promise<{
  res: ReturnType<typeof mockResponse>;
  body: CronBody;
}> {
  const res = mockResponse();
  await handler(authedReq(), res);
  return { res, body: res._json as CronBody };
}

/**
 * Like programUwFetch, but the FIRST call (the stock-state fetch of the only
 * ticker) runs the real `extract` callback the handler passed to `uwFetch`
 * on `stockStateBody`, as the production uwFetch does.
 */
function programStockStateBody(
  stockStateBody: unknown,
  rest: FetchEntry[],
): void {
  mockUwFetch.mockReset();
  mockUwFetch.mockImplementationOnce(
    (_key: string, _path: string, extract: (b: unknown) => unknown) =>
      Promise.resolve(extract(stockStateBody)),
  );
  for (const entry of rest) {
    if (entry instanceof Error) {
      mockUwFetch.mockRejectedValueOnce(entry);
    } else {
      mockUwFetch.mockResolvedValueOnce(entry);
    }
  }
}

// ── Tests ─────────────────────────────────────────────────────────

describe('refresh-tracker-contracts handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(MARKET_TIME);
    process.env = { ...originalEnv };
    process.env.CRON_SECRET = 'test-secret';
    mockSql.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Auth guard ─────────────────────────────────────────────────

  it('returns 401 when CRON_SECRET header is missing', async () => {
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
    expect(mockUwFetch).not.toHaveBeenCalled();
  });

  it('returns 401 when CRON_SECRET header is wrong', async () => {
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer WRONG' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── Market hours skip ──────────────────────────────────────────

  it('skips with "Outside time window" when isMarketHours() returns false', async () => {
    vi.setSystemTime(OFF_HOURS_TIME);
    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Outside time window',
    });
    expect(mockSql).not.toHaveBeenCalled();
    expect(mockUwFetch).not.toHaveBeenCalled();
  });

  // ── Happy path ─────────────────────────────────────────────────

  it('happy path: 2 contracts × 2 tickers → ticks inserted, no alerts fired', async () => {
    const rows = [
      row({
        id: 1,
        occ_symbol: 'NVDA  260522P00225000',
        ticker: 'NVDA',
        expiry: '2026-05-22',
        entry_price: 4.3,
      }),
      row({
        id: 2,
        occ_symbol: 'AMD   260605C00150000',
        ticker: 'AMD',
        expiry: '2026-06-05',
        entry_price: 2.0,
      }),
    ];

    // SQL call sequence:
    //   1. SELECT active rows
    //   2. INSERT batched ticks (1 batch)
    mockSql.mockResolvedValueOnce(rows);
    mockSql.mockResolvedValueOnce([]); // tick insert

    // UW sequence: 2 stock-state (NVDA, AMD) then 2 ticker-batched
    // option-contracts calls. Last prices held near entry → no alerts.
    programUwFetch([
      [{ close: 142.5 }], // NVDA stock-state
      [{ close: 158.4 }], // AMD stock-state
      [
        contractRow('NVDA  260522P00225000', {
          last: 4.4,
          bid: 4.3,
          ask: 4.5,
          volume: 100,
          openInterest: 800,
        }),
      ],
      [
        contractRow('AMD   260605C00150000', {
          last: 2.1,
          bid: 2.0,
          ask: 2.2,
          volume: 50,
          openInterest: 400,
        }),
      ],
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      status: string;
      processed: number;
      expired: number;
      ticks_inserted: number;
      alerts_fired: number;
    };
    expect(body).toMatchObject({
      status: 'success',
      processed: 2,
      expired: 0,
      ticks_inserted: 2,
      alerts_fired: 0,
      missing_contracts: 0,
      spot_missing: 0,
      failed_batches: 0,
    });
    // Everything arrived, so there is nothing to warn about.
    expect(mockSentryMessage).not.toHaveBeenCalled();
    // SELECT + 1 INSERT (batched).
    expect(mockSql).toHaveBeenCalledTimes(2);
    // 4 UW calls: 2 stock-state + 2 option-contract.
    expect(mockUwFetch).toHaveBeenCalledTimes(4);
  });

  // ── Up-pct alert fires ─────────────────────────────────────────

  it('fires up_pct/50 alert when contract is up +52% vs entry', async () => {
    const rows = [
      row({
        id: 1,
        occ_symbol: 'NVDA  260522P00225000',
        ticker: 'NVDA',
        expiry: '2026-05-22',
        entry_price: 4.3,
      }),
    ];

    mockSql.mockResolvedValueOnce(rows); // SELECT active
    mockSql.mockResolvedValueOnce([]); // tick insert
    // ON CONFLICT … RETURNING id → one new row for the up_pct/50 alert.
    mockSql.mockResolvedValueOnce([{ id: 11 }]); // up_pct/50 insert (fires)

    // 4.3 × 1.52 = 6.536 → +52% (>= default 50 threshold; < 100 so no 100 fire)
    programUwFetch([
      [{ close: 145.0 }], // NVDA spot
      [
        contractRow('NVDA  260522P00225000', {
          last: 6.54,
          bid: 6.4,
          ask: 6.7,
          volume: 200,
          openInterest: 900,
        }),
      ],
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as { alerts_fired: number };
    expect(body.alerts_fired).toBe(1);
    // Sanity: only one alert INSERT issued (the +50 threshold).
    // The 4th SQL call is the alert insert; earlier ones are SELECT + tick.
    expect(mockSql).toHaveBeenCalledTimes(3);
  });

  // ── Alert dedup ────────────────────────────────────────────────

  it('does not refire up_pct/50 on next run — ON CONFLICT DO NOTHING returns empty', async () => {
    const rows = [
      row({
        id: 1,
        occ_symbol: 'NVDA  260522P00225000',
        ticker: 'NVDA',
        expiry: '2026-05-22',
        entry_price: 4.3,
      }),
    ];

    mockSql.mockResolvedValueOnce(rows); // SELECT
    mockSql.mockResolvedValueOnce([]); // tick insert
    // The alert would normally fire, but the DB returns [] from RETURNING
    // (ON CONFLICT triggered).
    mockSql.mockResolvedValueOnce([]); // up_pct/50 already exists

    programUwFetch([
      [{ close: 145.0 }],
      [
        contractRow('NVDA  260522P00225000', {
          last: 6.54,
          bid: 6.4,
          ask: 6.7,
          volume: 200,
          openInterest: 900,
        }),
      ],
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    const body = res._json as { alerts_fired: number };
    expect(body.alerts_fired).toBe(0);
  });

  // ── Spot-level alert ───────────────────────────────────────────

  it('fires spot_level/595 when underlying >= 595', async () => {
    const rows = [
      row({
        id: 5,
        occ_symbol: 'SPY   260522C00600000',
        ticker: 'SPY',
        expiry: '2026-05-22',
        entry_price: 1.5,
        spot_alerts: [{ op: '>=', level: 595 }],
      }),
    ];

    mockSql.mockResolvedValueOnce(rows);
    mockSql.mockResolvedValueOnce([]); // tick insert
    mockSql.mockResolvedValueOnce([{ id: 21 }]); // spot_level/595 fires

    programUwFetch([
      [{ close: 596.2 }], // SPY breaches 595
      [
        contractRow('SPY   260522C00600000', {
          last: 1.6,
          bid: 1.5,
          ask: 1.7,
          volume: 1,
          openInterest: 50,
        }),
      ],
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    const body = res._json as { alerts_fired: number };
    expect(body.alerts_fired).toBe(1);
  });

  // ── DTE = 7 alert ──────────────────────────────────────────────

  it('fires dte_7 when expiry is exactly 7 days out', async () => {
    // MARKET_TIME = 2026-05-19. 7 DTE = 2026-05-26.
    const rows = [
      row({
        id: 7,
        occ_symbol: 'AAPL  260526C00200000',
        ticker: 'AAPL',
        expiry: '2026-05-26',
        entry_price: 2.0,
      }),
    ];

    mockSql.mockResolvedValueOnce(rows);
    mockSql.mockResolvedValueOnce([]); // tick insert
    mockSql.mockResolvedValueOnce([{ id: 31 }]); // dte_7 fires

    programUwFetch([
      [{ close: 198.0 }],
      [
        contractRow('AAPL  260526C00200000', {
          last: 1.9,
          bid: 1.85,
          ask: 1.95,
          volume: 5,
          openInterest: 200,
        }),
      ],
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    const body = res._json as { alerts_fired: number };
    expect(body.alerts_fired).toBe(1);
    // dte_7 alert insert was issued (SELECT + tick + dte_7 = 3 SQL calls).
    expect(mockSql).toHaveBeenCalledTimes(3);
  });

  // ── Partial UW failure → others still get ticks ────────────────

  it('captures Sentry exception when one contract fetch fails; survivors get ticks', async () => {
    const rows = [
      row({
        id: 1,
        occ_symbol: 'NVDA  260522P00225000',
        ticker: 'NVDA',
        expiry: '2026-05-22',
        entry_price: 4.3,
      }),
      row({
        id: 2,
        occ_symbol: 'AMD   260605C00150000',
        ticker: 'AMD',
        expiry: '2026-06-05',
        entry_price: 2.0,
      }),
      row({
        id: 3,
        occ_symbol: 'TSLA  260605C00280000',
        ticker: 'TSLA',
        expiry: '2026-06-05',
        entry_price: 3.0,
      }),
    ];

    mockSql.mockResolvedValueOnce(rows);
    mockSql.mockResolvedValueOnce([]); // tick insert for 2 survivors

    // 3 stock-state calls then 3 ticker-batched option-contracts calls
    // (one per unique ticker). Each contract here is on its own ticker,
    // so the AMD batch rejecting matches the contract-level failure
    // assertion below.
    programUwFetch([
      [{ close: 142.5 }],
      [{ close: 158.4 }],
      [{ close: 275.0 }],
      [
        contractRow('NVDA  260522P00225000', {
          last: 4.4,
          bid: 4.3,
          ask: 4.5,
          volume: 100,
          openInterest: 800,
        }),
      ],
      new Error('UW API 503: upstream down'),
      [
        contractRow('TSLA  260605C00280000', {
          last: 3.1,
          bid: 3.0,
          ask: 3.2,
          volume: 60,
          openInterest: 300,
        }),
      ],
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as CronBody;
    expect(body.processed).toBe(3);
    expect(body.ticks_inserted).toBe(2);
    // A rejected ticker batch is a partial run, never a clean success. The
    // AMD contract was not "missing from UW's answer": UW never answered, and
    // the per-contract exception above is its report, so no warning is sent.
    expect(body).toMatchObject({
      status: 'partial',
      missing_contracts: 0,
      spot_missing: 0,
      failed_batches: 1,
    });
    expect(mockSentryMessage).not.toHaveBeenCalled();

    expect(mockSentryCapture).toHaveBeenCalledTimes(1);
    // The captureException call must carry contract-scoped tags so the
    // Sentry alert is actionable.
    const captureArgs = mockSentryCapture.mock.calls[0]!;
    const opts = captureArgs[1] as
      | { tags?: Record<string, string> }
      | undefined;
    expect(opts?.tags).toMatchObject({
      cron: 'refresh-tracker-contracts',
      occ_symbol: 'AMD   260605C00150000',
      ticker: 'AMD',
    });
  });

  // ── Auto-expiry ────────────────────────────────────────────────

  it('auto-expires contracts whose expiry is in the past', async () => {
    // First contract is expired (2026-05-18 < 2026-05-19), second is live.
    const rows = [
      row({
        id: 11,
        occ_symbol: 'NVDA  260518P00150000',
        ticker: 'NVDA',
        expiry: '2026-05-18',
        entry_price: 4.0,
      }),
      row({
        id: 12,
        occ_symbol: 'AMD   260605C00150000',
        ticker: 'AMD',
        expiry: '2026-06-05',
        entry_price: 2.0,
      }),
    ];

    mockSql.mockResolvedValueOnce(rows); // SELECT active
    mockSql.mockResolvedValueOnce([]); // UPDATE expired row → 1 update
    mockSql.mockResolvedValueOnce([]); // tick insert for surviving contract

    // Only 1 stock-state + 1 option-contracts batch are issued (the
    // expired contract is skipped before any UW call).
    programUwFetch([
      [{ close: 158.4 }], // AMD spot
      [
        contractRow('AMD   260605C00150000', {
          last: 2.1,
          bid: 2.0,
          ask: 2.2,
          volume: 30,
          openInterest: 200,
        }),
      ],
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as { expired: number; processed: number };
    expect(body.expired).toBe(1);
    expect(body.processed).toBe(1);
    // UW called only for the live contract: 1 stock-state + 1 contract.
    expect(mockUwFetch).toHaveBeenCalledTimes(2);
  });

  // ── Multiple contracts per ticker → one batched UW call ──────

  it('batches multiple contracts on the same ticker into one UW option-contracts call', async () => {
    // Two NVDA contracts share a ticker — the handler must issue only
    // one `/stock/NVDA/option-contracts?option_symbol[]=…&option_symbol[]=…`
    // call and look up each row in the returned Map by OCC.
    const rows = [
      row({
        id: 41,
        occ_symbol: 'NVDA  260522P00225000',
        ticker: 'NVDA',
        expiry: '2026-05-22',
        entry_price: 4.3,
      }),
      row({
        id: 42,
        occ_symbol: 'NVDA  260605C00150000',
        ticker: 'NVDA',
        expiry: '2026-06-05',
        entry_price: 2.5,
      }),
    ];

    mockSql.mockResolvedValueOnce(rows); // SELECT active
    mockSql.mockResolvedValueOnce([]); // tick insert (1 batched INSERT)

    // 1 stock-state (NVDA) + 1 option-contracts (NVDA, two OCCs in
    // the response) = 2 UW calls total — proves the batching.
    programUwFetch([
      [{ close: 142.5 }],
      [
        contractRow('NVDA  260522P00225000', {
          last: 4.4,
          bid: 4.3,
          ask: 4.5,
          volume: 100,
          openInterest: 800,
        }),
        contractRow('NVDA  260605C00150000', {
          last: 2.6,
          bid: 2.5,
          ask: 2.7,
          volume: 50,
          openInterest: 600,
        }),
      ],
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      processed: number;
      ticks_inserted: number;
      alerts_fired: number;
    };
    expect(body).toMatchObject({
      processed: 2,
      ticks_inserted: 2,
      alerts_fired: 0,
    });
    // Only 2 UW calls — the batching is what fixed the per-contract
    // 429 risk that originally motivated the endpoint swap.
    expect(mockUwFetch).toHaveBeenCalledTimes(2);
  });

  // ── No active contracts → fast return ─────────────────────────

  it('returns "no active contracts" early when SELECT is empty', async () => {
    mockSql.mockResolvedValueOnce([]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as CronBody & { message?: string };
    expect(body.status).toBe('success');
    expect(body.processed).toBe(0);
    expect(body.ticks_inserted).toBe(0);
    expect(body.alerts_fired).toBe(0);
    expect(body.missing_contracts).toBe(0);
    expect(body.spot_missing).toBe(0);
    expect(body.failed_batches).toBe(0);
    expect(mockUwFetch).not.toHaveBeenCalled();
  });

  // ── Production shapes: what the Neon driver and UW really return ──

  const NEAR_ENTRY = {
    last: 4.4,
    bid: 4.3,
    ask: 4.5,
    volume: 100,
    openInterest: 800,
  };

  describe('the stock-state extract callback', () => {
    it.each([
      {
        label: 'an object under data',
        stateBody: { data: { close: '145.5' } },
        expected: 145.5,
      },
      {
        label: 'a one-element array under data',
        stateBody: { data: [{ close: 146 }] },
        expected: 146,
      },
      { label: 'data: null', stateBody: { data: null }, expected: null },
      { label: 'no data key', stateBody: {}, expected: null },
      {
        label: 'a non-object data value',
        stateBody: { data: 'x' },
        expected: null,
      },
    ])(
      'turns $label into the tick underlying $expected',
      async ({ stateBody, expected }) => {
        routeSql([nvdaRow()]);
        programStockStateBody(stateBody, [[contractRow(NVDA_OCC, NEAR_ENTRY)]]);

        const { res } = await runCron();

        expect(res._status).toBe(200);
        expect(mockUwFetch.mock.calls[0]![1]).toBe('/stock/NVDA/stock-state');
        expect(tickColumns().underlyings).toEqual([expected]);
      },
    );
  });

  describe('the spot read from a stock-state row', () => {
    it.each([
      { label: 'no row', state: [], expected: null },
      { label: 'only last', state: [{ last: 145 }], expected: 145 },
      { label: 'only price', state: [{ price: 146 }], expected: 146 },
      {
        label: 'only underlying_price',
        state: [{ underlying_price: 147 }],
        expected: 147,
      },
      {
        label: 'an unparseable close and last',
        state: [{ close: null, last: 'x' }],
        expected: null,
      },
      {
        label: 'close and last together (close wins)',
        state: [{ close: 1, last: 2 }],
        expected: 1,
      },
    ])('gives underlying $expected for $label', async ({ state, expected }) => {
      routeSql([nvdaRow()]);
      programUwFetch([state, [contractRow(NVDA_OCC, NEAR_ENTRY)]]);

      await runCron();

      expect(tickColumns().underlyings).toEqual([expected]);
    });

    it("prefers the option row's own underlying_price over the ticker spot", async () => {
      routeSql([nvdaRow()]);
      programUwFetch([
        [{ close: 145 }],
        [uwOption(NVDA_OCC, { last_price: 4.4, underlying_price: '150.5' })],
      ]);

      await runCron();

      expect(tickColumns().underlyings).toEqual([150.5]);
    });

    it('records a null underlying and a warning when the spot fetch rejects', async () => {
      const spotErr = new Error('UW API 503');
      routeSql([nvdaRow()]);
      programUwFetch([spotErr, [contractRow(NVDA_OCC, NEAR_ENTRY)]]);

      const { res, body } = await runCron();

      expect(res._status).toBe(200);
      expect(body.ticks_inserted).toBe(1);
      expect(tickColumns().underlyings).toEqual([null]);
      expect(mockSentryCapture).toHaveBeenCalledTimes(1);
      expect(mockSentryCapture).toHaveBeenCalledWith(spotErr, {
        tags: { cron: 'refresh-tracker-contracts', ticker: 'NVDA' },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        { err: spotErr, ticker: 'NVDA' },
        'tracker spot fetch failed',
      );
    });

    it('reports a partial run, naming the ticker, when its spot fetch rejects', async () => {
      routeSql([nvdaRow()]);
      programUwFetch([
        new Error('UW API 503'),
        [contractRow(NVDA_OCC, NEAR_ENTRY)],
      ]);

      const { body } = await runCron();

      expect(body).toMatchObject({
        status: 'partial',
        ticks_inserted: 1,
        missing_contracts: 0,
        spot_missing: 1,
      });
      expectMissingReported({
        missing: [],
        missingCount: 0,
        spotMissing: ['NVDA'],
        spotMissingCount: 1,
      });
    });

    it('reports a partial run, naming the ticker, when UW has no spot for it', async () => {
      routeSql([nvdaRow()]);
      programUwFetch([[], [contractRow(NVDA_OCC, NEAR_ENTRY)]]);

      const { res, body } = await runCron();

      expect(res._status).toBe(200);
      // The tick still lands, with a null underlying: only spot alerts wait.
      expect(body).toMatchObject({
        status: 'partial',
        ticks_inserted: 1,
        missing_contracts: 0,
        spot_missing: 1,
      });
      expect(tickColumns().underlyings).toEqual([null]);
      expectMissingReported({
        missing: [],
        missingCount: 0,
        spotMissing: ['NVDA'],
        spotMissingCount: 1,
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'refresh-tracker-contracts',
        expect.objectContaining({ status: 'partial', spot_missing: 1 }),
      );
    });

    it('names each ticker without a spot once, however many contracts it holds', async () => {
      routeSql([
        nvdaRow({ id: 1 }),
        nvdaRow({
          id: 2,
          occ_symbol: 'NVDA  260605C00150000',
          expiry: '2026-06-05',
        }),
        nvdaRow({
          id: 3,
          occ_symbol: 'AMD   260605C00150000',
          ticker: 'AMD',
          expiry: '2026-06-05',
        }),
      ]);
      programUwFetch([
        [{ close: null }], // NVDA: no usable price
        [{ close: 158.4 }], // AMD: fine
        [
          contractRow(NVDA_OCC, NEAR_ENTRY),
          contractRow('NVDA  260605C00150000', NEAR_ENTRY),
        ],
        [contractRow('AMD   260605C00150000', NEAR_ENTRY)],
      ]);

      const { body } = await runCron();

      expect(body).toMatchObject({
        status: 'partial',
        ticks_inserted: 3,
        spot_missing: 1,
      });
      expectMissingReported({
        missing: [],
        missingCount: 0,
        spotMissing: ['NVDA'],
        spotMissingCount: 1,
      });
    });
  });

  describe('the option-contracts response', () => {
    it('sends every tracked OCC, unpadded, in one option_symbol[] query', async () => {
      routeSql([
        nvdaRow(),
        nvdaRow({
          id: 2,
          occ_symbol: 'NVDA  260605C00150000',
          expiry: '2026-06-05',
        }),
      ]);
      programUwFetch([[{ close: 145 }], []]);

      await runCron();

      expect(mockUwFetch.mock.calls[1]![1]).toBe(
        '/stock/NVDA/option-contracts' +
          '?option_symbol%5B%5D=NVDA260522P00225000' +
          '&option_symbol%5B%5D=NVDA260605C00150000',
      );
    });

    it('ignores null, symbol-less and empty-symbol entries', async () => {
      routeSql([nvdaRow()]);
      programUwFetch([
        [{ close: 145 }],
        [
          null,
          { last_price: 1 },
          { option_symbol: '', last_price: 2 },
          contractRow(NVDA_OCC, NEAR_ENTRY),
        ],
      ]);

      const { body } = await runCron();

      expect(body.ticks_inserted).toBe(1);
      expect(tickColumns().contractIds).toEqual([1]);
      expect(tickColumns().lasts).toEqual([4.4]);
    });

    it('ticks only the contracts UW returned', async () => {
      routeSql([
        nvdaRow({ id: 41 }),
        nvdaRow({
          id: 42,
          occ_symbol: 'NVDA  260605C00150000',
          expiry: '2026-06-05',
          entry_price: 2.5,
        }),
      ]);
      programUwFetch([
        [{ close: 145 }],
        [contractRow('NVDA  260605C00150000', NEAR_ENTRY)],
      ]);

      const { body } = await runCron();

      expect(body.processed).toBe(2);
      expect(body.ticks_inserted).toBe(1);
      expect(tickColumns().contractIds).toEqual([42]);
      // The contract UW left out is named in one warning, with the OCC
      // symbol as the tracker stores it, and the run is partial.
      expect(body).toMatchObject({
        status: 'partial',
        missing_contracts: 1,
        spot_missing: 0,
      });
      expectMissingReported({
        missing: [NVDA_OCC],
        missingCount: 1,
        spotMissing: [],
        spotMissingCount: 0,
      });
    });

    it('reports every contract UW returns nothing for, and inserts no tick, when it has none of the only ticker', async () => {
      routeSql([nvdaRow()]);
      programUwFetch([[{ close: 145 }], []]);

      const { res, body } = await runCron();

      expect(res._status).toBe(200);
      expect(body).toMatchObject({
        status: 'partial',
        processed: 1,
        ticks_inserted: 0,
        alerts_fired: 0,
        missing_contracts: 1,
        spot_missing: 0,
      });
      expectMissingReported({
        missing: [NVDA_OCC],
        missingCount: 1,
        spotMissing: [],
        spotMissingCount: 0,
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'refresh-tracker-contracts',
        expect.objectContaining({ status: 'partial', missing_contracts: 1 }),
      );
      expect(sqlCalls('INSERT INTO tracker_contract_ticks')).toHaveLength(0);
      expect(mockSql).toHaveBeenCalledTimes(1); // the SELECT only
    });

    it('reports a missing contract and a missing spot together in one warning', async () => {
      routeSql([nvdaRow()]);
      programUwFetch([[], []]);

      const { body } = await runCron();

      expect(body).toMatchObject({
        status: 'partial',
        missing_contracts: 1,
        spot_missing: 1,
      });
      expectMissingReported({
        missing: [NVDA_OCC],
        missingCount: 1,
        spotMissing: ['NVDA'],
        spotMissingCount: 1,
      });
    });

    it('lists at most 100 names of each kind and still counts them all', async () => {
      const tickers = Array.from(
        { length: 101 },
        (_, i) => `T${String(i).padStart(3, '0')}`,
      );
      routeSql(
        tickers.map((ticker, i) =>
          nvdaRow({
            id: i + 1,
            ticker,
            occ_symbol: `${ticker.padEnd(6)}260522P00225000`,
          }),
        ),
      );
      // Every ticker: an empty stock-state, then an empty option-contracts.
      programUwFetch(Array.from({ length: 202 }, () => []));

      const { body } = await runCron();

      expect(body).toMatchObject({
        status: 'partial',
        missing_contracts: 101,
        spot_missing: 101,
      });
      const extra = (
        mockSentryMessage.mock.calls[0]![1] as {
          extra: {
            missing: string[];
            missingCount: number;
            spotMissing: string[];
            spotMissingCount: number;
          };
        }
      ).extra;
      expect(mockSentryMessage).toHaveBeenCalledTimes(1);
      expect(extra.missing).toHaveLength(100);
      expect(extra.missingCount).toBe(101);
      expect(extra.spotMissing).toHaveLength(100);
      expect(extra.spotMissingCount).toBe(101);
    });

    it.each([
      {
        label: 'string numerics',
        fields: {
          last_price: '4.40',
          nbbo_bid: '4.30',
          nbbo_ask: '4.50',
          volume: '100',
          open_interest: '800',
        },
        expected: {
          lasts: [4.4],
          bids: [4.3],
          asks: [4.5],
          volumes: [100],
          openInts: [800],
        },
      },
      {
        label: 'only the short field names',
        fields: { last: '2.5', bid: '2.4', ask: '2.6', open_int: '33' },
        expected: {
          lasts: [2.5],
          bids: [2.4],
          asks: [2.6],
          volumes: [null],
          openInts: [33],
        },
      },
      {
        label: 'only oi for open interest',
        fields: { last_price: 2.5, oi: '44' },
        expected: {
          lasts: [2.5],
          bids: [null],
          asks: [null],
          volumes: [null],
          openInts: [44],
        },
      },
      {
        label: 'every field null',
        fields: {
          last_price: null,
          nbbo_bid: null,
          nbbo_ask: null,
          volume: null,
          open_interest: null,
        },
        expected: {
          lasts: [null],
          bids: [null],
          asks: [null],
          volumes: [null],
          openInts: [null],
        },
      },
      {
        label: 'an unparseable last_price',
        fields: { last_price: 'N/A', nbbo_bid: '4.30' },
        expected: {
          lasts: [null],
          bids: [4.3],
          asks: [null],
          volumes: [null],
          openInts: [null],
        },
      },
      {
        label: 'a fractional volume (truncated)',
        fields: { last_price: 4.4, volume: 100.9 },
        expected: {
          lasts: [4.4],
          bids: [null],
          asks: [null],
          volumes: [100],
          openInts: [null],
        },
      },
    ])('writes the tick columns for $label', async ({ fields, expected }) => {
      routeSql([nvdaRow()]);
      programUwFetch([[{ close: 145 }], [uwOption(NVDA_OCC, fields)]]);

      await runCron();

      expect(tickColumns()).toMatchObject(expected);
    });
  });

  describe('Neon NUMERIC and DATE shapes in the active-contracts row', () => {
    it('fires up_pct/50 for a NUMERIC entry_price string', async () => {
      routeSql([nvdaRow({ entry_price: '4.3000' })]);
      programUwFetch([
        [{ close: 145 }],
        [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 6.54 })],
      ]);

      const { body } = await runCron();

      expect(body.alerts_fired).toBe(1);
      expect(alertInserts()).toEqual([[1, 'up_pct', 50, 6.54, 145]]);
    });

    it.each([
      { label: 'null', entry: null },
      { label: 'unparseable', entry: 'abc' },
    ])(
      'fires no up or down alert when entry_price is $label',
      async ({ entry }) => {
        routeSql([nvdaRow({ entry_price: entry })]);
        programUwFetch([
          [{ close: 145 }],
          [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 100 })],
        ]);

        const { body } = await runCron();

        expect(body.ticks_inserted).toBe(1);
        expect(body.alerts_fired).toBe(0);
        expect(alertInserts()).toEqual([]);
      },
    );

    it('fires no up or down alert when UW sends no last price', async () => {
      routeSql([nvdaRow()]);
      programUwFetch([
        [{ close: 145 }],
        [uwOption(NVDA_OCC, { nbbo_bid: 4.3, nbbo_ask: 4.5 })],
      ]);

      const { body } = await runCron();

      expect(body.ticks_inserted).toBe(1);
      expect(tickColumns().lasts).toEqual([null]);
      expect(alertInserts()).toEqual([]);
    });

    it('fires dte_7 for a Date expiry exactly 7 days out', async () => {
      routeSql([
        nvdaRow({
          id: 7,
          occ_symbol: 'AAPL  260526C00200000',
          ticker: 'AAPL',
          expiry: new Date('2026-05-26T00:00:00.000Z'),
          entry_price: '2.0000',
        }),
      ]);
      programUwFetch([
        [{ close: 198 }],
        [contractRow('AAPL  260526C00200000', { ...NEAR_ENTRY, last: 1.9 })],
      ]);

      const { body } = await runCron();

      expect(body.alerts_fired).toBe(1);
      expect(alertInserts()).toEqual([[7, 'dte_7', 7, 1.9, 198]]);
    });

    it('auto-expires a row whose Date expiry is in the past', async () => {
      routeSql([
        nvdaRow({
          id: 11,
          expiry: new Date('2026-05-18T00:00:00.000Z'),
          entry_price: '4.0000',
        }),
      ]);
      programUwFetch([]);

      const { body } = await runCron();

      expect(body).toMatchObject({ processed: 0, expired: 1 });
      expect(expiryUpdates()).toEqual([[11, 4, 11]]);
    });

    it('does nothing but expire when every contract is past due', async () => {
      routeSql([
        nvdaRow({ id: 11, expiry: '2026-05-18', entry_price: '4.0000' }),
        nvdaRow({
          id: 12,
          occ_symbol: 'AMD   260518C00150000',
          ticker: 'AMD',
          expiry: '2026-05-15',
          entry_price: 2,
        }),
      ]);
      programUwFetch([]);

      const { res, body } = await runCron();

      expect(res._status).toBe(200);
      expect(body).toMatchObject({
        processed: 0,
        expired: 2,
        ticks_inserted: 0,
        alerts_fired: 0,
      });
      expect(expiryUpdates()).toEqual([
        [11, 4, 11],
        [12, 2, 12],
      ]);
      expect(mockUwFetch).not.toHaveBeenCalled();
      expect(sqlCalls('INSERT INTO tracker_contract_ticks')).toHaveLength(0);
      expect(mockSql).toHaveBeenCalledTimes(3); // SELECT + 2 UPDATEs
    });

    it('skips the DTE alert but still ticks a row with an unparseable expiry', async () => {
      routeSql([nvdaRow({ expiry: 'garbage' })]);
      programUwFetch([
        [{ close: 145 }],
        [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 6.54 })],
      ]);

      const { res, body } = await runCron();

      expect(res._status).toBe(200);
      expect(body.ticks_inserted).toBe(1);
      expect(alertInserts()).toEqual([[1, 'up_pct', 50, 6.54, 145]]);
    });
  });

  describe('threshold arrays', () => {
    const UP_52 = { ...NEAR_ENTRY, last: 6.54 }; // +52% on a 4.3 entry

    it('keeps only the parseable members of a numeric[] string array', async () => {
      routeSql([nvdaRow({ up_thresholds: ['25', 'abc', null] })]);
      programUwFetch([
        [{ close: 145 }],
        [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 5.6 })], // +30%
      ]);

      await runCron();

      // 25 fires and is bound as the number 25; 50, 100 and 200 are not in
      // the configured list and 50 would not fire at +30% anyway.
      expect(alertInserts()).toEqual([[1, 'up_pct', 25, 5.6, 145]]);
    });

    it.each([
      { label: 'a non-array', raw: 'oops' },
      { label: 'an empty array', raw: [] },
      { label: 'an array with nothing parseable', raw: ['x'] },
    ])('falls back to the defaults for $label', async ({ raw }) => {
      routeSql([nvdaRow({ up_thresholds: raw })]);
      programUwFetch([[{ close: 145 }], [contractRow(NVDA_OCC, UP_52)]]);

      await runCron();

      expect(alertInserts()).toEqual([[1, 'up_pct', 50, 6.54, 145]]);
    });

    it('uses a configured down_thresholds list instead of the defaults', async () => {
      routeSql([nvdaRow({ entry_price: 4, down_thresholds: ['-10'] })]);
      programUwFetch([
        [{ close: 145 }],
        [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 3.4 })], // -15%
      ]);

      await runCron();

      // -10 fires (bound as a number); the default -30 would not at -15%.
      expect(alertInserts()).toEqual([[1, 'down_pct', -10, 3.4, 145]]);
    });

    it('fires the default down_pct/-30 at -35% and not -50', async () => {
      routeSql([nvdaRow()]);
      programUwFetch([
        [{ close: 145 }],
        [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 2.8 })],
      ]);

      const { body } = await runCron();

      expect(body.alerts_fired).toBe(1);
      expect(alertInserts()).toEqual([[1, 'down_pct', -30, 2.8, 145]]);
    });

    it('fires both default down thresholds at -53%', async () => {
      routeSql([nvdaRow()]);
      programUwFetch([
        [{ close: 145 }],
        [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 2 })],
      ]);

      const { body } = await runCron();

      expect(body.alerts_fired).toBe(2);
      expect(alertInserts()).toEqual([
        [1, 'down_pct', -30, 2, 145],
        [1, 'down_pct', -50, 2, 145],
      ]);
    });
  });

  describe('spot_alerts', () => {
    const SPY_OCC = 'SPY   260522C00600000';
    const SPY_FIELDS = {
      last: 1.6,
      bid: 1.5,
      ask: 1.7,
      volume: 1,
      openInterest: 50,
    };

    /**
     * Run one SPY contract (entry 1.5) at `spot`. The default `last` of 1.6
     * is +7%, so no up or down alert fires; pass a higher `last` to make an
     * up_pct alert fire alongside.
     */
    async function runSpy(
      spotAlerts: unknown,
      spot: number | null,
      last: number = SPY_FIELDS.last,
    ) {
      routeSql([
        row({
          id: 5,
          occ_symbol: SPY_OCC,
          ticker: 'SPY',
          expiry: '2026-05-22',
          entry_price: 1.5,
          spot_alerts: spotAlerts,
        }),
      ]);
      programUwFetch([
        spot == null ? [] : [{ close: spot }],
        [contractRow(SPY_OCC, { ...SPY_FIELDS, last })],
      ]);
      return runCron();
    }

    it('accepts a JSON string and binds the level as a number', async () => {
      const { body } = await runSpy('[{"op":">=","level":595}]', 596.2);

      expect(body.alerts_fired).toBe(1);
      expect(alertInserts()).toEqual([[5, 'spot_level', 595, 1.6, 596.2]]);
    });

    it('parses a numeric-string level', async () => {
      await runSpy([{ op: '>=', level: '595' }], 596.2);

      expect(alertInserts()).toEqual([[5, 'spot_level', 595, 1.6, 596.2]]);
    });

    it('ignores unparseable JSON and still ticks and runs the other alerts', async () => {
      // last 2.4 on a 1.5 entry is +60%: the up_pct/50 alert still fires.
      const { res, body } = await runSpy('{not json', 596.2, 2.4);

      expect(res._status).toBe(200);
      expect(body.ticks_inserted).toBe(1);
      expect(body.alerts_fired).toBe(1);
      expect(alertInserts()).toEqual([[5, 'up_pct', 50, 2.4, 596.2]]);
    });

    it('ignores a spot_alerts value that is an object, not an array', async () => {
      const { body } = await runSpy({ op: '>=', level: 1 }, 596.2);

      expect(body.ticks_inserted).toBe(1);
      expect(alertInserts()).toEqual([]);
    });

    it('skips null and non-object entries', async () => {
      const { body } = await runSpy([null, 5, { op: '>=', level: 595 }], 596.2);

      expect(body.alerts_fired).toBe(1);
      expect(alertInserts()).toEqual([[5, 'spot_level', 595, 1.6, 596.2]]);
    });

    it('skips an entry whose op is not a string or whose level is unparseable', async () => {
      const { body } = await runSpy(
        [
          { op: 5, level: 1 },
          { op: '>=', level: 'abc' },
          { op: '>=', level: 595 },
        ],
        596.2,
      );

      expect(body.alerts_fired).toBe(1);
      expect(alertInserts()).toEqual([[5, 'spot_level', 595, 1.6, 596.2]]);
    });

    it('skips an unknown operator and keeps the valid entry', async () => {
      await runSpy(
        [
          { op: '!=', level: 1 },
          { op: '>=', level: 595 },
        ],
        596.2,
      );

      expect(alertInserts()).toEqual([[5, 'spot_level', 595, 1.6, 596.2]]);
    });

    it.each([
      { op: '>=', spot: 600, fires: true },
      { op: '>=', spot: 599.5, fires: false },
      { op: '<=', spot: 600, fires: true },
      { op: '<=', spot: 610, fires: false },
      { op: '>', spot: 610, fires: true },
      { op: '>', spot: 600, fires: false },
      { op: '<', spot: 590, fires: true },
      { op: '<', spot: 600, fires: false },
      { op: '=', spot: 600, fires: true },
      { op: '=', spot: 590, fires: false },
      { op: '=', spot: 610, fires: false },
    ])(
      'level 600 with $op at spot $spot fires: $fires',
      async ({ op, spot, fires }) => {
        const { body } = await runSpy([{ op, level: 600 }], spot);

        expect(body.alerts_fired).toBe(fires ? 1 : 0);
        expect(alertInserts()).toEqual(
          fires ? [[5, 'spot_level', 600, 1.6, spot]] : [],
        );
      },
    );

    it('fires no spot alert when the underlying is unknown', async () => {
      const { body } = await runSpy([{ op: '>=', level: 595 }], null);

      expect(body.ticks_inserted).toBe(1);
      expect(tickColumns().underlyings).toEqual([null]);
      expect(alertInserts()).toEqual([]);
    });
  });

  // normalizeSpotAlerts drops an unknown operator before evaluateAlerts runs,
  // so the handler never reaches evalSpotOp's default arm. A direct call with
  // an operator outside the union does. The cast is in the test only.
  describe('evaluateAlerts with an operator outside the union', () => {
    const contract: Parameters<typeof evaluateAlerts>[0] = {
      id: 5,
      occ_symbol: 'SPY   260522C00600000',
      ticker: 'SPY',
      expiryDate: '2026-05-22',
      entryPrice: 1.5,
      upThresholds: [50],
      downThresholds: [],
      spotAlerts: [],
    };

    it.each(['!=', 'constructor', 'toString'])(
      'fires no spot alert for op %j and keeps the contract other alerts',
      (badOp) => {
        const alerts = evaluateAlerts(
          {
            ...contract,
            spotAlerts: [
              { op: badOp as unknown as '>=', level: 1 },
              { op: '>=', level: 595 },
            ],
          },
          2.4, // +60% on a 1.5 entry: up_pct/50 fires
          596.2,
          '2026-05-19',
        );

        expect(alerts).toEqual([
          {
            contract_id: 5,
            alert_type: 'up_pct',
            threshold: 50,
            price_at_fire: 2.4,
            underlying_at_fire: 596.2,
          },
          {
            contract_id: 5,
            alert_type: 'spot_level',
            threshold: 595,
            price_at_fire: 2.4,
            underlying_at_fire: 596.2,
          },
        ]);
      },
    );
  });

  // ── R4: a failed write is a failed run ─────────────────────────

  describe('a rejected database write', () => {
    function expectRunFailed(
      res: ReturnType<typeof mockResponse>,
      dbErr: Error,
    ): void {
      expect(res._status).toBe(500);
      expect(res._json).toEqual({
        job: 'refresh-tracker-contracts',
        error: 'Internal error',
      });
      // Surfaced by name: captured in Sentry and logged with the error.
      expect(mockSentryCapture).toHaveBeenCalledTimes(1);
      expect(mockSentryCapture).toHaveBeenCalledWith(dbErr);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: dbErr }),
        'refresh-tracker-contracts error',
      );
      // Reported once, as an error, never as a success.
      expect(reportCronRun).toHaveBeenCalledTimes(1);
      expect(reportCronRun).toHaveBeenCalledWith(
        'refresh-tracker-contracts',
        expect.objectContaining({ status: 'error', message: dbErr.message }),
      );
    }

    it('reports an error when the tick INSERT rejects, and fires no alert', async () => {
      const dbErr = new Error('connection lost: tick insert');
      routeSql([nvdaRow()], {
        rejectOn: {
          fragment: 'INSERT INTO tracker_contract_ticks',
          err: dbErr,
        },
      });
      programUwFetch([
        [{ close: 145 }],
        [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 6.54 })],
      ]);

      const { res } = await runCron();

      expectRunFailed(res, dbErr);
      expect(alertInserts()).toEqual([]);
      expect(mockSentryMessage).toHaveBeenCalledWith(
        'Cron refresh-tracker-contracts threw Error',
        cronHealthEvent('refresh-tracker-contracts', 'cron-exception'),
      );
    });

    it('reports an error when an alert INSERT rejects', async () => {
      const dbErr = new Error('connection lost: alert insert');
      routeSql([nvdaRow()], {
        rejectOn: { fragment: 'INSERT INTO tracker_alerts', err: dbErr },
      });
      programUwFetch([
        [{ close: 145 }],
        [contractRow(NVDA_OCC, { ...NEAR_ENTRY, last: 6.54 })],
      ]);

      const { res } = await runCron();

      expectRunFailed(res, dbErr);
      // The ticks landed before the alert write failed.
      expect(sqlCalls('INSERT INTO tracker_contract_ticks')).toHaveLength(1);
      expect(mockSentryMessage).toHaveBeenCalledWith(
        'Cron refresh-tracker-contracts threw Error',
        cronHealthEvent('refresh-tracker-contracts', 'cron-exception'),
      );
    });

    it('reports an error when the expiry UPDATE rejects, before any UW call', async () => {
      const dbErr = new Error('connection lost: expiry update');
      routeSql([nvdaRow({ id: 11, expiry: '2026-05-18' })], {
        rejectOn: { fragment: 'UPDATE tracker_contracts', err: dbErr },
      });
      programUwFetch([]);

      const { res } = await runCron();

      expectRunFailed(res, dbErr);
      expect(mockUwFetch).not.toHaveBeenCalled();
      expect(mockSentryMessage).toHaveBeenCalledWith(
        'Cron refresh-tracker-contracts threw Error',
        cronHealthEvent('refresh-tracker-contracts', 'cron-exception'),
      );
    });
  });
});
