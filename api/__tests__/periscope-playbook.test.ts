// @vitest-environment node

/**
 * Tests for /api/periscope-playbook handler.
 *
 * Phase 2c of docs/superpowers/specs/periscope-auto-playbook-2026-05-10.md.
 *
 * Verifies the contract the panel hook depends on:
 *   - 200 with data when a complete auto-generated row exists
 *   - 200 with data=null + reason='no_playbook' when nothing yet
 *   - 200 with latestInProgress=true when a newer slot is mid-flight
 *   - 405 on non-GET
 *   - 400 on malformed date
 *   - 503 (transient) / 500 (genuine) when the playbook read fails, with no
 *     cache header (a failed read is never cached as "no playbook")
 *   - Cache headers vary correctly: nocache > historical > live
 */

import { vi, beforeEach, describe, it, expect } from 'vitest';

const {
  mockSql,
  mockGuard,
  mockSetCacheHeaders,
  mockIsMarketOpen,
  mockDone,
  mockWithDbRetry,
  TransientDbError,
} = vi.hoisted(() => {
  class TransientDbError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'TransientDbError';
    }
  }
  return {
    mockSql: vi.fn(),
    mockGuard: vi.fn(),
    mockSetCacheHeaders: vi.fn(),
    mockIsMarketOpen: vi.fn(),
    mockDone: vi.fn(),
    // Runs the function it is given, like the real one, and records the call so
    // a test can pin that the playbook read goes through it: only withDbRetry
    // turns a Neon blip into the TransientDbError that maps to a 503.
    mockWithDbRetry: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => fn()),
    TransientDbError,
  };
});

vi.mock('../_lib/db.js', () => ({
  getDb: () => mockSql,
  withDbRetry: mockWithDbRetry,
  TransientDbError,
}));

vi.mock('../_lib/api-helpers.js', () => ({
  setCacheHeaders: mockSetCacheHeaders,
  isMarketOpen: mockIsMarketOpen,
}));

// The withDbReader wrapper imports guardOwnerOrGuestEndpoint directly from
// guest-auth.js, so the guard must be mocked there (not via api-helpers.js)
// for the wrapper's call to be intercepted.
vi.mock('../_lib/guest-auth.js', () => ({
  guardOwnerOrGuestEndpoint: mockGuard,
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    withIsolationScope: (
      fn: (s: {
        setTransactionName: (n: string) => void;
        setTag: (k: string, v: string) => void;
      }) => unknown,
    ) => fn({ setTransactionName: () => undefined, setTag: () => undefined }),
  },
  metrics: { request: () => mockDone, increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn() },
}));

import handler from '../periscope-playbook.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

function makeReqRes(
  query: Record<string, string> = {},
  method = 'GET',
): {
  req: never;
  res: {
    statusCode: number;
    body: unknown;
    headers: Record<string, string>;
    status: (c: number) => unknown;
    json: (p: unknown) => unknown;
    setHeader: (k: string, v: string) => unknown;
  };
} {
  const req = { query, method, headers: {} } as never;
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    setHeader(key: string, value: string) {
      this.headers[key] = value;
      return this;
    },
  };
  return { req, res };
}

const COMPLETE_ROW = {
  id: '777',
  mode: 'intraday' as const,
  status: 'complete' as const,
  slot_captured_at: '2026-05-12T13:30:00.000Z',
  read_time: '2026-05-12T13:30:00.000Z',
  spot_at_read_time: '5800.50',
  panel_payload: { spot: 5800.5, regime: 'drift-and-cap' },
  parent_id: '776',
  model: 'claude-opus-4-7',
  failure_reason: null,
  duration_ms: 1234,
  created_at: '2026-05-12T13:30:01.000Z',
};

beforeEach(() => {
  mockSql.mockReset();
  mockGuard.mockReset();
  mockGuard.mockResolvedValue(false);
  mockSetCacheHeaders.mockReset();
  mockIsMarketOpen.mockReset();
  mockIsMarketOpen.mockReturnValue(true);
  mockDone.mockReset();
  mockWithDbRetry.mockClear();
});

// ============================================================
// Happy paths
// ============================================================

describe('GET /api/periscope-playbook — happy paths', () => {
  it('returns 200 with normalized data when a complete row exists', async () => {
    // First call: latest complete
    mockSql.mockResolvedValueOnce([COMPLETE_ROW]);
    // Second call: hasLaterInProgress (none)
    mockSql.mockResolvedValueOnce([]);

    const { req, res } = makeReqRes({ date: '2026-05-12' });
    await handler(req, res as never);

    expect(res.statusCode).toBe(200);
    const body = res.body as {
      data: { id: number; spot: number; mode: string };
      latestInProgress: boolean;
    };
    expect(body.data).toMatchObject({
      id: 777,
      mode: 'intraday',
      status: 'complete',
      spot: 5800.5,
      parentId: 776,
      panelPayload: { spot: 5800.5, regime: 'drift-and-cap' },
    });
    expect(body.latestInProgress).toBe(false);
    // The playbook read (and only it: the in-progress probe is soft) is retried.
    expect(mockWithDbRetry).toHaveBeenCalledTimes(1);
    expect(mockWithDbRetry).toHaveBeenCalledWith(
      expect.any(Function),
      2,
      10_000,
    );
  });

  it('returns latestInProgress=true when a newer slot is mid-flight', async () => {
    mockSql.mockResolvedValueOnce([COMPLETE_ROW]);
    mockSql.mockResolvedValueOnce([{ '?column?': 1 }]);

    const { req, res } = makeReqRes();
    await handler(req, res as never);

    const body = res.body as { latestInProgress: boolean };
    expect(body.latestInProgress).toBe(true);
  });

  it('parses panel_payload when stored as a JSON string (Neon driver edge case)', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ...COMPLETE_ROW,
        panel_payload: JSON.stringify({ spot: 5800.5, regime: 'pin' }),
      },
    ]);
    mockSql.mockResolvedValueOnce([]);

    const { req, res } = makeReqRes();
    await handler(req, res as never);

    const body = res.body as {
      data: { panelPayload: Record<string, unknown> };
    };
    expect(body.data.panelPayload).toEqual({ spot: 5800.5, regime: 'pin' });
  });

  it('returns 200 + reason=no_playbook when no completed row exists', async () => {
    mockSql.mockResolvedValueOnce([]); // latest complete: none
    mockSql.mockResolvedValueOnce([]); // in_progress: none

    const { req, res } = makeReqRes();
    await handler(req, res as never);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ data: null, reason: 'no_playbook' });
  });

  it('still surfaces latestInProgress=true even when no complete row exists', async () => {
    mockSql.mockResolvedValueOnce([]); // no complete
    mockSql.mockResolvedValueOnce([{ '?column?': 1 }]); // an in-flight row

    const { req, res } = makeReqRes();
    await handler(req, res as never);

    expect(res.body).toMatchObject({
      data: null,
      reason: 'no_playbook',
      latestInProgress: true,
    });
  });
});

// ============================================================
// Method, validation, auth
// ============================================================

describe('GET /api/periscope-playbook — input contract', () => {
  it('returns 405 on non-GET', async () => {
    const { req, res } = makeReqRes({}, 'POST');
    await handler(req, res as never);
    expect(res.statusCode).toBe(405);
  });

  it('returns 400 on malformed date', async () => {
    const { req, res } = makeReqRes({ date: 'not-a-date' });
    await handler(req, res as never);
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 on malformed slot', async () => {
    const { req, res } = makeReqRes({
      date: '2026-05-12',
      slot: 'definitely-not-iso',
    });
    await handler(req, res as never);
    expect(res.statusCode).toBe(400);
  });

  it('rejects when guardOwnerOrGuestEndpoint returns true', async () => {
    // The wrapper does `if (await guard(...)) return`, so the guard itself
    // owns the 401/403 response. Mirror that here.
    mockGuard.mockImplementationOnce(
      async (
        _req: unknown,
        res: { status: (c: number) => { json: (p: unknown) => unknown } },
      ) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const { req, res } = makeReqRes();
    await handler(req, res as never);
    // Guard wrote its own response; handler should not have read the DB.
    expect(res.statusCode).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });
});

// ============================================================
// Slot-pinned lookups (time-travel from the panel)
// ============================================================

describe('GET /api/periscope-playbook — slot pinning', () => {
  it('returns the row whose slot_captured_at matches when ?slot=ISO is set', async () => {
    mockSql.mockResolvedValueOnce([COMPLETE_ROW]); // fetchComplete (slot-pinned)
    mockSql.mockResolvedValueOnce([]); // hasLaterInProgress

    const { req, res } = makeReqRes({
      date: '2026-05-12',
      slot: '2026-05-12T13:30:00.000Z',
    });
    await handler(req, res as never);

    expect(res.statusCode).toBe(200);
    const body = res.body as {
      data: { id: number; slotCapturedAt: string };
    };
    expect(body.data).toMatchObject({
      id: 777,
      slotCapturedAt: '2026-05-12T13:30:00.000Z',
    });
  });

  it('returns data=null when no row matches the pinned slot', async () => {
    mockSql.mockResolvedValueOnce([]); // no match for that slot
    mockSql.mockResolvedValueOnce([]); // no in_progress

    const { req, res } = makeReqRes({
      date: '2026-05-12',
      slot: '2026-05-12T14:00:00.000Z',
    });
    await handler(req, res as never);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ data: null, reason: 'no_playbook' });
  });

  it('uses historical cache headers when ?slot is set even without ?date', async () => {
    mockSql.mockResolvedValueOnce([COMPLETE_ROW]);
    mockSql.mockResolvedValueOnce([]);

    const { req, res } = makeReqRes({
      slot: '2026-05-12T13:30:00.000Z',
    });
    await handler(req, res as never);

    expect(mockSetCacheHeaders).toHaveBeenCalledWith(
      expect.anything(),
      600,
      60,
    );
  });
});

// ============================================================
// Cache headers
// ============================================================

describe('GET /api/periscope-playbook — cache headers', () => {
  it('sets no-store when ?nocache is present (manual rerun)', async () => {
    mockSql.mockResolvedValueOnce([COMPLETE_ROW]);
    mockSql.mockResolvedValueOnce([]);

    const { req, res } = makeReqRes({ nocache: 'abc123' });
    await handler(req, res as never);

    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(mockSetCacheHeaders).not.toHaveBeenCalled();
  });

  it('uses 600s cache for historical date reads', async () => {
    mockSql.mockResolvedValueOnce([COMPLETE_ROW]);
    mockSql.mockResolvedValueOnce([]);

    const { req, res } = makeReqRes({ date: '2026-04-15' });
    await handler(req, res as never);

    expect(mockSetCacheHeaders).toHaveBeenCalledWith(
      expect.anything(),
      600,
      60,
    );
  });

  it('uses 60s cache when live during RTH', async () => {
    mockSql.mockResolvedValueOnce([COMPLETE_ROW]);
    mockSql.mockResolvedValueOnce([]);
    mockIsMarketOpen.mockReturnValue(true);

    const { req, res } = makeReqRes(); // no date param = live
    await handler(req, res as never);

    expect(mockSetCacheHeaders).toHaveBeenCalledWith(expect.anything(), 60, 60);
  });

  it('uses 600s cache when live but market closed (after-hours panel)', async () => {
    mockSql.mockResolvedValueOnce([COMPLETE_ROW]);
    mockSql.mockResolvedValueOnce([]);
    mockIsMarketOpen.mockReturnValue(false);

    const { req, res } = makeReqRes();
    await handler(req, res as never);

    expect(mockSetCacheHeaders).toHaveBeenCalledWith(
      expect.anything(),
      600,
      60,
    );
  });
});

// ============================================================
// Failed reads (owner call 10, 2026-12-06): a failed playbook read is an
// error, never a cached "no playbook"
// ============================================================

describe('GET /api/periscope-playbook — a failed read', () => {
  it('answers 503 + Retry-After for a transient failure of the playbook read, with no cache header', async () => {
    vi.mocked(Sentry.captureException).mockClear();
    mockSql.mockRejectedValueOnce(new TransientDbError('db attempt timeout'));

    const { req, res } = makeReqRes({ date: '2026-05-12' });
    await handler(req, res as never);

    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('5');
    expect(res.body).toEqual({
      error: 'temporarily unavailable',
      transient: true,
    });
    expect(mockSetCacheHeaders).not.toHaveBeenCalled();
    expect(res.headers['Cache-Control']).toBeUndefined();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(mockDone).toHaveBeenCalledWith({ status: 503 });
    // The in-progress probe never ran: the read failed first.
    expect(mockSql).toHaveBeenCalledTimes(1);
    // The 503 exists only because the read goes through withDbRetry, which
    // is what raises TransientDbError in production.
    expect(mockWithDbRetry).toHaveBeenCalledTimes(1);
    expect(mockWithDbRetry).toHaveBeenCalledWith(
      expect.any(Function),
      2,
      10_000,
    );
  });

  it('answers 500, captures the error and sets no cache header for a genuine failure of the playbook read', async () => {
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    const dbErr = new Error('db down');
    mockSql.mockRejectedValueOnce(dbErr);

    const { req, res } = makeReqRes({ date: '2026-05-12' });
    await handler(req, res as never);

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledWith(dbErr);
    expect(logger.error).toHaveBeenCalledWith(
      { err: dbErr },
      'periscope_playbook failed',
    );
    expect(mockSetCacheHeaders).not.toHaveBeenCalled();
    expect(mockDone).toHaveBeenCalledWith({ status: 500 });
  });

  it('sets no live or no-store cache header when the read fails on a ?nocache request either', async () => {
    mockSql.mockRejectedValueOnce(new Error('db down'));

    const { req, res } = makeReqRes({ nocache: 'abc123' });
    await handler(req, res as never);

    expect(res.statusCode).toBe(500);
    expect(res.headers['Cache-Control']).toBeUndefined();
    expect(mockSetCacheHeaders).not.toHaveBeenCalled();
  });

  it('serves the playbook with latestInProgress=false, no-store and the error captured when only the in-progress probe fails', async () => {
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.warn).mockClear();
    const probeErr = new Error('db down');
    mockSql
      .mockResolvedValueOnce([COMPLETE_ROW])
      .mockRejectedValueOnce(probeErr);

    const { req, res } = makeReqRes({ date: '2026-05-12' });
    await handler(req, res as never);

    expect(res.statusCode).toBe(200);
    const body = res.body as {
      data: { id: number };
      latestInProgress: boolean;
    };
    expect(body.data.id).toBe(777);
    expect(body.latestInProgress).toBe(false);
    expect(Sentry.captureException).toHaveBeenCalledWith(probeErr);
    expect(logger.warn).toHaveBeenCalledWith(
      {
        err: probeErr,
        date: '2026-05-12',
        afterSlotIso: '2026-05-12T13:30:00.000Z',
      },
      '/api/periscope-playbook: hasLaterInProgress query failed',
    );
    // The probe is a read too: its failure must not be cached as "nothing is
    // in flight", so the edge gets no-store instead of the historical window.
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(mockSetCacheHeaders).not.toHaveBeenCalled();
  });

  it('sends no-store, not the live window, when the in-progress probe fails on a live read', async () => {
    vi.mocked(Sentry.captureException).mockClear();
    const probeErr = new Error('db down');
    mockSql
      .mockResolvedValueOnce([COMPLETE_ROW])
      .mockRejectedValueOnce(probeErr);

    const { req, res } = makeReqRes();
    await handler(req, res as never);

    expect(res.statusCode).toBe(200);
    expect((res.body as { latestInProgress: boolean }).latestInProgress).toBe(
      false,
    );
    expect(Sentry.captureException).toHaveBeenCalledWith(probeErr);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(mockSetCacheHeaders).not.toHaveBeenCalled();
  });
});

// ============================================================
// Column coercion: the shapes the Neon driver and the table really deliver
// ============================================================

describe('GET /api/periscope-playbook — column coercion', () => {
  async function readRow(overrides: Record<string, unknown>) {
    mockSql.mockResolvedValueOnce([{ ...COMPLETE_ROW, ...overrides }]);
    mockSql.mockResolvedValueOnce([]);
    const { req, res } = makeReqRes({ date: '2026-05-12' });
    await handler(req, res as never);
    expect(res.statusCode).toBe(200);
    return (res.body as { data: Record<string, unknown> }).data;
  }

  it('serializes TIMESTAMPTZ Date values as ISO strings', async () => {
    const data = await readRow({
      slot_captured_at: new Date('2026-05-12T13:30:00Z'),
      read_time: new Date('2026-05-12T13:30:00Z'),
      created_at: new Date('2026-05-12T13:30:01Z'),
    });
    expect(data.slotCapturedAt).toBe('2026-05-12T13:30:00.000Z');
    expect(data.readTime).toBe('2026-05-12T13:30:00.000Z');
    expect(data.createdAt).toBe('2026-05-12T13:30:01.000Z');
  });

  it.each([
    ['a null parent_id', { parent_id: null }],
    ['a non-numeric parent_id', { parent_id: 'abc' }],
  ])(
    'answers a null parentId and panelPayload for %s and a null panel_payload',
    async (_label, extra) => {
      const data = await readRow({ panel_payload: null, ...extra });
      expect(data.parentId).toBeNull();
      expect(data.panelPayload).toBeNull();
    },
  );

  it('answers a null panelPayload and keeps the rest of the row for an unparsable panel_payload string', async () => {
    const data = await readRow({ panel_payload: '{not json' });
    expect(data.panelPayload).toBeNull();
    expect(data.id).toBe(777);
  });

  it('answers the -1 / 0 sentinels for a non-finite id and spot', async () => {
    // Known contract: the panel tells a missing read by id < 0.
    const data = await readRow({ id: 'abc', spot_at_read_time: 'NaN' });
    expect(data.id).toBe(-1);
    expect(data.spot).toBe(0);
  });
});
