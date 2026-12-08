// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse, isolationScopeStub } from './helpers';

const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  TransientDbError: class TransientDbError extends Error {
    constructor(cause: unknown) {
      super(cause instanceof Error ? cause.message : String(cause));
      this.name = 'TransientDbError';
      this.cause = cause;
    }
  },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    withIsolationScope: vi.fn(
      (fn: (s: ReturnType<typeof isolationScopeStub>) => unknown) =>
        fn(isolationScopeStub()),
    ),
    captureException: vi.fn(),
  },
  metrics: { request: vi.fn(() => vi.fn()), increment: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockGuardOwnerOrGuest } = vi.hoisted(() => ({
  mockGuardOwnerOrGuest: vi.fn(),
}));

// The wrapper (request-scope.ts) runs the owner-or-guest guard itself,
// importing guardOwnerOrGuestEndpoint from guest-auth.js — so the guard
// mock must intercept THAT module.
vi.mock('../_lib/guest-auth.js', () => ({
  guardOwnerOrGuestEndpoint: mockGuardOwnerOrGuest,
}));

import handler from '../nope-intraday';
import { TransientDbError } from '../_lib/db.js';

describe('GET /api/nope-intraday', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockGuardOwnerOrGuest.mockResolvedValue(false);
  });

  it('rejects non-GET methods with 405', async () => {
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
  });

  it('rejects bots with 403', async () => {
    mockGuardOwnerOrGuest.mockImplementationOnce(async (_req, res) => {
      res.status(403).json({ error: 'Access denied' });
      return true;
    });
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(403);
  });

  it('rejects non-owner via guardOwnerOrGuestEndpoint', async () => {
    mockGuardOwnerOrGuest.mockImplementationOnce(async (_req, res) => {
      res.status(401).json({ error: 'Not owner' });
      return true;
    });
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns 400 on malformed date', async () => {
    const req = mockRequest({ method: 'GET', query: { date: 'not-a-date' } });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns empty payload when nope_ticks has no rows', async () => {
    mockSql.mockResolvedValueOnce([]); // distinct dates → empty
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      ticker: 'SPY',
      date: null,
      availableDates: [],
      points: [],
    });
  });

  it('falls back to latest available date when none requested', async () => {
    mockSql.mockResolvedValueOnce([{ d: '2026-04-13' }, { d: '2026-04-14' }]);
    mockSql.mockResolvedValueOnce([
      {
        timestamp: '2026-04-14T13:30:00Z',
        nope: '0.0001',
        nope_fill: '0.0002',
      },
    ]);
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect((res._json as { date: string }).date).toBe('2026-04-14');
    expect((res._json as { points: unknown[] }).points).toHaveLength(1);
  });

  it('returns parsed numeric points for the requested date', async () => {
    mockSql.mockResolvedValueOnce([{ d: '2026-04-14' }]);
    mockSql.mockResolvedValueOnce([
      {
        timestamp: '2026-04-14T13:30:00Z',
        nope: '-0.000648',
        nope_fill: '-0.000434',
      },
      {
        timestamp: '2026-04-14T13:31:00Z',
        nope: '0.000123',
        nope_fill: '0.000099',
      },
    ]);
    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-14' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as {
      points: { timestamp: string; nope: number; nope_fill: number }[];
    };
    expect(body.points).toHaveLength(2);
    expect(body.points[0]!.nope).toBeCloseTo(-0.000648, 10);
    expect(body.points[1]!.nope_fill).toBeCloseTo(0.000099, 10);
  });

  it('handles Date-object timestamps from Neon driver', async () => {
    mockSql.mockResolvedValueOnce([{ d: new Date('2026-04-14T00:00:00Z') }]);
    mockSql.mockResolvedValueOnce([
      {
        timestamp: new Date('2026-04-14T13:30:00Z'),
        nope: '0.0001',
        nope_fill: '0.0001',
      },
    ]);
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);
    const body = res._json as {
      date: string;
      points: { timestamp: string }[];
    };
    expect(body.date).toBe('2026-04-14');
    expect(body.points[0]!.timestamp).toBe('2026-04-14T13:30:00.000Z');
  });

  describe('values the driver should not return', () => {
    // Neither column is nullable and the date cast always parses, but the rows
    // are an unvalidated DB payload: a null or an odd string must not become a
    // null point or a bad date in the response.
    it('passes a timestamp string it cannot parse through as it came', async () => {
      mockSql.mockResolvedValueOnce([{ d: '2026-04-14' }]);
      mockSql.mockResolvedValueOnce([
        { timestamp: 'not-a-date', nope: '0.1', nope_fill: '0.2' },
      ]);
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET' }), res);

      expect(res._status).toBe(200);
      expect((res._json as { points: unknown[] }).points).toEqual([
        { timestamp: 'not-a-date', nope: 0.1, nope_fill: 0.2 },
      ]);
    });

    it('drops a point with a null timestamp and keeps the rest', async () => {
      mockSql.mockResolvedValueOnce([{ d: '2026-04-14' }]);
      mockSql.mockResolvedValueOnce([
        { timestamp: null, nope: '0.1', nope_fill: '0.2' },
        { timestamp: '2026-04-14T13:31:00Z', nope: '0.3', nope_fill: '0.4' },
      ]);
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET' }), res);

      expect(res._status).toBe(200);
      expect((res._json as { points: unknown[] }).points).toEqual([
        { timestamp: '2026-04-14T13:31:00.000Z', nope: 0.3, nope_fill: 0.4 },
      ]);
    });

    it.each([
      ['null', null],
      ['a string that is not a date', 'garbage'],
    ])('drops an available date that is %s', async (_label, bad) => {
      mockSql.mockResolvedValueOnce([{ d: bad }, { d: '2026-04-14' }]);
      mockSql.mockResolvedValueOnce([]);
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET' }), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        date: '2026-04-14',
        availableDates: ['2026-04-14'],
      });
    });

    it('answers the empty payload when no available date is usable', async () => {
      mockSql.mockResolvedValueOnce([{ d: 'garbage' }]);
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET' }), res);

      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        ticker: 'SPY',
        date: null,
        availableDates: [],
        points: [],
      });
      // No points query for a date that was never resolved.
      expect(mockSql).toHaveBeenCalledTimes(1);
    });
  });

  it('returns 500 on DB error', async () => {
    mockSql.mockRejectedValueOnce(new Error('DB down'));
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(500);
  });

  it('returns 503 with Retry-After on a transient DB error', async () => {
    mockSql.mockRejectedValueOnce(
      new TransientDbError(new Error('db attempt timeout')),
    );
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(503);
    expect(res._headers['Retry-After']).toBe('5');
    expect(res._json).toEqual({
      error: 'temporarily unavailable',
      transient: true,
    });
  });
});
