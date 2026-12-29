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
import { PUBLIC_ML_PLOT_NAMES } from '../../src/data/ml-plot-groups.js';

// ── Helpers ───────────────────────────────────────────────────
const CRON_SECRET = 'test-cron-secret';

// The one message for an empty listing and for a listing with no listed plot.
const NO_LISTED_PLOT_MESSAGE = 'No listed plot found under ml-plots/latest/';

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

/** Every NDJSON line the handler wrote, keepalive pings left out. */
function ndjson(res: ReturnType<typeof mockResponse>) {
  return res._chunks
    .filter((c) => !c.includes('"ping"'))
    .map((c) => JSON.parse(c) as Record<string, unknown>);
}

/** Every plot name a Claude call was made for, in call order. */
function plotsSentToClaude(): string[] {
  return mockStream.mock.calls.map(
    (call) =>
      /^Analyze the plot: (\S+)\n/.exec(
        (call[0] as { messages: { content: { text: string }[] }[] })
          .messages[0]!.content[0]!.text,
      )![1]!,
  );
}

/** The Sentry context of a capture that names its plot. */
function plotTag(plot: string) {
  return { tags: { plot } };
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
    // The module mocks below are not reset by restoreAllMocks; clear them so a
    // count or an argument checked in a test is that test's own.
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.info).mockClear();
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();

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
    expect(lastChunk.message).toBe(NO_LISTED_PLOT_MESSAGE);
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
    expect(lastChunk.message).toBe(NO_LISTED_PLOT_MESSAGE);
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

  // ── The optional body that names the plots to analyze ─────
  // Callers today: the GitHub workflow and the 2026-12-18 script send
  // Content-Type: application/json with no body, which the runtime hands over
  // as `{}`; the UI trigger (api/ml/trigger-analyze.ts) sends neither, and its
  // body arrives as ''. Both must keep analyzing every listed plot.
  describe('body naming the plots to analyze', () => {
    const THREE_BLOBS = {
      blobs: [
        makeBlobEntry('ml-plots/latest/correlations.png'),
        makeBlobEntry('ml-plots/latest/flow_by_vix.png'),
        makeBlobEntry('ml-plots/latest/timeline.png'),
      ],
    };

    /** Queues a findings read, then answers every blob, reply and upsert. */
    function arrangeThreePlots() {
      mockList.mockResolvedValueOnce(THREE_BLOBS);
      mockDbFn.mockResolvedValueOnce([{ findings: { eda: {} } }]);
      mockDbFn.mockResolvedValue([]);
      mockBlobGet.mockImplementation(async () => makeBlobGetResult());
      mockStream.mockImplementation(() =>
        mockStreamReturn(makeFinalMessage('{"what_it_means":"ok"}')),
      );
    }

    it('analyzes only the named plot when the body names one', async () => {
      arrangeThreePlots();
      const res = mockResponse();

      await handler(makeAuthRequest({ body: { plots: ['flow_by_vix'] } }), res);

      expect(mockStream).toHaveBeenCalledTimes(1);
      const sent = (
        mockStream.mock.calls[0]![0] as {
          messages: { content: { text: string }[] }[];
        }
      ).messages[0]!.content[0]!.text;
      expect(sent).toMatch(/^Analyze the plot: flow_by_vix\n/);
      // The findings read, then one upsert whose plot_name is the named plot.
      expect(mockDbFn).toHaveBeenCalledTimes(2);
      expect(mockDbFn.mock.calls[1]![1]).toBe('flow_by_vix');
      const chunks = ndjson(res);
      expect(chunks[0]).toEqual({
        plot: 'flow_by_vix',
        status: 'done',
        progress: '1/1',
      });
      expect(chunks.at(-1)).toMatchObject({ analyzed: 1, failed: [] });
    });

    it('analyzes the named plots, and only those, when the body names two', async () => {
      arrangeThreePlots();
      const res = mockResponse();

      await handler(
        makeAuthRequest({ body: { plots: ['timeline', 'correlations'] } }),
        res,
      );

      const analyzed = mockStream.mock.calls.map(
        (call) =>
          /^Analyze the plot: (\S+)\n/.exec(
            (call[0] as { messages: { content: { text: string }[] }[] })
              .messages[0]!.content[0]!.text,
          )![1],
      );
      expect(analyzed.sort()).toEqual(['correlations', 'timeline']);
      expect(ndjson(res).at(-1)).toMatchObject({ analyzed: 2, failed: [] });
    });

    it.each<[string, unknown]>([
      ['absent', undefined],
      ['an empty string', ''],
      ['null', null],
      ['an empty object', {}],
    ])(
      'analyzes every listed plot when the body is %s, or has no plots key',
      async (_label, body) => {
        arrangeThreePlots();
        const res = mockResponse();

        await handler(makeAuthRequest({ body }), res);

        expect(mockStream).toHaveBeenCalledTimes(3);
        const final = ndjson(res).at(-1);
        expect(final).toMatchObject({ analyzed: 3, failed: [] });
        expect(res._status).toBe(200);
      },
    );

    it('400s a named plot with no PNG, naming it, before any Anthropic call', async () => {
      mockList.mockResolvedValueOnce(THREE_BLOBS);
      const res = mockResponse();

      await handler(makeAuthRequest({ body: { plots: ['nope'] } }), res);

      expect(res._status).toBe(400);
      expect(res._chunks).toHaveLength(1);
      expect(JSON.parse(res._chunks[0]!)).toEqual({
        error: 'Unknown plot',
        plots: ['nope'],
      });
      expect(res._headers['Content-Type']).toBe('application/x-ndjson');
      expect(mockStream).not.toHaveBeenCalled();
      expect(mockBlobGet).not.toHaveBeenCalled();
      expect(mockDbFn).not.toHaveBeenCalled();
    });

    it('names every unknown plot once, and analyzes none of the known ones named beside them', async () => {
      mockList.mockResolvedValueOnce(THREE_BLOBS);
      const res = mockResponse();

      await handler(
        makeAuthRequest({
          body: { plots: ['flow_by_vix', 'nope', 'also_nope', 'nope'] },
        }),
        res,
      );

      expect(res._status).toBe(400);
      expect(JSON.parse(res._chunks[0]!)).toEqual({
        error: 'Unknown plot',
        plots: ['nope', 'also_nope'],
      });
      expect(mockStream).not.toHaveBeenCalled();
    });

    it('does not take a non-PNG blob for a plot', async () => {
      mockList.mockResolvedValueOnce({
        blobs: [makeBlobEntry('ml-plots/latest/flow_by_vix.json')],
      });
      const res = mockResponse();

      await handler(makeAuthRequest({ body: { plots: ['flow_by_vix'] } }), res);

      expect(res._status).toBe(400);
      expect(JSON.parse(res._chunks[0]!)).toEqual({
        error: 'Unknown plot',
        plots: ['flow_by_vix'],
      });
    });

    it('400s a named plot when the listing is empty, not 200 with analyzed 0', async () => {
      mockList.mockResolvedValueOnce({ blobs: [] });
      const res = mockResponse();

      await handler(makeAuthRequest({ body: { plots: ['flow_by_vix'] } }), res);

      expect(res._status).toBe(400);
      expect(res._chunks).toHaveLength(1);
      expect(JSON.parse(res._chunks[0]!)).toEqual({
        error: 'Unknown plot',
        plots: ['flow_by_vix'],
      });
      expect(mockStream).not.toHaveBeenCalled();
    });

    it('leaves the status alone when the headers are already out, and still writes the line naming the plot', async () => {
      mockList.mockResolvedValueOnce(THREE_BLOBS);
      const res = mockResponse();
      // A keepalive ping that fired while list() was pending sends the head.
      res.headersSent = true;

      await handler(makeAuthRequest({ body: { plots: ['nope'] } }), res);

      expect(res._status).toBe(200);
      expect(JSON.parse(res._chunks[0]!)).toEqual({
        error: 'Unknown plot',
        plots: ['nope'],
      });
      expect(mockStream).not.toHaveBeenCalled();
    });

    it.each<[string, unknown]>([
      ['a string', 'x'],
      ['an array', []],
      ['an empty plots list', { plots: [] }],
      ['plots as a string', { plots: 'flow_by_vix' }],
      ['a non-string plot name', { plots: [3] }],
      ['an empty plot name', { plots: [''] }],
      ['an over-long plot name', { plots: ['x'.repeat(65)] }],
      ['more than 64 plots', { plots: Array.from({ length: 65 }, () => 'a') }],
      ['an unknown key', { plots: ['flow_by_vix'], extra: true }],
    ])(
      '400s a malformed body (%s) as plain JSON before streaming',
      async (_label, body) => {
        const res = mockResponse();

        await handler(makeAuthRequest({ body }), res);

        expect(res._status).toBe(400);
        expect(res._json).toMatchObject({ error: 'Invalid body' });
        expect(
          (res._json as { details: unknown[] }).details.length,
        ).toBeGreaterThan(0);
        expect(res._headers['Content-Type']).toBeUndefined();
        expect(res._chunks).toEqual([]);
        expect(mockList).not.toHaveBeenCalled();
        expect(mockStream).not.toHaveBeenCalled();
        expect(mockDbFn).not.toHaveBeenCalled();
      },
    );

    it('checks the secret before the body, so a bad body from a stranger is a 401', async () => {
      const res = mockResponse();

      await handler(
        mockRequest({
          method: 'POST',
          headers: { authorization: 'Bearer wrong-secret' },
          body: 'x',
        }),
        res,
      );

      expect(res._status).toBe(401);
      expect(res._json).toEqual({ error: 'Unauthorized' });
    });

    it('records a 400 for a malformed body and for an unknown plot in the request metrics', async () => {
      const { metrics } = await import('../_lib/sentry.js');
      const done = vi.fn();
      vi.mocked(metrics.request)
        .mockReturnValueOnce(done)
        .mockReturnValueOnce(done);

      await handler(makeAuthRequest({ body: 'x' }), mockResponse());
      mockList.mockResolvedValueOnce(THREE_BLOBS);
      await handler(
        makeAuthRequest({ body: { plots: ['nope'] } }),
        mockResponse(),
      );

      expect(done).toHaveBeenCalledTimes(2);
      expect(done).toHaveBeenNthCalledWith(1, { status: 400 });
      expect(done).toHaveBeenNthCalledWith(2, { status: 400 });
    });
  });

  // ── Only the charts in the shared list ────────────────────
  // A PNG whose name is not in ML_PLOT_GROUPS (a chart pulled from the
  // carousel, or one added in ml/ and not yet listed) can sit in Blob. It is
  // never sent to Claude, so no write-up of it is made or stored.
  describe('only the listed charts', () => {
    const MIXED_LISTING = {
      blobs: [
        makeBlobEntry('ml-plots/latest/correlations.png'),
        makeBlobEntry('ml-plots/latest/flow_q1_distributions.png'),
        makeBlobEntry('ml-plots/latest/timeline.png'),
        makeBlobEntry('ml-plots/latest/nope_mt_agreement.png'),
        makeBlobEntry('ml-plots/latest/readme.txt'),
      ],
    };

    it('calls Claude and upserts only the listed charts when no body names any', async () => {
      mockList.mockResolvedValueOnce(MIXED_LISTING);
      mockDbFn.mockResolvedValueOnce([{ findings: { eda: {} } }]);
      mockDbFn.mockResolvedValue([]);
      mockBlobGet.mockImplementation(async () => makeBlobGetResult());
      mockStream.mockImplementation(() =>
        mockStreamReturn(makeFinalMessage('{"what_it_means":"ok"}')),
      );
      const res = mockResponse();

      await handler(makeAuthRequest(), res);

      expect(plotsSentToClaude().sort()).toEqual(['correlations', 'timeline']);
      expect(mockBlobGet.mock.calls.map((call) => call[0]).sort()).toEqual([
        'ml-plots/latest/correlations.png',
        'ml-plots/latest/timeline.png',
      ]);
      // The findings read, then one upsert per listed chart and none more.
      expect(mockDbFn).toHaveBeenCalledTimes(3);
      expect(
        mockDbFn.mock.calls
          .slice(1)
          .map((call) => call[1] as string)
          .sort(),
      ).toEqual(['correlations', 'timeline']);
      // The progress counts the charts that run, not the PNGs in the listing.
      const chunks = ndjson(res);
      expect(
        chunks
          .filter((c) => c.status === 'done')
          .map((c) => c.progress)
          .sort(),
      ).toEqual(['1/2', '2/2']);
      expect(chunks.at(-1)).toMatchObject({ analyzed: 2, failed: [] });
      expect(res._status).toBe(200);
    });

    it('400s a body naming an unlisted chart that has a PNG, before any Claude call', async () => {
      mockList.mockResolvedValueOnce(MIXED_LISTING);
      const res = mockResponse();

      await handler(
        makeAuthRequest({ body: { plots: ['flow_q1_distributions'] } }),
        res,
      );

      expect(res._status).toBe(400);
      expect(res._chunks).toHaveLength(1);
      expect(JSON.parse(res._chunks[0]!)).toEqual({
        error: 'Unknown plot',
        plots: ['flow_q1_distributions'],
      });
      expect(mockStream).not.toHaveBeenCalled();
      expect(mockBlobGet).not.toHaveBeenCalled();
      expect(mockDbFn).not.toHaveBeenCalled();
    });

    it('names only the unlisted and the missing plots when the body mixes them with listed ones', async () => {
      mockList.mockResolvedValueOnce(MIXED_LISTING);
      const res = mockResponse();

      await handler(
        makeAuthRequest({
          body: {
            plots: [
              'timeline',
              'flow_q1_distributions',
              'correlations',
              'nope',
              'flow_q1_distributions',
            ],
          },
        }),
        res,
      );

      expect(res._status).toBe(400);
      expect(res._chunks).toHaveLength(1);
      expect(JSON.parse(res._chunks[0]!)).toEqual({
        error: 'Unknown plot',
        plots: ['flow_q1_distributions', 'nope'],
      });
      expect(mockStream).not.toHaveBeenCalled();
      expect(mockDbFn).not.toHaveBeenCalled();
    });

    it('answers analyzed 0 with the no-listed-plot message, logs the skipped names and calls nothing when every PNG is unlisted', async () => {
      mockList.mockResolvedValueOnce({
        blobs: [
          makeBlobEntry('ml-plots/latest/flow_q1_distributions.png'),
          makeBlobEntry('ml-plots/latest/readme.txt'),
          makeBlobEntry('ml-plots/latest/nope_mt_agreement.png'),
        ],
      });
      const res = mockResponse();

      await handler(makeAuthRequest(), res);

      expect(res._status).toBe(200);
      expect(ndjson(res).at(-1)).toMatchObject({
        analyzed: 0,
        failed: [],
        message: NO_LISTED_PLOT_MESSAGE,
      });
      // Names only: the skipped PNGs' names, never their paths or URLs.
      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(
        { skipped: ['flow_q1_distributions', 'nope_mt_agreement'] },
        expect.stringContaining('unlisted'),
      );
      expect(mockStream).not.toHaveBeenCalled();
      expect(mockBlobGet).not.toHaveBeenCalled();
      expect(mockDbFn).not.toHaveBeenCalled();
    });

    it('gives an empty listing the same message and logs no skipped names', async () => {
      mockList.mockResolvedValueOnce({ blobs: [] });
      const res = mockResponse();

      await handler(makeAuthRequest(), res);

      expect(ndjson(res).at(-1)).toMatchObject({
        analyzed: 0,
        message: NO_LISTED_PLOT_MESSAGE,
      });
      expect(logger.info).not.toHaveBeenCalled();
    });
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
      blobs: [makeBlobEntry('ml-plots/latest/cone_consumption.png')],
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
    const reason = 'Blob not found: ml-plots/latest/cone_consumption.png';
    expect(finalChunk.analyzed).toBe(0);
    expect(finalChunk.failed).toEqual([`cone_consumption: ${reason}`]);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: reason }),
      plotTag('cone_consumption'),
    );
  });

  // ── Concurrent plot fails ─────────────────────────────────
  it('handles failure in concurrent plots', async () => {
    mockList.mockResolvedValueOnce({
      blobs: [
        makeBlobEntry('ml-plots/latest/timeline.png'),
        makeBlobEntry('ml-plots/latest/day_of_week.png'),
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
    const blobError = new Error('blob network error');
    mockBlobGet.mockRejectedValueOnce(blobError);

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const finalChunk = chunks.at(-1);
    expect(finalChunk.analyzed).toBe(1);
    expect(finalChunk.failed).toEqual(['day_of_week: blob network error']);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      blobError,
      plotTag('day_of_week'),
    );
  });

  // ── Top-level try/catch ───────────────────────────────────
  it('returns error via NDJSON when list() throws', async () => {
    const listError = new Error('Blob store offline');
    mockList.mockRejectedValueOnce(listError);

    const req = makeAuthRequest();
    const res = mockResponse();
    await handler(req, res);

    const chunks = res._chunks
      .filter((c) => !c.includes('"ping"'))
      .map((c) => JSON.parse(c));
    const errorChunk = chunks.at(-1);
    expect(errorChunk.error).toBe('Plot analysis failed');
    expect(errorChunk.message).toBe('Blob store offline');
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      { err: listError },
      'Plot analysis endpoint error',
    );
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(listError);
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
        makeBlobEntry('ml-plots/latest/timeline.png'),
        makeBlobEntry('ml-plots/latest/gex_vs_range.png'),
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
    expect(finalChunk.failed).toContain('gex_vs_range: string rejection');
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
    // still hold their PNGs until the owner's refresh. They are not in
    // ML_PLOT_GROUPS, so analyze-plots skips them and they get no section.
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

    // Every listed plot, and the sections its analysis reads. The two results
    // eda.py still writes (flow_reliability, top_range_predictors) live under
    // `eda`.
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
      // The table covers the listed charts and nothing else; slicesSentFor
      // then checks that all of them were analyzed.
      expect(plots).toHaveLength(PUBLIC_ML_PLOT_NAMES.size);
      expect([...plots].sort()).toEqual([...PUBLIC_ML_PLOT_NAMES].sort());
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

    // These once got the `dataset` section from a fallback. A PNG that is not
    // listed now gets no analysis at all, so no findings slice is read for it.
    it('skips an unlisted PNG, a pulled plot or a stale blob, with no findings read and no Claude call', async () => {
      const unlisted = [
        ...PULLED_PLOTS,
        'phase2_shap',
        'flow_q1_distributions',
      ];
      mockList.mockResolvedValueOnce({
        blobs: unlisted.map((p) => makeBlobEntry(`ml-plots/latest/${p}.png`)),
      });
      const res = mockResponse();

      await handler(makeAuthRequest(), res);

      expect(JSON.parse(res._chunks.at(-1)!)).toMatchObject({
        analyzed: 0,
        failed: [],
      });
      expect(mockStream).not.toHaveBeenCalled();
      expect(mockBlobGet).not.toHaveBeenCalled();
      expect(mockDbFn).not.toHaveBeenCalled();
    });
  });

  // ── One plot, one reply: what is stored, logged and reported ─
  describe('one plot, one Claude reply', () => {
    interface FinalChunk {
      analyzed: number;
      failed: string[];
      duration_ms: number;
    }

    /**
     * Runs the handler over a single plot whose Claude reply is `reply`, with
     * the findings query answering `findingsRows` and the upsert answering [].
     * A `reply` that is not JSON is retried once; `retryReply` answers that call.
     */
    async function runOnePlot(
      reply: unknown,
      opts: {
        pathname?: string;
        findingsRows?: unknown[];
        retryReply?: unknown;
      } = {},
    ) {
      const {
        pathname = 'ml-plots/latest/correlations.png',
        findingsRows = [],
        retryReply,
      } = opts;
      mockList.mockResolvedValueOnce({ blobs: [makeBlobEntry(pathname)] });
      mockDbFn.mockResolvedValueOnce(findingsRows);
      // A retry reads the PNG again, so each read gets its own stream.
      mockBlobGet.mockImplementation(async () => makeBlobGetResult());
      for (const message of [reply, retryReply]) {
        if (message === undefined) continue;
        mockStream.mockReturnValueOnce({
          finalMessage: vi.fn().mockResolvedValue(message),
        });
      }
      mockDbFn.mockResolvedValueOnce([]); // the upsert

      const res = mockResponse();
      await handler(makeAuthRequest(), res);
      const chunks = res._chunks
        .filter((c) => !c.includes('"ping"'))
        .map((c) => JSON.parse(c) as Record<string, unknown>);
      return { res, chunks, final: chunks.at(-1) as unknown as FinalChunk };
    }

    /** The JSON text bound as `analysis` in the upsert, the handler's 2nd query. */
    function storedAnalysis(): unknown {
      return mockDbFn.mock.calls[1]?.[3];
    }

    function textSentToClaude(): string {
      const request = mockStream.mock.calls[0]![0] as {
        messages: { content: { text: string }[] }[];
      };
      return request.messages[0]!.content[0]!.text;
    }

    it.each([
      [
        // Braces after the closing fence tell the two readings apart: the
        // fence body is {"a":"b"}, while first-{-to-last-} would not parse.
        'a fence with no newline after its opener',
        'pre ```{"a":"b"}``` and a {note}',
        '{"a":"b"}',
      ],
      [
        'an unterminated fence, read from its braces',
        'pre ```json\n{"a":1}',
        '{"a":1}',
      ],
    ])('stores the object from %s', async (_label, text, stored) => {
      const { final } = await runOnePlot(makeFinalMessage(text));

      expect(final).toMatchObject({ analyzed: 1, failed: [] });
      expect(storedAnalysis()).toBe(stored);
    });

    it.each([
      ['no braces at all', 'no json here'],
      ['a closing brace before its opening one', '} then {'],
    ])(
      'records a failed plot, writes nothing and reports it when the reply has %s',
      async (_label, text) => {
        const { final } = await runOnePlot(makeFinalMessage(text), {
          retryReply: makeFinalMessage(text),
        });

        expect(final.analyzed).toBe(0);
        expect(final.failed).toHaveLength(1);
        // The reply itself is what failed to parse, not an empty cut of it.
        expect(final.failed[0]).toContain(`"${text}" is not valid JSON`);
        // Only the findings read ran: no upsert for a plot that did not parse.
        expect(mockDbFn).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.any(SyntaxError),
          plotTag('correlations'),
        );
      },
    );

    it.each([
      ['no content', { usage: {} }],
      ['a text block with no text', { content: [{ type: 'text' }], usage: {} }],
      [
        'a thinking block and no text',
        { content: [{ type: 'thinking', thinking: 'hmm' }], usage: {} },
      ],
    ])('records a failed plot when the reply has %s', async (_label, reply) => {
      const { final } = await runOnePlot(reply, { retryReply: reply });

      expect(final.analyzed).toBe(0);
      expect(final.failed).toHaveLength(1);
      expect(final.failed[0]).toMatch(/JSON/);
      expect(mockDbFn).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    });

    it('joins the text blocks and skips a thinking block', async () => {
      const { final } = await runOnePlot({
        content: [
          { type: 'thinking', thinking: 'weighing the plot' },
          { type: 'text', text: '{"k":"ab' },
          { type: 'text', text: 'cd"}' },
        ],
        usage: {},
      });

      expect(final).toMatchObject({ analyzed: 1, failed: [] });
      expect(storedAnalysis()).toBe('{"k":"abcd"}');
    });

    it.each([
      [
        'all four counters present',
        {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation_input_tokens: 10,
          cache_read_input_tokens: 5,
        },
        { input: 100, output: 50, cacheWrite: 10, cacheRead: 5 },
      ],
      [
        'null cache counters, as the API reports them with caching unused',
        {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
        },
        { input: 100, output: 50, cacheWrite: 0, cacheRead: 0 },
      ],
      [
        'no counters at all',
        {},
        { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
      ],
    ])('logs the usage with %s', async (_label, usage, expected) => {
      await runOnePlot({
        content: [{ type: 'text', text: '{"a":1}' }],
        usage,
      });

      expect(logger.info).toHaveBeenCalledWith(
        { plot: 'correlations', model: expect.any(String), ...expected },
        'plot analysis usage',
      );
    });

    it.each([
      ['no findings row', [], 'No findings data available.'],
      [
        'a findings row with none of the plot sections',
        [{ findings: { other: 1 } }],
        'No relevant findings section for this plot.',
      ],
    ])(
      'tells Claude the data is missing when there is %s',
      async (_label, findingsRows, expected) => {
        await runOnePlot(makeFinalMessage('{"a":1}'), { findingsRows });

        expect(textSentToClaude()).toBe(
          `Analyze the plot: correlations\n\n<underlying_data>\n${expected}\n</underlying_data>`,
        );
      },
    );

    it.each([
      ['ml-plots/latest/correlations.png', 'correlations'],
      ['nested/ml-plots/latest/timeline.png', 'timeline'],
      ['stationarity.png', 'stationarity'],
    ])(
      'names the plot from the last path segment of %s',
      async (pathname, plot) => {
        const { chunks } = await runOnePlot(makeFinalMessage('{"a":1}'), {
          pathname,
        });

        expect(mockBlobGet).toHaveBeenCalledWith(
          `ml-plots/latest/${plot}.png`,
          {
            access: 'private',
          },
        );
        expect(chunks[0]).toEqual({ plot, status: 'done', progress: '1/1' });
      },
    );

    it('records a non-Error failure of the first plot by its text, and reports it', async () => {
      mockList.mockResolvedValueOnce({
        blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
      });
      mockDbFn.mockResolvedValueOnce([]); // no findings
      mockBlobGet.mockRejectedValueOnce('blob exploded');

      const res = mockResponse();
      await handler(makeAuthRequest(), res);

      const final = JSON.parse(res._chunks.at(-1)!) as FinalChunk;
      expect(final.analyzed).toBe(0);
      expect(final.failed).toEqual(['correlations: blob exploded']);
      expect(logger.error).toHaveBeenCalledWith(
        { err: 'blob exploded', plot: 'correlations' },
        'First plot analysis failed',
      );
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(
        'blob exploded',
        plotTag('correlations'),
      );
    });

    // JSON.parse's SyntaxError is the only failure that gets a second call. A
    // parallel plot retries in place; the first plot holds every other one up,
    // so its retry waits for the batch.
    describe('a reply that is not JSON', () => {
      const NOT_JSON = 'no json here';
      const GOOD = '{"what_it_means":"ok"}';

      afterEach(() => {
        vi.useRealTimers();
      });

      /** Lists `plots`, with no findings, a fresh PNG per read, clean upserts. */
      function arrange(...plots: string[]) {
        mockList.mockResolvedValueOnce({
          blobs: plots.map((p) => makeBlobEntry(`ml-plots/latest/${p}.png`)),
        });
        mockDbFn.mockResolvedValue([]);
        mockBlobGet.mockImplementation(async () => makeBlobGetResult());
      }

      function reply(text: string) {
        return mockStreamReturn(makeFinalMessage(text));
      }

      /** A call that answers `text` after `ms` on the faked clock. */
      function replyAfter(ms: number, text: string) {
        return {
          finalMessage: vi.fn(async () => {
            vi.setSystemTime(Date.now() + ms);
            return makeFinalMessage(text);
          }),
        };
      }

      function rejects(error: Error) {
        return { finalMessage: vi.fn().mockRejectedValue(error) };
      }

      /** The plot name bound in each upsert, sorted. */
      function storedPlots(): unknown[] {
        return mockDbFn.mock.calls
          .slice(1) // the findings read
          .map((call) => call[1] as string)
          .sort();
      }

      it('retries once when the first reply is not JSON, then saves the plot', async () => {
        const { final } = await runOnePlot(makeFinalMessage(NOT_JSON), {
          retryReply: makeFinalMessage(GOOD),
        });

        expect(final).toMatchObject({ analyzed: 1, failed: [] });
        expect(mockStream).toHaveBeenCalledTimes(2);
        // The findings read, then one upsert.
        expect(mockDbFn).toHaveBeenCalledTimes(2);
        expect(storedAnalysis()).toBe(GOOD);
        expect(Sentry.captureException).not.toHaveBeenCalled();
        // The warning is the only record of what was wrong with the first reply.
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          {
            plot: 'correlations',
            err: expect.objectContaining({
              name: 'SyntaxError',
              message: expect.stringContaining(NOT_JSON),
            }),
          },
          'Plot reply was not JSON; retrying',
        );
      });

      it('retries the first plot inside the batch, not before it', async () => {
        arrange('correlations', 'timeline');
        mockStream
          .mockReturnValueOnce(reply(NOT_JSON))
          .mockImplementation(() => reply(GOOD));
        const res = mockResponse();

        await handler(makeAuthRequest(), res);

        expect(plotsSentToClaude()).toEqual([
          'correlations',
          'timeline',
          'correlations',
        ]);
        expect(storedPlots()).toEqual(['correlations', 'timeline']);
        expect(ndjson(res).at(-1)).toMatchObject({ analyzed: 2, failed: [] });
        expect(Sentry.captureException).not.toHaveBeenCalled();
      });

      it('captures once with the plot name when both replies are bad', async () => {
        const { final } = await runOnePlot(makeFinalMessage(NOT_JSON), {
          retryReply: makeFinalMessage(NOT_JSON),
        });

        expect(mockStream).toHaveBeenCalledTimes(2);
        expect(final.analyzed).toBe(0);
        expect(final.failed).toEqual([
          expect.stringMatching(/^correlations: .*is not valid JSON$/),
        ]);
        expect(mockDbFn).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.any(SyntaxError),
          plotTag('correlations'),
        );
      });

      it('does not retry when too little time is left', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        arrange('correlations');
        mockStream.mockReturnValueOnce(replyAfter(700_000, NOT_JSON));
        const res = mockResponse();

        await handler(makeAuthRequest(), res);

        expect(mockStream).toHaveBeenCalledTimes(1);
        expect(logger.warn).not.toHaveBeenCalled();
        expect(ndjson(res).at(-1)).toMatchObject({ analyzed: 0 });
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.any(SyntaxError),
          plotTag('correlations'),
        );
      });

      // The run has maxDuration (780 s) from its start, and a retry needs the
      // failed call's duration again plus 60 s.
      it.each<[string, number, number, number]>([
        ['just enough time', 360_000, 2, 1],
        ['1 ms too little', 360_001, 1, 0],
      ])(
        'needs the failed call plus 60 s left to retry (%s)',
        async (_label, callMs, calls, analyzed) => {
          vi.useFakeTimers({ toFake: ['Date'] });
          arrange('correlations');
          mockStream
            .mockReturnValueOnce(replyAfter(callMs, NOT_JSON))
            .mockReturnValueOnce(reply(GOOD));
          const res = mockResponse();

          await handler(makeAuthRequest(), res);

          expect(mockStream).toHaveBeenCalledTimes(calls);
          expect(ndjson(res).at(-1)).toMatchObject({ analyzed });
        },
      );

      it('retries a parallel plot once, and saves it', async () => {
        arrange('correlations', 'timeline');
        mockStream
          .mockReturnValueOnce(reply(GOOD))
          .mockReturnValueOnce(reply(NOT_JSON))
          .mockReturnValueOnce(reply(GOOD));
        const res = mockResponse();

        await handler(makeAuthRequest(), res);

        expect(plotsSentToClaude()).toEqual([
          'correlations',
          'timeline',
          'timeline',
        ]);
        expect(storedPlots()).toEqual(['correlations', 'timeline']);
        expect(ndjson(res).at(-1)).toMatchObject({ analyzed: 2, failed: [] });
        expect(Sentry.captureException).not.toHaveBeenCalled();
      });

      it('retries and tags a failure on a parallel plot', async () => {
        arrange('correlations', 'timeline');
        mockStream
          .mockReturnValueOnce(reply(GOOD))
          .mockReturnValueOnce(reply(NOT_JSON))
          .mockReturnValueOnce(reply(NOT_JSON));
        const res = mockResponse();

        await handler(makeAuthRequest(), res);

        expect(mockStream).toHaveBeenCalledTimes(3);
        expect(storedPlots()).toEqual(['correlations']);
        expect(ndjson(res).at(-1)).toMatchObject({
          analyzed: 1,
          failed: [expect.stringMatching(/^timeline: .*is not valid JSON$/)],
        });
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.any(SyntaxError),
          plotTag('timeline'),
        );
      });

      it("counts the first plot's time against a parallel plot's retry", async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        arrange('correlations', 'timeline');
        // 180 s are left after both calls, and the retry needs 260 s.
        mockStream
          .mockReturnValueOnce(replyAfter(400_000, GOOD))
          .mockReturnValueOnce(replyAfter(200_000, NOT_JSON));

        await handler(makeAuthRequest(), mockResponse());

        expect(mockStream).toHaveBeenCalledTimes(2);
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.any(SyntaxError),
          plotTag('timeline'),
        );
      });

      // SDK errors are left to the client's maxRetries. A SyntaxError from
      // inside the SDK is not the reply failing to parse.
      it.each<[string, Error]>([
        ['an API error', new Error('upstream 529')],
        ['a SyntaxError of its own', new SyntaxError('bad stream event')],
      ])(
        'does not retry a call that rejects with %s',
        async (_label, error) => {
          arrange('correlations');
          mockStream.mockReturnValueOnce(rejects(error));
          const res = mockResponse();

          await handler(makeAuthRequest(), res);

          expect(mockStream).toHaveBeenCalledTimes(1);
          expect(ndjson(res).at(-1)).toMatchObject({
            analyzed: 0,
            failed: [`correlations: ${error.message}`],
          });
          expect(Sentry.captureException).toHaveBeenCalledTimes(1);
          expect(Sentry.captureException).toHaveBeenCalledWith(
            error,
            plotTag('correlations'),
          );
        },
      );

      it("reports the retry's own error when the retried call rejects", async () => {
        const error = new Error('upstream 529');
        arrange('correlations');
        mockStream
          .mockReturnValueOnce(reply(NOT_JSON))
          .mockReturnValueOnce(rejects(error));
        const res = mockResponse();

        await handler(makeAuthRequest(), res);

        expect(ndjson(res).at(-1)).toMatchObject({
          analyzed: 0,
          failed: ['correlations: upstream 529'],
        });
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(
          error,
          plotTag('correlations'),
        );
      });
    });
  });

  // ── Two plots: the second fails after the first was stored ─
  // Two listed plots: the first is analyzed and stored, the second fails at
  // its own step. The run goes on, the failure is named in `failed`, the
  // failed plot is left out of `analyzed` and the done lines, and the error
  // reaches Sentry and the log.
  describe('a second plot that fails after the first was stored', () => {
    const TWO_PLOTS = {
      blobs: [
        makeBlobEntry('ml-plots/latest/correlations.png'),
        makeBlobEntry('ml-plots/latest/timeline.png'),
      ],
    };

    function expectSecondPlotFailed(
      res: ReturnType<typeof mockResponse>,
      error: Error,
    ) {
      const chunks = ndjson(res);
      expect(chunks.at(-1)).toMatchObject({
        analyzed: 1,
        failed: [`timeline: ${error.message}`],
      });
      expect(
        chunks.filter((c) => c.status === 'done').map((c) => c.plot),
      ).toEqual(['correlations']);
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(
        error,
        plotTag('timeline'),
      );
      expect(logger.error).toHaveBeenCalledWith(
        { err: error, plot: 'timeline' },
        'Plot analysis failed',
      );
    }

    it('records a rejected upsert as a failed plot, and reports it', async () => {
      const dbError = new Error('connection lost');
      mockList.mockResolvedValueOnce(TWO_PLOTS);
      mockDbFn
        .mockResolvedValueOnce([]) // the findings read
        .mockResolvedValueOnce([]) // correlations' upsert
        .mockRejectedValueOnce(dbError); // timeline's upsert
      mockBlobGet.mockImplementation(async () => makeBlobGetResult());
      mockStream.mockImplementation(() =>
        mockStreamReturn(makeFinalMessage('{"a":1}')),
      );
      const res = mockResponse();

      await handler(makeAuthRequest(), res);

      // Both plots reached the upsert; only one of them was stored.
      expect(mockDbFn).toHaveBeenCalledTimes(3);
      expectSecondPlotFailed(res, dbError);
    });

    it('records a rejected Claude call as a failed plot, writes nothing for it and reports it', async () => {
      const claudeError = new Error('upstream 529');
      mockList.mockResolvedValueOnce(TWO_PLOTS);
      mockDbFn.mockResolvedValueOnce([]).mockResolvedValue([]);
      mockBlobGet.mockImplementation(async () => makeBlobGetResult());
      mockStream
        .mockReturnValueOnce(mockStreamReturn(makeFinalMessage('{"a":1}')))
        .mockReturnValueOnce({
          finalMessage: vi.fn().mockRejectedValue(claudeError),
        });
      const res = mockResponse();

      await handler(makeAuthRequest(), res);

      expect(mockStream).toHaveBeenCalledTimes(2);
      // The findings read and the first plot's upsert; nothing for the second.
      expect(mockDbFn).toHaveBeenCalledTimes(2);
      expectSecondPlotFailed(res, claudeError);
    });
  });

  // ── Keepalive pings ───────────────────────────────────────
  describe('keepalive pings', () => {
    const PING = '{"ping":true}\n';

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Starts a one-plot run whose Claude reply stays open until `release()`. */
    async function startHeldRun(res: ReturnType<typeof mockResponse>) {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      let release = () => {};
      const held = new Promise<unknown>((resolve) => {
        release = () => resolve(makeFinalMessage('{"a":1}'));
      });
      mockList.mockResolvedValueOnce({
        blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
      });
      mockDbFn.mockResolvedValueOnce([]).mockResolvedValue([]);
      mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());
      mockStream.mockReturnValueOnce({
        finalMessage: vi.fn().mockReturnValue(held),
      });

      const run = handler(makeAuthRequest(), res);
      // Let the run reach Claude without moving the fake clock: waitFor would
      // advance it, and a 0 ms tick only yields to the event loop.
      for (let i = 0; i < 50 && mockStream.mock.calls.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(mockStream).toHaveBeenCalledTimes(1);
      return { run, release };
    }

    it('writes a ping every 25 s while a plot is in flight, then stops when the run ends', async () => {
      const res = mockResponse();
      const { run, release } = await startHeldRun(res);

      await vi.advanceTimersByTimeAsync(24_999);
      expect(res._chunks).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(res._chunks).toEqual([PING]);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(res._chunks).toEqual([PING, PING]);

      release();
      await run;
      const written = res._chunks.length;
      expect(JSON.parse(res._chunks.at(-1)!)).toMatchObject({
        analyzed: 1,
        failed: [],
      });

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(res._chunks).toHaveLength(written);
    });

    it('swallows a ping written to a response that has closed, and the run still finishes', async () => {
      const res = mockResponse();
      const write = vi.fn((chunk: string) => {
        if (chunk.includes('"ping"')) throw new Error('socket closed');
        res._chunks.push(chunk);
        return true;
      });
      res.write = write as unknown as typeof res.write;
      const { run, release } = await startHeldRun(res);

      // A throw that escaped the interval callback would reject this.
      await vi.advanceTimersByTimeAsync(25_000);
      expect(write).toHaveBeenCalledWith(PING);

      release();
      await run;
      expect(JSON.parse(res._chunks.at(-1)!)).toMatchObject({
        analyzed: 1,
        failed: [],
      });
    });

    // A timer left running keeps writing to a finished response for as long as
    // the instance lives, so every way out of the handler must clear it.
    it.each<[string, () => unknown, unknown?]>([
      [
        'no plots are found',
        () => mockList.mockResolvedValueOnce({ blobs: [] }),
      ],
      ['the body is malformed', () => undefined, { plots: [] }],
      [
        'a named plot has no PNG',
        () =>
          mockList.mockResolvedValueOnce({
            blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
          }),
        { plots: ['nope'] },
      ],
      [
        'listing the blobs throws',
        () => mockList.mockRejectedValueOnce(new Error('Blob store offline')),
      ],
      [
        'the run completes',
        () => {
          mockList.mockResolvedValueOnce({
            blobs: [makeBlobEntry('ml-plots/latest/correlations.png')],
          });
          mockDbFn.mockResolvedValue([]);
          mockBlobGet.mockResolvedValueOnce(makeBlobGetResult());
          mockStream.mockReturnValueOnce(
            mockStreamReturn(makeFinalMessage('{"a":1}')),
          );
        },
      ],
    ])('clears the keepalive timer when %s', async (_label, arrange, body) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      arrange();

      await handler(makeAuthRequest({ body }), mockResponse());

      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
