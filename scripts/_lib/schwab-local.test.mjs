// @vitest-environment node

import { inspect } from 'node:util';

import { Redis } from '@upstash/redis';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { classifyFailure } from './backfill-cli.mjs';
import {
  SCHWAB_BASE,
  SchwabAuthError,
  getSchwabAccessToken,
  readSchwabEnv,
  redactBody,
  schwabCronsBusyRefusal,
} from './schwab-local.mjs';

// The suite-wide mock blocks the client's request method. The Upstash-failure
// tests drive the real one against a stubbed fetch to get the package's own
// errors (see `blockRedisRequests` in src/__tests__/db-guard.ts).
vi.mock('@upstash/redis', (importOriginal) => importOriginal());

const CREDS = { clientId: 'client-id', clientSecret: 'client-secret' };
const NOW = Date.parse('2026-11-06T12:00:00Z');

function atTime(iso) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

/** A stored token record that is still good for `validForMs`. */
function record(overrides = {}) {
  return {
    accessToken: 'stored-access',
    refreshToken: 'stored-refresh',
    expiresAt: NOW + 20 * 60_000,
    refreshExpiresAt: NOW + 3 * 86_400_000,
    ...overrides,
  };
}

/** The one Upstash client surface the module uses: get and eval. */
function fakeRedis({ get = [record()], evalResult = 1 } = {}) {
  const gets = [...get];
  return {
    get: vi.fn(async () => (gets.length > 1 ? gets.shift() : gets[0])),
    eval: vi.fn(async () => evalResult),
  };
}

function tokenResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── the idle-window guard ──────────────────────────────────

describe('schwabCronsBusyRefusal', () => {
  it.each([
    // 2026-11-06 is a Friday; 2026-11-07 a Saturday; 2026-11-09 a Monday.
    ['Friday 12:59 UTC', '2026-11-06T12:59:00Z', false],
    ['Friday 13:00 UTC', '2026-11-06T13:00:00Z', true],
    ['Friday 17:30 UTC', '2026-11-06T17:30:00Z', true],
    ['Friday 21:59 UTC', '2026-11-06T21:59:00Z', true],
    // fetch-market-internals settles at 22:30 UTC (vercel.json `30 22 * * 1-5`).
    ['Friday 22:00 UTC', '2026-11-06T22:00:00Z', true],
    ['Friday 22:30 UTC (the settle cron)', '2026-11-06T22:30:00Z', true],
    ['Friday 22:59 UTC', '2026-11-06T22:59:00Z', true],
    ['Friday 23:00 UTC', '2026-11-06T23:00:00Z', false],
    ['Saturday 15:00 UTC', '2026-11-07T15:00:00Z', false],
    ['Sunday 15:00 UTC', '2026-11-08T15:00:00Z', false],
    ['Monday 13:00 UTC', '2026-11-09T13:00:00Z', true],
    ['Monday 03:00 UTC', '2026-11-09T03:00:00Z', false],
  ])('%s (%s) → refused: %s', (_label, iso, refused) => {
    atTime(iso);
    const message = schwabCronsBusyRefusal();
    expect(message !== null).toBe(refused);
    if (refused) {
      // The window is 13:00-22:59 UTC, said in Central time in both seasons.
      expect(message).toContain(
        '7:00 AM–4:59 PM CT (8:00 AM–5:59 PM CT in daylight time)',
      );
      expect(message).not.toContain('UTC');
      expect(message).toContain('--allow-market-hours');
    }
  });

  // Two scripts print this text and a third (the index candle repair) prints
  // the variant. It is pinned whole: `offerFlag` must not change a word of it.
  it('keeps the default refusal text, which offers the flag', () => {
    atTime('2026-11-06T17:30:00Z');
    const text =
      'Refusing to run on a weekday 7:00 AM–4:59 PM CT (8:00 AM–5:59 PM CT ' +
      'in daylight time): the Schwab crons are ' +
      'active, and a token refresh here could race theirs. Run outside that ' +
      'window, or pass --allow-market-hours (e.g. on a market holiday, when ' +
      'the crons skip).';
    expect(schwabCronsBusyRefusal()).toBe(text);
    expect(schwabCronsBusyRefusal({})).toBe(text);
    expect(schwabCronsBusyRefusal({ offerFlag: true })).toBe(text);
  });

  it('names no flag when offerFlag is false (a script that has none)', () => {
    atTime('2026-11-06T17:30:00Z');
    const refusal = schwabCronsBusyRefusal({ offerFlag: false });
    expect(refusal).toBe(
      'Refusing to run on a weekday 7:00 AM–4:59 PM CT (8:00 AM–5:59 PM CT ' +
        'in daylight time): the Schwab crons are ' +
        'active, and a token refresh here could race theirs. Run outside ' +
        'that window.',
    );
    expect(refusal).not.toContain('--');
    expect(refusal).not.toContain('allow-market-hours');
  });

  it.each([
    ['Friday 12:59 UTC', '2026-11-06T12:59:00Z'],
    ['Friday 13:00 UTC', '2026-11-06T13:00:00Z'],
    ['Friday 22:59 UTC', '2026-11-06T22:59:00Z'],
    ['Friday 23:00 UTC', '2026-11-06T23:00:00Z'],
    ['Saturday 15:00 UTC', '2026-11-07T15:00:00Z'],
    ['Monday 13:00 UTC', '2026-11-09T13:00:00Z'],
  ])('refuses at the same times with offerFlag false: %s', (_label, iso) => {
    atTime(iso);
    expect(schwabCronsBusyRefusal({ offerFlag: false }) === null).toBe(
      schwabCronsBusyRefusal() === null,
    );
  });
});

// ── env ────────────────────────────────────────────────────

describe('readSchwabEnv', () => {
  const full = {
    UPSTASH_REDIS_REST_URL: 'https://redis.example',
    UPSTASH_REDIS_REST_TOKEN: 'redis-token',
    SCHWAB_CLIENT_ID: 'id',
    SCHWAB_CLIENT_SECRET: 'secret',
  };

  /** Make these the only Redis and Schwab names set, and read them. */
  function readWith(env) {
    for (const name of [
      'UPSTASH_REDIS_REST_URL',
      'UPSTASH_REDIS_REST_TOKEN',
      'KV_REST_API_URL',
      'KV_REST_API_TOKEN',
      'SCHWAB_CLIENT_ID',
      'SCHWAB_CLIENT_SECRET',
    ]) {
      vi.stubEnv(name, env[name]);
    }
    return readSchwabEnv();
  }

  afterEach(() => vi.unstubAllEnvs());

  it('reads the Upstash names', () => {
    expect(readWith(full)).toEqual({
      problem: null,
      redisUrl: 'https://redis.example',
      redisToken: 'redis-token',
      clientId: 'id',
      clientSecret: 'secret',
    });
  });

  it('falls back to the Vercel KV names', () => {
    const env = {
      KV_REST_API_URL: 'https://kv.example',
      KV_REST_API_TOKEN: 'kv-token',
      SCHWAB_CLIENT_ID: 'id',
      SCHWAB_CLIENT_SECRET: 'secret',
    };
    const read = readWith(env);
    expect(read.problem).toBeNull();
    expect(read.redisUrl).toBe('https://kv.example');
    expect(read.redisToken).toBe('kv-token');
  });

  it.each([
    [
      'no Redis URL',
      { ...full, UPSTASH_REDIS_REST_URL: undefined },
      'Missing UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN',
    ],
    [
      'no Redis token',
      { ...full, UPSTASH_REDIS_REST_TOKEN: '' },
      'Missing UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN',
    ],
    [
      'no client id',
      { ...full, SCHWAB_CLIENT_ID: undefined },
      'Missing SCHWAB_CLIENT_ID / SCHWAB_CLIENT_SECRET',
    ],
    [
      'no client secret',
      { ...full, SCHWAB_CLIENT_SECRET: undefined },
      'Missing SCHWAB_CLIENT_ID / SCHWAB_CLIENT_SECRET',
    ],
  ])('names the problem: %s', (_label, env, problem) => {
    expect(readWith(env).problem).toBe(problem);
  });
});

// ── redactBody ─────────────────────────────────────────────

describe('redactBody', () => {
  it('masks token-like runs and caps the length', () => {
    expect(redactBody('error: abcdefghijklmnopqrstuvwxyz0123456789 bad')).toBe(
      'error: [redacted] bad',
    );
    const long = redactBody('x '.repeat(300));
    expect(long.length).toBeLessThan(260);
    expect(long).toContain('(600 chars)');
  });

  it('leaves a short plain body alone', () => {
    expect(redactBody('invalid_client')).toBe('invalid_client');
  });
});

// ── getSchwabAccessToken ───────────────────────────────────

describe('getSchwabAccessToken', () => {
  it('exports the Schwab market-data base', () => {
    expect(SCHWAB_BASE).toBe('https://api.schwabapi.com/marketdata/v1');
  });

  it('returns the stored access token while it is still good, with no network call', async () => {
    atTime('2026-11-06T12:00:00Z');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const redis = fakeRedis();

    await expect(getSchwabAccessToken(redis, CREDS)).resolves.toBe(
      'stored-access',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('refreshes an expired access token and stores it with the compare-and-set', async () => {
    atTime('2026-11-06T12:00:00Z');
    const fetchMock = vi.fn(async () =>
      tokenResponse({
        access_token: 'fresh-access',
        refresh_token: 'fresh-refresh',
        expires_in: 1800,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const stored = record({ expiresAt: NOW - 1000 });
    const redis = fakeRedis({ get: [stored] });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(getSchwabAccessToken(redis, CREDS)).resolves.toBe(
      'fresh-access',
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.schwabapi.com/v1/oauth/token');
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from('client-id:client-secret').toString('base64')}`,
    );
    expect(init.body.get('grant_type')).toBe('refresh_token');
    expect(init.body.get('refresh_token')).toBe('stored-refresh');

    // The write is the compare-and-set: it names the key and the refresh
    // token the refresh used, and the new record keeps the 7-day window.
    expect(redis.eval).toHaveBeenCalledTimes(1);
    const [script, keys, argv] = redis.eval.mock.calls[0];
    expect(script).toContain('string.find(raw, ARGV[1], 1, true)');
    expect(keys).toEqual(['schwab:tokens']);
    expect(argv[0]).toBe('"refreshToken":"stored-refresh"');
    const written = JSON.parse(argv[1]);
    expect(written).toMatchObject({
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      refreshExpiresAt: stored.refreshExpiresAt,
    });
    expect(written.expiresAt).toBe(NOW + 1_800_000);
    expect(Number(argv[2])).toBeGreaterThanOrEqual(3600);
  });

  it('keeps the stored refresh token when Schwab omits one', async () => {
    atTime('2026-11-06T12:00:00Z');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        tokenResponse({ access_token: 'fresh-access', expires_in: 1800 }),
      ),
    );
    const redis = fakeRedis({ get: [record({ expiresAt: NOW - 1 })] });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await getSchwabAccessToken(redis, CREDS);

    expect(JSON.parse(redis.eval.mock.calls[0][2][1]).refreshToken).toBe(
      'stored-refresh',
    );
  });

  it('uses the record a re-login wrote mid-refresh instead of overwriting it', async () => {
    atTime('2026-11-06T12:00:00Z');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        tokenResponse({ access_token: 'fresh-access', expires_in: 1800 }),
      ),
    );
    const relogin = record({ accessToken: 'relogin-access' });
    const redis = fakeRedis({
      get: [record({ expiresAt: NOW - 1 }), relogin],
      evalResult: 2,
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(getSchwabAccessToken(redis, CREDS)).resolves.toBe(
      'relogin-access',
    );
  });

  it.each([
    ['key cleared', 0, null],
    ['different token, itself expired', 2, { expiresAt: NOW - 1 }],
  ])(
    'refuses to overwrite a changed record (%s)',
    async (_label, evalResult, current) => {
      atTime('2026-11-06T12:00:00Z');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          tokenResponse({ access_token: 'fresh-access', expires_in: 1800 }),
        ),
      );
      const redis = fakeRedis({
        get: [record({ expiresAt: NOW - 1 }), current ? record(current) : null],
        evalResult,
      });
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await expect(getSchwabAccessToken(redis, CREDS)).rejects.toThrow(
        /changed or was cleared during refresh/,
      );
    },
  );

  it('throws a SchwabAuthError when Redis holds no tokens', async () => {
    const redis = fakeRedis({ get: [null] });

    const err = await getSchwabAccessToken(redis, CREDS).catch((e) => e);

    expect(err).toBeInstanceOf(SchwabAuthError);
    expect(err.message).toContain('No Schwab tokens in Redis');
  });

  it('throws a SchwabAuthError when the refresh token has lapsed, without calling Schwab', async () => {
    atTime('2026-11-06T12:00:00Z');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const redis = fakeRedis({
      get: [record({ refreshExpiresAt: NOW - 1 })],
    });

    await expect(getSchwabAccessToken(redis, CREDS)).rejects.toThrow(
      /refresh token expired/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a refused refresh and masks token-like text in the body', async () => {
    atTime('2026-11-06T12:00:00Z');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 400,
        text: async () => 'invalid_grant abcdefghijklmnopqrstuvwxyz012345',
      })),
    );
    const redis = fakeRedis({ get: [record({ expiresAt: NOW - 1 })] });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const err = await getSchwabAccessToken(redis, CREDS).catch((e) => e);

    expect(err).toBeInstanceOf(SchwabAuthError);
    expect(err.message).toContain('Token refresh failed (400)');
    expect(err.message).toContain('invalid_grant [redacted]');
    expect(err.message).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it.each([
    ['no access_token', { expires_in: 1800 }],
    ['an empty access_token', { access_token: '', expires_in: 1800 }],
    ['no expires_in', { access_token: 'fresh-access' }],
  ])(
    'throws on a malformed refresh response (%s) and stores nothing',
    async (_label, body) => {
      atTime('2026-11-06T12:00:00Z');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => tokenResponse(body)),
      );
      const redis = fakeRedis({ get: [record({ expiresAt: NOW - 1 })] });
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await expect(getSchwabAccessToken(redis, CREDS)).rejects.toThrow(
        /malformed response/,
      );
      expect(redis.eval).not.toHaveBeenCalled();
    },
  );
});

// ── Upstash failures ───────────────────────────────────────

describe('getSchwabAccessToken on an Upstash failure', () => {
  const ACCESS = 'made-up-access-0303';
  const REFRESH = 'made-up-refresh-0404';
  const LEAKED = {
    accessToken: ACCESS,
    refreshToken: REFRESH,
    expiresAt: 1,
    refreshExpiresAt: 2,
  };

  /**
   * What the real client throws for `call` when fetch answers `status` with
   * `body`, so the message comes from the package's own code. The stubbed
   * fetch reaches no host.
   */
  async function upstashFailure(status, body, call) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status })),
    );
    const client = new Redis({
      url: 'https://upstash.invalid',
      token: 'made-up',
      retry: { retries: 0 },
      enableTelemetry: false,
    });
    return call(client).then(
      () => Promise.reject(new Error('the Upstash call succeeded')),
      (err) => err,
    );
  }

  /** A refused refresh write: the package puts its body, both tokens, in the message. */
  const refusedWrite = () =>
    upstashFailure(400, JSON.stringify({ error: 'ERR fake' }), (client) =>
      client.eval(
        'return 1',
        ['schwab:tokens'],
        [
          `"refreshToken":${JSON.stringify(REFRESH)}`,
          JSON.stringify(LEAKED),
          '100',
        ],
      ),
    );

  /** A 2xx reply to a read, cut off mid-record: the package quotes it. */
  const unparsedRead = () =>
    upstashFailure(
      200,
      `[{"result":${JSON.stringify(JSON.stringify(LEAKED)).slice(0, -12)}`,
      (client) => client.get('schwab:tokens'),
    );

  /**
   * A client whose call at `site` rejects with `err`: `get` (the first read),
   * `eval` (the refresh write) or `re-read` (the read after a compare-and-set
   * that found a different record). Past the first read, the stored record is
   * stale and Schwab answers the refresh.
   */
  function failingAt(site, err) {
    if (site === 'get') {
      return { get: vi.fn(() => Promise.reject(err)), eval: vi.fn() };
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        tokenResponse({ access_token: 'fresh-access', expires_in: 1800 }),
      ),
    );
    const stale = record({ expiresAt: NOW - 1 });
    if (site === 'eval') {
      return {
        get: vi.fn(async () => stale),
        eval: vi.fn(() => Promise.reject(err)),
      };
    }
    return {
      get: vi.fn().mockResolvedValueOnce(stale).mockRejectedValueOnce(err),
      eval: vi.fn(async () => 2),
    };
  }

  /** What getSchwabAccessToken throws when the call at `site` rejects with `err`. */
  async function thrownAt(site, err) {
    atTime('2026-11-06T12:00:00Z');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const redis = failingAt(site, err);
    const thrown = await getSchwabAccessToken(redis, CREDS).catch((e) => e);
    // The failure came from the call at `site`, not from an earlier step.
    expect(redis.get).toHaveBeenCalledTimes(site === 're-read' ? 2 : 1);
    expect(redis.eval).toHaveBeenCalledTimes(site === 'get' ? 0 : 1);
    return thrown;
  }

  // A read is handed a write's error too: the wrapper at each call site is
  // under test, not which errors Upstash sends to which command.
  it.each([
    ['the first read fails', 'get', refusedWrite, 'ERR fake'],
    ['the refresh write fails', 'eval', refusedWrite, 'ERR fake'],
    ['the re-read fails', 're-read', refusedWrite, 'ERR fake'],
    [
      'the first read gets a reply it cannot parse',
      'get',
      unparsedRead,
      'Upstash response was not valid JSON (body withheld)',
    ],
    [
      'the re-read gets a reply it cannot parse',
      're-read',
      unparsedRead,
      'Upstash response was not valid JSON (body withheld)',
    ],
  ])(
    'throws no token when %s, and keeps the class',
    async (_label, site, fail, message) => {
      const raw = await fail();
      // The package's own message carries a token: without this the rest
      // would pass on any error.
      expect(raw.message).toContain(ACCESS);

      const thrown = await thrownAt(site, raw);

      for (const text of [
        thrown.message,
        thrown.stack,
        inspect(thrown.cause, { depth: 8 }),
        inspect(thrown, { depth: 8 }),
      ]) {
        expect(text).not.toContain(ACCESS);
        expect(text).not.toContain(REFRESH);
      }
      expect(thrown.message).toBe(message);
      expect(thrown).not.toBe(raw);
      expect(thrown).toBeInstanceOf(raw.constructor);
      expect(thrown.constructor.name).toBe(raw.constructor.name);
      expect(thrown.name).toBe(raw.name);
    },
  );

  it.each([['get'], ['eval'], ['re-read']])(
    'rethrows an error with nothing to redact at %s as the very same object',
    async (site) => {
      const down = new TypeError('fetch failed', {
        cause: new Error('connect ECONNRESET'),
      });

      expect(await thrownAt(site, down)).toBe(down);
    },
  );

  // The one failure label the wrapper changes (spec, item 5). classifyFailure,
  // which the candle backfill runs on this function's errors, finds a network
  // code in the message text, and a withheld reply has none left.
  it('sorts a withheld reply as other, even when its body named a network code', async () => {
    const raw = await upstashFailure(
      502,
      '<html>upstream ETIMEDOUT</html>',
      (client) => client.get('schwab:tokens'),
    );
    // Unredacted, the quoted body made it a network failure.
    expect(classifyFailure(raw).kind).toBe('network');

    const thrown = await thrownAt('get', raw);

    expect(classifyFailure(thrown)).toEqual({
      kind: 'other',
      detail: 'Upstash response was not valid JSON (body withheld)',
    });
  });
});
