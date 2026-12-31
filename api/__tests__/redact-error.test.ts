// @vitest-environment node

/**
 * Tests for redact-error.ts: an Upstash request body and the Schwab tokens do
 * not survive redaction. Spec:
 * docs/superpowers/specs/2026-12-31-schwab-token-log-leak.md, Phase A.
 *
 * The Upstash errors come from the package's own code: the real client against
 * a stubbed fetch. Every token is made up.
 */

import { inspect } from 'node:util';
import { Redis } from '@upstash/redis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  redactError,
  redactErrorText,
  redactTokenValues,
  TOKEN_VALUE,
} from '../_lib/redact-error.js';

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

/** A real client whose every request gets `body` back with `status`. */
function stubbedRedis(status: number, body: string): Redis {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status })),
  );
  return new Redis({
    url: 'https://upstash.invalid',
    token: 'made-up',
    retry: { retries: 0 },
    enableTelemetry: false,
  });
}

/** What the client throws on a non-2xx JSON reply to `call`. */
async function rejectedCall(
  call: (redis: Redis) => Promise<unknown>,
): Promise<Error> {
  const redis = stubbedRedis(400, JSON.stringify({ error: 'ERR fake' }));
  return call(redis).then(
    () => Promise.reject(new Error('the call succeeded')),
    (err: unknown) => err as Error,
  );
}

const tokenWrite = () =>
  rejectedCall((redis) => redis.set('schwab:tokens', TOKENS));

/** What the client throws on a 2xx or non-2xx reply it cannot parse. */
async function unparsedReply(status: number, body: string): Promise<Error> {
  return stubbedRedis(status, body)
    .get('schwab:tokens')
    .then(
      () => Promise.reject(new Error('the call succeeded')),
      (err: unknown) => err as Error,
    );
}

/** Every place a token could be printed from. */
function printed(err: Error): string {
  return [err.message, err.stack, inspect(err, { depth: 8 })].join('\n');
}

function expectNoToken(text: string): void {
  expect(text).not.toContain(ACCESS);
  expect(text).not.toContain(REFRESH);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// =============================================================
// redactErrorText / TOKEN_VALUE
// =============================================================

/** `text` as it reads once nested in a JSON string. */
const nested = (text: string): string => JSON.stringify(text).slice(1, -1);

const RECORD = `{"accessToken":"${ACCESS}","refreshToken":"${REFRESH}","expiresAt":1}`;
const CLEAN_RECORD =
  '{"accessToken":"[Filtered]","refreshToken":"[Filtered]","expiresAt":1}';
const NEEDLE = `"refreshToken":"${REFRESH}"`;
const CLEAN_NEEDLE = '"refreshToken":"[Filtered]"';

describe('redactErrorText', () => {
  it.each([
    ['a record, plain', RECORD, CLEAN_RECORD],
    ['a record, escaped once', nested(RECORD), nested(CLEAN_RECORD)],
    [
      'a record, escaped twice',
      nested(nested(RECORD)),
      nested(nested(CLEAN_RECORD)),
    ],
    ['the refresh needle', NEEDLE, CLEAN_NEEDLE],
    ['the refresh needle, escaped', nested(NEEDLE), nested(CLEAN_NEEDLE)],
    [
      'a value cut off with no closing quote',
      '{"accessToken":"made-up-acc',
      '{"accessToken":"[Filtered]',
    ],
    [
      'an escaped value cut off',
      nested('{"refreshToken":"made-up-ref'),
      nested('{"refreshToken":"') + '[Filtered]',
    ],
  ])('filters the token values of %s, with no marker', (_form, raw, clean) => {
    expect(redactErrorText(raw)).toBe(clean);
    expect(redactTokenValues(raw)).toBe(clean);
  });

  it('cuts from the marker to the end of its line, keeping the stack', () => {
    const stack = [
      `UpstashError: ERR fake, command was: [["set","k","${nested(RECORD)}"]]`,
      '    at HttpClient.request (nodejs.mjs:1:1)',
    ].join('\n');

    expect(redactErrorText(stack)).toBe(
      'UpstashError: ERR fake\n    at HttpClient.request (nodejs.mjs:1:1)',
    );
  });

  it('cuts a marker line that holds no token', () => {
    expect(
      redactErrorText('ERR fake, command was: [["set","other","value"]]'),
    ).toBe('ERR fake');
  });

  it.each([
    'connection lost',
    '{"expiresAt":1,"accessTokenExpiresAt":"2","token":"other"}',
    'clearDeadTokens: accessToken missing, refreshToken missing',
    '{"accessToken":""}',
    '',
  ])('leaves text with neither unchanged: %s', (text) => {
    expect(redactErrorText(text)).toBe(text);
  });

  it('keeps a filtered JSON line valid', () => {
    const line = JSON.stringify({ msg: nested(RECORD), detail: TOKENS });

    const clean = line.replace(TOKEN_VALUE, '$1[Filtered]');

    expectNoToken(clean);
    expect(JSON.parse(clean)).toEqual({
      msg: nested(CLEAN_RECORD),
      detail: {
        ...TOKENS,
        accessToken: '[Filtered]',
        refreshToken: '[Filtered]',
      },
    });
  });
});

// =============================================================
// redactError on errors from the real Upstash client
// =============================================================

describe('redactError on an UpstashError', () => {
  it.each([
    ['a token write', tokenWrite],
    [
      'the refresh script',
      () =>
        rejectedCall((redis) =>
          redis.eval(
            'return 1',
            ['schwab:tokens'],
            [NEEDLE, JSON.stringify(TOKENS), '100'],
          ),
        ),
    ],
  ])('takes the request body out of %s', async (_name, fail) => {
    const raw = await fail();
    // The package's own message carries the body: without this the rest
    // would pass on any error.
    expect(raw.message).toContain(', command was:');
    expect(raw.message).toContain(REFRESH);

    const safe = redactError(raw) as Error;

    expectNoToken(printed(safe));
    expect(printed(safe)).not.toContain('command was');
    expect(safe.message).toBe('ERR fake');
    expect(safe.stack).toContain('\n    at ');
    expect(safe.constructor.name).toBe('UpstashError');
    expect(safe.name).toBe('UpstashError');
    expect(safe).toBeInstanceOf(Error);
    expect(String(safe)).toBe('UpstashError: ERR fake');
    // The caller's own object is left alone.
    expect(raw.message).toContain(REFRESH);
  });
});

describe('redactError on an UpstashJSONParseError', () => {
  const cutRecord = `[{"result":"${nested(RECORD)}`;

  it.each([
    ['a 2xx body cut off mid-record', 200, cutRecord],
    ['a non-2xx body that is not JSON', 502, `<html>${RECORD}</html>`],
    [
      'a body with a line that reads like a stack frame',
      200,
      `[{"result":\n    at ${ACCESS} ${REFRESH}`,
    ],
  ])('withholds %s', async (_name, status, body) => {
    const raw = await unparsedReply(status, body);
    expect(raw.name).toBe('UpstashJSONParseError');
    expect(raw.message).toContain(ACCESS);

    const safe = redactError(raw) as Error;

    expectNoToken(printed(safe));
    expect(safe.message).toBe(PARSE_WITHHELD);
    expect(safe.constructor.name).toBe('UpstashJSONParseError');
    expect(safe.name).toBe('UpstashJSONParseError');
    expect(safe.cause).toBeUndefined();
    const [head, ...frames] = (safe.stack ?? '').split('\n');
    expect(head).toBe(`UpstashJSONParseError: ${PARSE_WITHHELD}`);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^\s+at /);
  });

  it('keeps only the frames when the message was reassigned', async () => {
    const raw = await unparsedReply(200, cutRecord);
    // V8 builds the stack on first read, so it has to be read before the
    // message changes for the old body to stay in it.
    expect(raw.stack).toContain(ACCESS);
    raw.message = 'reassigned after the stack was built';
    expect(raw.stack).toContain(ACCESS);

    const safe = redactError(raw) as Error;

    expectNoToken(printed(safe));
    const [head, ...frames] = (safe.stack ?? '').split('\n');
    expect(head).toBe(`UpstashJSONParseError: ${PARSE_WITHHELD}`);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^\s+at /);
  });

  it('drops a cause that was assigned as a field', () => {
    const err = Object.assign(new Error('Unable to parse response body'), {
      name: 'UpstashJSONParseError',
      cause: `Unexpected token in "${ACCESS}"`,
    });

    const safe = redactError(err) as Error;

    expectNoToken(printed(safe));
    expect(safe.cause).toBeUndefined();
  });
});

// =============================================================
// redactError on other values
// =============================================================

class HttpError extends Error {
  readonly status = 503;
  readonly path = '/quotes';
  constructor(message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

describe('redactError', () => {
  it('redacts a string', () => {
    expect(redactError(`ERR fake, command was: ["${REFRESH}"]`)).toBe(
      'ERR fake',
    );
    expect(redactError('connection lost')).toBe('connection lost');
  });

  it.each([[42], [null], [undefined], [true], [{ accessToken: ACCESS }]])(
    'returns a non-error value as is: %s',
    (value) => {
      expect(redactError(value)).toBe(value);
    },
  );

  it('returns a clean error of a custom class as the same object', () => {
    const err = new HttpError('boom');

    expect(redactError(err)).toBe(err);
  });

  it('returns a clean chain and aggregate as the same object', () => {
    const chain = new Error('outer', { cause: new HttpError('inner') });
    const aggregate = new AggregateError([new HttpError('one'), 'two'], 'all');

    expect(redactError(chain)).toBe(chain);
    expect(redactError(aggregate)).toBe(aggregate);
  });

  it('redacts a two-level cause chain and keeps each class', async () => {
    const upstash = await tokenWrite();
    const middle = new HttpError('middle');
    middle.cause = upstash;
    const outer = new Error('outer', { cause: middle });

    const safe = redactError(outer) as Error;

    expectNoToken(inspect(safe, { depth: 8 }));
    expect(safe).not.toBe(outer);
    expect(safe.message).toBe('outer');
    const safeMiddle = safe.cause as HttpError;
    expect(safeMiddle).toBeInstanceOf(HttpError);
    expect(safeMiddle.status).toBe(503);
    expect((safeMiddle.cause as Error).message).toBe('ERR fake');
    // As on a real error, neither is an enumerable field.
    expect(Object.keys(safe)).not.toContain('message');
    expect(Object.keys(safe)).not.toContain('cause');
  });

  it('redacts a string cause', () => {
    const err = new Error('outer', { cause: `x, command was: ${ACCESS}` });

    expect((redactError(err) as Error).cause).toBe('x');
  });

  it('copies the own fields, redacting strings and errors', async () => {
    const upstash = await tokenWrite();
    const err = Object.assign(new HttpError(`failed: ${NEEDLE}`), {
      detail: upstash.message,
      original: upstash,
      errors: [upstash, `batch: ${NEEDLE}`],
    });

    const safe = redactError(err) as typeof err;

    expectNoToken(printed(safe));
    expect(safe).toBeInstanceOf(HttpError);
    expect(safe.message).toBe(`failed: ${CLEAN_NEEDLE}`);
    expect(safe.status).toBe(503);
    expect(safe.path).toBe('/quotes');
    expect(safe.detail).toBe('ERR fake');
    expect(safe.original.message).toBe('ERR fake');
    expect((safe.errors[0] as Error).message).toBe('ERR fake');
    expect(safe.errors[1]).toBe(`batch: ${CLEAN_NEEDLE}`);
    expect(Object.keys(safe).sort()).toEqual(Object.keys(err).sort());
  });

  it('redacts an enumerable field the error inherits, which pino logs', () => {
    class Inherited extends Error {}
    Object.defineProperty(Inherited.prototype, 'hint', {
      enumerable: true,
      get: () => `batch ${NEEDLE}`,
    });
    const err = new Inherited(`failed: ${NEEDLE}`);

    const safe = redactError(err) as Error & { hint: string };

    expect(safe.hint).toBe(`batch ${CLEAN_NEEDLE}`);
  });

  it('redacts the errors of an AggregateError', async () => {
    const err = new AggregateError([await tokenWrite()], 'all failed');

    const safe = redactError(err) as AggregateError;

    expectNoToken(inspect(safe, { depth: 8 }));
    expect((safe.errors[0] as Error).message).toBe('ERR fake');
    // Non-enumerable on the original, and so on the copy.
    expect(Object.keys(safe)).not.toContain('errors');
  });

  it('follows a cause chain that loops back on itself', () => {
    const first = new Error('first');
    const second = new Error(`second ${NEEDLE}`, { cause: first });
    first.cause = second;

    const safe = redactError(first) as Error;

    const safeSecond = safe.cause as Error;
    expect(safeSecond.message).toBe(`second ${CLEAN_NEEDLE}`);
    // The loop closes on the copy, never back on the unredacted original.
    expect(safeSecond.cause).toBe(safe);
  });
});
