// @vitest-environment node

/**
 * Tests for GET /api/flow-regime (Flow Regime Recognition badge read
 * endpoint).
 *
 * Covers:
 *   - Auth guard: when guardOwnerOrGuestEndpoint rejects, the handler
 *     returns immediately and never queries the DB.
 *   - Response shape: { date, latest } with NUMERIC-as-string coercion;
 *     latest = the highest captured slot (the store LIMITs to 1).
 *   - Empty day: no captured rows → null latest.
 *   - 400 on an invalid date query.
 *
 * Phase 2 of docs/superpowers/specs/flow-regime-badge-2026-06-06.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), setTag: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockGuard, mockSetCache } = vi.hoisted(() => ({
  mockGuard: vi.fn(),
  mockSetCache: vi.fn(),
}));
vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerOrGuestEndpoint: mockGuard,
  setCacheHeaders: mockSetCache,
}));

import handler from '../flow-regime.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

const DATE = '2026-06-05';

/** One flow_regime_snapshots row as Neon returns it (NUMERIC → string). */
function snapRow(slot: number, regime: string, color: string) {
  return {
    date: DATE,
    slot,
    computed_at: '2026-06-05T14:05:00.000Z',
    nd_tilt: '-0.1234',
    idx0dte_put_share: '0.4567',
    nd_percentile: '8.5',
    idxput_percentile: '92.1',
    regime,
    color,
    n_trades: 1234,
    baseline_version: 1,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGuard.mockResolvedValue(false);
  mockSql.mockReset();
  mockSql.mockResolvedValue([]);
});

describe('flow-regime endpoint', () => {
  it('early-exits (no DB, no cache header) when the guard rejects', async () => {
    mockGuard.mockResolvedValue(true); // rejected — response already sent

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(mockSql).not.toHaveBeenCalled();
    expect(mockSetCache).not.toHaveBeenCalled();
  });

  it('returns the latest snapshot with coerced numbers', async () => {
    // The store now ORDER BY slot DESC LIMIT 1, so Neon returns just the
    // highest captured slot (slot 2 → bearish).
    mockSql.mockResolvedValueOnce([snapRow(2, 'bearish', 'red')]);

    const req = mockRequest({ method: 'GET', query: { date: DATE } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      date: string;
      latest: {
        slot: number;
        ndTilt: number | null;
        idxputPercentile: number | null;
        regime: string;
        baselineVersion: number | null;
      } | null;
    };
    expect(body.date).toBe(DATE);
    // No `slots` array on the envelope anymore — the badge consumes `latest`.
    expect((body as Record<string, unknown>).slots).toBeUndefined();
    // latest = highest slot (2 → bearish), NUMERIC strings coerced.
    expect(body.latest?.slot).toBe(2);
    expect(body.latest?.regime).toBe('bearish');
    expect(body.latest?.ndTilt).toBe(-0.1234);
    expect(typeof body.latest?.ndTilt).toBe('number');
    expect(body.latest?.idxputPercentile).toBe(92.1);
    expect(body.latest?.baselineVersion).toBe(1);
    // 15s edge + 15s SWR cache header set.
    expect(mockSetCache).toHaveBeenCalledWith(res, 15, 15);
  });

  it('reads a legacy row with no regime, color or trade count as normal, gray and 0, and still coerces the numbers', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ...snapRow(2, 'bearish', 'red'),
        regime: null,
        color: null,
        n_trades: null,
      },
    ]);

    const req = mockRequest({ method: 'GET', query: { date: DATE } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect((res._json as { latest: unknown }).latest).toMatchObject({
      slot: 2,
      regime: 'normal',
      color: 'gray',
      nTrades: 0,
      ndTilt: -0.1234,
      idxputPercentile: 92.1,
    });
  });

  it('returns a null latest when no rows are captured', async () => {
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({ method: 'GET', query: { date: DATE } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { latest: unknown };
    expect(body.latest).toBeNull();
  });

  it('returns 400 on an invalid date format', async () => {
    const req = mockRequest({ method: 'GET', query: { date: 'not-a-date' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    const body = res._json as { error: string };
    expect(body.error).toBe('invalid query');
    expect(mockSql).not.toHaveBeenCalled();
  });

  it("reads today's ET date when the query names none", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-05T15:00:00Z'));
    try {
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET', query: {} }), res);

      expect(res._status).toBe(200);
      expect((res._json as { date: string }).date).toBe(DATE);
      expect(mockSql.mock.calls[0]).toContain(DATE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 500 without leaking the error, and reports it, when the read fails', async () => {
    const failure = new Error('db down: postgres://user:secret@host/db');
    mockSql.mockRejectedValueOnce(failure);

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', query: { date: DATE } }), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal server error' });
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
    expect(logger.error).toHaveBeenCalledWith(
      { err: failure },
      'flow-regime error',
    );
    expect(mockSetCache).not.toHaveBeenCalled();
  });
});
