// @vitest-environment node

/**
 * Unit tests for api/_lib/anthropic-call.ts (Phase 1f).
 *
 * Mocks the Anthropic SDK by handing in a stub `client` whose
 * `messages.stream(...)` returns a Promise-returning `finalMessage()`.
 * Avoids using `vi.mock('@anthropic-ai/sdk')` so the BadRequestError /
 * AuthenticationError instanceof checks still work against the real
 * exported classes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import {
  ANTHROPIC_CLIENT_DEFAULTS,
  runCachedAnthropicCall,
} from '../_lib/anthropic-call.js';
import { metrics } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';

vi.mock('../_lib/sentry.js', () => ({
  metrics: { increment: vi.fn(), anthropicCache: vi.fn() },
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

interface MockResponseShape {
  content: Array<{ type: 'text'; text: string }>;
  usage: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  stop_reason?: string | null;
  model?: string;
}

function makeClient(
  responses: Array<MockResponseShape | (() => never)>,
): Anthropic {
  let call = 0;
  return {
    messages: {
      stream: () => ({
        finalMessage: () => {
          const next = responses[call++];
          if (typeof next === 'function') {
            // throws-on-call sentinel
            return Promise.reject(next());
          }
          return Promise.resolve(next);
        },
      }),
    },
  } as unknown as Anthropic;
}

const SYS_BLOCKS = [{ type: 'text' as const, text: 'system prompt' }];
const USER_MSG = [{ role: 'user' as const, content: 'hi' }];

describe('runCachedAnthropicCall', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('happy path: returns text + usage + cacheHit', async () => {
    const client = makeClient([
      {
        content: [{ type: 'text', text: 'hello world' }],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 0,
        },
        stop_reason: 'end_turn',
      },
    ]);

    const result = await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(result.text).toBe('hello world');
    expect(result.usage).toEqual({
      input: 100,
      output: 20,
      cacheRead: 50,
      cacheWrite: 0,
    });
    expect(result.modelUsed).toBe('claude-opus-4-7');
    expect(result.cacheHit).toBe(true);
    expect(result.stopReason).toBe('end_turn');
  });

  it('cacheHit is false when cacheRead is 0', async () => {
    const client = makeClient([
      {
        content: [{ type: 'text', text: 'x' }],
        usage: { cache_read_input_tokens: 0 },
      },
    ]);

    const result = await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(result.cacheHit).toBe(false);
  });

  it('emits metrics.anthropicCache(model, true) on cache hit', async () => {
    const client = makeClient([
      {
        content: [{ type: 'text', text: 'x' }],
        usage: { cache_read_input_tokens: 100 },
      },
    ]);

    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(metrics.anthropicCache).toHaveBeenCalledWith(
      'claude-opus-4-7',
      true,
    );
    // No cache_write means no miss-on-write counter
    expect(metrics.increment).not.toHaveBeenCalledWith(
      'anthropic.cache_miss_on_write',
    );
  });

  it('emits cache_miss_on_write when prefix invalidated (write>0, read=0)', async () => {
    const client = makeClient([
      {
        content: [{ type: 'text', text: 'x' }],
        usage: {
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 500,
        },
      },
    ]);

    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(metrics.anthropicCache).toHaveBeenCalledWith(
      'claude-opus-4-7',
      false,
    );
    expect(metrics.increment).toHaveBeenCalledWith(
      'anthropic.cache_miss_on_write',
    );
  });

  it('falls back to fallbackModel on availability error', async () => {
    const client = makeClient([
      () => {
        throw new Error('Overloaded');
      },
      {
        content: [{ type: 'text', text: 'sonnet response' }],
        usage: {
          input_tokens: 80,
          output_tokens: 15,
        },
      },
    ]);

    const result = await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      fallbackModel: 'claude-sonnet-4-6',
      maxTokens: 1024,
    });

    expect(result.modelUsed).toBe('claude-sonnet-4-6');
    expect(result.text).toBe('sonnet response');
  });

  describe('fallback stream dropped mid-response', () => {
    const OK = {
      content: [{ type: 'text' as const, text: 'third response' }],
      usage: { input_tokens: 5, output_tokens: 2 },
    };

    function clientFailing(fallbackErr: Error) {
      const client = makeClient([
        () => {
          throw new Error('Overloaded');
        },
        () => {
          throw fallbackErr;
        },
        OK,
      ]);
      return { client, stream: vi.spyOn(client.messages, 'stream') };
    }

    const run = (client: Anthropic) =>
      runCachedAnthropicCall({
        client,
        systemBlocks: SYS_BLOCKS,
        messages: USER_MSG,
        primaryModel: 'claude-opus-4-7',
        fallbackModel: 'claude-sonnet-4-6',
        maxTokens: 1024,
      });

    it.each([
      ['a "terminated" error', new Error('terminated')],
      [
        'a cause named SocketError',
        Object.assign(new Error('fetch failed'), {
          cause: Object.assign(new Error('x'), { name: 'SocketError' }),
        }),
      ],
      [
        'a cause that says the other side closed',
        Object.assign(new Error('fetch failed'), {
          cause: new Error('other side closed'),
        }),
      ],
      // SDK 1.17.0 raises a stream cut mid-response as an APIConnectionError
      // whose cause is undici's `TypeError: terminated`.
      [
        'an APIConnectionError caused by TypeError: terminated',
        new Anthropic.APIConnectionError({
          cause: new TypeError('terminated'),
        }),
      ],
    ])('retries the fallback model once after %s', async (_name, err) => {
      const { client, stream } = clientFailing(err);

      const result = await run(client);

      expect(result.text).toBe('third response');
      expect(result.modelUsed).toBe('claude-sonnet-4-6');
      expect(stream).toHaveBeenCalledTimes(3);
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ fallbackModel: 'claude-sonnet-4-6' }),
        'Anthropic fallback stream terminated mid-response — retrying once',
      );
    });

    it.each([
      ['an error that is not a dropped stream', new Error('boom')],
      [
        'a cause that is not a dropped socket',
        Object.assign(new Error('fetch failed'), {
          cause: new Error('certificate expired'),
        }),
      ],
      [
        'a cause that is not an Error',
        Object.assign(new Error('fetch failed'), {
          cause: 'other side closed',
        }),
      ],
      [
        'an APIConnectionError whose request never got a response',
        new Anthropic.APIConnectionError({
          cause: new TypeError('fetch failed'),
        }),
      ],
      [
        'an APIConnectionTimeoutError',
        new Anthropic.APIConnectionTimeoutError(),
      ],
    ])('rethrows %s without a second fallback call', async (_name, err) => {
      const { client, stream } = clientFailing(err);

      await expect(run(client)).rejects.toBe(err);

      expect(stream).toHaveBeenCalledTimes(2);
      expect(logger.info).not.toHaveBeenCalledWith(
        expect.anything(),
        'Anthropic fallback stream terminated mid-response — retrying once',
      );
    });

    it('retries once only: rethrows the second cut without a third fallback call', async () => {
      const cut = () =>
        new Anthropic.APIConnectionError({
          cause: new TypeError('terminated'),
        });
      const firstCut = cut();
      const secondCut = cut();
      const client = makeClient([
        () => {
          throw new Error('Overloaded');
        },
        () => {
          throw firstCut;
        },
        () => {
          throw secondCut;
        },
        OK,
      ]);
      const stream = vi.spyOn(client.messages, 'stream');

      await expect(run(client)).rejects.toBe(secondCut);

      // The primary call, the fallback, and one retry: never a fourth.
      expect(stream).toHaveBeenCalledTimes(3);
    });
  });

  it('does NOT fall back on BadRequestError (rethrows)', async () => {
    const client = makeClient([
      () => {
        throw new Anthropic.BadRequestError(
          400,
          { error: { type: 'invalid_request_error', message: 'bad' } },
          'bad input',
          new Headers(),
        );
      },
    ]);

    await expect(
      runCachedAnthropicCall({
        client,
        systemBlocks: SYS_BLOCKS,
        messages: USER_MSG,
        primaryModel: 'claude-opus-4-7',
        fallbackModel: 'claude-sonnet-4-6',
        maxTokens: 1024,
      }),
    ).rejects.toThrow();
  });

  it('does NOT fall back on AuthenticationError', async () => {
    const client = makeClient([
      () => {
        throw new Anthropic.AuthenticationError(
          401,
          { error: { type: 'authentication_error', message: 'no key' } },
          'no key',
          new Headers(),
        );
      },
    ]);

    await expect(
      runCachedAnthropicCall({
        client,
        systemBlocks: SYS_BLOCKS,
        messages: USER_MSG,
        primaryModel: 'claude-opus-4-7',
        fallbackModel: 'claude-sonnet-4-6',
        maxTokens: 1024,
      }),
    ).rejects.toThrow();
  });

  it('rethrows the primary error when no fallbackModel is provided', async () => {
    const client = makeClient([
      () => {
        throw new Error('Overloaded');
      },
    ]);

    await expect(
      runCachedAnthropicCall({
        client,
        systemBlocks: SYS_BLOCKS,
        messages: USER_MSG,
        primaryModel: 'claude-opus-4-7',
        maxTokens: 1024,
      }),
    ).rejects.toThrow(/Overloaded/);
  });

  it('invokes onUsage with usage stats and modelUsed', async () => {
    const client = makeClient([
      {
        content: [{ type: 'text', text: 'x' }],
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4,
        },
      },
    ]);

    const onUsage = vi.fn();

    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
      onUsage,
    });

    expect(onUsage).toHaveBeenCalledWith(
      { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      'claude-opus-4-7',
    );
  });

  it('warns when cache_creation_input_tokens > 0 and cache_read_input_tokens === 0', async () => {
    // Cache-miss alarm: we wrote new cache content but read none. The
    // prompt prefix likely changed and cache-busting needs investigating.
    const client = makeClient([
      {
        content: [{ type: 'text', text: 'fresh' }],
        usage: {
          input_tokens: 200,
          output_tokens: 10,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 1000,
        },
      },
    ]);

    const result = await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(result.cacheHit).toBe(false);
    expect(result.usage.cacheWrite).toBe(1000);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { model: 'claude-opus-4-7' },
      expect.stringContaining('cache miss'),
    );
  });

  it('does NOT warn when cache_creation_input_tokens is 0 (no write attempted)', async () => {
    // Sanity check: a call that didn't try to populate the cache should
    // not log a "miss" — there was no write to mismatch against.
    const client = makeClient([
      {
        content: [{ type: 'text', text: 'x' }],
        usage: {
          input_tokens: 50,
          output_tokens: 10,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    ]);

    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('uses default fallbackMetric "anthropic.fallback" when not provided', async () => {
    const client = makeClient([
      () => {
        throw new Error('Overloaded');
      },
      {
        content: [{ type: 'text', text: 'fb' }],
        usage: {},
      },
    ]);

    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      fallbackModel: 'claude-sonnet-4-6',
      maxTokens: 1024,
    });

    expect(metrics.increment).toHaveBeenCalledTimes(1);
    expect(metrics.increment).toHaveBeenCalledWith('anthropic.fallback');
  });

  it('honors a custom fallbackMetric for adopters with existing dashboards', async () => {
    // Phase 5k adopters need to keep their pre-existing Sentry labels —
    // analyze.ts uses 'analyze.opus_fallback', etc.
    const client = makeClient([
      () => {
        throw new Error('Overloaded');
      },
      {
        content: [{ type: 'text', text: 'fb' }],
        usage: {},
      },
    ]);

    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      fallbackModel: 'claude-sonnet-4-6',
      maxTokens: 1024,
      fallbackMetric: 'analyze.opus_fallback',
    });

    expect(metrics.increment).toHaveBeenCalledTimes(1);
    expect(metrics.increment).toHaveBeenCalledWith('analyze.opus_fallback');
  });

  it('concatenates only text-type content blocks', async () => {
    const client = makeClient([
      {
        content: [
          { type: 'text', text: 'part-1 ' },
          // tool_use blocks etc. should be filtered out.
          { type: 'thinking' as const, text: 'ignored' } as unknown as {
            type: 'text';
            text: string;
          },
          { type: 'text', text: 'part-2' },
        ],
        usage: {},
      },
    ]);

    const result = await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(result.text).toBe('part-1 part-2');
  });

  it('reads a text block that carries no text field as empty text', async () => {
    // The SDK always sends the field; a malformed block must not put the
    // string "undefined" in the prompt-side text.
    const client = makeClient([
      {
        content: [
          { type: 'text', text: 'kept' },
          { type: 'text' },
        ] as unknown as MockResponseShape['content'],
        usage: {},
      },
    ]);

    const result = await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(result.text).toBe('kept');
  });

  it('reads a tool_use block with no name or input as an empty name and a null input', async () => {
    const client = makeClient([
      {
        content: [
          { type: 'tool_use', name: 'record', input: { a: 1 } },
          { type: 'tool_use' },
        ] as unknown as MockResponseShape['content'],
        usage: {},
      },
    ]);

    const result = await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
    });

    expect(result.toolUseBlocks).toEqual([
      { name: 'record', input: { a: 1 } },
      { name: '', input: null },
    ]);
  });

  // ───────────────────────────────────────────────────────────────
  // Tool-use channel: thinking must be auto-disabled when tool_choice
  // forces a specific tool. Anthropic 400s otherwise:
  //   "Thinking may not be enabled when tool_choice forces tool use."
  // (Sentry regression 2026-05-11 — all auto-playbook calls were
  // failing under bc8b0cac until this guard was added.)
  // ───────────────────────────────────────────────────────────────

  function makeCapturingClient(response: MockResponseShape): {
    client: Anthropic;
    capturedParams: () => Record<string, unknown> | null;
  } {
    let captured: Record<string, unknown> | null = null;
    const client = {
      messages: {
        stream: (params: Record<string, unknown>) => {
          captured = params;
          return {
            finalMessage: () => Promise.resolve(response),
          };
        },
      },
    } as unknown as Anthropic;
    return { client, capturedParams: () => captured };
  }

  const OK_RESPONSE: MockResponseShape = {
    content: [{ type: 'text', text: 'ok' }],
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 0,
    },
    stop_reason: 'end_turn',
  };

  it('disables thinking when tool_choice forces a specific tool', async () => {
    const { client, capturedParams } = makeCapturingClient(OK_RESPONSE);
    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
      thinking: true,
      tools: [
        {
          name: 'extract',
          description: 'test',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      toolChoice: { type: 'tool', name: 'extract' },
    });
    const params = capturedParams()!;
    expect(params.thinking).toBeUndefined();
    expect(params.tool_choice).toEqual({ type: 'tool', name: 'extract' });
  });

  it('disables thinking when tool_choice forces any tool (type=any)', async () => {
    const { client, capturedParams } = makeCapturingClient(OK_RESPONSE);
    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
      thinking: true,
      tools: [
        {
          name: 'extract',
          description: 'test',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      toolChoice: { type: 'any' },
    });
    expect(capturedParams()!.thinking).toBeUndefined();
  });

  it('KEEPS thinking enabled when tool_choice is auto (or unset)', async () => {
    const { client, capturedParams } = makeCapturingClient(OK_RESPONSE);
    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
      thinking: true,
      tools: [
        {
          name: 'extract',
          description: 'test',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      toolChoice: { type: 'auto' },
    });
    expect(capturedParams()!.thinking).toEqual({ type: 'adaptive' });
  });

  it('KEEPS thinking disabled when caller passed thinking=false (even without tool_choice)', async () => {
    const { client, capturedParams } = makeCapturingClient(OK_RESPONSE);
    await runCachedAnthropicCall({
      client,
      systemBlocks: SYS_BLOCKS,
      messages: USER_MSG,
      primaryModel: 'claude-opus-4-7',
      maxTokens: 1024,
      thinking: false,
    });
    expect(capturedParams()!.thinking).toBeUndefined();
  });
});

describe('ANTHROPIC_CLIENT_DEFAULTS', () => {
  // A header check can't pin this: with no propagator registered (the Sentry
  // mock here, and most tests) the SDK injects no trace headers either way.
  // So read the setting the real SDK settled on from a real client instead.
  it('settles propagation off, spans on, metadata-only content', () => {
    const client = new Anthropic({ apiKey: 'k', ...ANTHROPIC_CLIENT_DEFAULTS });

    expect(client.openTelemetry.propagation).toBe(false);
    expect(client.openTelemetry.traces.enabled).toBe(true);
    expect(client.openTelemetry.traces.contentMode).toBe('metadata_only');
  });
});
