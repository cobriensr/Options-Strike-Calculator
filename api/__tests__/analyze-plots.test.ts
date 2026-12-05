// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

// ── Mocks ─────────────────────────────────────────────────────
const mockDbFn = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockDbFn),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  metrics: {
    request: vi.fn(() => vi.fn()),
  },
}));

vi.mock('../_lib/plot-analysis-prompts.js', () => ({
  PLOT_ANALYSIS_SYSTEM_PROMPT: 'You are a plot analyst.',
}));

const {
  mockList,
  mockBlobGet,
  mockStream,
  mockReportSecretMismatch,
  anthropicCtorOptions,
} = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockBlobGet: vi.fn(),
  mockStream: vi.fn(),
  mockReportSecretMismatch: vi.fn(),
  // The handler's client is built once, at import. A plain array, unlike a
  // vi.fn(), survives the resets between tests.
  anthropicCtorOptions: [] as unknown[],
}));

// The handler reports a failed secret check through this module; what it
// reports is covered in auth-failure.test.ts.
vi.mock('../_lib/auth-failure.js', () => ({
  reportSecretMismatch: mockReportSecretMismatch,
}));

vi.mock('@vercel/blob', () => ({
  list: (...args: unknown[]) => mockList(...args),
  get: (...args: unknown[]) => mockBlobGet(...args),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class Anthropic {
    constructor(opts?: unknown) {
      anthropicCtorOptions.push(opts);
    }
    messages = {
      stream: mockStream,
    };
  },
}));

import handler from '../ml/analyze-plots.js';
import { ANTHROPIC_CLIENT_DEFAULTS } from '../_lib/anthropic-call.js';
import { PLOT_ANALYSIS_SYSTEM_PROMPT } from '../_lib/plot-analysis-prompts.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';

// ── Helpers ───────────────────────────────────────────────────
const CRON_SECRET = 'test-cron-secret';

function makeAuthRequest(
  overrides: Partial<Parameters<typeof mockRequest>[0]> = {},
) {
  return mockRequest({
    method: 'POST',
    headers: { authorization: `Bearer ${CRON_SECRET}` },
    ...overrides,
  });
}

function makeBlobEntry(pathname: string) {
  return {
    pathname,
    url: `https://blob.vercel-storage.com/${pathname}`,
  };
}

function makeFinalMessage(text: string, usage: Record<string, number> = {}) {
  return {
    content: [{ type: 'text', text }],
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 5,
      ...usage,
    },
  };
}

function mockStreamReturn(message: ReturnType<typeof makeFinalMessage>) {
  return {
    finalMessage: vi.fn().mockResolvedValue(message),
  };
}

function makeBlobGetResult(base64Data = 'iVBORw0KGgo=') {
  const buffer = Buffer.from(base64Data, 'base64');
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue(buffer);
        controller.close();
      },
    }),
  };
}

// ── Tests ─────────────────────────────────────────────────────
describe('POST /api/ml/analyze-plots', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockDbFn.mockReset();
    mockList.mockReset();
    mockBlobGet.mockReset();
    mockStream.mockReset();
    mockReportSecretMismatch.mockReset();

    savedEnv = {
      CRON_SECRET: process.env.CRON_SECRET,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    };
    process.env.CRON_SECRET = CRON_SECRET;
    process.env.ANTHROPIC_API_KEY = 'sk-test-key';
  });

  afterEach(() => {
    process.env.CRON_SECRET = savedEnv.CRON_SECRET;
    process.env.ANTHROPIC_API_KEY = savedEnv.ANTHROPIC_API_KEY;
  });

  it('builds its Anthropic client with ANTHROPIC_CLIENT_DEFAULTS', () => {
    expect(anthropicCtorOptions).toHaveLength(1);
    expect(anthropicCtorOptions[0]).toMatchObject({
      ...ANTHROPIC_CLIENT_DEFAULTS,
      timeout: 120_000,
      maxRetries: 2,
    });
  });

  // ── Method check ──────────────────────────────────────────
  it('returns 405 for GET method', async () => {
    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'POST only' });
  });

  it('returns 405 for PUT method', async () => {
    const req = mockRequest({ method: 'PUT' });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'POST only' });
  });

  // ── Auth ──────────────────────────────────────────────────
  it('returns 401 when CRON_SECRET is not set', async () => {
    delete process.env.CRON_SECRET;

    const req = mockRequest({
      method: 'POST',
      headers: { authorization: 'Bearer something' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(401);
    expect(res._json).toEqual({ error: 'Unauthorized' });
  });

  it('returns 401 when authorization header is missing', async () => {
    const req = mockRequest({ method: 'POST', headers: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(401);
    expect(res._json).toEqual({ error: 'Unauthorized' });
  });

  it('returns 401 when authorization header has wrong token', async () => {
    const req = mockRequest({
      method: 'POST',
      headers: { authorization: 'Bearer wrong-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(401);
    expect(res._json).toEqual({ error: 'Unauthorized' });
  });

  // The bearer check goes through the shared bearerMatches (R2): every
  // near-miss is a 401 that never reaches Blob or Anthropic.
  it.each<[string, string]>([
    [`Bearer ${CRON_SECRET.slice(0, -1)}X`, 'same-length wrong secret'],
    [`Bearer ${CRON_SECRET}-extra`, 'longer, length-mismatched secret'],
    [`Bearer ${CRON_SECRET.slice(0, 4)}`, 'shorter prefix of the secret'],
    [`bearer ${CRON_SECRET}`, 'right secret, lowercase scheme'],
  ])('returns 401 for %j (%s)', async (authorization) => {
    const req = mockRequest({ method: 'POST', headers: { authorization } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(401);
    expect(res._json).toEqual({ error: 'Unauthorized' });
    expect(mockList).not.toHaveBeenCalled();
  });

  describe('secret mismatch reporting', () => {
    it('reports a wrong token once, with the analyze-plots surface and the request', async () => {
      const req = mockRequest({
        method: 'POST',
        headers: { authorization: 'Bearer wrong-secret' },
      });
      const res = mockResponse();

      await handler(req, res);

      expect(res._status).toBe(401);
      expect(res._json).toEqual({ error: 'Unauthorized' });
      expect(mockReportSecretMismatch).toHaveBeenCalledTimes(1);
      expect(mockReportSecretMismatch).toHaveBeenCalledWith(
        'analyze-plots',
        req,
      );
    });

    it('reports a request with no Authorization header', async () => {
      const req = mockRequest({ method: 'POST', headers: {} });
      const res = mockResponse();

      await handler(req, res);

      expect(res._status).toBe(401);
      expect(mockReportSecretMismatch).toHaveBeenCalledTimes(1);
      expect(mockReportSecretMismatch).toHaveBeenCalledWith(
        'analyze-plots',
        req,
      );
    });

    it('reports a request that arrives while CRON_SECRET is unset', async () => {
      delete process.env.CRON_SECRET;
      const req = mockRequest({
        method: 'POST',
        headers: { authorization: 'Bearer something' },
      });
      const res = mockResponse();

      await handler(req, res);

      expect(res._status).toBe(401);
      expect(res._json).toEqual({ error: 'Unauthorized' });
      expect(mockReportSecretMismatch).toHaveBeenCalledTimes(1);
      expect(mockReportSecretMismatch).toHaveBeenCalledWith(
        'analyze-plots',
        req,
      );
    });

    it('does not report a request with the right secret', async () => {
      delete process.env.ANTHROPIC_API_KEY; // stop at the next gate
      const res = mockResponse();

      await handler(makeAuthRequest(), res);

      expect(res._status).toBe(500);
      expect(mockReportSecretMismatch).not.toHaveBeenCalled();
    });

    it('does not report a request refused for its method, whatever its token', async () => {
      const res = mockResponse();

      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer wrong-secret' },
        }),
        res,
      );

      expect(res._status).toBe(405);
      expect(mockReportSecretMismatch).not.toHaveBeenCalled();
    });
  });

  it('right secret passes the auth gate (next gate: ANTHROPIC_API_KEY)', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const res = mockResponse();
    await handler(makeAuthRequest(), res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'ANTHROPIC_API_KEY not configured' });
  });

  // ── Missing API key ───────────────────────────────────────
  it('returns 500 when ANTHROPIC_API_KEY is not set', async () => {
    delete process.env.ANTHROPIC_API_KEY;

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'ANTHROPIC_API_KEY not configured' });
  });

  // ── No plots found ───────────────────────────────────────
  it('returns success with 0 analyzed when no PNG blobs exist', async () => {
    mockList.mockResolvedValueOnce({ blobs: [] });

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const chunks = res._chunks;
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    const lastChunk = JSON.parse(chunks.at(-1)!);
    expect(lastChunk.analyzed).toBe(0);
    expect(lastChunk.message).toContain('No plots found');
  });

  it('filters non-PNG blobs', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [
        makeBlobEntry('ml-plots/latest/readme.txt'),
        makeBlobEntry('ml-plots/latest/data.json'),
      ],
    });

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const lastChunk = JSON.parse(res._chunks.at(-1)!);
    expect(lastChunk.analyzed).toBe(0);
    expect(lastChunk.message).toContain('No plots found');
  });

  // ── Successful single plot analysis ───────────────────────
  it('analyzes a single plot successfully', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
    });

    // DB: load findings
    mockDbFn.mockResolvedValueOnce([{ findings: { eda: { some: 'data' } } }]);

    // Blob get for the plot image
    mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());

    // Claude vision response
    const analysisJson = JSON.stringify({
      what_it_means: 'test meaning',
      how_to_apply: 'test apply',
      watch_out_for: 'test watch',
    });
    mockStream.mockReturnValueOnce(
      mockStreamReturn(makeFinalMessage(analysisJson)),
    );

    // DB: upsert analysis
    mockDbFn.mockResolvedValueOnce([]);

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    // Should have progress + final chunks
    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const progressChunk = chunks.find(
      (c: Record<string, unknown>) => c.plot === 'correlations',
    );
    expect(progressChunk).toBeDefined();
    expect(progressChunk.status).toBe('done');
    expect(progressChunk.progress).toBe('1/1');

    const finalChunk = chunks.at(-1);
    expect(finalChunk.analyzed).toBe(1);
    expect(finalChunk.failed).toEqual([]);
  });

  // ── The system prompt ─────────────────────────────────────
  // The prompt's own content is pinned in plot-analysis-prompts.test.ts
  // against the real module (this file mocks it). Here: the handler sends that
  // module's text, whole and unchanged, as the one cached system block, so the
  // text pinned there is the text Claude reads.
  it('sends PLOT_ANALYSIS_SYSTEM_PROMPT whole, as the one cached system block', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
    });
    mockDbFn.mockResolvedValueOnce([{ findings: { eda: { some: 'data' } } }]);
    mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());
    mockStream.mockReturnValueOnce(
      mockStreamReturn(makeFinalMessage('{"what_it_means":"ok"}')),
    );
    mockDbFn.mockResolvedValueOnce([]);

    await handler(makeAuthRequest(), mockResponse());

    expect(mockStream).toHaveBeenCalledTimes(1);
    const request = mockStream.mock.calls[0]![0] as {
      system: { type: string; text: string; cache_control: unknown }[];
    };
    expect(request.system).toEqual([
      {
        type: 'text',
        text: PLOT_ANALYSIS_SYSTEM_PROMPT,
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
  });

  // ── Claude returns fenced JSON ────────────────────────────
  it('strips markdown code fences from Claude response', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [makeBlobEntry('ml-plots/latest/timeline.png')],
    });
    mockDbFn.mockResolvedValueOnce([]); // no findings
    mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());

    const fencedJson = '```json\n{"what_it_means":"fenced"}\n```';
    mockStream.mockReturnValueOnce(
      mockStreamReturn(makeFinalMessage(fencedJson)),
    );
    mockDbFn.mockResolvedValueOnce([]); // upsert

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.analyzed).toBe(1);
    expect(finalChunk.failed).toEqual([]);
  });

  it('handles preamble text before a fenced JSON block', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
    });
    mockDbFn.mockResolvedValueOnce([]);
    mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());

    // Simulates the Sentry failure: Claude adds introductory text before the fence
    const responseWithPreamble =
      'Here is my analysis:\n\n```json\n{"what_it_means":"preamble test"}\n```';
    mockStream.mockReturnValueOnce(
      mockStreamReturn(makeFinalMessage(responseWithPreamble)),
    );
    mockDbFn.mockResolvedValueOnce([]);

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.analyzed).toBe(1);
    expect(finalChunk.failed).toEqual([]);
  });

  it('handles preamble text before a bare JSON object', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
    });
    mockDbFn.mockResolvedValueOnce([]);
    mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());

    const responseWithPreamble =
      'Here is my analysis:\n\n{"what_it_means":"bare json after preamble"}';
    mockStream.mockReturnValueOnce(
      mockStreamReturn(makeFinalMessage(responseWithPreamble)),
    );
    mockDbFn.mockResolvedValueOnce([]);

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.analyzed).toBe(1);
    expect(finalChunk.failed).toEqual([]);
  });

  // ── Multiple plots: first sequential, rest concurrent ─────
  it('processes multiple plots (first sequential, rest concurrent)', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [
        makeBlobEntry('ml-plots/latest/correlations.png'),
        makeBlobEntry('ml-plots/latest/timeline.png'),
        makeBlobEntry('ml-plots/latest/clusters_pca.png'),
      ],
    });

    // DB: load findings
    mockDbFn.mockResolvedValueOnce([{ findings: { eda: {}, clustering: {} } }]);

    // 3 blob gets — each needs a fresh stream
    mockBlobGet.mockImplementation(() => Promise.resolve(makeBlobGetResult()));

    // 3 Claude responses — each needs a fresh finalMessage mock
    const analysisJson = JSON.stringify({ what_it_means: 'ok' });
    mockStream.mockImplementation(() =>
      mockStreamReturn(makeFinalMessage(analysisJson)),
    );

    // 3 DB upserts (default after findings Once)
    mockDbFn.mockResolvedValue([]);

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.analyzed).toBe(3);
    expect(finalChunk.failed).toEqual([]);
    expect(finalChunk.duration_ms).toBeGreaterThanOrEqual(0);
  });

  // ── First plot fails, rest still proceed ──────────────────
  it('records failure when first plot analysis throws', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [makeBlobEntry('ml-plots/latest/bad_plot.png')],
    });
    mockDbFn.mockResolvedValueOnce([]); // no findings
    mockBlobGet.mockResolvedValueOnce(null); // blob not found triggers error in analyzePlot

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.failed.length).toBeGreaterThan(0);
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalled();
  });

  // ── Concurrent plot fails ─────────────────────────────────
  it('handles failure in concurrent plots', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [
        makeBlobEntry('ml-plots/latest/good.png'),
        makeBlobEntry('ml-plots/latest/bad.png'),
      ],
    });
    mockDbFn.mockResolvedValueOnce([]); // no findings

    // First plot succeeds
    mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());
    const analysisJson = JSON.stringify({ what_it_means: 'ok' });
    mockStream.mockReturnValueOnce(
      mockStreamReturn(makeFinalMessage(analysisJson)),
    );
    mockDbFn.mockResolvedValueOnce([]); // upsert

    // Second plot: blob get fails
    mockBlobGet.mockRejectedValueOnce(new Error('blob network error'));

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.analyzed).toBe(1);
    expect(finalChunk.failed.length).toBe(1);
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalled();
  });

  // ── Top-level try/catch ───────────────────────────────────
  it('returns error via NDJSON when list() throws', async () => {
    mockList.mockRejectedValueOnce(new Error('Blob store offline'));

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const errorChunk = chunks.at(-1);
    expect(errorChunk.error).toBe('Plot analysis failed');
    expect(errorChunk.message).toBe('Blob store offline');
    expect(vi.mocked(logger.error)).toHaveBeenCalled();
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalled();
  });

  // ── NDJSON headers ────────────────────────────────────────
  it('sets NDJSON streaming headers', async () => {
    mockList.mockResolvedValueOnce({ blobs: [] });

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    expect(res._headers['Content-Type']).toBe('application/x-ndjson');
    expect(res._headers['Cache-Control']).toBe('no-cache');
    expect(res._headers['X-Accel-Buffering']).toBe('no');
  });

  // ── Findings loaded from DB ───────────────────────────────
  it('passes null findings when DB has no findings rows', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
    });
    mockDbFn.mockResolvedValueOnce([]); // no findings rows
    mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());

    const analysisJson = JSON.stringify({ what_it_means: 'no findings' });
    mockStream.mockReturnValueOnce(
      mockStreamReturn(makeFinalMessage(analysisJson)),
    );
    mockDbFn.mockResolvedValueOnce([]); // upsert

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.analyzed).toBe(1);
  });

  // ── Non-Error rejection ───────────────────────────────────
  it('handles non-Error rejection in concurrent plots', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [
        makeBlobEntry('ml-plots/latest/good.png'),
        makeBlobEntry('ml-plots/latest/string_fail.png'),
      ],
    });
    mockDbFn.mockResolvedValueOnce([]); // no findings

    // First plot succeeds
    mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());
    const analysisJson = JSON.stringify({ what_it_means: 'ok' });
    mockStream.mockReturnValueOnce(
      mockStreamReturn(makeFinalMessage(analysisJson)),
    );
    mockDbFn.mockResolvedValueOnce([]); // upsert

    // Second plot: rejects with a string, not Error
    mockBlobGet.mockRejectedValueOnce('string rejection');

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.failed).toContain('string rejection');
  });

  // ── Top-level catch with non-Error ────────────────────────
  it('handles non-Error in top-level catch', async () => {
    mockList.mockRejectedValueOnce('not an error object');

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const errorChunk = chunks.at(-1);
    expect(errorChunk.error).toBe('Plot analysis failed');
    expect(errorChunk.message).toBe('Unknown error');
  });

  // ── Which findings sections each plot's analysis reads ────
  // The section map is private to the handler, so these tests read what it
  // sends to Claude: the <underlying_data> JSON of each plot's user message.
  describe('findings slice per plot', () => {
    // Top-level keys of ml/findings.json that no script writes any more: the
    // six eda.py wrote at the top level (removed in 7b0e5fb6b), `phase2`, and
    // `backtest` (backtest.py was retired on 2026-12-04 with the review grade
    // it traded). The production row keeps them until the owner's refresh, so a
    // plot that still named one would read frozen April values.
    const REMOVED_KEYS = [
      'phase2',
      'backtest',
      'structure_accuracy',
      'confidence_calibration',
      'flow_reliability',
      'majority_baseline',
      'top_correctness_predictors',
      'top_range_predictors',
    ];

    // The 8 plots built on the review grade, pulled on 2026-12-04. Blob may
    // still hold their PNGs until the owner's refresh, and analyze-plots
    // analyzes every PNG under latest/, so they get no section of their own.
    const PULLED_PLOTS = [
      'structure_by_vix',
      'rolling_accuracy',
      'structure_confidence',
      'failure_heatmap',
      'confidence_over_time',
      'feature_importance_comparison',
      'backtest_equity',
      'pnl_distribution',
    ];

    // Every plot the handler maps, and the sections its analysis reads. The
    // two results eda.py still writes (flow_reliability, top_range_predictors)
    // live under `eda`.
    const EXPECTED_SECTIONS: Record<string, string[]> = {
      correlations: ['dataset', 'eda'],
      timeline: ['dataset', 'eda'],
      stationarity: ['dataset', 'health'],
      flow_reliability: ['dataset', 'eda'],
      dark_pool_vs_range: ['dataset', 'eda'],
      range_by_regime: ['dataset', 'eda'],
      gex_vs_range: ['dataset', 'eda'],
      day_of_week: ['dataset', 'eda'],
      clusters_pca: ['clustering', 'dataset'],
      clusters_heatmap: ['clustering', 'dataset'],
      pin_settlement: ['dataset', 'pin_analysis'],
      pin_time_decay: ['dataset', 'pin_analysis'],
      pin_composite: ['dataset', 'pin_analysis'],
      prev_day_transition: ['dataset', 'eda'],
      cone_consumption: ['dataset', 'eda'],
      flow_by_vix: ['dataset', 'eda'],
      cluster_transitions: ['clustering', 'dataset'],
      flow_q1_distributions: ['dataset', 'flow_eda'],
      flow_q2_time_of_day: ['dataset', 'flow_eda'],
      flow_q3_directional: ['dataset', 'flow_eda'],
      flow_q4_returns_by_rule: ['dataset', 'flow_eda'],
      flow_q5_premium_vs_return: ['dataset', 'flow_eda'],
      nope_direction_by_sign: ['dataset', 'nope_eda'],
      nope_mt_agreement: ['dataset', 'nope_eda'],
      nope_flips_vs_range: ['dataset', 'nope_eda'],
      nope_cumdelta_vs_move: ['dataset', 'nope_eda'],
      nope_magnitude_vs_move: ['dataset', 'nope_eda'],
    };

    /** A findings row that holds every section, the removed keys included. */
    function everySectionFindings(): Record<string, unknown> {
      const sections = new Set([
        ...Object.values(EXPECTED_SECTIONS).flat(),
        ...REMOVED_KEYS,
      ]);
      return Object.fromEntries(
        [...sections].map((name) => [name, { section: name }]),
      );
    }

    /** Runs the handler over `plots` and returns the slice each one was sent. */
    async function slicesSentFor(
      plots: string[],
      findings: Record<string, unknown> | null,
    ): Promise<Record<string, Record<string, unknown>>> {
      mockList.mockResolvedValueOnce({
        blobs: plots.map((p) => makeBlobEntry(`ml-plots/latest/${p}.png`)),
      });
      // The first query loads the findings row; every later one is an upsert.
      mockDbFn
        .mockResolvedValueOnce(findings ? [{ findings }] : [])
        .mockResolvedValue([]);
      mockBlobGet.mockImplementation(async () => makeBlobGetResult());
      mockStream.mockImplementation(() =>
        mockStreamReturn(makeFinalMessage('{"what_it_means":"ok"}')),
      );

      const res = mockResponse();
      await handler(makeAuthRequest(), res);

      const final = JSON.parse(res._chunks.at(-1)!);
      expect(final.failed).toEqual([]);
      expect(final.analyzed).toBe(plots.length);

      const sent: Record<string, Record<string, unknown>> = {};
      for (const call of mockStream.mock.calls) {
        const request = call[0] as {
          messages: { content: { type: string; text?: string }[] }[];
        };
        const text = request.messages[0]!.content[0]!.text!;
        const match =
          /^Analyze the plot: (\S+)\n\n<underlying_data>\n([\s\S]*)\n<\/underlying_data>$/.exec(
            text,
          );
        expect(match, text).not.toBeNull();
        sent[match![1]!] = JSON.parse(match![2]!);
      }
      return sent;
    }

    it('sends each plot exactly the sections it maps to, never a removed top-level key', async () => {
      const plots = Object.keys(EXPECTED_SECTIONS);
      const sent = await slicesSentFor(plots, everySectionFindings());

      expect(Object.keys(sent).sort()).toEqual([...plots].sort());
      for (const plot of plots) {
        const keys = Object.keys(sent[plot]!).sort();
        expect(keys, plot).toEqual(EXPECTED_SECTIONS[plot]);
        for (const removed of REMOVED_KEYS) {
          expect(keys, `${plot} must not read ${removed}`).not.toContain(
            removed,
          );
        }
      }
    });

    it('reads the nested eda section for the flow reliability and range predictor keys', async () => {
      const eda = {
        flow_reliability: { 'Market Tide': { rate: 0.61, n: 36 } },
        top_range_predictors: [{ feature: 'gex_oi_t2', H: 9.9, p: 0.007 }],
      };
      const sent = await slicesSentFor(['flow_reliability'], {
        dataset: { total_days: 150 },
        eda,
        structure_accuracy: { frozen: 'april' },
        backtest: { frozen: 'april' },
        phase2: { frozen: 'april' },
      });

      expect(sent['flow_reliability']).toEqual({
        dataset: { total_days: 150 },
        eda,
      });
    });

    it.each(PULLED_PLOTS)(
      'gives %s, a pulled plot whose PNG may still sit in Blob, only the dataset section',
      async (plot) => {
        const sent = await slicesSentFor([plot], everySectionFindings());

        expect(sent[plot]).toEqual({ dataset: { section: 'dataset' } });
      },
    );

    it('gives a plot with no map entry only the dataset section, so a stale phase2_shap blob reads no phase2', async () => {
      const sent = await slicesSentFor(
        ['phase2_shap', 'not_a_plot'],
        everySectionFindings(),
      );

      expect(sent['phase2_shap']).toEqual({ dataset: { section: 'dataset' } });
      expect(sent['not_a_plot']).toEqual({ dataset: { section: 'dataset' } });
    });
  });
});
