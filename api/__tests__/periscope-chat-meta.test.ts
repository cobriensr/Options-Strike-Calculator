// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';
import { stripMarkdownForExcerpt } from '../periscope-chat-list.js';

describe('stripMarkdownForExcerpt', () => {
  it('removes ATX heading hashes, bold/italic markers, list bullets', () => {
    const input =
      '# 2026-04-30 open read — 0DTE\n\n**Setup at slice end:**\n\n- SPX entered the slice ~7,140\n- Wicked down ~7,115';
    expect(stripMarkdownForExcerpt(input)).toBe(
      '2026-04-30 open read — 0DTE Setup at slice end: SPX entered the slice ~7,140 Wicked down ~7,115',
    );
  });

  it('preserves arrow / unicode / numbers and collapses whitespace', () => {
    expect(
      stripMarkdownForExcerpt('Date Thu Apr 30  ==  Expiry  →  0DTE ✓'),
    ).toBe('Date Thu Apr 30 == Expiry → 0DTE ✓');
  });

  it('extracts link text only', () => {
    expect(stripMarkdownForExcerpt('See [the docs](https://x.com)')).toBe(
      'See the docs',
    );
  });

  it('strips inline code backticks but keeps the inner text', () => {
    expect(stripMarkdownForExcerpt('Use the `mode` flag')).toBe(
      'Use the mode flag',
    );
  });
});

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

// periscope-chat-detail is migrated to withDbReader, whose 'owner-or-guest'
// guard call resolves `guardOwnerOrGuestEndpoint` from guest-auth.js (not
// api-helpers.js). Mock that module so the wrapper-run guard is intercepted.
// periscope-chat-list still calls the api-helpers.js export inline, so both
// mocks coexist.
vi.mock('../_lib/guest-auth.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerEndpoint: vi.fn().mockResolvedValue(false),
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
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
    // periscope-chat-detail now routes through withDbReader → withRequestScope,
    // which wraps the handler in Sentry.withIsolationScope. The mock must invoke
    // the callback (with a scope stub) or the handler body never runs.
    withIsolationScope: vi.fn((cb: (scope: unknown) => unknown) =>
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

import listHandler from '../periscope-chat-list.js';
import detailHandler from '../periscope-chat-detail.js';
import updateHandler from '../periscope-chat-update.js';
import {
  guardOwnerEndpoint,
  guardOwnerOrGuestEndpoint,
  rejectIfRateLimited,
} from '../_lib/api-helpers.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
// The migrated detail handler runs its owner-or-guest guard through
// withDbReader, which imports guardOwnerOrGuestEndpoint from guest-auth.js.
// (list + image are not migrated and still use the api-helpers.js export.)
import { guardOwnerOrGuestEndpoint as guardOwnerOrGuestWrapped } from '../_lib/guest-auth.js';

beforeEach(() => {
  mockSql.mockReset();
  vi.mocked(guardOwnerEndpoint).mockResolvedValue(false);
  vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
  vi.mocked(guardOwnerOrGuestWrapped).mockResolvedValue(false);
});

// ============================================================
// /api/periscope-chat-list
// ============================================================

describe('GET /api/periscope-chat-list', () => {
  it('returns 405 for non-GET methods', async () => {
    const req = mockRequest({ method: 'POST', query: {} });
    const res = mockResponse();
    await listHandler(req, res);
    expect(res._status).toBe(405);
  });

  it('returns 401 when not owner', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await listHandler(req, res);
    expect(res._status).toBe(401);
  });

  it('returns rows with default limit when no query params', async () => {
    mockSql.mockResolvedValueOnce([
      {
        id: '5',
        trading_date: '2026-04-30',
        captured_at: '2026-04-30T13:30:00Z',
        mode: 'intraday',
        parent_id: null,
        spot: '7120',
        long_trigger: '7125',
        short_trigger: '7115',
        regime_tag: 'pin',
        calibration_quality: null,
        prose_text: 'A short prose excerpt for the test row.',
        duration_ms: '4500',
      },
    ]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await listHandler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      items: Array<{ id: number; mode: string; prose_excerpt: string }>;
      nextBefore: number | null;
    };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.id).toBe(5);
    expect(body.items[0]!.mode).toBe('intraday');
    expect(body.items[0]!.prose_excerpt).toContain('short prose');
    expect(body.nextBefore).toBeNull();
  });

  it('honors before cursor query param', async () => {
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'GET',
      query: { limit: '10', before: '50' },
    });
    const res = mockResponse();
    await listHandler(req, res);
    expect(res._status).toBe(200);
    expect(mockSql).toHaveBeenCalledOnce();
  });

  it('returns nextBefore when result fills the page (cursor pagination)', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      id: String(100 - i),
      trading_date: '2026-04-30',
      captured_at: '2026-04-30T13:30:00Z',
      mode: 'intraday',
      parent_id: null,
      spot: '7120',
      long_trigger: null,
      short_trigger: null,
      regime_tag: null,
      calibration_quality: null,
      prose_text: 'p',
      duration_ms: '1000',
    }));
    mockSql.mockResolvedValueOnce(rows);

    const req = mockRequest({ method: 'GET', query: { limit: '20' } });
    const res = mockResponse();
    await listHandler(req, res);

    const body = res._json as { nextBefore: number | null };
    expect(body.nextBefore).toBe(81); // last row's id
  });

  it('returns 400 when limit exceeds the cap', async () => {
    const req = mockRequest({ method: 'GET', query: { limit: '500' } });
    const res = mockResponse();
    await listHandler(req, res);
    expect(res._status).toBe(400);
  });
});

// ============================================================
// /api/periscope-chat-detail
// ============================================================

describe('GET /api/periscope-chat-detail', () => {
  const sampleRow = {
    id: '42',
    trading_date: '2026-04-30',
    captured_at: '2026-04-30T13:30:00Z',
    read_time: '2026-04-30T13:30:00Z',
    spot_at_read_time: '7120',
    spot_source: 'db_exact',
    mode: 'intraday',
    parent_id: null,
    user_context: 'morning open',
    prose_text: 'Pin day at 7120.',
    spot: '7120',
    cone_lower: '7095',
    cone_upper: '7150',
    long_trigger: '7125',
    short_trigger: '7115',
    regime_tag: 'pin',
    bias: 'fade-only',
    trade_types_recommended: ['iron_condor'],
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
    parse_ok: true,
    calibration_quality: null,
    image_urls: [{ kind: 'chart', url: 'https://b/c.png' }],
    model: 'claude-opus-4-7',
    input_tokens: '1000',
    output_tokens: '500',
    cache_read_tokens: '800',
    cache_write_tokens: '0',
    duration_ms: '4500',
    created_at: '2026-04-30T13:30:05Z',
  };

  it('returns 405 for non-GET methods', async () => {
    const req = mockRequest({ method: 'POST', query: { id: '1' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(405);
  });

  it('returns 400 when id is missing', async () => {
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 for non-numeric id', async () => {
    const req = mockRequest({ method: 'GET', query: { id: 'abc' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 401 when not owner', async () => {
    // detail is migrated → the wrapper's guard comes from guest-auth.js.
    vi.mocked(guardOwnerOrGuestWrapped).mockImplementation(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(401);
  });

  it('returns 404 when no row found', async () => {
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({ method: 'GET', query: { id: '999' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(404);
  });

  it('returns the parsed detail row on success', async () => {
    mockSql.mockResolvedValueOnce([sampleRow]);
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as {
      id: number;
      mode: string;
      spot: number | null;
      cone_lower: number | null;
      cone_upper: number | null;
      image_urls: Array<{ kind: string; url: string }>;
    };
    expect(body.id).toBe(42);
    expect(body.mode).toBe('intraday');
    expect(body.spot).toBe(7120);
    expect(body.cone_lower).toBe(7095);
    expect(body.cone_upper).toBe(7150);
    expect(body.image_urls).toHaveLength(1);
    expect(body.image_urls[0]!.kind).toBe('chart');
    // image_urls are rewritten to the proxy endpoint, not raw Blob URLs
    expect(body.image_urls[0]!.url).toBe(
      '/api/periscope-chat-image?id=42&kind=chart',
    );
  });

  it('rewrites image_urls when stored as a JSON string (driver mode fallback)', async () => {
    mockSql.mockResolvedValueOnce([
      {
        ...sampleRow,
        image_urls: '[{"kind":"chart","url":"https://b/c.png"}]',
      },
    ]);
    const req = mockRequest({ method: 'GET', query: { id: '42' } });
    const res = mockResponse();
    await detailHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as {
      image_urls: Array<{ kind: string; url: string }>;
    };
    expect(body.image_urls).toHaveLength(1);
    // Rewritten to the proxy URL — raw Blob URL is no longer surfaced
    expect(body.image_urls[0]!.url).toBe(
      '/api/periscope-chat-image?id=42&kind=chart',
    );
  });
});

// ============================================================
// /api/periscope-chat-image
// ============================================================

import imageHandler from '../periscope-chat-image.js';

describe('GET /api/periscope-chat-image', () => {
  beforeEach(() => {
    process.env.BLOB_READ_WRITE_TOKEN = 'test-blob-token';
  });

  it('returns 405 for non-GET methods', async () => {
    const req = mockRequest({
      method: 'POST',
      query: { id: '1', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(405);
  });

  it('returns 401 when not owner', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementation(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(401);
  });

  it('returns 400 when id is missing or non-numeric', async () => {
    const req = mockRequest({ method: 'GET', query: { kind: 'chart' } });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 when kind is unknown', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'wrong' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 500 when BLOB_READ_WRITE_TOKEN is missing', async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(500);
  });

  it('returns 404 when row does not exist', async () => {
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'GET',
      query: { id: '999', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(404);
  });

  it('returns 503 + Retry-After on a transient DB error', async () => {
    mockSql.mockRejectedValueOnce(new TransientDbError('db attempt timeout'));
    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(503);
    expect(res._headers['Retry-After']).toBe('5');
    const body = res._json as { transient?: boolean };
    expect(body.transient).toBe(true);
  });

  it('returns 500 on a generic DB error', async () => {
    mockSql.mockRejectedValueOnce(new Error('Neon pool exhausted'));
    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(500);
  });

  it('returns 404 when the row exists but the requested kind is not stored', async () => {
    mockSql.mockResolvedValueOnce([
      { image_urls: [{ kind: 'gex', url: 'https://b/g.png' }] },
    ]);
    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'chart' }, // chart not present
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(404);
  });

  it('proxies the blob bytes back as image/png', async () => {
    mockSql.mockResolvedValueOnce([
      { image_urls: [{ kind: 'chart', url: 'https://blob.example/c.png' }] },
    ]);
    const fakeBytes = new Uint8Array([137, 80, 78, 71]); // PNG magic bytes
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: {} as ReadableStream<Uint8Array>,
      headers: new Headers({ 'content-length': '4' }),
      arrayBuffer: () => Promise.resolve(fakeBytes.buffer),
    } as unknown as Response);

    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);

    expect(res._status).toBe(200);
    expect(res._headers['Content-Type']).toBe('image/png');
    expect(res._headers['Cache-Control']).toBe(
      'private, max-age=86400, immutable',
    );
    expect(res._headers['Content-Length']).toBe('4');
    // Verify the blob fetch carried the auth header
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://blob.example/c.png');
    expect((init as RequestInit).headers).toEqual({
      Authorization: 'Bearer test-blob-token',
    });
  });

  it('returns 502 when the upstream blob fetch fails', async () => {
    mockSql.mockResolvedValueOnce([
      { image_urls: [{ kind: 'chart', url: 'https://blob.example/c.png' }] },
    ]);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
    } as unknown as Response);

    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(res._status).toBe(502);
  });

  it('sends no Content-Length when the blob response has none', async () => {
    mockSql.mockResolvedValueOnce([
      { image_urls: [{ kind: 'chart', url: 'https://blob.example/c.png' }] },
    ]);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: {} as ReadableStream<Uint8Array>,
      headers: new Headers(),
      arrayBuffer: () => Promise.resolve(new Uint8Array(4).buffer),
    } as unknown as Response);
    const res = mockResponse();
    await imageHandler(
      mockRequest({ method: 'GET', query: { id: '1', kind: 'chart' } }),
      res,
    );
    expect(res._status).toBe(200);
    expect(res._headers['Content-Length']).toBeUndefined();
  });

  it('answers 404 without a blob fetch when image_urls is null', async () => {
    mockSql.mockResolvedValueOnce([{ image_urls: null }]);
    globalThis.fetch = vi.fn();
    const res = mockResponse();
    await imageHandler(
      mockRequest({ method: 'GET', query: { id: '1', kind: 'chart' } }),
      res,
    );
    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'No chart image stored for this row' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('parses image_urls delivered as a JSON string and fetches the parsed entry', async () => {
    mockSql.mockResolvedValueOnce([
      {
        image_urls: JSON.stringify([
          { kind: 'chart', url: 'https://blob.example/c.png' },
        ]),
      },
    ]);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: {} as ReadableStream<Uint8Array>,
      headers: new Headers(),
      arrayBuffer: () => Promise.resolve(new Uint8Array(4).buffer),
    } as unknown as Response);
    const res = mockResponse();
    await imageHandler(
      mockRequest({ method: 'GET', query: { id: '1', kind: 'chart' } }),
      res,
    );
    expect(res._status).toBe(200);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://blob.example/c.png',
      expect.anything(),
    );
  });

  it('answers 404 without a blob fetch when image_urls is an unparsable string', async () => {
    mockSql.mockResolvedValueOnce([{ image_urls: '{not json' }]);
    globalThis.fetch = vi.fn();
    const res = mockResponse();
    await imageHandler(
      mockRequest({ method: 'GET', query: { id: '1', kind: 'chart' } }),
      res,
    );
    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'No chart image stored for this row' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('answers the limiter 429, records it and never reads the DB', async () => {
    const done = vi.fn();
    vi.mocked(metrics.request).mockReturnValueOnce(done);
    vi.mocked(rejectIfRateLimited).mockResolvedValueOnce(true);
    const req = mockRequest({
      method: 'GET',
      query: { id: '1', kind: 'chart' },
    });
    const res = mockResponse();
    await imageHandler(req, res);
    expect(rejectIfRateLimited).toHaveBeenLastCalledWith(
      req,
      res,
      'periscope-chat-image',
      240,
    );
    expect(mockSql).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith({ status: 429 });
    // The real limiter writes the 429 body; the mocked one writes nothing.
    expect(res._json).toBeNull();
  });
});

// ============================================================
// /api/periscope-chat-update
// ============================================================

describe('PATCH/POST /api/periscope-chat-update', () => {
  it('returns 405 for non-PATCH/POST methods', async () => {
    const req = mockRequest({ method: 'GET', query: { id: '1' }, body: {} });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(405);
  });

  it('returns 401 when not owner', async () => {
    vi.mocked(guardOwnerEndpoint).mockImplementation(async (_req, res) => {
      res.status(401).json({ error: 'Not authenticated' });
      return true;
    });
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '1' },
      body: { calibration_quality: 5 },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(401);
  });

  it('returns 400 when id is missing', async () => {
    const req = mockRequest({
      method: 'PATCH',
      query: {},
      body: { calibration_quality: 4 },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 when calibration_quality is out of range', async () => {
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '1' },
      body: { calibration_quality: 9 },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 when regime_tag is not a known enum value', async () => {
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '1' },
      body: { regime_tag: 'not-a-real-tag' },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 when neither field is provided', async () => {
    const req = mockRequest({ method: 'PATCH', query: { id: '1' }, body: {} });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
    expect((res._json as { error: string }).error).toMatch(/at least one of/i);
  });

  it('returns 404 when row does not exist', async () => {
    mockSql.mockResolvedValueOnce([]);
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '999' },
      body: { calibration_quality: 5 },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(404);
  });

  it('updates calibration_quality and returns the persisted value', async () => {
    mockSql.mockResolvedValueOnce([
      { id: '42', calibration_quality: '5', regime_tag: 'pin' },
    ]);
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { calibration_quality: 5 },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as {
      id: number;
      calibration_quality: number;
      regime_tag: string;
    };
    expect(body.id).toBe(42);
    expect(body.calibration_quality).toBe(5);
    expect(body.regime_tag).toBe('pin');
  });

  it('updates regime_tag and returns the persisted value', async () => {
    mockSql.mockResolvedValueOnce([
      { id: '42', calibration_quality: null, regime_tag: 'trap' },
    ]);
    const req = mockRequest({
      method: 'POST',
      query: { id: '42' },
      body: { regime_tag: 'trap' },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as { regime_tag: string };
    expect(body.regime_tag).toBe('trap');
  });

  it('accepts both fields together', async () => {
    mockSql.mockResolvedValueOnce([
      { id: '42', calibration_quality: '4', regime_tag: 'pin' },
    ]);
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { calibration_quality: 4, regime_tag: 'pin' },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(200);
  });

  it('clears regime_tag when clear: ["regime_tag"] is sent', async () => {
    mockSql.mockResolvedValueOnce([
      { id: '42', calibration_quality: '5', regime_tag: null },
    ]);
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { clear: ['regime_tag'] },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as { regime_tag: string | null };
    expect(body.regime_tag).toBeNull();
  });

  it('clears calibration_quality when clear: ["calibration_quality"] is sent', async () => {
    mockSql.mockResolvedValueOnce([
      { id: '42', calibration_quality: null, regime_tag: 'pin' },
    ]);
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { clear: ['calibration_quality'] },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(200);
    const body = res._json as { calibration_quality: number | null };
    expect(body.calibration_quality).toBeNull();
  });

  it('returns 400 when clear and a set value conflict on the same field', async () => {
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { regime_tag: 'pin', clear: ['regime_tag'] },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
    expect((res._json as { error: string }).error).toMatch(
      /both set and clear/i,
    );
  });

  it('returns 400 when clear contains an unknown field name', async () => {
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { clear: ['not_a_real_field'] },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
  });

  it('returns 400 when clear and a set value conflict on calibration_quality', async () => {
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { calibration_quality: 3, clear: ['calibration_quality'] },
    });
    const res = mockResponse();
    await updateHandler(req, res);
    expect(res._status).toBe(400);
    expect((res._json as { error: string }).error).toMatch(
      /both set and clear calibration_quality/i,
    );
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('answers 429 and runs no query when rate limited', async () => {
    // mockImplementationOnce, not mockImplementation: the file's
    // beforeEach does not reset this mock, so a persistent 429 would leak
    // into every later test.
    vi.mocked(rejectIfRateLimited).mockImplementationOnce(async (_req, res) => {
      res.status(429).json({ error: 'Rate limited' });
      return true;
    });
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { calibration_quality: 5 },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(429);
    expect(res._json).toEqual({ error: 'Rate limited' });
    expect(rejectIfRateLimited).toHaveBeenCalledWith(
      req,
      res,
      'periscope-chat-update',
      60,
    );
    const done = vi.mocked(metrics.request).mock.results.at(-1)!
      .value as ReturnType<typeof vi.fn>;
    expect(done).toHaveBeenCalledWith({ status: 429 });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('answers 500 and surfaces the error when the UPDATE rejects', async () => {
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    const dbErr = new Error('db down');
    mockSql.mockRejectedValueOnce(dbErr);
    const req = mockRequest({
      method: 'PATCH',
      query: { id: '42' },
      body: { calibration_quality: 5 },
    });
    const res = mockResponse();
    await updateHandler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(dbErr);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: dbErr, id: 42 }),
      'periscope-chat-update endpoint error',
    );
    const done = vi.mocked(metrics.request).mock.results.at(-1)!
      .value as ReturnType<typeof vi.fn>;
    expect(done).toHaveBeenCalledWith({ status: 500, error: 'unhandled' });
  });
});
