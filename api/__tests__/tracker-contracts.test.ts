// @vitest-environment node

/**
 * Unit tests for the Contract Tracker CRUD endpoints:
 *
 *   - GET  /api/tracker/contracts
 *   - POST /api/tracker/contracts (structured + free-text bodies)
 *   - PATCH /api/tracker/contracts/[id]
 *   - DELETE /api/tracker/contracts/[id]
 *
 * Each test mocks `getDb()` via `vi.mocked` and sequences SQL responses
 * with `mockResolvedValueOnce`. Auth is short-circuited by mocking both
 * guards to allow (return false): `guardOwnerOrGuestEndpoint` gates the
 * GET, `guardOwnerEndpoint` gates every write. The real auth tier is
 * covered in owner-only-writes.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerEndpoint: vi.fn().mockResolvedValue(false),
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
}));

const mockSql = vi.fn();
const { TransientDbError } = vi.hoisted(() => {
  class TransientDbError extends Error {
    constructor(cause?: unknown) {
      super('db attempt timeout');
      this.name = 'TransientDbError';
      this.cause = cause;
    }
  }
  return { TransientDbError };
});
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  TransientDbError,
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    withIsolationScope: vi.fn((cb) => cb({ setTransactionName: vi.fn() })),
    captureException: vi.fn(),
  },
  metrics: { request: vi.fn(() => vi.fn()), increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// The real parser and OCC builder run in every test. They are spies that
// delegate, so a test can make one throw a value the real code never throws.
vi.mock('../_lib/occ.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/occ.js')>();
  return {
    ...actual,
    parseFreeText: vi.fn(actual.parseFreeText),
    toOccSymbol: vi.fn(actual.toOccSymbol),
  };
});

import listCreateHandler from '../tracker/contracts.js';
import idHandler from '../tracker/contracts/[id].js';
import {
  guardOwnerEndpoint,
  guardOwnerOrGuestEndpoint,
} from '../_lib/api-helpers.js';
import { parseFreeText, toOccSymbol } from '../_lib/occ.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import {
  contractCreateSchema,
  contractUpdateSchema,
  freeTextContractSchema,
  trackerContractsListQuerySchema,
  trackerIdParamSchema,
} from '../_lib/validation.js';

const SAMPLE_ROW = {
  id: 1,
  occ_symbol: 'NVDA  260522P00225000',
  ticker: 'NVDA',
  expiry: '2026-05-22',
  strike: '225.00',
  side: 'P',
  direction: 'long',
  entry_price: '4.3000',
  quantity: 5,
  notes: null,
  status: 'active',
  closed_at: null,
  closed_price: null,
  up_thresholds: null,
  down_thresholds: null,
  spot_alerts: null,
  created_at: '2026-05-17T15:00:00Z',
  updated_at: '2026-05-17T15:00:00Z',
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(guardOwnerEndpoint).mockResolvedValue(false);
  vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
  mockSql.mockReset();
});

// ============================================================
// GET /api/tracker/contracts
// ============================================================

describe('GET /api/tracker/contracts', () => {
  it('returns 405 for unsupported method (PUT)', async () => {
    const res = mockResponse();
    await listCreateHandler(mockRequest({ method: 'PUT' }), res);
    expect(res._status).toBe(405);
  });

  it('returns 401 when guest auth rejects', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const res = mockResponse();
    await listCreateHandler(mockRequest({ method: 'GET' }), res);
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('defaults status filter to active when none is passed', async () => {
    mockSql.mockResolvedValueOnce([SAMPLE_ROW]);
    const res = mockResponse();
    await listCreateHandler(mockRequest({ method: 'GET', query: {} }), res);
    expect(res._status).toBe(200);
    const body = res._json as { contracts: unknown[]; count: number };
    expect(body.count).toBe(1);
    // The active filter is bound as the second template-string arg.
    const call = mockSql.mock.calls[0]!;
    expect(call[1]).toBe('active');
  });

  it('passes the status filter to the query', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'GET', query: { status: 'closed' } }),
      res,
    );
    expect(res._status).toBe(200);
    const call = mockSql.mock.calls[0]!;
    expect(call[1]).toBe('closed');
  });

  it('returns 400 for an invalid status value', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'GET', query: { status: 'pending' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 500 when the DB rejects', async () => {
    mockSql.mockRejectedValueOnce(new Error('connection refused'));
    const res = mockResponse();
    await listCreateHandler(mockRequest({ method: 'GET', query: {} }), res);
    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('returns 503 + Retry-After on a transient DB error', async () => {
    mockSql.mockRejectedValueOnce(new TransientDbError());
    const res = mockResponse();
    await listCreateHandler(mockRequest({ method: 'GET', query: {} }), res);
    expect(res._status).toBe(503);
    expect(res._json).toEqual({
      error: 'temporarily unavailable',
      transient: true,
    });
    expect(res._headers['Retry-After']).toBe('5');
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('list query joins the latest tracker_contract_ticks row per contract', async () => {
    const SAMPLE_ROW_WITH_TICK = {
      ...SAMPLE_ROW,
      latest_last: '6.45',
      latest_bid: '6.40',
      latest_ask: '6.50',
      latest_underlying: '225.10',
      latest_fetched_at: '2026-05-17T15:05:00Z',
    };
    mockSql.mockResolvedValueOnce([SAMPLE_ROW_WITH_TICK]);
    const res = mockResponse();
    await listCreateHandler(mockRequest({ method: 'GET', query: {} }), res);
    expect(res._status).toBe(200);
    // Inspect the template-strings array of the tagged-template call.
    // The strings array is the first arg (a TemplateStringsArray); we
    // join it to verify the LATERAL join is present.
    const call = mockSql.mock.calls[0]!;
    const sqlText = Array.isArray(call[0])
      ? call[0].join('?')
      : String(call[0]);
    expect(sqlText).toContain('LEFT JOIN LATERAL');
    expect(sqlText).toContain('tracker_contract_ticks');
    expect(sqlText).toContain('ORDER BY fetched_at DESC');
    // uw_url must be in the SELECT so the row's UW click-through link
    // hydrates on initial render.
    expect(sqlText).toContain('c.uw_url');
    // Expiry must be stringified at the SQL boundary so the Neon driver
    // doesn't hydrate it as a Date (which then ISO-serializes and breaks
    // dteFromExpiry on the frontend).
    expect(sqlText).toContain("TO_CHAR(c.expiry, 'YYYY-MM-DD')");
    // The latest_* columns flow through unchanged to the response.
    const body = res._json as {
      contracts: Array<Record<string, unknown>>;
    };
    expect(body.contracts[0]?.latest_last).toBe('6.45');
    expect(body.contracts[0]?.latest_fetched_at).toBe('2026-05-17T15:05:00Z');
  });
});

// ============================================================
// POST /api/tracker/contracts — structured body
// ============================================================

describe('POST /api/tracker/contracts (structured)', () => {
  const validBody = {
    ticker: 'NVDA',
    expiry: '2026-05-22',
    strike: 225,
    side: 'P',
    direction: 'long',
    entry_price: 4.3,
    quantity: 5,
  };

  it('returns 401 when owner auth rejects', async () => {
    vi.mocked(guardOwnerEndpoint).mockImplementation(async (_req, res) => {
      res.status(401).json({ error: 'Not authenticated' });
      return true;
    });
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'POST', body: validBody }),
      res,
    );
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('happy path: inserts row and returns 201 with the new contract', async () => {
    mockSql.mockResolvedValueOnce([SAMPLE_ROW]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'POST', body: validBody }),
      res,
    );
    expect(res._status).toBe(201);
    const body = res._json as { contract: unknown };
    expect(body.contract).toEqual(SAMPLE_ROW);
    // Verify OCC symbol was generated and passed as first arg.
    const call = mockSql.mock.calls[0]!;
    expect(call[1]).toBe('NVDA  260522P00225000');
    // Verify the RETURNING clause stringifies expiry AND includes the
    // five latest_* placeholders so the frontend's TrackerContract type
    // stays satisfied on the optimistic post-create row.
    const sqlText = Array.isArray(call[0])
      ? call[0].join('?')
      : String(call[0]);
    expect(sqlText).toContain("TO_CHAR(expiry, 'YYYY-MM-DD')");
    expect(sqlText).toContain('NULL::numeric     AS latest_last');
    expect(sqlText).toContain('NULL::numeric     AS latest_bid');
    expect(sqlText).toContain('NULL::numeric     AS latest_ask');
    expect(sqlText).toContain('NULL::numeric     AS latest_underlying');
    expect(sqlText).toContain('NULL::timestamptz AS latest_fetched_at');
  });

  it('returns 400 when ticker is missing', async () => {
    const res = mockResponse();
    const partial: Record<string, unknown> = { ...validBody };
    delete partial.ticker;
    await listCreateHandler(
      mockRequest({ method: 'POST', body: partial }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 400 when strike is non-finite (Infinity)', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { ...validBody, strike: Number.POSITIVE_INFINITY },
      }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns 400 when entry_price is zero', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'POST', body: { ...validBody, entry_price: 0 } }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns 400 when up_thresholds contains a negative number', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { ...validBody, up_thresholds: [50, -10] },
      }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns 400 when down_thresholds contains a positive number', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { ...validBody, down_thresholds: [-30, 10] },
      }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns 409 when occ_symbol already exists (ON CONFLICT)', async () => {
    mockSql.mockResolvedValueOnce([]); // empty result = conflict path
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'POST', body: validBody }),
      res,
    );
    expect(res._status).toBe(409);
    const body = res._json as { error: string; occ_symbol: string };
    expect(body.occ_symbol).toBe('NVDA  260522P00225000');
  });

  it('returns 500 when DB throws', async () => {
    mockSql.mockRejectedValueOnce(new Error('boom'));
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'POST', body: validBody }),
      res,
    );
    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('accepts up_thresholds + down_thresholds + spot_alerts', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ...SAMPLE_ROW,
        up_thresholds: ['50', '100'],
        down_thresholds: ['-30'],
        spot_alerts: [{ op: '>=', level: 595 }],
      },
    ]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: {
          ...validBody,
          up_thresholds: [50, 100],
          down_thresholds: [-30],
          spot_alerts: [{ op: '>=', level: 595 }],
        },
      }),
      res,
    );
    expect(res._status).toBe(201);
  });

  it('rejects ticker with spaces', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { ...validBody, ticker: 'NV DA' },
      }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('accepts uw_url on unusualwhales.com and persists it', async () => {
    const uwUrl =
      'https://unusualwhales.com/stock/NVDA/option-chain?expiry=2026-05-22&strike=225&type=put';
    mockSql.mockResolvedValueOnce([{ ...SAMPLE_ROW, uw_url: uwUrl }]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { ...validBody, uw_url: uwUrl },
      }),
      res,
    );
    expect(res._status).toBe(201);
    const body = res._json as { contract: { uw_url: string } };
    expect(body.contract.uw_url).toBe(uwUrl);
    // Verify the URL was bound (not embedded in the SQL strings array).
    const call = mockSql.mock.calls[0]!;
    expect(call.slice(1)).toContain(uwUrl);
    // RETURNING clause must surface uw_url so the optimistic post-create
    // row carries it back to the frontend.
    const sqlText = Array.isArray(call[0])
      ? call[0].join('?')
      : String(call[0]);
    expect(sqlText).toContain('uw_url');
  });

  it('rejects uw_url pointing to a non-UW host', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: {
          ...validBody,
          uw_url: 'https://evil.example.com/option-chain?ticker=NVDA',
        },
      }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects uw_url that is not a valid URL', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { ...validBody, uw_url: 'not-a-url' },
      }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('accepts a uw_url on a subdomain of unusualwhales.com', async () => {
    const uwUrl = 'https://app.unusualwhales.com/option-chain/NVDA';
    mockSql.mockResolvedValueOnce([{ ...SAMPLE_ROW, uw_url: uwUrl }]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { ...validBody, uw_url: uwUrl },
      }),
      res,
    );
    expect(res._status).toBe(201);
  });

  it('rejects uw_url with non-https protocol (http://, ftp://)', async () => {
    for (const badUrl of [
      'http://unusualwhales.com/option-chain/NVDA',
      'ftp://unusualwhales.com/option-chain/NVDA',
    ]) {
      const res = mockResponse();
      await listCreateHandler(
        mockRequest({
          method: 'POST',
          body: { ...validBody, uw_url: badUrl },
        }),
        res,
      );
      expect(res._status).toBe(400);
    }
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects uw_url where hostname has a confusable suffix', async () => {
    // Defense against the classic `endsWith('.unusualwhales.com')` bypass:
    // a domain like `evilunusualwhales.com` would slip through a naive
    // `endsWith('unusualwhales.com')` (no leading dot) check.
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: {
          ...validBody,
          uw_url: 'https://evilunusualwhales.com/option-chain/NVDA',
        },
      }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('trims whitespace around uw_url before validating', async () => {
    const uwUrl = 'https://unusualwhales.com/option-chain/NVDA';
    mockSql.mockResolvedValueOnce([{ ...SAMPLE_ROW, uw_url: uwUrl }]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { ...validBody, uw_url: `   ${uwUrl}\n` },
      }),
      res,
    );
    expect(res._status).toBe(201);
    // The trimmed value must be what was bound to the INSERT.
    const call = mockSql.mock.calls[0]!;
    expect(call.slice(1)).toContain(uwUrl);
  });
});

// ============================================================
// POST /api/tracker/contracts — free-text body
// ============================================================

describe('POST /api/tracker/contracts (free-text)', () => {
  it('happy path: parses free-text and inserts', async () => {
    mockSql.mockResolvedValueOnce([SAMPLE_ROW]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { input: 'NVDA 225P 05/22/26 @ 4.30 x 5 long' },
      }),
      res,
    );
    expect(res._status).toBe(201);
    const call = mockSql.mock.calls[0]!;
    expect(call[1]).toBe('NVDA  260522P00225000');
  });

  it('persists uw_url on the free-text branch', async () => {
    const uwUrl =
      'https://unusualwhales.com/stock/NVDA/option-chain?expiry=2026-05-22&strike=225&type=put';
    mockSql.mockResolvedValueOnce([{ ...SAMPLE_ROW, uw_url: uwUrl }]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: {
          input: 'NVDA 225P 05/22/26 @ 4.30 x 5 long',
          uw_url: uwUrl,
        },
      }),
      res,
    );
    expect(res._status).toBe(201);
    const body = res._json as { contract: { uw_url: string } };
    expect(body.contract.uw_url).toBe(uwUrl);
    // Ensure the URL was bound to the INSERT (not embedded in SQL).
    const call = mockSql.mock.calls[0]!;
    expect(call.slice(1)).toContain(uwUrl);
  });

  it('returns 400 when free-text is malformed', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'POST', body: { input: 'this is gibberish' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 400 when input is empty', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({ method: 'POST', body: { input: '' } }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns 400 when free-text omits entry price', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { input: 'NVDA 225P 05/22/26 x 5' },
      }),
      res,
    );
    expect(res._status).toBe(400);
    const body = res._json as { error: string };
    expect(body.error).toMatch(/entry price/i);
  });

  it('returns 400 when free-text omits quantity', async () => {
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { input: 'NVDA 225P 05/22/26 @ 4.30' },
      }),
      res,
    );
    expect(res._status).toBe(400);
    const body = res._json as { error: string };
    expect(body.error).toMatch(/quantity/i);
  });

  it('returns 409 when the contract already exists', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await listCreateHandler(
      mockRequest({
        method: 'POST',
        body: { input: 'NVDA 225P 05/22/26 @ 4.30 x 5' },
      }),
      res,
    );
    expect(res._status).toBe(409);
  });
});

// ============================================================
// PATCH /api/tracker/contracts/[id]
// ============================================================

describe('PATCH /api/tracker/contracts/[id]', () => {
  it('returns 401 when owner auth rejects', async () => {
    vi.mocked(guardOwnerEndpoint).mockImplementation(async (_req, res) => {
      res.status(401).json({ error: 'Not authenticated' });
      return true;
    });
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { notes: 'hi' },
      }),
      res,
    );
    expect(res._status).toBe(401);
  });

  it('returns 405 for GET', async () => {
    const res = mockResponse();
    await idHandler(mockRequest({ method: 'GET', query: { id: '1' } }), res);
    expect(res._status).toBe(405);
  });

  it('returns 400 for non-numeric id', async () => {
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: 'abc' },
        body: { notes: 'hi' },
      }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 400 for empty body (no fields to update)', async () => {
    const res = mockResponse();
    await idHandler(
      mockRequest({ method: 'PATCH', query: { id: '1' }, body: {} }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('updates thresholds and returns the row', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ...SAMPLE_ROW,
        up_thresholds: ['75', '150'],
        down_thresholds: ['-25'],
      },
    ]);
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: {
          up_thresholds: [75, 150],
          down_thresholds: [-25],
        },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as { contract: { up_thresholds: unknown } };
    expect(body.contract.up_thresholds).toEqual(['75', '150']);
    // PATCH RETURNING must surface uw_url so the frontend's optimistic
    // merge doesn't drop a row's stored URL on every notes/threshold edit.
    const call = mockSql.mock.calls[0]!;
    const sqlText = Array.isArray(call[0])
      ? call[0].join('?')
      : String(call[0]);
    expect(sqlText).toContain('uw_url');
  });

  it('closes contract when status=closed + closed_price', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ...SAMPLE_ROW,
        status: 'closed',
        closed_price: '7.50',
        closed_at: '2026-05-17T20:00:00Z',
      },
    ]);
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { status: 'closed', closed_price: 7.5 },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as {
      contract: { status: string; closed_price: string };
    };
    expect(body.contract.status).toBe('closed');
    expect(body.contract.closed_price).toBe('7.50');
  });

  it('rejects status=closed without closed_price', async () => {
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { status: 'closed' },
      }),
      res,
    );
    expect(res._status).toBe(400);
    const body = res._json as { error: string };
    expect(body.error).toMatch(/closed_price/);
  });

  it('rejects status set to a non-closed value (e.g. active)', async () => {
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { status: 'active' },
      }),
      res,
    );
    expect(res._status).toBe(400);
  });

  it('returns 404 when id does not exist', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '999' },
        body: { notes: 'gone' },
      }),
      res,
    );
    expect(res._status).toBe(404);
  });

  it('returns 500 when DB throws', async () => {
    mockSql.mockRejectedValueOnce(new Error('db down'));
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { notes: 'x' },
      }),
      res,
    );
    expect(res._status).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('updates quantity + entry_price and returns the row', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ...SAMPLE_ROW,
        entry_price: '5.7500',
        quantity: 10,
      },
    ]);
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { quantity: 10, entry_price: 5.75 },
      }),
      res,
    );
    expect(res._status).toBe(200);
    const body = res._json as {
      contract: { entry_price: string; quantity: number };
    };
    expect(body.contract.entry_price).toBe('5.7500');
    expect(body.contract.quantity).toBe(10);
    // Verify the UPDATE statement applies these via COALESCE so omitted
    // fields preserve the existing value.
    const call = mockSql.mock.calls[0]!;
    const sqlText = Array.isArray(call[0])
      ? call[0].join('?')
      : String(call[0]);
    expect(sqlText).toContain('entry_price = COALESCE');
    expect(sqlText).toContain('quantity = COALESCE');
  });

  it('rejects entry_price = 0 (must be positive)', async () => {
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { entry_price: 0 },
      }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects negative quantity', async () => {
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { quantity: -3 },
      }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects non-integer quantity (1.5 contracts)', async () => {
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { quantity: 1.5 },
      }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects sub-precision entry_price (1e-12) — NUMERIC(10,4) underflow guard', async () => {
    // 1e-12 is a finite positive number but rounds to 0 on the column.
    // Zod `.gte(0.0001)` rejects at the boundary so the SQL never sees it.
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { entry_price: 1e-12 },
      }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('PATCH with only quantity leaves entry_price binding null (COALESCE preserves)', async () => {
    // Verifies the COALESCE semantics on the UPDATE: omitted fields
    // must come through as `null` bindings so Postgres keeps the
    // existing column value. Without this, the `?? null` fallback on
    // an undefined `data.entry_price` could regress and accidentally
    // bind `undefined`, which Neon serializes differently.
    mockSql.mockResolvedValueOnce([
      { ...SAMPLE_ROW, quantity: 8 }, // entry_price unchanged
    ]);
    const res = mockResponse();
    await idHandler(
      mockRequest({
        method: 'PATCH',
        query: { id: '1' },
        body: { quantity: 8 },
      }),
      res,
    );
    expect(res._status).toBe(200);
    // Binding inspection: tagged-template call shape is
    // [stringsArray, binding1, binding2, ...]. entry_price is the 12th
    // binding and quantity is the 13th (see SQL in
    // api/tracker/contracts/[id].ts handlePatch). When only quantity is
    // sent, entry_price binding MUST be null (preserve via COALESCE).
    const call = mockSql.mock.calls[0]!;
    expect(call[12]).toBeNull();
    expect(call[13]).toBe(8);
  });
});

// ============================================================
// DELETE /api/tracker/contracts/[id]
// ============================================================

describe('DELETE /api/tracker/contracts/[id]', () => {
  it('returns 401 when owner auth rejects', async () => {
    vi.mocked(guardOwnerEndpoint).mockImplementation(async (_req, res) => {
      res.status(401).json({ error: 'Not authenticated' });
      return true;
    });
    const res = mockResponse();
    await idHandler(mockRequest({ method: 'DELETE', query: { id: '1' } }), res);
    expect(res._status).toBe(401);
  });

  it('happy path: deletes row and returns 200', async () => {
    mockSql.mockResolvedValueOnce([{ id: 1 }]);
    const res = mockResponse();
    await idHandler(mockRequest({ method: 'DELETE', query: { id: '1' } }), res);
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ deleted: 1 });
  });

  it('returns 404 when id does not exist', async () => {
    mockSql.mockResolvedValueOnce([]);
    const res = mockResponse();
    await idHandler(
      mockRequest({ method: 'DELETE', query: { id: '999' } }),
      res,
    );
    expect(res._status).toBe(404);
  });

  it('returns 400 for invalid id (negative)', async () => {
    const res = mockResponse();
    await idHandler(
      mockRequest({ method: 'DELETE', query: { id: '-1' } }),
      res,
    );
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 500 when DB throws', async () => {
    mockSql.mockRejectedValueOnce(new Error('db down'));
    const res = mockResponse();
    await idHandler(mockRequest({ method: 'DELETE', query: { id: '1' } }), res);
    expect(res._status).toBe(500);
  });
});

// ============================================================
// Edge inputs: no method, no body, thrown values, failed parses
// ============================================================

describe('tracker contract routes: edge inputs and fallbacks', () => {
  const FREE_TEXT = 'NVDA 225P 05/22/26 @ 4.30 x 5 long';
  const STRUCTURED = {
    ticker: 'NVDA',
    expiry: '2026-05-22',
    strike: 225,
    side: 'P',
    direction: 'long',
    entry_price: 4.3,
    quantity: 5,
  };

  /** Hands the handler a scope whose transaction name the test can read. */
  function stubScope() {
    const scope = { setTransactionName: vi.fn() };
    vi.mocked(Sentry.withIsolationScope).mockImplementationOnce(((
      cb: (s: typeof scope) => unknown,
    ) => cb(scope)) as never);
    return scope;
  }

  /** Makes `metrics.request` hand the handler a `done` the test can read. */
  function stubDone() {
    const done = vi.fn();
    vi.mocked(metrics.request).mockReturnValueOnce(done);
    return done;
  }

  // zod always reports an issue for a failed parse, so only a stubbed parse
  // reaches a handler's generic fallback message.
  const NO_ISSUE_FAILURE = {
    success: false,
    error: { issues: [] },
  } as never;

  describe('a request with no method', () => {
    it('is refused with 405 by the list and create route, under a placeholder transaction name', async () => {
      const scope = stubScope();
      const done = stubDone();
      const res = mockResponse();

      await listCreateHandler(mockRequest({}), res);

      expect(res._status).toBe(405);
      expect(res._json).toEqual({ error: 'GET or POST only' });
      expect(scope.setTransactionName).toHaveBeenCalledWith(
        '?? /api/tracker/contracts',
      );
      expect(done).toHaveBeenCalledWith({ status: 405 });
      expect(mockSql).not.toHaveBeenCalled();
    });

    it('is refused with 405 by the single-contract route, under a placeholder transaction name', async () => {
      const scope = stubScope();
      const done = stubDone();
      const res = mockResponse();

      await idHandler(mockRequest({ query: { id: '1' } }), res);

      expect(res._status).toBe(405);
      expect(res._json).toEqual({ error: 'PATCH or DELETE only' });
      expect(scope.setTransactionName).toHaveBeenCalledWith(
        '?? /api/tracker/contracts/[id]',
      );
      expect(done).toHaveBeenCalledWith({ status: 405 });
      expect(mockSql).not.toHaveBeenCalled();
    });
  });

  describe('GET list validation message', () => {
    it('answers 400 with the first validation message and every issue', async () => {
      const real = trackerContractsListQuerySchema.safeParse({
        status: 'pending',
      });
      if (real.success) throw new Error('fixture must fail validation');
      const res = mockResponse();

      await listCreateHandler(
        mockRequest({ method: 'GET', query: { status: 'pending' } }),
        res,
      );

      expect(res._status).toBe(400);
      expect(res._json).toEqual({
        error: real.error.issues[0]!.message,
        issues: real.error.issues,
      });
    });

    it('answers 400 with the generic text when a failed parse carries no issue', async () => {
      const done = stubDone();
      const parse = vi
        .spyOn(trackerContractsListQuerySchema, 'safeParse')
        .mockReturnValueOnce(NO_ISSUE_FAILURE);
      const res = mockResponse();
      try {
        await listCreateHandler(mockRequest({ method: 'GET', query: {} }), res);
      } finally {
        parse.mockRestore();
      }

      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: 'Invalid query', issues: [] });
      expect(done).toHaveBeenCalledWith({ status: 400 });
      expect(mockSql).not.toHaveBeenCalled();
    });
  });

  describe('POST create: body and validation', () => {
    it('answers 400 with the validation message when the request has no body at all', async () => {
      const real = contractCreateSchema.safeParse(undefined);
      if (real.success) throw new Error('fixture must fail validation');
      const res = mockResponse();

      await listCreateHandler(mockRequest({ method: 'POST' }), res);

      expect(res._status).toBe(400);
      expect(res._json).toEqual({
        error: real.error.issues[0]!.message,
        issues: real.error.issues,
      });
      expect(mockSql).not.toHaveBeenCalled();
    });

    it('answers 400 with the validation message when a free-text body fails its schema', async () => {
      const body = { input: FREE_TEXT, uw_url: 'http://evil.example.com' };
      const real = freeTextContractSchema.safeParse(body);
      if (real.success) throw new Error('fixture must fail validation');
      const res = mockResponse();

      await listCreateHandler(mockRequest({ method: 'POST', body }), res);

      expect(res._status).toBe(400);
      expect(res._json).toEqual({
        error: real.error.issues[0]!.message,
        issues: real.error.issues,
      });
      expect(mockSql).not.toHaveBeenCalled();
    });

    it('answers a failed free-text parse with no issue by the generic text', async () => {
      const done = stubDone();
      const parse = vi
        .spyOn(freeTextContractSchema, 'safeParse')
        .mockReturnValueOnce(NO_ISSUE_FAILURE);
      const res = mockResponse();
      try {
        await listCreateHandler(
          mockRequest({ method: 'POST', body: { input: FREE_TEXT } }),
          res,
        );
      } finally {
        parse.mockRestore();
      }

      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: 'Invalid request body', issues: [] });
      expect(done).toHaveBeenCalledWith({ status: 400 });
      expect(mockSql).not.toHaveBeenCalled();
    });

    it('answers a failed structured parse with no issue by the generic text', async () => {
      const done = stubDone();
      const parse = vi
        .spyOn(contractCreateSchema, 'safeParse')
        .mockReturnValueOnce(NO_ISSUE_FAILURE);
      const res = mockResponse();
      try {
        await listCreateHandler(
          mockRequest({ method: 'POST', body: STRUCTURED }),
          res,
        );
      } finally {
        parse.mockRestore();
      }

      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: 'Invalid request body', issues: [] });
      expect(done).toHaveBeenCalledWith({ status: 400 });
      expect(mockSql).not.toHaveBeenCalled();
    });
  });

  describe('POST create: a strike outside the OCC range', () => {
    it.each([
      ['free-text', { input: 'NVDA 100000P 05/22/26 @ 4.30 x 5 long' }],
      ['structured', { ...STRUCTURED, strike: 100_000 }],
    ])(
      'answers 400 with the OCC range error for a %s body',
      async (_shape, body) => {
        const res = mockResponse();

        await listCreateHandler(mockRequest({ method: 'POST', body }), res);

        expect(res._status).toBe(400);
        expect(res._json).toEqual({
          error: expect.stringMatching(/out of OCC range/),
        });
        expect(mockSql).not.toHaveBeenCalled();
      },
    );
  });

  describe('POST create: a value thrown that is not an Error', () => {
    it.each([
      [new Error('bad free text'), 'bad free text'],
      ['a plain string', 'Could not parse input'],
      [{ code: 7 }, 'Could not parse input'],
    ])(
      'answers 400 for a parseFreeText that throws %j',
      async (thrown, expected) => {
        vi.mocked(parseFreeText).mockImplementationOnce(() => {
          throw thrown;
        });
        const res = mockResponse();

        await listCreateHandler(
          mockRequest({ method: 'POST', body: { input: FREE_TEXT } }),
          res,
        );

        expect(res._status).toBe(400);
        expect(res._json).toEqual({ error: expected });
        expect(mockSql).not.toHaveBeenCalled();
      },
    );

    const FREE_TEXT_BODY = { input: FREE_TEXT };
    it.each([
      ['free-text', FREE_TEXT_BODY, new Error('bad symbol'), 'bad symbol'],
      [
        'free-text',
        FREE_TEXT_BODY,
        'a plain string',
        'Could not build OCC symbol',
      ],
      ['free-text', FREE_TEXT_BODY, { code: 7 }, 'Could not build OCC symbol'],
      ['structured', STRUCTURED, new Error('bad symbol'), 'bad symbol'],
      [
        'structured',
        STRUCTURED,
        'a plain string',
        'Could not build OCC symbol',
      ],
      ['structured', STRUCTURED, { code: 7 }, 'Could not build OCC symbol'],
    ])(
      'answers 400 for a toOccSymbol that throws, on a %s body, %j',
      async (_shape, body, thrown, expected) => {
        vi.mocked(toOccSymbol).mockImplementationOnce(() => {
          throw thrown;
        });
        const res = mockResponse();

        await listCreateHandler(mockRequest({ method: 'POST', body }), res);

        expect(res._status).toBe(400);
        expect(res._json).toEqual({ error: expected });
        expect(mockSql).not.toHaveBeenCalled();
      },
    );
  });

  describe('PATCH / DELETE: id and body validation', () => {
    it('answers 400 with the validation message for a non-numeric id', async () => {
      const real = trackerIdParamSchema.safeParse({ id: 'abc' });
      if (real.success) throw new Error('fixture must fail validation');
      const res = mockResponse();

      await idHandler(
        mockRequest({
          method: 'PATCH',
          query: { id: 'abc' },
          body: { notes: 'hi' },
        }),
        res,
      );

      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: real.error.issues[0]!.message });
    });

    it('answers 400 "Invalid id" when a failed id parse carries no issue', async () => {
      const done = stubDone();
      const parse = vi
        .spyOn(trackerIdParamSchema, 'safeParse')
        .mockReturnValueOnce(NO_ISSUE_FAILURE);
      const res = mockResponse();
      try {
        await idHandler(
          mockRequest({
            method: 'PATCH',
            query: { id: '1' },
            body: { notes: 'hi' },
          }),
          res,
        );
      } finally {
        parse.mockRestore();
      }

      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: 'Invalid id' });
      expect(done).toHaveBeenCalledWith({ status: 400 });
      expect(mockSql).not.toHaveBeenCalled();
    });

    it('answers 400 with the validation message when a PATCH body fails its schema', async () => {
      const body = { quantity: 1.5 };
      const real = contractUpdateSchema.safeParse(body);
      if (real.success) throw new Error('fixture must fail validation');
      const res = mockResponse();

      await idHandler(
        mockRequest({ method: 'PATCH', query: { id: '1' }, body }),
        res,
      );

      expect(res._status).toBe(400);
      expect(res._json).toEqual({
        error: real.error.issues[0]!.message,
        issues: real.error.issues,
      });
      expect(mockSql).not.toHaveBeenCalled();
    });

    it('answers a failed PATCH body parse with no issue by the generic text', async () => {
      const done = stubDone();
      const parse = vi
        .spyOn(contractUpdateSchema, 'safeParse')
        .mockReturnValueOnce(NO_ISSUE_FAILURE);
      const res = mockResponse();
      try {
        await idHandler(
          mockRequest({
            method: 'PATCH',
            query: { id: '1' },
            body: { notes: 'hi' },
          }),
          res,
        );
      } finally {
        parse.mockRestore();
      }

      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: 'Invalid request body', issues: [] });
      expect(done).toHaveBeenCalledWith({ status: 400 });
      expect(mockSql).not.toHaveBeenCalled();
    });
  });

  // The PATCH UPDATE binds 14 values; call[0] is the strings array. The two
  // that carry spot_alerts are the 7th (clear the column?) and the 8th (the
  // JSON to write, or null to keep what is stored).
  describe('PATCH spot_alerts bindings', () => {
    async function patchSpotAlerts(body: Record<string, unknown>) {
      mockSql.mockResolvedValueOnce([SAMPLE_ROW]);
      const res = mockResponse();
      await idHandler(
        mockRequest({ method: 'PATCH', query: { id: '1' }, body }),
        res,
      );
      expect(res._status).toBe(200);
      return mockSql.mock.calls[0]!;
    }

    it('writes an array as its JSON text and does not clear the column', async () => {
      const call = await patchSpotAlerts({
        spot_alerts: [{ op: '>=', level: 600 }],
      });

      expect(call[7]).toBe(false);
      expect(call[8]).toBe('[{"op":">=","level":600}]');
    });

    it('clears the column on an explicit null and writes no JSON', async () => {
      const call = await patchSpotAlerts({ spot_alerts: null });

      expect(call[7]).toBe(true);
      expect(call[8]).toBeNull();
    });

    it('leaves the column alone when spot_alerts is absent', async () => {
      const call = await patchSpotAlerts({ notes: 'only notes' });

      expect(call[7]).toBe(false);
      expect(call[8]).toBeNull();
    });
  });
});
