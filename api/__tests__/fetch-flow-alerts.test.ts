// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse, cronHealthEvent } from './helpers';

const mockTransaction = vi.fn();
const mockSql = vi.fn() as ReturnType<typeof vi.fn> & {
  transaction: typeof mockTransaction;
};
mockSql.transaction = mockTransaction;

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
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockUwFetch, mockCronGuard } = vi.hoisted(() => ({
  mockUwFetch: vi.fn(),
  mockCronGuard: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: mockUwFetch,
  cronGuard: mockCronGuard,
  cronJitter: vi.fn(() => Promise.resolve()),
  withRetry: vi.fn((fn: () => unknown) => fn()),
}));

import handler, {
  computeDerived,
  type UwFlowAlert,
} from '../cron/fetch-flow-alerts.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

// ── Fixtures ─────────────────────────────────────────────────

const SAMPLE_ALERT: UwFlowAlert = {
  alert_rule: 'RepeatedHitsAscendingFill',
  all_opening_trades: false,
  created_at: '2026-04-14T19:45:00.000000Z', // 14:45 CT (CDT, UTC-5)
  expiry: '2026-04-15',
  expiry_count: 1,
  has_floor: false,
  has_multileg: false,
  has_singleleg: true,
  has_sweep: true,
  issue_type: 'Index',
  open_interest: 1000,
  option_chain: 'SPXW260415C06900000',
  price: '4.05',
  strike: '6900',
  ticker: 'SPXW',
  total_ask_side_prem: '151875',
  total_bid_side_prem: '405',
  total_premium: '152280',
  total_size: 461,
  trade_count: 32,
  type: 'call',
  underlying_price: '6850',
  volume: 2442,
  volume_oi_ratio: '0.308',
};

const makeAlert = (overrides: Partial<UwFlowAlert> = {}): UwFlowAlert => ({
  ...SAMPLE_ALERT,
  ...overrides,
});

const GUARD = { apiKey: 'test-uw-key', today: '2026-04-14' };

/**
 * Tagged-template stub passed to the transaction mapper as `txn`. Records
 * each INSERT's SQL-strings + interpolated values so `callValuesFor` can
 * inspect them. Returns a marker object; the transaction mock decides the
 * RETURNING shape per query.
 */
const mockTxn = vi.fn(
  (strings: TemplateStringsArray, ...values: unknown[]) => ({
    __insert: true as const,
    strings,
    values,
  }),
);

/**
 * Default transaction behaviour: run the mapper with the recording `txn`
 * stub and resolve one `[{ id }]` per query (every row stored). Tests that
 * need dedupe/empty-returning semantics override `mockTransaction`.
 */
function defaultTransaction(
  fn: (txn: typeof mockTxn) => unknown[],
): Promise<unknown[][]> {
  const queries = fn(mockTxn);
  return Promise.resolve(queries.map((_q, i) => [{ id: i + 1 }]));
}

/**
 * Grab the most recent recorded INSERT (via `mockTxn`) whose SQL text
 * contains `needle`. Returns the interpolated values array, or null.
 */
function callValuesFor(needle: string): unknown[] | null {
  for (let i = mockTxn.mock.calls.length - 1; i >= 0; i--) {
    const call = mockTxn.mock.calls[i]!;
    const strings = call[0] as unknown;
    if (
      Array.isArray(strings) &&
      strings.some((s) => String(s).includes(needle))
    ) {
      return call.slice(1);
    }
  }
  return null;
}

describe('fetch-flow-alerts handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockCronGuard.mockReturnValue(GUARD);
    mockUwFetch.mockResolvedValue([]);
    // Default: MAX(created_at) SELECT returns empty (first run).
    mockSql.mockResolvedValue([{ max_created_at: null }]);
    // Re-attach the transaction mock (vi.resetAllMocks clears the property).
    mockSql.transaction = mockTransaction;
    mockTransaction.mockImplementation(defaultTransaction);
  });

  // ── Happy path ─────────────────────────────────────────────

  it('inserts 3 alerts and returns 200 with inserted:3', async () => {
    const alerts = [
      makeAlert({
        option_chain: 'SPXW260415C06900000',
        created_at: '2026-04-14T19:45:00.000000Z',
      }),
      makeAlert({
        option_chain: 'SPXW260415C06910000',
        created_at: '2026-04-14T19:46:00.000000Z',
      }),
      makeAlert({
        option_chain: 'SPXW260415P06800000',
        type: 'put',
        strike: '6800',
        created_at: '2026-04-14T19:47:00.000000Z',
      }),
    ];
    mockUwFetch.mockResolvedValueOnce(alerts);
    // SELECT MAX(created_at) → empty; then a single transaction maps 3
    // INSERT RETURNING, all stored (defaultTransaction).
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-flow-alerts',
      fetched: 3,
      inserted: 3,
    });
    // One transaction round-trip for the whole batch.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  // ── Empty UW response ──────────────────────────────────────

  it('returns 200 with inserted:0 when UW returns no alerts', async () => {
    mockUwFetch.mockResolvedValueOnce([]);
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-flow-alerts',
      fetched: 0,
      inserted: 0,
    });
    // No INSERT should have run.
    expect(mockSql).toHaveBeenCalledTimes(1); // only the MAX(created_at) SELECT
  });

  // ── Steady-state: newer_than passed to UW ──────────────────

  it('passes newer_than to UW when DB has prior rows', async () => {
    const lastSeen = '2026-04-14T19:40:00.000Z';
    mockSql.mockResolvedValueOnce([{ max_created_at: lastSeen }]);
    mockUwFetch.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(mockUwFetch).toHaveBeenCalledTimes(1);
    const calledPath = mockUwFetch.mock.calls[0]![1] as string;
    expect(calledPath).toContain('newer_than=');
    expect(calledPath).toContain(encodeURIComponent(lastSeen));
    expect(calledPath).not.toContain('older_than=');
  });

  // ── First-run: newer_than omitted ──────────────────────────

  it('omits newer_than on first run (empty table)', async () => {
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);
    mockUwFetch.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(mockUwFetch).toHaveBeenCalledTimes(1);
    const calledPath = mockUwFetch.mock.calls[0]![1] as string;
    expect(calledPath).not.toContain('newer_than=');
    expect(calledPath).not.toContain('older_than=');
    // Sanity: base filters should be present.
    expect(calledPath).toContain('ticker_symbol=SPXW');
    expect(calledPath).toContain('min_dte=0');
    expect(calledPath).toContain('max_dte=1');
    expect(calledPath).toContain('limit=200');
  });

  // ── Pagination ─────────────────────────────────────────────

  it('paginates with older_than when first page returns exactly 200 rows', async () => {
    // Build 200 synthetic alerts with descending created_at (newest first).
    const firstPage = Array.from({ length: 200 }, (_, i) => {
      const minuteOffset = i; // 0..199
      // Newest at i=0 (19:45:00), oldest at i=199 (19:45:00 - 199 min).
      const secondsFromBase = 60 * minuteOffset;
      const baseMs = Date.parse('2026-04-14T19:45:00.000Z');
      const iso = new Date(baseMs - secondsFromBase * 1000).toISOString();
      return makeAlert({
        option_chain: `SPXW260415C0690${String(i).padStart(4, '0')}`,
        created_at: iso,
      });
    });
    const oldestCreatedAt = firstPage.at(-1)!.created_at;

    const secondPage = [
      makeAlert({
        option_chain: 'SPXW260415C06999999',
        created_at: '2026-04-14T16:00:00.000Z',
      }),
    ];

    mockSql.mockResolvedValueOnce([{ max_created_at: null }]); // SELECT MAX
    mockUwFetch
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage);
    // 201 inserts total across a single transaction, all stored
    // (defaultTransaction returns one [{ id }] per mapped query).

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(mockUwFetch).toHaveBeenCalledTimes(2);
    const secondCallPath = mockUwFetch.mock.calls[1]![1] as string;
    expect(secondCallPath).toContain('older_than=');
    // Should pass oldest - 1ms to guard against collisions on identical
    // created_at values with an inclusive `older_than`.
    const expectedOlderThan = new Date(
      new Date(oldestCreatedAt).getTime() - 1,
    ).toISOString();
    expect(secondCallPath).toContain(encodeURIComponent(expectedOlderThan));
    // And it should NOT match the raw oldest timestamp (proves the adjustment ran).
    expect(secondCallPath).not.toContain(encodeURIComponent(oldestCreatedAt));
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ fetched: 201, inserted: 201 });
  });

  // ── Derived field spot-check via INSERT values ─────────────

  it('computes derived fields correctly and passes them to INSERT', async () => {
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);
    mockUwFetch.mockResolvedValueOnce([SAMPLE_ALERT]);
    // INSERT runs inside the transaction (defaultTransaction stores it).

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);

    const values = callValuesFor('INSERT INTO flow_alerts');
    expect(values).not.toBeNull();
    const vals = values!;

    // ask_side_ratio ≈ 151875/152280
    const expectedAskRatio = 151875 / 152280;
    const expectedBidRatio = 405 / 152280;
    const expectedNetPrem = 151875 - 405;

    const approxEqual = (v: unknown, expected: number, eps = 1e-9) =>
      typeof v === 'number' && Math.abs(v - expected) < eps;

    expect(vals.some((v) => approxEqual(v, expectedAskRatio))).toBe(true);
    expect(vals.some((v) => approxEqual(v, expectedBidRatio))).toBe(true);
    expect(vals).toContain(expectedNetPrem);

    // dte_at_alert = 1 day (2026-04-15 - 2026-04-14)
    expect(vals).toContain(1);
    // distance_from_spot = 6900 - 6850 = 50
    expect(vals).toContain(50);
    // distance_pct = 50/6850
    expect(vals.some((v) => approxEqual(v, 50 / 6850))).toBe(true);
    // moneyness = 6850/6900
    expect(vals.some((v) => approxEqual(v, 6850 / 6900))).toBe(true);
    // is_itm = false (call, strike 6900 > spot 6850)
    expect(vals).toContain(false);
    // minute_of_day = 885 (14:45 CT)
    expect(vals).toContain(885);
    // session_elapsed_min = 885 - 510 = 375
    expect(vals).toContain(375);
    // day_of_week = 1 (Tuesday, 2026-04-14)
    expect(vals).toContain(1);
  });

  // ── Direct spot-check of computeDerived ────────────────────

  it('computeDerived matches expected fixture values', () => {
    const d = computeDerived(SAMPLE_ALERT);
    expect(d.ask_side_ratio).toBeCloseTo(0.99734, 4);
    expect(d.bid_side_ratio).toBeCloseTo(0.00266, 4);
    expect(d.net_premium).toBe(151470);
    expect(d.dte_at_alert).toBe(1);
    expect(d.distance_from_spot).toBe(50);
    expect(d.distance_pct).toBeCloseTo(50 / 6850, 9);
    expect(d.moneyness).toBeCloseTo(6850 / 6900, 9);
    expect(d.is_itm).toBe(false);
    expect(d.minute_of_day).toBe(885);
    expect(d.session_elapsed_min).toBe(375);
    expect(d.day_of_week).toBe(1);
  });

  // ── Dedupe: ON CONFLICT DO NOTHING returns empty rows ──────

  it('does not increment inserted when ON CONFLICT returns no row', async () => {
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);
    mockUwFetch.mockResolvedValueOnce([
      makeAlert({ option_chain: 'SPXW260415C06900000' }),
      makeAlert({ option_chain: 'SPXW260415C06910000' }),
    ]);
    // Transaction maps both rows: first is a dupe (empty RETURNING), second
    // is stored ([{ id }]). Only the stored row increments `inserted`.
    mockTransaction.mockImplementation(
      (fn: (txn: typeof mockTxn) => unknown[]) => {
        const queries = fn(mockTxn);
        return Promise.resolve([[], [{ id: 2 }]].slice(0, queries.length));
      },
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ fetched: 2, inserted: 1 });
  });

  // ── Malformed-row filter: bad row dropped, batch survives ──

  it('drops a malformed row missing a NOT NULL field and inserts the rest', async () => {
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);
    const good = makeAlert({ option_chain: 'SPXW260415C06900000' });
    // Missing option_chain (a NOT NULL column) — must be filtered out.
    const bad = makeAlert({ option_chain: undefined as unknown as string });
    mockUwFetch.mockResolvedValueOnce([good, bad]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // fetched counts the raw UW rows; the bad row is dropped, the good one stored.
    expect(res._json).toMatchObject({
      fetched: 2,
      inserted: 1,
      dropped: 1,
    });
    // Exactly one INSERT reached the transaction.
    expect(mockTxn).toHaveBeenCalledTimes(1);
  });

  // ── Transaction failure → status error (R4) ────────────────

  it('reports status error, not success, and captures to Sentry when the transaction throws', async () => {
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);
    mockUwFetch.mockResolvedValueOnce([
      makeAlert({ option_chain: 'SPXW260415C06900000' }),
    ]);
    const blip = new Error('neon blip');
    mockTransaction.mockRejectedValueOnce(blip);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // The run answers 200 (the wrapper's shape) but says it failed: the next
    // tick re-reads MAX(created_at), so nothing is lost, yet the check-in and
    // the Axiom event must go red.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-flow-alerts',
      status: 'error',
      message: 'batch insert failed',
      fetched: 1,
      inserted: 0,
      dropped: 0,
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(blip);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: blip, fetched: 1, insertable: 1 },
      'fetch-flow-alerts batch insert failed',
    );
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-flow-alerts returned status error',
      cronHealthEvent('fetch-flow-alerts', 'cron-status-error'),
    );
  });

  // ── Upstream failure (R4) ──────────────────────────────────

  it('answers 500, captures the upstream error and inserts nothing when the UW fetch throws', async () => {
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);
    const outage = new Error('UW 503');
    mockUwFetch.mockRejectedValueOnce(outage);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ job: 'fetch-flow-alerts' });
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(Sentry.captureException).toHaveBeenCalledWith(outage);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockTxn).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-flow-alerts threw Error',
      cronHealthEvent('fetch-flow-alerts', 'cron-exception'),
    );
  });

  // ── The MAX(created_at) read ───────────────────────────────

  it('serializes a Date max_created_at (the real driver shape) to its ISO string for newer_than', async () => {
    // A TIMESTAMPTZ MAX comes back from Neon as a Date, not a string.
    mockSql.mockResolvedValueOnce([
      { max_created_at: new Date('2026-04-14T19:40:00.000Z') },
    ]);
    mockUwFetch.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(mockUwFetch).toHaveBeenCalledTimes(1);
    const calledPath = mockUwFetch.mock.calls[0]![1] as string;
    expect(calledPath).toContain(
      `newer_than=${encodeURIComponent('2026-04-14T19:40:00.000Z')}`,
    );
    expect(calledPath).not.toContain('older_than=');
  });

  // ── Every UW row malformed → partial + one grouped warning ─

  it('reports partial and raises one grouped Sentry warning when every UW row misses a NOT NULL field', async () => {
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);
    mockUwFetch.mockResolvedValueOnce([
      makeAlert({ option_chain: undefined as unknown as string }),
      makeAlert({ ticker: undefined as unknown as string }),
    ]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // A UW payload change that drops every row on every minute's run: partial
    // (not a clean success), with one fixed-fingerprint warning so ~480 runs a
    // day group into one Sentry issue.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-flow-alerts',
      status: 'partial',
      message: 'every UW row was malformed',
      fetched: 2,
      inserted: 0,
      dropped: 2,
    });
    // No INSERT ran: the early return keeps an empty batch out of the
    // transaction.
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      { dropped: 2, fetched: 2 },
      'fetch-flow-alerts dropped malformed rows (missing NOT NULL field)',
    );
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'fetch-flow-alerts: every UW row dropped as malformed',
      {
        level: 'warning',
        fingerprint: ['fetch-flow-alerts-all-rows-malformed'],
        extra: { fetched: 2, dropped: 2 },
      },
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('keeps status success and raises no warning when only some rows are malformed', async () => {
    mockSql.mockResolvedValueOnce([{ max_created_at: null }]);
    mockUwFetch.mockResolvedValueOnce([
      makeAlert({ option_chain: 'SPXW260415C06900000' }),
      makeAlert({ ticker: undefined as unknown as string }),
    ]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'success',
      fetched: 2,
      inserted: 1,
      dropped: 1,
    });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });
});
