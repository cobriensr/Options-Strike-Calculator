// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

// ── Mocks ─────────────────────────────────────────────────────
// Keep the rest of auth-helpers real (the owner-cookie check runs for real)
// and spy on the limiter, to pin the limit this route sets.
vi.mock('../_lib/auth-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/auth-helpers.js')>()),
  rejectIfRateLimited: vi.fn(),
}));

const mockGet = vi.fn();
vi.mock('@vercel/blob', () => ({
  get: (...args: unknown[]) => mockGet(...args),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import handler from '../ml/plot-image.js';
import logger from '../_lib/logger.js';
import { rejectIfRateLimited } from '../_lib/auth-helpers.js';
import { PUBLIC_ML_PLOT_NAMES } from '../../src/data/ml-plot-groups.js';

// ── Helpers ───────────────────────────────────────────────────
function makeStreamResult(
  data: Uint8Array,
  overrides: Record<string, unknown> = {},
) {
  let consumed = false;
  return {
    blob: {
      contentType: 'image/png',
      etag: '"abc123"',
      ...overrides,
    },
    statusCode: 200,
    stream: {
      getReader: () => ({
        read: async () => {
          if (!consumed) {
            consumed = true;
            return { done: false, value: data };
          }
          return { done: true, value: undefined };
        },
      }),
    },
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────
describe('GET /api/ml/plot-image', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockGet.mockReset();
    vi.mocked(rejectIfRateLimited).mockReset();
    vi.mocked(rejectIfRateLimited).mockResolvedValue(false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 405 for non-GET methods', async () => {
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'GET only' });
  });

  describe('per-IP request limit', () => {
    const OWNER_SECRET = 'plot-limit-test-owner-secret-0123456789';

    beforeEach(() => {
      vi.stubEnv('OWNER_SECRET', OWNER_SECRET);
    });

    function limitTheRequest() {
      vi.mocked(rejectIfRateLimited).mockImplementationOnce(async (_r, res) => {
        res
          .status(429)
          .json({ error: 'Too many requests. Try again in 30 seconds.' });
        return true;
      });
    }

    it('does not count a non-GET request: the method gate comes first', async () => {
      const res = mockResponse();

      await handler(mockRequest({ method: 'POST' }), res);

      expect(res._status).toBe(405);
      expect(rejectIfRateLimited).not.toHaveBeenCalled();
    });

    it.each([
      ['a wrong owner cookie', { cookie: 'sc-owner=not-the-owner-secret' }],
      ['no cookie', {}],
    ])(
      '%s is limited at 30 a minute under the route name',
      async (_name, headers) => {
        mockGet.mockResolvedValueOnce(null);
        const req = mockRequest({
          method: 'GET',
          query: { name: 'correlations' },
          headers,
        });
        const res = mockResponse();

        await handler(req, res);

        expect(res._status).toBe(404);
        expect(rejectIfRateLimited).toHaveBeenCalledTimes(1);
        expect(rejectIfRateLimited).toHaveBeenCalledWith(
          req,
          res,
          'ml-plot-image',
          30,
        );
      },
    );

    it('answers 429 and makes no Blob call when the limiter rejects', async () => {
      limitTheRequest();
      const res = mockResponse();

      await handler(
        mockRequest({ method: 'GET', query: { name: 'correlations' } }),
        res,
      );

      expect(res._status).toBe(429);
      expect(res._json).toEqual({
        error: 'Too many requests. Try again in 30 seconds.',
      });
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('limits before it validates the name', async () => {
      limitTheRequest();
      const res = mockResponse();

      await handler(
        mockRequest({ method: 'GET', query: { name: '../../etc/passwd' } }),
        res,
      );

      expect(res._status).toBe(429);
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('a request carrying the owner cookie never reaches the limiter', async () => {
      mockGet.mockResolvedValueOnce(
        makeStreamResult(new Uint8Array([137, 80, 78, 71])),
      );
      const res = mockResponse();

      await handler(
        mockRequest({
          method: 'GET',
          query: { name: 'correlations' },
          headers: { cookie: `sc-owner=${OWNER_SECRET}` },
        }),
        res,
      );

      expect(res._status).toBe(200);
      expect(mockGet).toHaveBeenCalledTimes(1);
      expect(rejectIfRateLimited).not.toHaveBeenCalled();
    });
  });

  it('returns 400 when name parameter is missing', async () => {
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: 'Missing ?name= parameter' });
  });

  it('returns 400 when name parameter is empty string', async () => {
    const req = mockRequest({ method: 'GET', query: { name: '' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: 'Missing ?name= parameter' });
  });

  it('returns 400 when name parameter is an array', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { name: ['a', 'b'] },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: 'Missing ?name= parameter' });
  });

  it('returns 400 for name with invalid characters (path traversal)', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { name: '../../../etc/passwd' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: 'Invalid plot name' });
  });

  it('returns 400 for name with spaces', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { name: 'bad name' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: 'Invalid plot name' });
  });

  it('returns 400 for name with special characters', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { name: 'plot<script>' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: 'Invalid plot name' });
  });

  it('lets underscores and hyphens past the name check, to the list check', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { name: 'feature_importance-comparison' },
    });
    const res = mockResponse();
    await handler(req, res);

    // A 404, not the regex's 400, and no Blob call: the name is well formed
    // but not one of the carousel's charts.
    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'Plot not found' });
    expect(mockGet).not.toHaveBeenCalled();
  });

  describe('the carousel list', () => {
    it.each([
      'flow_q1_distributions',
      'flow_q5_premium_vs_return',
      'nope_mt_agreement',
      'phase2_shap',
      'vega-spike-1',
      'Timeline',
    ])(
      'answers 404 Plot not found for the well-formed unlisted name %s, with no Blob call',
      async (name) => {
        const res = mockResponse();

        await handler(mockRequest({ method: 'GET', query: { name } }), res);

        expect(res._status).toBe(404);
        expect(res._json).toEqual({ error: 'Plot not found' });
        expect(mockGet).not.toHaveBeenCalled();
      },
    );

    it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
      'answers 404 for the Object.prototype name %s: the check is a set lookup',
      async (name) => {
        const res = mockResponse();

        await handler(mockRequest({ method: 'GET', query: { name } }), res);

        expect(res._status).toBe(404);
        expect(res._json).toEqual({ error: 'Plot not found' });
        expect(mockGet).not.toHaveBeenCalled();
      },
    );

    it('answers an unlisted name the same way to the owner: nothing needs a back door', async () => {
      vi.stubEnv('OWNER_SECRET', 'plot-list-test-owner-secret-0123456789');
      const res = mockResponse();

      await handler(
        mockRequest({
          method: 'GET',
          query: { name: 'flow_q1_distributions' },
          headers: {
            cookie: 'sc-owner=plot-list-test-owner-secret-0123456789',
          },
        }),
        res,
      );

      // The limiter is skipped only for a recognized owner, so this proves the
      // cookie was accepted: a wrong cookie would have reached the limiter.
      expect(rejectIfRateLimited).not.toHaveBeenCalled();
      expect(res._status).toBe(404);
      expect(res._json).toEqual({ error: 'Plot not found' });
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('still answers 400 for a malformed name: the regex runs before the list', async () => {
      const res = mockResponse();

      await handler(
        mockRequest({
          method: 'GET',
          query: { name: 'flow_q1 distributions' },
        }),
        res,
      );

      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: 'Invalid plot name' });
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('counts an unlisted name against the limiter: the limiter runs before the list', async () => {
      vi.mocked(rejectIfRateLimited).mockImplementationOnce(async (_r, res) => {
        res
          .status(429)
          .json({ error: 'Too many requests. Try again in 30 seconds.' });
        return true;
      });
      const res = mockResponse();

      await handler(
        mockRequest({
          method: 'GET',
          query: { name: 'flow_q1_distributions' },
        }),
        res,
      );

      expect(res._status).toBe(429);
      expect(mockGet).not.toHaveBeenCalled();
    });

    it.each([...PUBLIC_ML_PLOT_NAMES])(
      'reads the listed chart %s from its Blob path',
      async (name) => {
        mockGet.mockResolvedValueOnce(
          makeStreamResult(new Uint8Array([137, 80, 78, 71])),
        );
        const res = mockResponse();

        await handler(mockRequest({ method: 'GET', query: { name } }), res);

        expect(res._status).toBe(200);
        expect(mockGet).toHaveBeenCalledWith(
          `ml-plots/latest/${name}.png`,
          expect.objectContaining({ access: 'private' }),
        );
      },
    );
  });

  it('returns 404 when blob is not found', async () => {
    mockGet.mockResolvedValueOnce(null);

    const req = mockRequest({
      method: 'GET',
      query: { name: 'correlations' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'Plot not found' });
  });

  it('returns 304 when ETag matches (if-none-match)', async () => {
    mockGet.mockResolvedValueOnce({
      statusCode: 304,
      blob: { etag: '"abc123"', contentType: 'image/png' },
      stream: null,
    });

    const req = mockRequest({
      method: 'GET',
      query: { name: 'correlations' },
      headers: { 'if-none-match': '"abc123"' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(304);
    expect(res._headers['ETag']).toBe('"abc123"');
    expect(res._headers['Cache-Control']).toBe('public, max-age=3600');
    expect(mockGet).toHaveBeenCalledWith(
      'ml-plots/latest/correlations.png',
      expect.objectContaining({ ifNoneMatch: '"abc123"' }),
    );
  });

  it('streams image data on success', async () => {
    const imageData = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    mockGet.mockResolvedValueOnce(makeStreamResult(imageData));

    const req = mockRequest({
      method: 'GET',
      query: { name: 'correlations' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._headers['Content-Type']).toBe('image/png');
    expect(res._headers['X-Content-Type-Options']).toBe('nosniff');
    expect(res._headers['ETag']).toBe('"abc123"');
    expect(res._headers['Cache-Control']).toBe('public, max-age=3600');
    // The stream pump writes chunks via res.write
    expect(res._chunks).toHaveLength(1);
    expect(res._chunks[0]).toEqual(imageData);
  });

  it('streams multiple chunks', async () => {
    const chunk1 = new Uint8Array([137, 80]);
    const chunk2 = new Uint8Array([78, 71]);
    let readCount = 0;
    const result = {
      blob: { contentType: 'image/png', etag: '"multi"' },
      statusCode: 200,
      stream: {
        getReader: () => ({
          read: async () => {
            readCount++;
            if (readCount === 1) return { done: false, value: chunk1 };
            if (readCount === 2) return { done: false, value: chunk2 };
            return { done: true, value: undefined };
          },
        }),
      },
    };
    mockGet.mockResolvedValueOnce(result);

    const req = mockRequest({
      method: 'GET',
      query: { name: 'timeline' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._chunks).toHaveLength(2);
    expect(res._chunks[0]).toEqual(chunk1);
    expect(res._chunks[1]).toEqual(chunk2);
  });

  it('returns 500 when blob fetch throws', async () => {
    mockGet.mockRejectedValueOnce(new Error('Blob store unavailable'));

    const req = mockRequest({
      method: 'GET',
      query: { name: 'correlations' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Failed to fetch plot image' });
    expect(vi.mocked(logger.error)).toHaveBeenCalled();
  });

  it('passes ifNoneMatch only when header is a string', async () => {
    const imageData = new Uint8Array([1, 2, 3]);
    mockGet.mockResolvedValueOnce(makeStreamResult(imageData));

    // No if-none-match header
    const req = mockRequest({
      method: 'GET',
      query: { name: 'correlations' },
      headers: {},
    });
    const res = mockResponse();
    await handler(req, res);

    expect(mockGet).toHaveBeenCalledWith(
      'ml-plots/latest/correlations.png',
      expect.objectContaining({ ifNoneMatch: undefined }),
    );
  });

  it('constructs correct blob path from plot name', async () => {
    mockGet.mockResolvedValueOnce(null);

    const req = mockRequest({
      method: 'GET',
      query: { name: 'clusters_pca' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(mockGet).toHaveBeenCalledWith(
      'ml-plots/latest/clusters_pca.png',
      expect.any(Object),
    );
  });
});
