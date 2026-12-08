// @vitest-environment node

/**
 * Tests for the new playbook fields added to /api/periscope-chat-detail.
 *
 * The legacy detail tests (405/400/404, image-url proxy rewrite, basic
 * row shape) live in periscope-chat-meta.test.ts. This file covers the
 * round-trip of the structured playbook fields — particularly
 * `futures_plan`, which is the field this commit adds to the detail
 * endpoint's projection. The tests assert each field surfaces with the
 * correct value AND that the response shape is preserved when fields
 * are null (legacy rows).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

const { mockSql, TransientDbError } = vi.hoisted(() => {
  class TransientDbError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'TransientDbError';
    }
  }
  return { mockSql: vi.fn(), TransientDbError };
});
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  TransientDbError,
}));

// The wrapper (request-scope.ts) runs the owner-or-guest guard itself,
// importing guardOwnerOrGuestEndpoint from guest-auth.js — so the guard
// mock must intercept THAT module. The handler still imports
// rejectIfRateLimited / respondIfInvalid / setCacheHeaders from api-helpers.
vi.mock('../_lib/guest-auth.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  rejectIfRateLimited: vi.fn().mockResolvedValue(false),
  setCacheHeaders: vi.fn(),
  respondIfInvalid: vi
    .fn()
    .mockImplementation(
      (
        parsed: { success: boolean; error?: { issues: { message: string }[] } },
        res: { status: (n: number) => { json: (o: unknown) => void } },
      ) => {
        if (!parsed.success) {
          const msg =
            parsed.error?.issues[0]?.message ?? 'Invalid request body';
          res.status(400).json({ error: msg });
          return true;
        }
        return false;
      },
    ),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    withIsolationScope: vi.fn((cb) =>
      cb({ setTransactionName: vi.fn(), setTag: vi.fn() }),
    ),
  },
  metrics: {
    request: vi.fn(() => vi.fn()),
    increment: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import detailHandler from '../periscope-chat-detail.js';
import { rejectIfRateLimited } from '../_lib/api-helpers.js';
import { metrics } from '../_lib/sentry.js';

beforeEach(() => {
  mockSql.mockReset();
});

describe('GET /api/periscope-chat-detail — playbook fields', () => {
  const playbookRow = {
    id: '42',
    trading_date: '2026-04-30',
    captured_at: '2026-04-30T13:30:00Z',
    read_time: '2026-04-30T13:30:00Z',
    spot_at_read_time: '7120',
    spot_source: 'db_exact',
    mode: 'intraday',
    parent_id: null,
    user_context: null,
    prose_text: 'Pin day at 7120.',
    spot: '7120',
    cone_lower: '7095',
    cone_upper: '7150',
    long_trigger: '7125',
    short_trigger: '7115',
    regime_tag: 'pin',
    bias: 'fade-only',
    trade_types_recommended: ['iron_condor', 'butterfly'],
    trade_types_avoided: ['naked_directional_long'],
    key_levels: {
      gamma_floor: 7100,
      gamma_ceiling: 7150,
      magnet: 7120,
      charm_zero: 7130,
    },
    expected_dealer_behavior: 'passive bid below 7100',
    confidence: 'medium',
    confidence_basis: 'twin-strike +γ floor',
    futures_plan:
      'LONG: above 7125 (NQ +γ ceiling at 7150)\n\nSHORT: below 7115 (NQ −γ floor at 7100)\n\nWAIT: 7115–7125 chop band',
    parse_ok: true,
    calibration_quality: null,
    image_urls: [],
    model: 'claude-opus-4-7',
    input_tokens: '1000',
    output_tokens: '500',
    cache_read_tokens: '800',
    cache_write_tokens: '0',
    duration_ms: '4500',
    created_at: '2026-04-30T13:30:05Z',
  };

  it('round-trips futures_plan through the response', async () => {
    mockSql.mockResolvedValueOnce([playbookRow]);
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as { futures_plan: string | null };
    expect(body.futures_plan).toContain('LONG: above 7125');
    expect(body.futures_plan).toContain('SHORT: below 7115');
    expect(body.futures_plan).toContain('WAIT:');
  });

  it('returns all playbook fields with the correct shape', async () => {
    mockSql.mockResolvedValueOnce([playbookRow]);
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as {
      bias: string | null;
      confidence: string | null;
      confidence_basis: string | null;
      trade_types_recommended: string[];
      trade_types_avoided: string[];
      key_levels: {
        gamma_floor: number | null;
        gamma_ceiling: number | null;
        magnet: number | null;
        charm_zero: number | null;
      } | null;
      expected_dealer_behavior: string | null;
      futures_plan: string | null;
    };
    expect(body.bias).toBe('fade-only');
    expect(body.confidence).toBe('medium');
    expect(body.confidence_basis).toBe('twin-strike +γ floor');
    expect(body.trade_types_recommended).toEqual(['iron_condor', 'butterfly']);
    expect(body.trade_types_avoided).toEqual(['naked_directional_long']);
    expect(body.key_levels?.gamma_floor).toBe(7100);
    expect(body.key_levels?.gamma_ceiling).toBe(7150);
    expect(body.key_levels?.magnet).toBe(7120);
    expect(body.key_levels?.charm_zero).toBe(7130);
    expect(body.expected_dealer_behavior).toBe('passive bid below 7100');
    expect(body.futures_plan).not.toBeNull();
  });

  it('returns 503 + Retry-After on a transient DB error', async () => {
    mockSql.mockRejectedValueOnce(new TransientDbError('db attempt timeout'));
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(503);
    expect(res._headers['Retry-After']).toBe('5');
    const body = res._json as { transient?: boolean };
    expect(body.transient).toBe(true);
  });

  it('returns 500 on a generic DB error', async () => {
    mockSql.mockRejectedValueOnce(new Error('Neon pool exhausted'));
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(500);
  });

  it('returns null for futures_plan when DB column is null (legacy row)', async () => {
    mockSql.mockResolvedValueOnce([{ ...playbookRow, futures_plan: null }]);
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as { futures_plan: string | null };
    expect(body.futures_plan).toBeNull();
  });

  it('returns sane defaults when all playbook fields are null/empty (pre-Phase-2 row)', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ...playbookRow,
        bias: null,
        trade_types_recommended: null,
        trade_types_avoided: null,
        key_levels: null,
        expected_dealer_behavior: null,
        confidence: null,
        confidence_basis: null,
        futures_plan: null,
      },
    ]);
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as {
      bias: string | null;
      confidence: string | null;
      trade_types_recommended: string[];
      trade_types_avoided: string[];
      key_levels: unknown;
      futures_plan: string | null;
    };
    expect(body.bias).toBeNull();
    expect(body.confidence).toBeNull();
    expect(body.trade_types_recommended).toEqual([]);
    expect(body.trade_types_avoided).toEqual([]);
    expect(body.key_levels).toBeNull();
    expect(body.futures_plan).toBeNull();
  });

  describe('JSONB and nullable columns', () => {
    async function readRow(overrides: Record<string, unknown>) {
      mockSql.mockResolvedValueOnce([{ ...playbookRow, ...overrides }]);
      const res = mockResponse();
      await detailHandler(
        mockRequest({ method: 'GET', query: { id: '42' } }),
        res,
      );
      expect(res._status).toBe(200);
      return res._json as Record<string, unknown>;
    }

    it.each([
      ['an unparsable JSON string', '{not json'],
      ['a null column', null],
    ])('answers an empty image list for %s', async (_label, imageUrls) => {
      const body = await readRow({ image_urls: imageUrls });
      expect(body.image_urls).toEqual([]);
    });

    it('rewrites a JSON-string image_urls column to proxy URLs', async () => {
      const body = await readRow({
        image_urls: JSON.stringify([
          { kind: 'chart', url: 'https://blob.example/c.png' },
        ]),
      });
      expect(body.image_urls).toEqual([
        { kind: 'chart', url: '/api/periscope-chat-image?id=42&kind=chart' },
      ]);
    });

    it('nulls every key level that is not a finite number', async () => {
      const body = await readRow({
        key_levels: {
          gamma_floor: '7100',
          gamma_ceiling: null,
          magnet: 7120,
          charm_zero: 'x',
        },
      });
      expect(body.key_levels).toEqual({
        gamma_floor: null,
        gamma_ceiling: null,
        magnet: 7120,
        charm_zero: null,
      });
    });

    it('coerces a present parent_id and calibration_quality to numbers', async () => {
      const body = await readRow({
        parent_id: '41',
        calibration_quality: '4',
      });
      expect(body.parent_id).toBe(41);
      expect(body.calibration_quality).toBe(4);
    });

    it('answers null for every nullable numeric and tag column that is null', async () => {
      const body = await readRow({
        spot: null,
        cone_lower: null,
        cone_upper: null,
        long_trigger: null,
        short_trigger: null,
        regime_tag: null,
        input_tokens: null,
        output_tokens: null,
        cache_read_tokens: null,
        cache_write_tokens: null,
        duration_ms: null,
      });
      for (const key of [
        'spot',
        'cone_lower',
        'cone_upper',
        'long_trigger',
        'short_trigger',
        'regime_tag',
        'input_tokens',
        'output_tokens',
        'cache_read_tokens',
        'cache_write_tokens',
        'duration_ms',
      ]) {
        expect(body[key], key).toBeNull();
      }
    });

    it('falls back to an empty prose_text and model "unknown" on a null text column', async () => {
      const body = await readRow({ prose_text: null, model: null });
      expect(body.prose_text).toBe('');
      expect(body.model).toBe('unknown');
    });
  });

  it('answers the 429 the limiter wrote, records it and never reads the DB', async () => {
    const done = vi.fn();
    vi.mocked(metrics.request).mockReturnValueOnce(done);
    vi.mocked(rejectIfRateLimited).mockResolvedValueOnce(true);
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(rejectIfRateLimited).toHaveBeenLastCalledWith(
      req,
      res,
      'periscope-chat-detail',
      120,
    );
    expect(mockSql).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith({ status: 429 });
    // The real limiter writes the 429 body; the mocked one writes nothing.
    expect(res._json).toBeNull();
  });
});
