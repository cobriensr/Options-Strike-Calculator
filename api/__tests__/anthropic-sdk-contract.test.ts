// @vitest-environment node

/**
 * Contract test for the real @anthropic-ai/sdk (docs/superpowers/specs/
 * 2026-12-02-anthropic-sdk-1x-upgrade-design.md, Design 3).
 *
 * Every other Anthropic test in this repo mocks the SDK or hands in a stub
 * client, so none of them sees what goes on the wire, how an HTTP response
 * becomes an error class, or how real SSE events accumulate. This one runs the
 * real SDK against a loopback `http.createServer` (src/__tests__/setup.ts
 * allows loopback and blocks everything else) and pins:
 *
 *   - the request: path, auth, API version, body shape;
 *   - the stream: SSE events -> text, usage, cache hit, stop reason, tool input;
 *   - the errors: status -> class mapping, and what runCachedAnthropicCall does
 *     with each (rethrow vs fall back to the second model).
 *
 * Only the logger and Sentry are mocked, at their module boundaries.
 */

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  ANTHROPIC_CLIENT_DEFAULTS,
  runCachedAnthropicCall,
} from '../_lib/anthropic-call.js';
import { Sentry, metrics } from '../_lib/sentry.js';

vi.mock('../_lib/sentry.js', () => ({
  metrics: { increment: vi.fn(), anthropicCache: vi.fn() },
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// ---------------------------------------------------------------------------
// Loopback server: records each request, answers from a queue of replies.
// ---------------------------------------------------------------------------

interface RecordedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

type SseEvent = Record<string, unknown> & { type: string };

type Reply =
  | { kind: 'json'; status: number; body: unknown; requestId?: string }
  | { kind: 'sse'; events: SseEvent[] }
  /** Sends `events`, then destroys the socket mid-response. */
  | { kind: 'sse-drop'; events: SseEvent[] }
  /** Destroys the socket before any status line or header goes out. */
  | { kind: 'drop-before-response' }
  /** A 200 SSE stream whose one event carries data that is not JSON. */
  | { kind: 'sse-garbage' };

const requests: RecordedRequest[] = [];
const replies: Reply[] = [];
let server: Server;
let baseURL = '';

function sseBody(events: SseEvent[]): string {
  return events
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join('');
}

function respond(res: ServerResponse, reply: Reply | undefined): void {
  if (reply === undefined) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: 'test server: no queued reply' },
      }),
    );
    return;
  }
  if (reply.kind === 'drop-before-response') {
    res.destroy();
    return;
  }
  if (reply.kind === 'json') {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (reply.requestId) headers['request-id'] = reply.requestId;
    res.writeHead(reply.status, headers);
    res.end(JSON.stringify(reply.body));
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  });
  if (reply.kind === 'sse') {
    res.end(sseBody(reply.events));
  } else if (reply.kind === 'sse-drop') {
    res.write(sseBody(reply.events), () => res.destroy());
  } else {
    res.end('event: message_start\ndata: {this is not json\n\n');
  }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
      });
      respond(res, replies.shift());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  requests.length = 0;
  replies.length = 0;
});

afterEach(() => {
  // A queued reply nobody asked for means the code made fewer calls than the
  // test expects.
  expect(replies).toHaveLength(0);
});

function makeClient(): Anthropic {
  // logLevel 'off' keeps the SDK's own console.error for the malformed-SSE
  // test out of the run output.
  return new Anthropic({
    ...ANTHROPIC_CLIENT_DEFAULTS,
    apiKey: 'k',
    baseURL,
    maxRetries: 0,
    logLevel: 'off',
  });
}

// ---------------------------------------------------------------------------
// Recorded SSE sequences
// ---------------------------------------------------------------------------

function messageStart(model: string): SseEvent {
  return {
    type: 'message_start',
    message: {
      id: 'msg_01Contract',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 1200,
        output_tokens: 1,
        cache_creation_input_tokens: 150,
        cache_read_input_tokens: 3400,
      },
    },
  };
}

/** message_start with cache usage, thinking + signature, text, stop. */
function textSequence(model: string): SseEvent[] {
  return [
    messageStart(model),
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'Weighing the setup. ' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'EqQBCkYIARgCKkD' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'Hello ' },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'world' },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 57 },
    },
    { type: 'message_stop' },
  ];
}

/** A forced-tool reply whose input arrives as input_json_delta fragments. */
function toolSequence(model: string): SseEvent[] {
  return [
    messageStart(model),
    {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'toolu_01Contract',
        name: 'record_result',
        input: {},
      },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"verdict": "g' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: 'o", "size"' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: ': 2}' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 31 },
    },
    { type: 'message_stop' },
  ];
}

function errorReply(
  status: number,
  type: string,
  message = 'contract test failure',
): Reply {
  return {
    kind: 'json',
    status,
    requestId: `req_contract_${status}`,
    body: {
      type: 'error',
      error: { type, message },
      request_id: `req_contract_${status}`,
    },
  };
}

const SYSTEM = [
  {
    type: 'text' as const,
    text: 'stable system prompt',
    cache_control: { type: 'ephemeral' as const, ttl: '1h' as const },
  },
];
const MESSAGES = [{ role: 'user' as const, content: 'hi' }];
const PRIMARY = 'claude-opus-4-7';
const FALLBACK = 'claude-sonnet-4-6';

function call(
  overrides: Partial<Parameters<typeof runCachedAnthropicCall>[0]>,
) {
  return runCachedAnthropicCall({
    client: makeClient(),
    systemBlocks: SYSTEM,
    messages: MESSAGES,
    primaryModel: PRIMARY,
    maxTokens: 128_000,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------

describe('request on the wire', () => {
  it('POSTs to /v1/messages', async () => {
    replies.push({ kind: 'sse', events: textSequence(PRIMARY) });
    await call({});

    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.url).toBe('/v1/messages');
  });

  // The next three are the only checks that differ between 0.102.0 (X-Api-Key,
  // 2023-06-01) and 1.12.0 (Bearer, 2026-10-21).
  it('authenticates with an Authorization: Bearer header', async () => {
    replies.push({ kind: 'sse', events: textSequence(PRIMARY) });
    await call({});

    expect(requests[0]?.headers.authorization).toBe('Bearer k');
  });

  it('sends no x-api-key header', async () => {
    replies.push({ kind: 'sse', events: textSequence(PRIMARY) });
    await call({});

    expect(requests[0]?.headers['x-api-key']).toBeUndefined();
  });

  it('sends anthropic-version 2026-10-21', async () => {
    replies.push({ kind: 'sse', events: textSequence(PRIMARY) });
    await call({});

    expect(requests[0]?.headers['anthropic-version']).toBe('2026-10-21');
  });

  it('forwards the cached system block, adaptive thinking, effort and stream', async () => {
    replies.push({ kind: 'sse', events: textSequence(PRIMARY) });
    await call({ effort: 'medium' });

    const body = requests[0]?.body;
    expect(body?.model).toBe(PRIMARY);
    expect(body?.max_tokens).toBe(128_000);
    expect(body?.stream).toBe(true);
    expect(body?.thinking).toEqual({ type: 'adaptive' });
    expect(body?.output_config).toEqual({ effort: 'medium' });
    expect(body?.system).toEqual([
      {
        type: 'text',
        text: 'stable system prompt',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
    expect(body?.messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('sends no temperature, top_p, top_k, tools or tool_choice by default', async () => {
    replies.push({ kind: 'sse', events: textSequence(PRIMARY) });
    await call({});

    const body = requests[0]?.body ?? {};
    for (const key of [
      'temperature',
      'top_p',
      'top_k',
      'tools',
      'tool_choice',
    ]) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it('turns thinking off when a tool is forced', async () => {
    replies.push({ kind: 'sse', events: toolSequence(PRIMARY) });
    await call({
      tools: [
        {
          name: 'record_result',
          description: 'Record the result.',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      toolChoice: { type: 'tool', name: 'record_result' },
    });

    const body = requests[0]?.body;
    expect(body).not.toHaveProperty('thinking');
    expect(body?.tool_choice).toEqual({ type: 'tool', name: 'record_result' });
  });
});

// ---------------------------------------------------------------------------
// Stream accumulation
// ---------------------------------------------------------------------------

describe('stream accumulation through runCachedAnthropicCall', () => {
  it('turns recorded SSE into text, usage, cacheHit and stopReason', async () => {
    replies.push({ kind: 'sse', events: textSequence(PRIMARY) });
    const onUsage = vi.fn();
    const result = await call({ onUsage });

    expect(result.text).toBe('Hello world');
    expect(result.usage).toEqual({
      input: 1200,
      output: 57,
      cacheRead: 3400,
      cacheWrite: 150,
    });
    expect(result.cacheHit).toBe(true);
    expect(result.stopReason).toBe('end_turn');
    expect(result.modelUsed).toBe(PRIMARY);
    expect(result.toolUseBlocks).toEqual([]);
    expect(onUsage).toHaveBeenCalledWith(result.usage, PRIMARY);
    expect(metrics.anthropicCache).toHaveBeenCalledWith(PRIMARY, true);
  });

  it('joins input_json_delta fragments into toolUseBlocks[0].input', async () => {
    replies.push({ kind: 'sse', events: toolSequence(PRIMARY) });
    const result = await call({
      tools: [
        {
          name: 'record_result',
          description: 'Record the result.',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      toolChoice: { type: 'tool', name: 'record_result' },
    });

    expect(result.toolUseBlocks).toEqual([
      { name: 'record_result', input: { verdict: 'go', size: 2 } },
    ]);
    expect(result.text).toBe('');
    expect(result.stopReason).toBe('tool_use');
  });

  it('rejects with an AnthropicError, not an APIError, when an SSE event is not JSON', async () => {
    replies.push({ kind: 'sse-garbage' });

    const err = await call({}).then(
      () => null,
      (e: unknown) => e,
    );

    // An HTTP 500 is an AnthropicError too (APIError extends it), so also
    // rule out an APIError and a second request.
    expect(err).toBeInstanceOf(Anthropic.AnthropicError);
    expect(err).not.toBeInstanceOf(Anthropic.APIError);
    expect(requests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Errors: HTTP status -> class
// ---------------------------------------------------------------------------

describe('HTTP errors become SDK error classes', () => {
  const cases = [
    [400, 'invalid_request_error', Anthropic.BadRequestError],
    [401, 'authentication_error', Anthropic.AuthenticationError],
    [403, 'permission_error', Anthropic.PermissionDeniedError],
    [429, 'rate_limit_error', Anthropic.RateLimitError],
    [500, 'api_error', Anthropic.InternalServerError],
    // 0.102.0 builds an InternalServerError for 529; 1.12.0 builds an
    // OverloadedError, a subclass of it. Assert the parent class only.
    [529, 'overloaded_error', Anthropic.InternalServerError],
  ] as const;

  it.each(cases)(
    'status %i maps to the expected class with status and request id',
    async (status, type, ErrorClass) => {
      replies.push(errorReply(status, type));

      const err = await makeClient()
        .messages.create({
          model: PRIMARY,
          max_tokens: 16,
          messages: MESSAGES,
        })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).toBeInstanceOf(ErrorClass);
      expect(err).toBeInstanceOf(Anthropic.APIError);
      const apiErr = err as InstanceType<typeof Anthropic.APIError>;
      expect(apiErr.status).toBe(status);
      expect(apiErr.requestID).toBe(`req_contract_${status}`);
      expect(apiErr.message).toContain('contract test failure');
    },
  );
});

// ---------------------------------------------------------------------------
// Errors: what runCachedAnthropicCall does with them
// ---------------------------------------------------------------------------

describe('runCachedAnthropicCall error handling over real HTTP', () => {
  it.each([
    [400, 'invalid_request_error', Anthropic.BadRequestError],
    [401, 'authentication_error', Anthropic.AuthenticationError],
    [403, 'permission_error', Anthropic.PermissionDeniedError],
  ] as const)(
    'rethrows a %i without trying the fallback model',
    async (status, type, ErrorClass) => {
      replies.push(errorReply(status, type));

      await expect(call({ fallbackModel: FALLBACK })).rejects.toBeInstanceOf(
        ErrorClass,
      );

      expect(requests).toHaveLength(1);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(metrics.increment).not.toHaveBeenCalled();
    },
  );

  it.each([
    [429, 'rate_limit_error'],
    [500, 'api_error'],
    [529, 'overloaded_error'],
  ] as const)(
    'falls back to the second model on a %i',
    async (status, type) => {
      replies.push(errorReply(status, type));
      replies.push({ kind: 'sse', events: textSequence(FALLBACK) });

      const result = await call({
        fallbackModel: FALLBACK,
        effort: 'xhigh',
        fallbackEffort: 'high',
        fallbackMaxTokens: 64_000,
      });

      expect(result.modelUsed).toBe(FALLBACK);
      expect(result.text).toBe('Hello world');
      expect(requests).toHaveLength(2);
      expect(requests[0]?.body.model).toBe(PRIMARY);
      expect(requests[0]?.body.output_config).toEqual({ effort: 'xhigh' });
      expect(requests[1]?.body.model).toBe(FALLBACK);
      expect(requests[1]?.body.max_tokens).toBe(64_000);
      expect(requests[1]?.body.output_config).toEqual({ effort: 'high' });
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(metrics.increment).toHaveBeenCalledWith('anthropic.fallback');
    },
  );

  it('rethrows the fallback model error when both models fail', async () => {
    replies.push(errorReply(529, 'overloaded_error'));
    replies.push(errorReply(500, 'api_error'));

    const err = await call({ fallbackModel: FALLBACK }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(Anthropic.InternalServerError);
    expect((err as InstanceType<typeof Anthropic.APIError>).status).toBe(500);
    expect(requests).toHaveLength(2);
  });

  it('retries the fallback model once when its stream is cut mid-response', async () => {
    replies.push(errorReply(529, 'overloaded_error'));
    replies.push({
      kind: 'sse-drop',
      events: textSequence(FALLBACK).slice(0, 4),
    });
    replies.push({ kind: 'sse', events: textSequence(FALLBACK) });

    const result = await call({ fallbackModel: FALLBACK });

    expect(result.modelUsed).toBe(FALLBACK);
    expect(result.text).toBe('Hello world');
    expect(requests).toHaveLength(3);
    expect(requests.map((r) => r.body.model)).toEqual([
      PRIMARY,
      FALLBACK,
      FALLBACK,
    ]);
  });

  it('does not retry the fallback model when its connection drops before any response', async () => {
    replies.push(errorReply(529, 'overloaded_error'));
    replies.push({ kind: 'drop-before-response' });

    const err = await call({ fallbackModel: FALLBACK }).then(
      () => null,
      (e: unknown) => e,
    );

    // The shape on 1.17.0: an APIConnectionError with no HTTP status, whose
    // cause is fetch's `TypeError: fetch failed` (the stream was cut mid-body
    // in the test above, where the cause is `terminated`).
    expect(err).toBeInstanceOf(Anthropic.APIConnectionError);
    expect(err).not.toBeInstanceOf(Anthropic.APIConnectionTimeoutError);
    const connErr = err as InstanceType<typeof Anthropic.APIConnectionError>;
    expect(connErr.status).toBeUndefined();
    expect(connErr.cause).toBeInstanceOf(TypeError);
    expect((connErr.cause as TypeError).message).toBe('fetch failed');
    // The primary call and the fallback call, and no retry of the fallback.
    expect(requests).toHaveLength(2);
  });

  it('surfaces an SSE error event as a status-less APIError', async () => {
    const overloaded: Reply = {
      kind: 'sse',
      events: [
        {
          type: 'error',
          error: { type: 'overloaded_error', message: 'Overloaded' },
        },
      ],
    };
    replies.push(overloaded);
    replies.push(overloaded);

    const err = await call({ fallbackModel: FALLBACK }).then(
      () => null,
      (e: unknown) => e,
    );

    // An HTTP error has a status; this one is built from the stream, so it has
    // none and carries the event's `type` instead. It is a plain APIError, not
    // an APIConnectionError, so analyze.ts shows its `type`.
    expect(err).toBeInstanceOf(Anthropic.APIError);
    expect(err).not.toBeInstanceOf(Anthropic.APIConnectionError);
    const apiErr = err as InstanceType<typeof Anthropic.APIError>;
    expect(apiErr.status).toBeUndefined();
    expect(apiErr.type).toBe('overloaded_error');
    // The primary call fell back, and the fallback's SSE error was not retried:
    // only a cut-off stream earns the retry.
    expect(requests).toHaveLength(2);
  });
});

describe('SDK error class hierarchy', () => {
  it('makes APIConnectionTimeoutError a subclass of APIConnectionError', () => {
    // analyze.ts tests the timeout class before the connection class because
    // of this inheritance. If the SDK drops it, that branch order is moot.
    expect(Anthropic.APIConnectionTimeoutError.prototype).toBeInstanceOf(
      Anthropic.APIConnectionError,
    );
  });
});
