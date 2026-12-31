// @vitest-environment node

/**
 * Tests for logger.ts, on what pino writes to stdout. Vercel drains every
 * runtime log line to Axiom and Sentry Logs, past Sentry's scrubber, so the
 * logger's two hooks are the only guard for them. Spec:
 * docs/superpowers/specs/2026-12-31-schwab-token-log-leak.md, Phase A.
 *
 * Every token is made up.
 */

import { Redis } from '@upstash/redis';
import pino from 'pino';
import type { Logger } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TransientDbError } from '../_lib/transient-db-error.js';

// The suite-wide mock blocks the client's request method. This file drives the
// real one against a stubbed fetch (see `blockRedisRequests` in db-guard.ts).
vi.mock('@upstash/redis', (importOriginal) => importOriginal());

const ACCESS = 'made-up-access-0001';
const REFRESH = 'made-up-refresh-0002';
const TOKENS = {
  accessToken: ACCESS,
  refreshToken: REFRESH,
  expiresAt: 1,
  refreshExpiresAt: 2,
};
const PARSE_WITHHELD = 'Upstash response was not valid JSON (body withheld)';
const FAILED = '[redaction failed]';

/** What the real client throws when every request gets `body` with `status`. */
async function upstashError(
  call: (redis: Redis) => Promise<unknown>,
  status: number,
  body: string,
): Promise<Error> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status })),
  );
  const redis = new Redis({
    url: 'https://upstash.invalid',
    token: 'made-up',
    retry: { retries: 0 },
    enableTelemetry: false,
  });
  return call(redis).then(
    () => Promise.reject(new Error('the call succeeded')),
    (err: unknown) => err as Error,
  );
}

const tokenWrite = () =>
  upstashError(
    (redis) => redis.set('schwab:tokens', TOKENS),
    400,
    JSON.stringify({ error: 'ERR fake' }),
  );

/** An error whose enumerable field throws when read, so redaction fails. */
function unreadable(): Error {
  const err = new Error(`failed: "accessToken":"${ACCESS}"`);
  Object.defineProperty(err, 'broken', {
    enumerable: true,
    get: () => {
      throw new Error('unreadable');
    },
  });
  return err;
}

let written: string[];
let logger: Logger;

/** The one line written, parsed. */
function onlyLine(): Record<string, unknown> {
  expect(written).toHaveLength(1);
  return JSON.parse(written[0] ?? '') as Record<string, unknown>;
}

function expectNoToken(): void {
  expect(written.join('')).not.toContain(ACCESS);
  expect(written.join('')).not.toContain(REFRESH);
}

// pino writes through `process.stdout` only when `write` was already replaced
// as the logger loaded, so the spy goes in first and the module is re-imported.
beforeEach(async () => {
  written = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  vi.resetModules();
  logger = (await import('../_lib/logger.js')).default;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('logger, on a token-bearing UpstashError', () => {
  it('keeps the type, the text before the body and the frames', async () => {
    const err = await tokenWrite();
    expect(err.message).toContain(ACCESS);

    logger.error({ err, attempt: 1 }, 'storeTokens: Redis write failed');

    expectNoToken();
    const line = onlyLine();
    expect(line.msg).toBe('storeTokens: Redis write failed');
    expect(line.attempt).toBe(1);
    expect(line.err).toMatchObject({
      type: 'UpstashError',
      message: 'ERR fake',
      stack: expect.stringContaining('\n    at '),
    });
    expect(written.join('')).not.toContain('command was');
  });

  it.each<[string, (log: Logger, err: Error) => void]>([
    [
      'as a message string under `error`',
      (log, err) => log.error({ error: err.message }, 'failed'),
    ],
    [
      'as a message string under `err`',
      (log, err) => log.error({ err: err.message }, 'failed'),
    ],
    [
      'in a message built from `.message`',
      (log, err) => log.error(`write failed: ${err.message}`),
    ],
    [
      'in a later message built from `.message`',
      (log, err) => log.error({ attempt: 1 }, `write failed: ${err.message}`),
    ],
    [
      'as a `%s` format argument',
      (log, err) => log.error('write failed: %s', err),
    ],
    // pino copies `err.message` into `msg` before any serializer runs.
    ['with no message string', (log, err) => log.error({ err })],
    ['as the first argument', (log, err) => log.error(err)],
    [
      'on a child logger',
      (log, err) => log.child({ job: 'refresh' }).error({ err }, 'failed'),
    ],
  ])('writes neither token %s', async (_form, call) => {
    call(logger, await tokenWrite());

    expectNoToken();
    expect(written.join('')).not.toContain('command was');
    expect(written.join('')).toContain('ERR fake');
    onlyLine();
  });

  it('redacts a field of an error logged under a key with no serializer', async () => {
    // pino prints only an error's enumerable fields under any key but `err`.
    const err = await tokenWrite();
    const carrier = Object.assign(new Error('refresh failed'), {
      detail: err.message,
    });

    logger.error({ error: carrier }, 'failed');

    expectNoToken();
    expect(onlyLine().error).toEqual({ detail: 'ERR fake' });
  });

  // `TransientDbError` assigns `cause` as a field, so pino prints it as one.
  it('keeps a `cause` field that had to be redacted', () => {
    const err = new TransientDbError(
      `upstream said no, command was: ["${REFRESH}"]`,
    );

    logger.error({ err }, 'failed');

    expectNoToken();
    expect(onlyLine().err).toMatchObject({
      type: 'TransientDbError',
      message: 'upstream said no',
      cause: 'upstream said no',
    });
  });

  it('filters the tokens of a string nested inside a logged object', async () => {
    const err = await tokenWrite();

    logger.error({ result: { error: err.message } }, 'failed');

    // The stream hook cuts no marker: that would break the line's JSON.
    expectNoToken();
    const line = onlyLine() as { result: { error: string } };
    expect(line.result.error).toContain(', command was:');
    expect(line.result.error).toContain('[Filtered]');
  });

  it('withholds the body of a reply that would not parse', async () => {
    const err = await upstashError(
      (redis) => redis.get('schwab:tokens'),
      200,
      `[{"result":"{\\"accessToken\\":\\"${ACCESS}`,
    );
    expect(err.message).toContain(ACCESS);

    logger.error({ err }, 'token read failed');

    expectNoToken();
    expect(onlyLine().err).toMatchObject({
      type: 'UpstashJSONParseError',
      message: PARSE_WITHHELD,
    });
  });
});

class HttpError extends Error {
  readonly status = 503;
  readonly path = '/quotes';
  constructor(message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

describe('logger, on lines with nothing to redact', () => {
  const failure = new HttpError('boom');

  it.each<[string, (log: Logger) => void]>([
    [
      'an error of a custom class with own fields',
      (log) => log.error({ err: failure, attempt: 1 }, 'failed'),
    ],
    ['a bare error', (log) => log.error(failure)],
    [
      'fields and format arguments',
      (log) =>
        log.warn({ job: 'x', detail: { rows: 3 } }, 'ran %s %d', 'ok', 2),
    ],
    ['a message alone', (log) => log.info('plain message')],
    ['a null first argument', (log) => log.info(null, 'nothing')],
    // pino maps a request by its shape, which a plain copy of it loses.
    [
      'a request-like object',
      (log) =>
        log.info(
          new (class {
            method = 'GET';
            url = '/quotes';
            socket = {};
            get headers(): Record<string, string> {
              return { host: 'example.test' };
            }
          })(),
          'request',
        ),
    ],
  ])('writes %s byte for byte as before the hooks', (_name, call) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-15T12:00:00.000Z'));
    const before: string[] = [];
    // logger.ts's options, without its hooks.
    const bare = pino(
      {
        level: 'info',
        formatters: { level: (label) => ({ level: label }) },
        base: null,
      },
      { write: (line: string) => before.push(line) },
    );

    call(bare);
    call(logger);

    expect(before).toHaveLength(1);
    expect(written).toEqual(before);
  });

  it('keeps the type and fields of a custom error', () => {
    logger.error({ err: failure }, 'failed');

    expect(onlyLine().err).toMatchObject({
      type: 'HttpError',
      status: 503,
      path: '/quotes',
    });
  });
});

describe('logger, when a value cannot be redacted', () => {
  it.each<[string, (log: Logger) => void]>([
    ['a field', (log) => log.error({ err: unreadable() }, 'failed')],
    ['the first argument', (log) => log.error(unreadable(), 'failed')],
  ])('logs the placeholder for %s and never the value', (_name, call) => {
    expect(() => call(logger)).not.toThrow();

    expectNoToken();
    expect(onlyLine()).toMatchObject({ err: FAILED, msg: 'failed' });
  });

  // Its getters work only on the real object, and pino reads every field.
  it('logs a DOMException that had to be redacted', () => {
    const err = new DOMException(
      `aborted, command was: ["${ACCESS}"]`,
      'AbortError',
    );

    expect(() => logger.error({ err }, 'failed')).not.toThrow();

    expectNoToken();
    expect(onlyLine().err).toMatchObject({
      type: 'DOMException',
      name: 'AbortError',
      message: 'aborted',
    });
  });

  it('logs the placeholder for a format argument', () => {
    expect(() => logger.error('failed: %s', unreadable())).not.toThrow();

    expectNoToken();
    expect(onlyLine().msg).toBe(`failed: ${FAILED}`);
  });

  it('logs the placeholder for a field that cannot be read', () => {
    const fields = {
      attempt: 2,
      get broken(): string {
        throw new Error('unreadable');
      },
    };

    expect(() => logger.error(fields, 'failed')).not.toThrow();

    expect(onlyLine()).toMatchObject({ attempt: 2, broken: FAILED });
  });
});
