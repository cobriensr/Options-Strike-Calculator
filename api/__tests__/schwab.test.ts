// @vitest-environment node

import { createHash } from 'node:crypto';

import type { Redis } from '@upstash/redis';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { _resetEnvCache } from '../_lib/env.js';
import { TIMEOUTS } from '../_lib/constants.js';

// Use vi.hoisted so these are available when vi.mock factory runs (hoisted above imports)
const { mockRedisGet, mockRedisSet, mockRedisDel, mockRedisEval } = vi.hoisted(
  () => ({
    mockRedisGet: vi.fn(),
    mockRedisSet: vi.fn(),
    mockRedisDel: vi.fn(),
    mockRedisEval: vi.fn(),
  }),
);

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const mockSentry = vi.hoisted(() => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock('../_lib/logger.js', () => ({ default: mockLogger }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: mockSentry,
  metrics: { increment: vi.fn() },
}));

/** Every Redis client the modules build, with the config it was built with. */
interface MockRedisClient {
  config: {
    retry?: { retries?: number };
    signal?: () => AbortSignal;
  };
}
const redisClients = vi.hoisted(() => [] as MockRedisClient[]);

vi.mock('@upstash/redis', () => {
  return {
    Redis: class MockRedis {
      // Shared mocks; `mock.contexts` records WHICH client served each call.
      get = mockRedisGet;
      set = mockRedisSet;
      del = mockRedisDel;
      eval = mockRedisEval;
      config: MockRedisClient['config'];
      constructor(config: MockRedisClient['config']) {
        this.config = config;
        redisClients.push(this);
      }
    },
  };
});

/** The fail-fast client schwab.ts builds for its lock-path calls. */
function lockPathClient() {
  return redisClients.find((c) => c.config.retry?.retries === 1);
}

/** The client (`this`) that served each call of a mock, paired with its args. */
function callsWithClient(mock: typeof mockRedisGet) {
  return mock.mock.calls.map((args, i) => ({
    args,
    client: mock.mock.contexts[i] as MockRedisClient,
  }));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The 400 body Schwab actually returned in prod (2026-09-21 → 09-28) for a
 * dead refresh token: the real `invalid_grant` is double-encoded inside an
 * outer `unsupported_token_type` error.
 */
const INVALID_GRANT_BODY =
  '{"error":"unsupported_token_type","error_description":"400 Bad Request: \\"{\\"error_description\\":\\"Refresh token is invalid, expired or revoked\\",\\"error\\":\\"invalid_grant\\"}\\""}';

/** Stored tokens whose access token is inside the 60 s refresh buffer. */
function staleTokens(overrides: Record<string, unknown> = {}) {
  return {
    accessToken: 'old-tok',
    refreshToken: 'ref-tok',
    expiresAt: Date.now() + 30_000,
    refreshExpiresAt: Date.now() + 3 * DAY_MS,
    ...overrides,
  };
}

/** A successful Schwab token-endpoint response. */
function tokenResponse(body: Record<string, unknown>) {
  return {
    ok: true,
    status: 200,
    json: () =>
      Promise.resolve({
        expires_in: 1800,
        token_type: 'Bearer',
        scope: 'api',
        id_token: '',
        ...body,
      }),
  };
}

/** A failed Schwab token-endpoint response. */
function tokenFailure(status: number, body: string) {
  return { ok: false, status, text: () => Promise.resolve(body) };
}

/** A successful token-endpoint response with EXACTLY this JSON body. */
function okJson(body: unknown) {
  return { ok: true, status: 200, json: () => Promise.resolve(body) };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * The owner's plain Schwab account number, and the value the owner sets in
 * OWNER_SCHWAB_ACCOUNT_SHA256 (sha256 of `accountNumber`, not `hashValue`).
 */
const OWNER_ACCOUNT = '12345678';
const OWNER_ACCOUNT_SHA256 = sha256Hex(OWNER_ACCOUNT);

const TOKEN_URL = 'https://api.schwabapi.com/v1/oauth/token';
const ACCOUNT_NUMBERS_URL =
  'https://api.schwabapi.com/trader/v1/accounts/accountNumbers';

/**
 * A stand-in for Schwab's per-account `hashValue`: like the real one, 64
 * uppercase hex characters, so it passes the env format check.
 */
function hashValueOf(accountNumber: string): string {
  return sha256Hex(`schwab-hash-value:${accountNumber}`).toUpperCase();
}

/** A 2xx accountNumbers response listing these plain account numbers. */
function accountNumbersResponse(...accountNumbers: string[]) {
  return okJson(
    accountNumbers.map((accountNumber) => ({
      accountNumber,
      hashValue: hashValueOf(accountNumber),
    })),
  );
}

/**
 * Fetch mock for a login: the token endpoint answers `token`, the
 * accountNumbers owner check answers `accounts` (default: the owner's
 * account). An Error answer rejects, as a network failure does.
 */
function loginFetch(
  token: unknown,
  accounts: unknown = accountNumbersResponse(OWNER_ACCOUNT),
) {
  // Typed as fetch's (url, init) so tests can read each call's init.
  return vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>((url) => {
    const answer = url === ACCOUNT_NUMBERS_URL ? accounts : token;
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  });
}

/** Calls to the Redis SET mock that wrote the token record (not the lock). */
function tokenWrites() {
  return mockRedisSet.mock.calls.filter((c) => c[0] === 'schwab:tokens');
}

/** SET NX calls against the refresh lock. */
function lockAcquires() {
  return mockRedisSet.mock.calls.filter((c) => c[0] === 'schwab:refresh_lock');
}

/**
 * EVAL calls against the token record: the rejected-token
 * compare-and-delete and the refreshed-token compare-and-set.
 */
function tokenEvals() {
  return mockRedisEval.mock.calls.filter((c) => c[1][0] === 'schwab:tokens');
}

/** The refreshed-token compare-and-set EVAL calls. */
function storeEvals() {
  return tokenEvals().filter(([script]) => String(script).includes("'SET'"));
}

/** Refreshed records written via compare-and-set, as Redis would hold them. */
function refreshStores() {
  return storeEvals().map(([, , args]) => ({
    needle: args[0] as string,
    tokens: JSON.parse(args[1] as string) as Record<string, unknown>,
    ttlSec: Number(args[2]),
  }));
}

/** EVAL calls against the refresh lock (the fenced release). */
function lockReleases() {
  return mockRedisEval.mock.calls.filter(
    (c) => c[1][0] === 'schwab:refresh_lock',
  );
}

/**
 * Answer every token-record EVAL (compare-and-delete / compare-and-set) with
 * `tokenResult` (0 absent / 1 done / 2 record holds a different token) and
 * the fenced lock release with `lockResult` (1 released / 0 not ours).
 */
function evalAnswers(tokenResult: number, lockResult = 1) {
  mockRedisEval.mockImplementation((_script: string, keys: string[]) =>
    Promise.resolve(keys[0] === 'schwab:tokens' ? tokenResult : lockResult),
  );
}

/** Made-up tokens for the errors that carry token text. */
const LEAK_ACCESS = 'made-up-access-0101';
const LEAK_REFRESH = 'made-up-refresh-0202';
const LEAK_RECORD = {
  accessToken: LEAK_ACCESS,
  refreshToken: LEAK_REFRESH,
  expiresAt: 1,
  refreshExpiresAt: 2,
};

/**
 * What the real `@upstash/redis` client throws for `call` when `fetch` answers
 * `status` with `body`, so the message comes from the package's own code. This
 * file mocks the package, so the real client comes from `vi.importActual`; the
 * suite's request block is not on it, because this file's mock replaces the
 * one in setup.ts. The stubbed `fetch` reaches no host.
 */
async function upstashFailure(
  status: number,
  body: string,
  call: (client: Redis) => Promise<unknown>,
): Promise<Error> {
  const actual =
    await vi.importActual<typeof import('@upstash/redis')>('@upstash/redis');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status })),
  );
  const client = new actual.Redis({
    url: 'https://upstash.invalid',
    token: 'made-up',
    retry: { retries: 0 },
    enableTelemetry: false,
  });
  return call(client).then(
    () => Promise.reject(new Error('the Upstash call succeeded')),
    (err: unknown) => err as Error,
  );
}

import {
  getAccessToken,
  storeInitialTokens,
  getAuthUrl,
} from '../_lib/schwab.js';

describe('schwab', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    // Logins pass the owner check unless a test says otherwise.
    process.env.OWNER_SCHWAB_ACCOUNT_SHA256 = OWNER_ACCOUNT_SHA256;
    _resetEnvCache();
    vi.restoreAllMocks();
    mockRedisGet.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockReset();
    mockRedisEval.mockReset();
    // Default: the refreshed-token compare-and-set writes, the release frees.
    evalAnswers(1);
    mockSentry.captureException.mockClear();
    mockSentry.captureMessage.mockClear();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // ============================================================
  // getAuthUrl
  // ============================================================

  describe('getAuthUrl', () => {
    it('returns null when credentials are missing', async () => {
      delete process.env.SCHWAB_CLIENT_ID;
      delete process.env.SCHWAB_CLIENT_SECRET;
      expect(await getAuthUrl('http://localhost/callback')).toBeNull();
    });

    it('returns auth URL with client_id, redirect_uri, and state', async () => {
      process.env.SCHWAB_CLIENT_ID = 'my-client-id';
      process.env.SCHWAB_CLIENT_SECRET = 'my-secret';
      mockRedisSet.mockResolvedValue('OK');
      const result = await getAuthUrl('https://example.com/callback');
      expect(result).not.toBeNull();
      expect(result!.url).toContain('api.schwabapi.com/v1/oauth/authorize');
      expect(result!.url).toContain('client_id=my-client-id');
      expect(result!.url).toContain('redirect_uri=');
      expect(result!.url).toContain('response_type=code');
      expect(result!.url).toContain('state=');
      expect(result!.state).toBeTruthy();
      expect(result!.state).toHaveLength(64); // 32 bytes hex
      // Verify state was stored in Redis with 10 min TTL
      expect(mockRedisSet).toHaveBeenCalledWith(
        `oauth:state:${result!.state}`,
        '1',
        { ex: 600 },
      );
    });
  });

  // ============================================================
  // getAccessToken
  // ============================================================

  describe('getAccessToken', () => {
    it('returns missing_config error when credentials are not set', async () => {
      delete process.env.SCHWAB_CLIENT_ID;
      delete process.env.SCHWAB_CLIENT_SECRET;
      const result = await getAccessToken();
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('missing_config');
      }
    });

    it('returns expired_refresh error when no tokens in Redis', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisGet.mockResolvedValue(null);

      const result = await getAccessToken();
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('expired_refresh');
        expect(result.error.message).toContain('No tokens found');
      }
    });

    it('returns expired_refresh error when refresh token is expired', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisGet.mockResolvedValue({
        accessToken: 'tok',
        refreshToken: 'ref',
        expiresAt: Date.now() + 600_000,
        refreshExpiresAt: Date.now() - 1000, // expired
      });

      const result = await getAccessToken();
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('expired_refresh');
        expect(result.error.message).toContain('re-authenticate');
      }
    });

    it('returns valid token when access token is still fresh', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisGet.mockResolvedValue({
        accessToken: 'valid-tok',
        refreshToken: 'ref',
        expiresAt: Date.now() + 600_000, // 10 min from now (> 1 min buffer)
        refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      });

      const result = await getAccessToken();
      expect('error' in result).toBe(false);
      if ('token' in result) {
        expect(result.token).toBe('valid-tok');
      }
    });

    it('refreshes token when access token is about to expire', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      // Token expires in 30 seconds (within 60s buffer)
      mockRedisGet.mockResolvedValue({
        accessToken: 'old-tok',
        refreshToken: 'ref-tok',
        expiresAt: Date.now() + 30_000,
        refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      });

      // Mock the lock acquisition
      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);

      // Mock the token refresh fetch
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () =>
            Promise.resolve({
              access_token: 'new-access-tok',
              refresh_token: 'new-refresh-tok',
              expires_in: 1800,
              token_type: 'Bearer',
              scope: 'api',
              id_token: '',
            }),
        }),
      );

      const result = await getAccessToken();
      expect('token' in result).toBe(true);
      if ('token' in result) {
        expect(result.token).toBe('new-access-tok');
      }

      vi.unstubAllGlobals();
    });

    it('returns token_error when refresh fails', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      mockRedisGet.mockResolvedValue({
        accessToken: 'old-tok',
        refreshToken: 'ref-tok',
        expiresAt: Date.now() + 30_000,
        refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      });

      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 400,
          text: () => Promise.resolve('Invalid grant'),
        }),
      );

      const result = await getAccessToken();
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('token_error');
        expect(result.error.message).toContain('400');
      }

      vi.unstubAllGlobals();
    });

    it('returns token_error when token refresh fetch times out (AbortError)', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      mockRedisGet.mockResolvedValue({
        accessToken: 'old-tok',
        refreshToken: 'ref-tok',
        expiresAt: Date.now() + 30_000,
        refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      });

      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);

      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockRejectedValue(
            new DOMException('The operation was aborted.', 'AbortError'),
          ),
      );

      const result = await getAccessToken();
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('token_error');
      }

      vi.unstubAllGlobals();
    });

    it('reports a refresh fetch that rejects with a non-Error as token_error, keeping the stored tokens', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisGet.mockResolvedValue(staleTokens());
      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue('connection reset'));

      const result = await getAccessToken();

      // No Error to read a message from, so the generic text answers.
      expect(result).toEqual({
        error: { type: 'token_error', message: 'Token refresh failed' },
      });
      expect(mockSentry.captureException).toHaveBeenCalledTimes(1);
      expect(mockSentry.captureException).toHaveBeenCalledWith(
        'connection reset',
      );
      // A transient failure must not log the owner out.
      expect(mockRedisDel).not.toHaveBeenCalledWith('schwab:tokens');
    });

    it('serves the warm in-memory token when the Redis read fails', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      // Warm this instance's in-memory cache with a successful refresh
      // (initial read + the lock holder's re-read).
      mockRedisGet
        .mockResolvedValueOnce(staleTokens())
        .mockResolvedValueOnce(staleTokens());
      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            tokenResponse({ access_token: 'warm-tok', refresh_token: 'r' }),
          ),
      );
      expect(await getAccessToken()).toEqual({ token: 'warm-tok' });

      // Upstash blip: the read throws, the warm access token still works.
      mockRedisGet.mockRejectedValueOnce(new Error('upstash down'));
      expect(await getAccessToken()).toEqual({ token: 'warm-tok' });
      expect(mockSentry.captureException).not.toHaveBeenCalled();
    });

    it('reports a Redis read error as token_error, not "No tokens found"', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      // Push the clock a day forward so any in-memory token warmed by an
      // earlier test is expired and the fallback cannot mask the error.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY_MS);
      const redisErr = new Error('upstash down');
      mockRedisGet.mockRejectedValue(redisErr);

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'token_error',
          message: expect.stringContaining('upstash down'),
        },
      });
      if ('error' in result) {
        expect(result.error.message).not.toContain('No tokens found');
      }
      // Loud: the read failure is captured, not silently mapped to "logged out".
      expect(mockSentry.captureException).toHaveBeenCalledWith(redisErr);
    });

    it('reports a Redis read that rejects with a non-Error by its text, not as a logout', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      // A day forward, so a token warmed by an earlier test cannot mask it.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY_MS);
      mockRedisGet.mockRejectedValue('upstash down');

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'token_error',
          message: 'Token store read failed: upstash down',
        },
      });
      expect(mockSentry.captureException).toHaveBeenCalledWith('upstash down');
    });

    // The message goes to HTTP clients and, through cron metadata, to Axiom,
    // past the logger's and Sentry's redaction.
    it.each([
      [
        'an UpstashError whose message holds a token write',
        () =>
          upstashFailure(400, JSON.stringify({ error: 'ERR fake' }), (client) =>
            client.set('schwab:tokens', LEAK_RECORD),
          ),
        'Token store read failed: ERR fake',
      ],
      [
        'an UpstashJSONParseError that quotes the stored record',
        () =>
          upstashFailure(
            200,
            // A 2xx reply cut off mid-record.
            `[{"result":${JSON.stringify(JSON.stringify(LEAK_RECORD)).slice(0, -12)}`,
            (client) => client.get('schwab:tokens'),
          ),
        'Token store read failed: Upstash response was not valid JSON (body withheld)',
      ],
    ])(
      'keeps the tokens out of the message when the read rejects with %s',
      async (_name, fail, message) => {
        process.env.SCHWAB_CLIENT_ID = 'id';
        process.env.SCHWAB_CLIENT_SECRET = 'secret';
        const readErr = await fail();
        // The package's own message carries a token: without this the rest
        // would pass on any error.
        expect(readErr.message).toContain(LEAK_ACCESS);
        // A day forward, so a token warmed by an earlier test cannot mask it.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + DAY_MS);
        mockRedisGet.mockRejectedValue(readErr);

        const result = await getAccessToken();

        expect(result).toEqual({ error: { type: 'token_error', message } });
        const text = JSON.stringify(result);
        expect(text).not.toContain(LEAK_ACCESS);
        expect(text).not.toContain(LEAK_REFRESH);
      },
    );

    it('reports an absent token key as expired_refresh even with a warm in-memory token', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      mockRedisGet
        .mockResolvedValueOnce(staleTokens())
        .mockResolvedValueOnce(staleTokens());
      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            tokenResponse({ access_token: 'warm-tok', refresh_token: 'r' }),
          ),
      );
      expect(await getAccessToken()).toEqual({ token: 'warm-tok' });

      // The key is genuinely gone (TTL or a cleared rejection) — that is
      // "logged out", and the in-memory fallback is only for read errors.
      mockRedisGet.mockResolvedValueOnce(null);
      const result = await getAccessToken();
      expect(result).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('No tokens found'),
        },
      });
    });

    it('handles Redis store failure gracefully during refresh', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      mockLogger.error.mockReset();

      // Return expired access token so refresh is triggered
      mockRedisGet.mockResolvedValue({
        accessToken: 'old-tok',
        refreshToken: 'ref-tok',
        expiresAt: Date.now() + 30_000,
        refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      });

      // Lock acquisition succeeds; the refreshed-token compare-and-set fails.
      mockRedisSet.mockResolvedValue('OK');
      mockRedisEval.mockImplementation((_script: string, keys: string[]) =>
        keys[0] === 'schwab:tokens'
          ? Promise.reject(new Error('Redis write failed'))
          : Promise.resolve(1),
      );

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () =>
            Promise.resolve({
              access_token: 'new-tok',
              refresh_token: 'new-ref',
              expires_in: 1800,
              token_type: 'Bearer',
              scope: 'api',
              id_token: '',
            }),
        }),
      );

      const result = await getAccessToken();
      // Should still return the token even though storage failed
      expect('token' in result).toBe(true);
      if ('token' in result) {
        expect(result.token).toBe('new-tok');
      }
      // storeTokens retries 3 times, logging each failure + final exhaustion
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error), attempt: 0 }),
        'storeTokens: Redis write failed',
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        'storeTokens: all attempts exhausted, tokens NOT persisted',
      );
      expect(storeEvals()).toHaveLength(3);
      expect(mockSentry.captureException).toHaveBeenCalledTimes(1);

      vi.unstubAllGlobals();
    });

    it('falls back when lock acquisition fails (Redis error)', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      mockRedisGet.mockResolvedValue({
        accessToken: 'old-tok',
        refreshToken: 'ref-tok',
        expiresAt: Date.now() + 30_000,
        refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      });

      // Lock acquisition throws (Redis error) → acquireLock returns true (proceed anyway)
      let setCallCount = 0;
      mockRedisSet.mockImplementation(() => {
        setCallCount++;
        if (setCallCount === 1) return Promise.reject(new Error('Redis down'));
        return Promise.resolve('OK');
      });
      mockRedisDel.mockResolvedValue(1);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () =>
            Promise.resolve({
              access_token: 'fallback-tok',
              refresh_token: 'new-ref',
              expires_in: 1800,
              token_type: 'Bearer',
              scope: 'api',
              id_token: '',
            }),
        }),
      );

      const result = await getAccessToken();
      expect('token' in result).toBe(true);
      if ('token' in result) {
        expect(result.token).toBe('fallback-tok');
      }

      vi.unstubAllGlobals();
    });

    it('waits for lock release when another invocation is refreshing', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      mockRedisGet
        // First call: getStoredTokens (expired access token)
        .mockResolvedValueOnce({
          accessToken: 'old-tok',
          refreshToken: 'ref-tok',
          expiresAt: Date.now() + 30_000,
          refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        })
        // Second call: acquireLock check — lock is held (returns non-null)
        // Actually acquireLock uses set with NX, not get. Let me reconsider.
        // waitForLockRelease calls redis.get(LOCK_KEY)
        // First get in waitForLockRelease: lock still held
        .mockResolvedValueOnce('1')
        // Second get in waitForLockRelease: lock released
        .mockResolvedValueOnce(null)
        // Third call: getStoredTokens after lock release — fresh tokens
        .mockResolvedValueOnce({
          accessToken: 'fresh-tok',
          refreshToken: 'fresh-ref',
          expiresAt: Date.now() + 1_800_000,
          refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        });

      // Lock NOT acquired (NX fails — another process holds it)
      mockRedisSet.mockResolvedValue(null);
      mockRedisDel.mockResolvedValue(1);

      // fetch should NOT be called since we read fresh tokens after lock release
      const mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);

      const result = await getAccessToken();
      expect('token' in result).toBe(true);
      if ('token' in result) {
        expect(result.token).toBe('fresh-tok');
      }
      // Should not have called Schwab token endpoint
      expect(mockFetch).not.toHaveBeenCalled();

      vi.unstubAllGlobals();
    });

    it('retries lock acquisition when wait yields stale tokens (BE-CRON-001)', async () => {
      // Scenario: a previous winner either crashed or had its lock TTL
      // expire before it could write fresh tokens. A losing instance
      // waits for lock release, finds the tokens are still stale, and
      // must re-acquire the lock itself rather than falling through to
      // an unlocked refresh (which would re-create the thundering herd
      // the lock was designed to prevent).
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      mockRedisGet
        // getStoredTokens: expired access token
        .mockResolvedValueOnce({
          accessToken: 'old-tok',
          refreshToken: 'ref-tok',
          expiresAt: Date.now() + 30_000,
          refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        })
        // waitForLockRelease: lock released immediately
        .mockResolvedValueOnce(null)
        // getStoredTokens after lock release: still stale (winner crashed)
        .mockResolvedValueOnce({
          accessToken: 'still-old',
          refreshToken: 'ref-tok',
          expiresAt: Date.now() + 30_000,
          refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        })
        // our re-read once we hold the lock: still stale → refresh
        .mockResolvedValueOnce(staleTokens());

      // Lock NOT acquired on first attempt, acquired on second.
      // (mockResolvedValue supplies all subsequent calls, including
      // the storeTokens write that happens after Schwab succeeds.)
      mockRedisSet.mockResolvedValueOnce(null).mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: 'finally-fresh',
            refresh_token: 'new-ref',
            expires_in: 1800,
            token_type: 'Bearer',
            scope: 'api',
            id_token: '',
          }),
      });
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();
      expect('token' in result).toBe(true);
      if ('token' in result) {
        expect(result.token).toBe('finally-fresh');
      }

      // Schwab's token endpoint should have been called exactly ONCE —
      // not once per waiting instance. This is the BE-CRON-001
      // thundering-herd guarantee: only a lock holder ever issues the
      // refresh request. If the retry loop ever fell through to an
      // unlocked refresh, a fix regression would show up as ≥2 fetch
      // calls here.
      const tokenCalls = fetchMock.mock.calls.filter((call) =>
        String(call[0]).includes('/oauth/token'),
      );
      expect(tokenCalls).toHaveLength(1);

      // releaseLock must have been called after the successful retry,
      // so the next instance can proceed.
      expect(lockReleases()).toHaveLength(1);

      vi.unstubAllGlobals();
    });

    it('throws token_error after exhausting lock attempts (BE-CRON-001)', async () => {
      // Scenario: lock is contended and every time we wait for
      // release + check stored tokens, they're still stale. After
      // LOCK_MAX_ATTEMPTS (3) failed attempts, the function must
      // throw rather than silently fall through to an unlocked
      // refresh. The outer getAccessToken wraps the throw into a
      // token_error so the caller gets a loud failure.
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      const stale = {
        accessToken: 'stale',
        refreshToken: 'ref-tok',
        expiresAt: Date.now() + 30_000, // < BUFFER_MS (60_000) → treated as expired
        refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      };

      mockRedisGet
        // getStoredTokens (initial)
        .mockResolvedValueOnce(stale)
        // waitForLockRelease poll 1 (attempt 1)
        .mockResolvedValueOnce(null)
        // getStoredTokens post-wait (attempt 1): still stale
        .mockResolvedValueOnce(stale)
        // waitForLockRelease poll 1 (attempt 2)
        .mockResolvedValueOnce(null)
        // getStoredTokens post-wait (attempt 2): still stale
        .mockResolvedValueOnce(stale)
        // waitForLockRelease poll 1 (attempt 3)
        .mockResolvedValueOnce(null)
        // getStoredTokens post-wait (attempt 3): still stale
        .mockResolvedValueOnce(stale);

      // Lock NEVER acquired — every set(NX) returns null.
      mockRedisSet.mockResolvedValue(null);
      mockRedisDel.mockResolvedValue(1);

      // fetch should NEVER be called — we never acquire the lock, so
      // we never issue a Schwab refresh request.
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('token_error');
        expect(result.error.message).toContain('exhausted');
      }

      // The critical assertion: Schwab's OAuth endpoint was NEVER
      // called. If the loop ever fell through to an unlocked refresh,
      // this count would be ≥1.
      expect(fetchMock).not.toHaveBeenCalled();

      vi.unstubAllGlobals();
    });

    it('handles waitForLockRelease Redis error gracefully', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      mockRedisGet
        // getStoredTokens: expired access token
        .mockResolvedValueOnce({
          accessToken: 'old-tok',
          refreshToken: 'ref-tok',
          expiresAt: Date.now() + 30_000,
          refreshExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        })
        // waitForLockRelease: Redis throws → returns early
        .mockRejectedValueOnce(new Error('Redis down'))
        // getStoredTokens after lock wait: still stale → retry the lock
        .mockResolvedValueOnce(staleTokens())
        // our re-read once we hold the lock: still stale → refresh
        .mockResolvedValueOnce(staleTokens());

      // Lock NOT acquired
      mockRedisSet.mockResolvedValueOnce(null).mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () =>
            Promise.resolve({
              access_token: 'recovered-tok',
              refresh_token: 'new-ref',
              expires_in: 1800,
              token_type: 'Bearer',
              scope: 'api',
              id_token: '',
            }),
        }),
      );

      const result = await getAccessToken();
      expect('token' in result).toBe(true);
      if ('token' in result) {
        expect(result.token).toBe('recovered-tok');
      }

      vi.unstubAllGlobals();
    });
  });

  // ============================================================
  // Where the stored tokens stand: the 60 s buffer, the refresh expiry
  // ============================================================
  //
  // `assessTokens` and `basicAuthHeader` are private to schwab.ts, so their
  // rules are pinned here, through `getAccessToken`, with the clock fixed.
  // A refresh shows as one call to the token endpoint.

  describe('where the stored tokens stand', () => {
    const NOW = Date.UTC(2026, 10, 24, 15, 0, 0);

    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
    });

    /** Store tokens that expire `accessIn` and `refreshIn` ms from NOW. */
    function storeTokens(accessIn: number, refreshIn: number) {
      mockRedisGet.mockResolvedValue({
        accessToken: 'stored-access',
        refreshToken: 'stored-refresh',
        expiresAt: NOW + accessIn,
        refreshExpiresAt: NOW + refreshIn,
      });
      const fetchMock = vi.fn().mockResolvedValue(
        tokenResponse({
          access_token: 'new-access',
          refresh_token: 'stored-refresh',
        }),
      );
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    // The access token is used as stored while `now < expiresAt - 60 s`, and
    // refreshed from the moment that stops holding.
    it.each([
      ['10 minutes left: used as stored', 600_000, false],
      [
        'a millisecond more than the buffer left: used as stored',
        60_001,
        false,
      ],
      ['exactly the buffer left: refreshed', 60_000, true],
      ['a millisecond less than the buffer left: refreshed', 59_999, true],
      ['no time left: refreshed', 0, true],
      ['expired a minute ago: refreshed', -60_000, true],
    ])(
      'with the access token having %s',
      async (_label, accessIn, refreshed) => {
        const fetchMock = storeTokens(accessIn, 3 * DAY_MS);

        expect(await getAccessToken()).toEqual({
          token: refreshed ? 'new-access' : 'stored-access',
        });
        expect(fetchMock).toHaveBeenCalledTimes(refreshed ? 1 : 0);
      },
    );

    // The refresh token has no buffer, and it is still good at the very tick it
    // expires (`now > refreshExpiresAt` is what lapses it): a millisecond later
    // it is refused. Both access-token states are checked, because the login is
    // judged before the access token is read.
    const STILL_VALID = [
      ['a millisecond before the refresh token expires', 1],
      ['at the very tick the refresh token expires', 0],
    ] as const;

    it.each(STILL_VALID)(
      'uses a fresh access token as stored %s',
      async (_label, refreshIn) => {
        const fetchMock = storeTokens(600_000, refreshIn);

        expect(await getAccessToken()).toEqual({ token: 'stored-access' });
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each(STILL_VALID)(
      'still refreshes a stale access token %s: the login counts as valid',
      async (_label, refreshIn) => {
        const fetchMock = storeTokens(0, refreshIn);

        expect(await getAccessToken()).toEqual({ token: 'new-access' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );

    it('reports a login that lapsed a millisecond ago, and does not call Schwab', async () => {
      const fetchMock = storeTokens(600_000, -1);

      const result = await getAccessToken();

      expect(result).toMatchObject({ error: { type: 'expired_refresh' } });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends the client credentials as one Basic header, as they are, with the stored refresh token', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id+chars=';
      process.env.SCHWAB_CLIENT_SECRET = 'secret/&';
      const fetchMock = storeTokens(0, 3 * DAY_MS);

      await getAccessToken();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe(TOKEN_URL);
      expect(init.method).toBe('POST');
      // base64 of the literal text "id+chars=:secret/&": the id, a colon, the
      // secret, with nothing in either escaped first.
      expect(init.headers).toEqual({
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic aWQrY2hhcnM9OnNlY3JldC8m',
      });
      const body = init.body as URLSearchParams;
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('stored-refresh');
    });
  });

  // ============================================================
  // Refresh-token lifetime + rejection (2026-09-29 logout incident)
  // ============================================================

  describe('refresh-token lifetime', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);
    });

    it('keeps the stored refreshExpiresAt fixed across an access-token refresh', async () => {
      const refreshExpiresAt = Date.now() + 2 * DAY_MS;
      mockRedisGet.mockResolvedValue(staleTokens({ refreshExpiresAt }));
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          tokenResponse({
            access_token: 'new-access',
            refresh_token: 'ref-tok',
          }),
        ),
      );

      expect(await getAccessToken()).toEqual({ token: 'new-access' });

      // Written by compare-and-set only — never an unconditional SET.
      expect(tokenWrites()).toHaveLength(0);
      const stores = refreshStores();
      expect(stores).toHaveLength(1);
      const { tokens: written, ttlSec } = stores[0]!;
      expect(written.accessToken).toBe('new-access');
      // The refresh token's 7 days run from the ORIGINAL login — a refresh
      // must not slide the expiry forward.
      expect(written.refreshExpiresAt).toBe(refreshExpiresAt);
      // TTL = remaining refresh lifetime + 1 day buffer (≈ 3 days), not 8.
      const expectedTtlSec = Math.floor((2 * DAY_MS + DAY_MS) / 1000);
      expect(ttlSec).toBeGreaterThan(expectedTtlSec - 5);
      expect(ttlSec).toBeLessThanOrEqual(expectedTtlSec);
    });

    it('keeps the stored refresh token when Schwab omits refresh_token on refresh', async () => {
      mockRedisGet.mockResolvedValue(staleTokens());
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(tokenResponse({ access_token: 'new-access' })),
      );

      expect(await getAccessToken()).toEqual({ token: 'new-access' });

      const { tokens: written } = refreshStores()[0]!;
      expect(written.refreshToken).toBe('ref-tok');
    });

    it('stores a rotated refresh token when Schwab returns one', async () => {
      mockRedisGet.mockResolvedValue(staleTokens());
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          tokenResponse({
            access_token: 'new-access',
            refresh_token: 'rotated-ref',
          }),
        ),
      );

      await getAccessToken();

      const { tokens: written } = refreshStores()[0]!;
      expect(written.refreshToken).toBe('rotated-ref');
    });

    it('sets a fresh 7-day refresh expiry only on the authorization-code exchange', async () => {
      vi.stubGlobal(
        'fetch',
        loginFetch(
          tokenResponse({
            access_token: 'a',
            refresh_token: 'r',
          }),
        ),
      );
      const before = Date.now();

      await storeInitialTokens('code', 'https://example.com/cb');

      const [, written] = tokenWrites()[0]!;
      expect(written.refreshExpiresAt).toBeGreaterThanOrEqual(
        before + 7 * DAY_MS,
      );
      expect(written.refreshExpiresAt).toBeLessThanOrEqual(
        Date.now() + 7 * DAY_MS,
      );
    });
  });

  describe('rejected refresh token (invalid_grant)', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisSet.mockResolvedValue('OK'); // refresh lock acquired
      mockRedisDel.mockResolvedValue(1);
    });

    it('clears the tokens, captures ONE refresh_rejected warning, and returns expired_refresh', async () => {
      const record = staleTokens();
      mockRedisGet.mockResolvedValue(record);
      evalAnswers(1); // compare-and-delete: deleted
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY));
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('re-authenticate'),
        },
      });
      // One compare-and-delete, keyed on the refresh token that FAILED. The
      // needle must be a fragment of the record exactly as @upstash/redis
      // serializes it (JSON.stringify), fenced by the JSON quotes so it
      // cannot prefix-match a longer token.
      expect(tokenEvals()).toHaveLength(1);
      const [script, keys, [needle]] = tokenEvals()[0]!;
      expect(script).toContain("redis.call('DEL', KEYS[1])");
      expect(keys).toEqual(['schwab:tokens']);
      expect(JSON.stringify(record)).toContain(needle);
      expect(
        JSON.stringify({ ...record, refreshToken: `${record.refreshToken}2` }),
      ).not.toContain(needle);
      expect(mockSentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(mockSentry.captureMessage).toHaveBeenCalledWith(
        'schwab.auth.refresh_rejected',
        expect.objectContaining({
          level: 'warning',
          fingerprint: ['schwab.auth.refresh_rejected'],
        }),
      );
      // A rejection is a state transition, not an exception.
      expect(mockSentry.captureException).not.toHaveBeenCalled();
      // Nothing re-persisted the dead tokens; the lock was released.
      expect(tokenWrites()).toHaveLength(0);
      expect(lockReleases()).toHaveLength(1);
    });

    it('matches a token full of Lua pattern characters literally (plain find on the real serialization)', async () => {
      // Every Lua magic character: without plain find these would be read
      // as a pattern and could miss the stored token or match another.
      const magic = 'a-b.c%d+e*f?g[h]i(j)k^l$m';
      const record = staleTokens({ refreshToken: magic });
      mockRedisGet.mockResolvedValue(record);
      evalAnswers(1);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY)),
      );

      await getAccessToken();

      const [script, , [needle]] = tokenEvals()[0]!;
      // Plain find (4th arg true) disables Lua patterns → a substring test.
      expect(script).toContain('string.find(raw, ARGV[1], 1, true)');
      // …so JS `includes` on the JSON.stringify'd record is its exact model.
      expect(JSON.stringify(record).includes(needle)).toBe(true);
      expect(
        JSON.stringify({ ...record, refreshToken: `${magic}x` }).includes(
          needle,
        ),
      ).toBe(false);
      expect(
        JSON.stringify({
          ...record,
          accessToken: magic,
          refreshToken: 'other',
        }).includes(needle),
      ).toBe(false);
    });

    it('stops at the local guard on the next call without calling Schwab again', async () => {
      mockRedisGet
        .mockResolvedValueOnce(staleTokens()) // initial read
        .mockResolvedValueOnce(staleTokens()); // lock holder's re-read
      evalAnswers(1);
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY));
      vi.stubGlobal('fetch', fetchMock);
      await getAccessToken();

      // The compare-and-delete removed the key.
      mockRedisGet.mockResolvedValueOnce(null);
      const second = await getAccessToken();

      expect(second).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('No tokens found'),
        },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(tokenEvals()).toHaveLength(1);
      expect(mockSentry.captureMessage).toHaveBeenCalledTimes(1);
    });

    it('treats a 401 invalid_grant the same as a 400', async () => {
      mockRedisGet.mockResolvedValue(staleTokens());
      evalAnswers(1);
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(tokenFailure(401, '{"error":"invalid_grant"}')),
      );

      const result = await getAccessToken();

      expect('error' in result && result.error.type).toBe('expired_refresh');
      expect(mockSentry.captureMessage).toHaveBeenCalledTimes(1);
    });

    it('parallel callers sharing one rejected refresh produce exactly one capture', async () => {
      mockRedisGet.mockResolvedValue(staleTokens());
      evalAnswers(1);
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY));
      vi.stubGlobal('fetch', fetchMock);

      const results = await Promise.all([
        getAccessToken(),
        getAccessToken(),
        getAccessToken(),
      ]);

      for (const r of results) {
        expect('error' in r && r.error.type).toBe('expired_refresh');
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(tokenEvals()).toHaveLength(1);
      expect(mockSentry.captureMessage).toHaveBeenCalledTimes(1);
    });

    it('does NOT wipe tokens a concurrent re-auth wrote mid-flight; uses them instead', async () => {
      mockRedisGet
        // initial read: the old, soon-to-be-rejected tokens
        .mockResolvedValueOnce(staleTokens())
        // lock holder's re-read: still the old tokens
        .mockResolvedValueOnce(staleTokens())
        // re-read after the compare-and-delete reported "replaced"
        .mockResolvedValueOnce({
          accessToken: 'reauth-access',
          refreshToken: 'reauth-ref',
          expiresAt: Date.now() + 1_800_000,
          refreshExpiresAt: Date.now() + 7 * DAY_MS,
        });
      evalAnswers(2); // key holds a DIFFERENT refresh token
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY));
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({ token: 'reauth-access' });
      expect(mockRedisDel).not.toHaveBeenCalledWith('schwab:tokens');
      expect(tokenWrites()).toHaveLength(0);
      expect(mockSentry.captureMessage).not.toHaveBeenCalled();
      // The re-read found a fresh access token — no second Schwab call.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('re-reads at most once: a second replace in the same call is a token_error', async () => {
      // Pathological: every read returns stale tokens and every
      // compare-and-delete says a different token is stored.
      mockRedisGet.mockResolvedValue(staleTokens());
      evalAnswers(2);
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY));
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'token_error',
          message: expect.stringContaining('replaced twice'),
        },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mockSentry.captureMessage).not.toHaveBeenCalled();
    });

    it('returns expired_refresh without a capture when the key was already cleared', async () => {
      mockRedisGet.mockResolvedValue(staleTokens());
      evalAnswers(0); // key absent — someone else cleared it
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY)),
      );

      const result = await getAccessToken();

      expect('error' in result && result.error.type).toBe('expired_refresh');
      expect(mockSentry.captureMessage).not.toHaveBeenCalled();
      expect(mockSentry.captureException).not.toHaveBeenCalled();
    });

    it('surfaces a failed compare-and-delete loudly but still reports expired_refresh', async () => {
      mockRedisGet.mockResolvedValue(staleTokens());
      const evalErr = new Error('EVAL failed');
      mockRedisEval.mockRejectedValue(evalErr);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY)),
      );

      const result = await getAccessToken();

      // Auth state is still "rejected" — the caller must re-auth either way.
      expect('error' in result && result.error.type).toBe('expired_refresh');
      // The dead state was NOT persisted, so this is an error, not the
      // one-shot transition warning.
      expect(mockSentry.captureException).toHaveBeenCalledWith(evalErr);
      expect(mockSentry.captureMessage).not.toHaveBeenCalled();
    });

    it('a lock loser that finds the tokens cleared while waiting stops without calling Schwab', async () => {
      mockRedisGet
        .mockResolvedValueOnce(staleTokens()) // initial read
        .mockResolvedValueOnce(null) // waitForLockRelease: lock released
        .mockResolvedValueOnce(null); // post-wait read: winner cleared the tokens
      mockRedisSet.mockResolvedValue(null); // lock NOT acquired
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('No tokens found'),
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockSentry.captureMessage).not.toHaveBeenCalled();
    });
  });

  describe('refresh failures that are NOT a rejection', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisSet.mockResolvedValue('OK');
      mockRedisDel.mockResolvedValue(1);
    });

    it.each([
      [
        'a 400 without invalid_grant',
        tokenFailure(400, '{"error":"invalid_request"}'),
      ],
      [
        'a 5xx that mentions invalid_grant',
        tokenFailure(502, 'upstream invalid_grant proxy page'),
      ],
      ['a 503', tokenFailure(503, 'Service Unavailable')],
    ])(
      '%s stays a captured token_error and keeps the tokens',
      async (_label, response) => {
        mockRedisGet.mockResolvedValue(staleTokens());
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

        const result = await getAccessToken();

        expect('error' in result && result.error.type).toBe('token_error');
        expect(mockSentry.captureException).toHaveBeenCalledTimes(1);
        expect(mockSentry.captureMessage).not.toHaveBeenCalled();
        expect(tokenEvals()).toHaveLength(0);
        expect(mockRedisDel).not.toHaveBeenCalledWith('schwab:tokens');
      },
    );

    it('a timeout stays a captured token_error and keeps the tokens', async () => {
      mockRedisGet.mockResolvedValue(staleTokens());
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockRejectedValue(
            new DOMException('The operation timed out.', 'TimeoutError'),
          ),
      );

      const result = await getAccessToken();

      expect('error' in result && result.error.type).toBe('token_error');
      expect(mockSentry.captureException).toHaveBeenCalledTimes(1);
      expect(tokenEvals()).toHaveLength(0);
    });
  });

  describe('refresh lock (R6)', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisGet.mockResolvedValue(staleTokens());
      mockRedisSet.mockResolvedValue('OK');
      evalAnswers(1);
    });

    it('holds the lock with a random token for longer than the refresh fetch can take', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenResponse({ access_token: 'a' })),
      );

      await getAccessToken();

      const refreshTimeoutMs = timeoutSpy.mock.calls[0]![0];
      const [, lockToken, opts] = lockAcquires()[0]!;
      expect(lockToken).toMatch(/^[0-9a-f]{32}$/);
      expect(opts).toMatchObject({ nx: true });
      // TTL must cover the whole hold: the fetch (bounded by its abort
      // timeout) + storeTokens' retry backoff + Redis round-trips.
      expect(opts.ex * 1000).toBeGreaterThanOrEqual(refreshTimeoutMs + 10_000);
    });

    it('uses a fresh lock token per acquisition', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenResponse({ access_token: 'a' })),
      );

      await getAccessToken();
      await getAccessToken();

      const [first, second] = lockAcquires();
      expect(first![1]).not.toBe(second![1]);
    });

    it('releases with a fenced compare-and-delete of its own token, never a bare DEL', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenResponse({ access_token: 'a' })),
      );

      await getAccessToken();

      const [, lockToken] = lockAcquires()[0]!;
      expect(lockReleases()).toHaveLength(1);
      const [script, keys, args] = lockReleases()[0]!;
      expect(script).toContain("redis.call('GET', KEYS[1]) == ARGV[1]");
      expect(keys).toEqual(['schwab:refresh_lock']);
      expect(args).toEqual([lockToken]);
      expect(mockRedisDel).not.toHaveBeenCalled();
    });

    it('leaves a lock it no longer owns alone (expired, re-acquired by another instance)', async () => {
      // The fenced release reports 0: the key holds someone else's token.
      evalAnswers(1, 0);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenResponse({ access_token: 'a' })),
      );

      const result = await getAccessToken();

      expect(result).toEqual({ token: 'a' });
      expect(mockRedisDel).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('lock no longer held'),
      );
    });

    it('fails open when Redis errors on every lock attempt', async () => {
      mockRedisSet.mockImplementation((key: string) =>
        key === 'schwab:refresh_lock'
          ? Promise.reject(new Error('upstash down'))
          : Promise.resolve('OK'),
      );
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenResponse({ access_token: 'unlocked' }));
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      // A Redis outage must not block every Schwab call.
      expect(result).toEqual({ token: 'unlocked' });
      expect(lockAcquires()).toHaveLength(3);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('WITHOUT the lock'),
      );
    });

    it('a lock loser whose post-wait read throws treats it as stale and retries the lock', async () => {
      mockRedisGet
        .mockReset()
        .mockResolvedValueOnce(staleTokens()) // initial read
        .mockResolvedValueOnce(null) // lock poll: released
        .mockRejectedValueOnce(new Error('upstash blip')) // post-wait read
        .mockResolvedValueOnce(staleTokens()); // our re-read under the lock
      mockRedisSet.mockResolvedValueOnce(null).mockResolvedValue('OK');
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenResponse({ access_token: 'second-try' }));
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({ token: 'second-try' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(lockAcquires()).toHaveLength(2);
      expect(mockSentry.captureException).not.toHaveBeenCalled();
    });
  });

  describe('lock holder re-reads under the lock', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisSet.mockResolvedValue('OK');
      evalAnswers(1);
    });

    it('stops without calling Schwab when the tokens were cleared before it got the lock', async () => {
      mockRedisGet
        .mockResolvedValueOnce(staleTokens()) // pre-lock snapshot
        .mockResolvedValueOnce(null); // cleared by the previous holder
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('No tokens found'),
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lockReleases()).toHaveLength(1);
    });

    it('returns the tokens another holder already refreshed, without calling Schwab', async () => {
      mockRedisGet.mockResolvedValueOnce(staleTokens()).mockResolvedValueOnce({
        accessToken: 'theirs',
        refreshToken: 'ref-tok',
        expiresAt: Date.now() + 1_800_000,
        refreshExpiresAt: Date.now() + 3 * DAY_MS,
      });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({ token: 'theirs' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(tokenWrites()).toHaveLength(0);
      expect(tokenEvals()).toHaveLength(0);
    });

    it('stops when the refresh token expired by the time it holds the lock', async () => {
      mockRedisGet
        .mockResolvedValueOnce(staleTokens())
        .mockResolvedValueOnce(
          staleTokens({ refreshExpiresAt: Date.now() - 1000 }),
        );
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('Refresh token expired'),
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refreshes from the re-read record, not the pre-lock snapshot', async () => {
      const reread = staleTokens({
        refreshToken: 'newer-ref',
        refreshExpiresAt: Date.now() + DAY_MS,
      });
      mockRedisGet
        .mockResolvedValueOnce(staleTokens({ refreshToken: 'old-ref' }))
        .mockResolvedValueOnce(reread);
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenResponse({ access_token: 'new-access' }));
      vi.stubGlobal('fetch', fetchMock);

      expect(await getAccessToken()).toEqual({ token: 'new-access' });

      const body = fetchMock.mock.calls[0]![1].body as URLSearchParams;
      expect(body.get('refresh_token')).toBe('newer-ref');
      const { needle, tokens: written } = refreshStores()[0]!;
      // The write is conditioned on the record we actually refreshed from.
      expect(JSON.stringify(reread)).toContain(needle);
      expect(written.refreshToken).toBe('newer-ref');
      expect(written.refreshExpiresAt).toBe(reread.refreshExpiresAt);
    });

    it('falls back to the pre-lock snapshot when the re-read fails', async () => {
      mockRedisGet
        .mockResolvedValueOnce(staleTokens())
        .mockRejectedValueOnce(new Error('upstash blip'));
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenResponse({ access_token: 'from-snapshot' }));
      vi.stubGlobal('fetch', fetchMock);

      expect(await getAccessToken()).toEqual({ token: 'from-snapshot' });

      const body = fetchMock.mock.calls[0]![1].body as URLSearchParams;
      expect(body.get('refresh_token')).toBe('ref-tok');
    });
  });

  describe('refreshed-token write (compare-and-set)', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisSet.mockResolvedValue('OK');
    });

    it('writes only if the record still holds the refresh token it refreshed with', async () => {
      const record = staleTokens();
      mockRedisGet.mockResolvedValue(record);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenResponse({ access_token: 'new-a' })),
      );

      expect(await getAccessToken()).toEqual({ token: 'new-a' });

      expect(storeEvals()).toHaveLength(1);
      const [script, keys] = storeEvals()[0]!;
      expect(keys).toEqual(['schwab:tokens']);
      expect(script).toContain('string.find(raw, ARGV[1], 1, true)');
      expect(script).toContain(
        "redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])",
      );
      const { needle, tokens } = refreshStores()[0]!;
      // Needle = the refresh-token fragment of the record as @upstash/redis
      // serializes it; it must not match a different refresh token.
      expect(JSON.stringify(record)).toContain(needle);
      expect(
        JSON.stringify({ ...record, refreshToken: 'reauth-ref' }),
      ).not.toContain(needle);
      expect(tokens).toMatchObject({
        accessToken: 'new-a',
        refreshToken: 'ref-tok',
        refreshExpiresAt: record.refreshExpiresAt,
      });
      expect(tokenWrites()).toHaveLength(0);
    });

    it('a re-auth that lands mid-refresh survives: the stale result is discarded', async () => {
      mockRedisGet
        .mockResolvedValueOnce(staleTokens()) // initial read
        .mockResolvedValueOnce(staleTokens()) // lock holder's re-read
        .mockResolvedValueOnce({
          // re-read after the write was refused: the new login
          accessToken: 'reauth-access',
          refreshToken: 'reauth-ref',
          expiresAt: Date.now() + 1_800_000,
          refreshExpiresAt: Date.now() + 7 * DAY_MS,
        });
      evalAnswers(2); // compare-and-set: record holds a DIFFERENT token
      const fetchMock = vi
        .fn()
        .mockResolvedValue(tokenResponse({ access_token: 'stale-result' }));
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({ token: 'reauth-access' });
      expect(storeEvals()).toHaveLength(1); // refused, not retried
      expect(tokenWrites()).toHaveLength(0); // nothing overwrote the login
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockSentry.captureException).not.toHaveBeenCalled();
    });

    it('does not resurrect a record that was cleared mid-refresh', async () => {
      mockRedisGet
        .mockResolvedValueOnce(staleTokens())
        .mockResolvedValueOnce(staleTokens())
        .mockResolvedValueOnce(null); // re-read after the refused write
      evalAnswers(0); // compare-and-set: key absent
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenResponse({ access_token: 'orphan' })),
      );

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('No tokens found'),
        },
      });
      expect(tokenWrites()).toHaveLength(0);
    });
  });

  describe('upstream error bodies are redacted', () => {
    // JWT-shaped secret: must never appear verbatim in an error, Sentry, or logs.
    const LEAKY =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0b2tlbiJ9.c2lnbmF0dXJlLXNlY3JldA';

    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisGet.mockResolvedValue(staleTokens());
      mockRedisSet.mockResolvedValue('OK');
    });

    it('a non-2xx refresh body is redacted in the error and the Sentry capture', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            tokenFailure(503, `{"error":"server_error","trace":"${LEAKY}"}`),
          ),
      );

      const result = await getAccessToken();

      expect('error' in result && result.error.type).toBe('token_error');
      if ('error' in result) {
        expect(result.error.message).not.toContain(LEAKY);
        expect(result.error.message).toContain('server_error');
      }
      const captured = mockSentry.captureException.mock.calls[0]![0] as Error;
      expect(captured.message).not.toContain(LEAKY);
    });

    it('the refresh_rejected warning carries a redacted detail', async () => {
      evalAnswers(1);
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            tokenFailure(
              400,
              `{"error":"invalid_grant","refresh_token":"${LEAKY}"}`,
            ),
          ),
      );

      await getAccessToken();

      const [, context] = mockSentry.captureMessage.mock.calls[0]!;
      const detail = String(context.extra.detail);
      expect(detail).toContain('invalid_grant');
      expect(detail).not.toContain(LEAKY);
    });

    it('a failed code exchange returns a redacted message', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            tokenFailure(400, `{"error":"invalid_client","echo":"${LEAKY}"}`),
          ),
      );

      const result = await storeInitialTokens('code', 'https://e.x/cb');

      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.message).toContain('invalid_client');
        expect(result.error.message).not.toContain(LEAKY);
      }
    });
  });

  describe('lock-path Redis client (fail-fast)', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisGet.mockResolvedValue(staleTokens());
      mockRedisSet.mockResolvedValue('OK');
    });

    it('is built with one retry and a fresh 2 s abort signal per command', () => {
      const client = lockPathClient();
      expect(client).toBeDefined();
      expect(client!.config.retry).toEqual({ retries: 1 });
      // Function form: Upstash mints a fresh signal per command (a shared
      // static signal would stay aborted after the first timeout).
      expect(typeof client!.config.signal).toBe('function');
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      const signal = client!.config.signal!();
      expect(timeoutSpy).toHaveBeenCalledWith(2_000);
      expect(signal.aborted).toBe(false);
    });

    it('serves every call made under the lock: acquire, re-read, compare-and-set, release', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenResponse({ access_token: 'a' })),
      );

      await getAccessToken();

      const lockClient = lockPathClient();
      const [initialRead, reRead] = callsWithClient(mockRedisGet);
      // The caller's first read keeps the default (retrying) client…
      expect(initialRead!.client).not.toBe(lockClient);
      // …everything while holding the lock is fail-fast.
      expect(reRead!.client).toBe(lockClient);
      const acquires = callsWithClient(mockRedisSet).filter(
        (c) => c.args[0] === 'schwab:refresh_lock',
      );
      expect(acquires).toHaveLength(1);
      expect(acquires[0]!.client).toBe(lockClient);
      const evals = callsWithClient(mockRedisEval);
      expect(evals).toHaveLength(2); // compare-and-set + fenced release
      for (const c of evals) expect(c.client).toBe(lockClient);
    });

    it('serves the compare-and-delete of a rejected token', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(tokenFailure(400, INVALID_GRANT_BODY)),
      );

      await getAccessToken();

      const clears = callsWithClient(mockRedisEval).filter(
        (c) => c.args[1][0] === 'schwab:tokens',
      );
      expect(clears).toHaveLength(1);
      expect(clears[0]!.client).toBe(lockPathClient());
    });
  });

  describe('routine login lapse (refresh token past its 7 days)', () => {
    const lapsed = () => staleTokens({ refreshExpiresAt: Date.now() - 1_000 });

    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
    });

    it('clears the dead record and emits ONE login_lapsed warning, without calling Schwab', async () => {
      const record = lapsed();
      mockRedisGet.mockResolvedValueOnce(record);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      expect(result).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('Refresh token expired'),
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(tokenEvals()).toHaveLength(1);
      const [script, , [needle]] = tokenEvals()[0]!;
      expect(script).toContain("redis.call('DEL', KEYS[1])");
      expect(JSON.stringify(record)).toContain(needle);
      expect(mockSentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(mockSentry.captureMessage).toHaveBeenCalledWith(
        'schwab.auth.login_lapsed',
        expect.objectContaining({
          level: 'warning',
          fingerprint: ['schwab.auth.login_lapsed'],
        }),
      );
      expect(mockSentry.captureException).not.toHaveBeenCalled();
    });

    it('later reads find the key gone and emit nothing more', async () => {
      mockRedisGet.mockResolvedValueOnce(lapsed()).mockResolvedValue(null);

      await getAccessToken();
      const later = await getAccessToken();
      await getAccessToken();

      expect(later).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('No tokens found'),
        },
      });
      expect(tokenEvals()).toHaveLength(1);
      expect(mockSentry.captureMessage).toHaveBeenCalledTimes(1);
    });

    it('parallel callers on the lapsed record produce exactly one event', async () => {
      mockRedisGet.mockResolvedValue(lapsed());
      let deleted = false;
      mockRedisEval.mockImplementation((_script: string, keys: string[]) => {
        if (keys[0] !== 'schwab:tokens') return Promise.resolve(1);
        // The first compare-and-delete removes it; the rest find it absent.
        const result = deleted ? 0 : 1;
        deleted = true;
        return Promise.resolve(result);
      });

      const results = await Promise.all([
        getAccessToken(),
        getAccessToken(),
        getAccessToken(),
      ]);

      for (const r of results) {
        expect('error' in r && r.error.type).toBe('expired_refresh');
      }
      expect(tokenEvals()).toHaveLength(3);
      expect(mockSentry.captureMessage).toHaveBeenCalledTimes(1);
    });

    it('does not clear a re-login that landed meanwhile; uses it instead', async () => {
      mockRedisGet.mockResolvedValueOnce(lapsed()).mockResolvedValueOnce({
        accessToken: 'reauth-access',
        refreshToken: 'reauth-ref',
        expiresAt: Date.now() + 1_800_000,
        refreshExpiresAt: Date.now() + 7 * DAY_MS,
      });
      evalAnswers(2); // the record holds a DIFFERENT refresh token

      const result = await getAccessToken();

      expect(result).toEqual({ token: 'reauth-access' });
      expect(mockSentry.captureMessage).not.toHaveBeenCalled();
    });

    it('surfaces a failed compare-and-delete loudly and sends no login_lapsed', async () => {
      mockRedisGet.mockResolvedValueOnce(lapsed());
      const evalErr = new Error('EVAL failed');
      mockRedisEval.mockRejectedValue(evalErr);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await getAccessToken();

      // Still logged out — the caller must re-auth either way.
      expect(result).toEqual({
        error: {
          type: 'expired_refresh',
          message: expect.stringContaining('Refresh token expired'),
        },
      });
      // The dead record was NOT cleared, so this is an error, not the
      // one-shot lapse warning (a later read retries the clear).
      expect(mockSentry.captureException).toHaveBeenCalledTimes(1);
      expect(mockSentry.captureException).toHaveBeenCalledWith(evalErr);
      expect(mockSentry.captureMessage).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('authorization-code exchange persistence', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      vi.stubGlobal(
        'fetch',
        loginFetch(
          tokenResponse({
            access_token: 'login-access',
            refresh_token: 'login-ref',
          }),
        ),
      );
    });

    it('reports a failed write as token_error instead of success', async () => {
      mockRedisSet.mockRejectedValue(new Error('upstash down'));

      const result = await storeInitialTokens('code', 'https://e.x/cb');

      expect(result).toEqual({
        error: {
          type: 'token_error',
          message: expect.stringContaining('could not be stored'),
        },
      });
      expect(tokenWrites()).toHaveLength(3); // retried before giving up
      // Captured once — by the callback that receives this error, not here.
      expect(mockSentry.captureException).not.toHaveBeenCalled();
    });

    it('warms the in-memory fallback so a Redis read blip right after login still works', async () => {
      mockRedisSet.mockResolvedValue('OK');

      expect(await storeInitialTokens('code', 'https://e.x/cb')).toEqual({
        success: true,
      });
      mockRedisGet.mockRejectedValueOnce(new Error('upstash blip'));

      expect(await getAccessToken()).toEqual({ token: 'login-access' });
    });

    it('does not warm the fallback when the write failed', async () => {
      // A day ahead, so tokens cached by earlier tests are already expired.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + DAY_MS);
      mockRedisSet.mockRejectedValue(new Error('upstash down'));
      await storeInitialTokens('code', 'https://e.x/cb');
      mockRedisGet.mockRejectedValueOnce(new Error('upstash blip'));

      const result = await getAccessToken();

      expect('error' in result && result.error.type).toBe('token_error');
    });
  });

  describe('owner check on login (OWNER_SCHWAB_ACCOUNT_SHA256)', () => {
    const LOGIN = tokenResponse({
      access_token: 'login-access',
      refresh_token: 'login-ref',
    });

    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisSet.mockResolvedValue('OK');
    });

    it('match: checks accountNumbers with the NEW access token, then stores the tokens', async () => {
      const fetchMock = loginFetch(LOGIN);
      vi.stubGlobal('fetch', fetchMock);

      expect(await storeInitialTokens('code', 'https://e.x/cb')).toEqual({
        success: true,
      });

      // The code exchange, then the owner check: no other Schwab call.
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        TOKEN_URL,
        ACCOUNT_NUMBERS_URL,
      ]);
      const [, init] = fetchMock.mock.calls[1]!;
      const headers = init!.headers as Record<string, string>;
      // The token just issued, not whatever the store holds.
      expect(headers.Authorization).toBe('Bearer login-access');
      expect(init!.signal).toBeInstanceOf(AbortSignal);
      expect(tokenWrites()).toHaveLength(1);
      expect(tokenWrites()[0]![1]).toMatchObject({
        accessToken: 'login-access',
        refreshToken: 'login-ref',
      });
    });

    it('multiple accounts with one matching: success', async () => {
      vi.stubGlobal(
        'fetch',
        loginFetch(
          LOGIN,
          accountNumbersResponse('11112222', OWNER_ACCOUNT, '33334444'),
        ),
      );

      expect(await storeInitialTokens('code', 'https://e.x/cb')).toEqual({
        success: true,
      });
      expect(tokenWrites()).toHaveLength(1);
    });

    it('accepts the configured hash in uppercase or padded with whitespace', async () => {
      process.env.OWNER_SCHWAB_ACCOUNT_SHA256 = ` ${OWNER_ACCOUNT_SHA256.toUpperCase()}\n`;
      vi.stubGlobal('fetch', loginFetch(LOGIN));

      expect(await storeInitialTokens('code', 'https://e.x/cb')).toEqual({
        success: true,
      });
    });

    it('mismatch: not_owner, and storeTokens is NOT called', async () => {
      vi.stubGlobal(
        'fetch',
        loginFetch(LOGIN, accountNumbersResponse('87654321', '11112222')),
      );

      const result = await storeInitialTokens('code', 'https://e.x/cb');

      // No metadata about the refused login (not even its account count).
      expect(result).toEqual({
        error: {
          type: 'not_owner',
          message: 'Schwab login does not own the configured account',
        },
      });
      expect(mockRedisSet).not.toHaveBeenCalled();
    });

    it("OWNER_SCHWAB_ACCOUNT_SHA256 set to an entry's hashValue: owner_check_failed naming the mix-up, nothing stored", async () => {
      // The owner's own login, configured with Schwab's hashValue (64 hex
      // chars, so it passes the format check) instead of the sha256.
      process.env.OWNER_SCHWAB_ACCOUNT_SHA256 = hashValueOf(OWNER_ACCOUNT);
      vi.stubGlobal(
        'fetch',
        loginFetch(LOGIN, accountNumbersResponse('11112222', OWNER_ACCOUNT)),
      );

      const result = await storeInitialTokens('code', 'https://e.x/cb');

      expect(result).toEqual({
        error: {
          type: 'owner_check_failed',
          message: expect.stringContaining(
            "OWNER_SCHWAB_ACCOUNT_SHA256 holds Schwab's hashValue, not sha256(accountNumber)",
          ),
        },
      });
      expect(mockRedisSet).not.toHaveBeenCalled();
    });

    it('OWNER_SCHWAB_ACCOUNT_SHA256 set to an unrelated 64-hex value: still not_owner', async () => {
      process.env.OWNER_SCHWAB_ACCOUNT_SHA256 = sha256Hex('unrelated-value');
      vi.stubGlobal('fetch', loginFetch(LOGIN));

      const result = await storeInitialTokens('code', 'https://e.x/cb');

      expect('error' in result && result.error.type).toBe('not_owner');
      expect(mockRedisSet).not.toHaveBeenCalled();
    });

    it('a missing or non-string hashValue does not fail an owner login', async () => {
      vi.stubGlobal(
        'fetch',
        loginFetch(
          LOGIN,
          okJson([
            { accountNumber: '11112222' },
            { accountNumber: OWNER_ACCOUNT, hashValue: 12345 },
          ]),
        ),
      );

      expect(await storeInitialTokens('code', 'https://e.x/cb')).toEqual({
        success: true,
      });
      expect(tokenWrites()).toHaveLength(1);
    });

    it('a refused login does not warm the in-memory fallback', async () => {
      // Two days ahead, so tokens cached by earlier tests are expired.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 2 * DAY_MS);
      vi.stubGlobal(
        'fetch',
        loginFetch(
          tokenResponse({
            access_token: 'intruder-access',
            refresh_token: 'intruder-ref',
          }),
          accountNumbersResponse('87654321'),
        ),
      );
      await storeInitialTokens('code', 'https://e.x/cb');
      mockRedisGet.mockRejectedValueOnce(new Error('upstash blip'));

      const result = await getAccessToken();

      expect(result).not.toEqual({ token: 'intruder-access' });
      expect('error' in result && result.error.type).toBe('token_error');
    });

    it.each([
      ['unset', undefined],
      ['blank', '   '],
      ['not a 64-character hex sha256', 'abc123'],
    ])(
      'OWNER_SCHWAB_ACCOUNT_SHA256 %s: owner_hash_missing, no fetch, no store',
      async (_label, value) => {
        if (value === undefined) {
          delete process.env.OWNER_SCHWAB_ACCOUNT_SHA256;
        } else {
          process.env.OWNER_SCHWAB_ACCOUNT_SHA256 = value;
        }
        const fetchMock = loginFetch(LOGIN);
        vi.stubGlobal('fetch', fetchMock);

        const result = await storeInitialTokens('code', 'https://e.x/cb');

        expect('error' in result && result.error.type).toBe(
          'owner_hash_missing',
        );
        // Not even the code exchange: nothing is fetched.
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockRedisSet).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['a 503', tokenFailure(503, 'Service Unavailable')],
      ['a 401', tokenFailure(401, 'Unauthorized')],
      ['an object instead of a list', okJson({ accountNumber: OWNER_ACCOUNT })],
      ['an empty list', okJson([])],
      ['an entry without accountNumber', okJson([{ hashValue: 'H' }])],
      ['a numeric accountNumber', okJson([{ accountNumber: 12345678 }])],
      [
        'a non-JSON body',
        {
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError('Unexpected token <')),
        },
      ],
      ['a network failure', new TypeError('fetch failed')],
    ])(
      'the owner check gets %s: owner_check_failed, nothing stored',
      async (_label, accounts) => {
        vi.stubGlobal('fetch', loginFetch(LOGIN, accounts));

        const result = await storeInitialTokens('code', 'https://e.x/cb');

        expect('error' in result && result.error.type).toBe(
          'owner_check_failed',
        );
        expect(mockRedisSet).not.toHaveBeenCalled();
      },
    );

    it('an owner check that times out: owner_check_failed, nothing stored', async () => {
      // Shrink every abort budget to 5 ms, recording what was asked for.
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeoutSpy = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation(() => realTimeout(5));
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string, init?: RequestInit) => {
          if (url !== ACCOUNT_NUMBERS_URL) return Promise.resolve(LOGIN);
          // A stalled upstream: settles only when the request is aborted.
          return new Promise((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () =>
              reject(init!.signal!.reason),
            );
          });
        }),
      );

      const result = await storeInitialTokens('code', 'https://e.x/cb');

      expect(result).toEqual({
        error: {
          type: 'owner_check_failed',
          message: expect.stringContaining('TimeoutError'),
        },
      });
      expect(timeoutSpy).toHaveBeenLastCalledWith(TIMEOUTS.SCHWAB_API);
      expect(mockRedisSet).not.toHaveBeenCalled();
    });

    it('an owner check that fails with something that is not an Error: owner_check_failed, nothing stored', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) =>
          url === ACCOUNT_NUMBERS_URL
            ? Promise.reject('socket hang up')
            : Promise.resolve(LOGIN),
        ),
      );

      const result = await storeInitialTokens('code', 'https://e.x/cb');

      // Only an Error carries a name; the raw rejection is never echoed.
      expect(result).toEqual({
        error: {
          type: 'owner_check_failed',
          message:
            'Schwab accountNumbers owner check failed: no response (unknown error)',
        },
      });
      expect(mockRedisSet).not.toHaveBeenCalled();
    });

    it('leak guard: no account number, hash, hashValue, prefix or token in logs, Sentry or the returned error', async () => {
      const OTHER_ACCOUNT = '87654321';
      const secrets = [OWNER_ACCOUNT, OTHER_ACCOUNT].flatMap((account) => {
        const hash = sha256Hex(account);
        const hashValue = hashValueOf(account);
        return [
          account,
          hash,
          hash.slice(0, 8),
          hashValue,
          hashValue.toLowerCase(),
          hashValue.slice(0, 8),
          hashValue.slice(0, 8).toLowerCase(),
        ];
      });
      secrets.push('leak-access', 'leak-ref');
      const token = tokenResponse({
        access_token: 'leak-access',
        refresh_token: 'leak-ref',
      });
      // [OWNER_SCHWAB_ACCOUNT_SHA256, accountNumbers answer]
      const scenarios: [string, unknown][] = [
        [OWNER_ACCOUNT_SHA256, accountNumbersResponse(OWNER_ACCOUNT)],
        [OWNER_ACCOUNT_SHA256, accountNumbersResponse(OTHER_ACCOUNT)],
        // Configured with the owner's hashValue instead of the sha256.
        [
          hashValueOf(OWNER_ACCOUNT),
          accountNumbersResponse(OTHER_ACCOUNT, OWNER_ACCOUNT),
        ],
        // Upstream bodies that echo account numbers must not be forwarded.
        [
          OWNER_ACCOUNT_SHA256,
          tokenFailure(503, JSON.stringify([{ accountNumber: OWNER_ACCOUNT }])),
        ],
        [
          OWNER_ACCOUNT_SHA256,
          okJson([
            { accountNumber: OWNER_ACCOUNT },
            { accountNumber: 87654321 },
          ]),
        ],
      ];
      for (const fn of [
        ...Object.values(mockLogger),
        ...Object.values(mockSentry),
      ]) {
        fn.mockClear();
      }

      const results = [];
      for (const [configured, accounts] of scenarios) {
        process.env.OWNER_SCHWAB_ACCOUNT_SHA256 = configured;
        vi.stubGlobal('fetch', loginFetch(token, accounts));
        results.push(await storeInitialTokens('code', 'https://e.x/cb'));
      }

      expect(
        results.map((r) => ('error' in r ? r.error.type : 'success')),
      ).toEqual([
        'success',
        'not_owner',
        'owner_check_failed',
        'owner_check_failed',
        'owner_check_failed',
      ]);
      // Errors serialize to {} by default; spell out their name + message.
      const haystack = JSON.stringify(
        [
          results,
          Object.values(mockLogger).map((fn) => fn.mock.calls),
          Object.values(mockSentry).map((fn) => fn.mock.calls),
        ],
        (_key, value: unknown) =>
          value instanceof Error
            ? { name: value.name, message: value.message }
            : value,
      );
      for (const secret of secrets) {
        expect(haystack).not.toContain(secret);
      }
    });
  });

  describe('malformed token-endpoint responses', () => {
    beforeEach(() => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisGet.mockResolvedValue(staleTokens());
      mockRedisSet.mockResolvedValue('OK');
      evalAnswers(1);
    });

    it.each([
      ['an empty body {}', okJson({})],
      ['an empty access_token', okJson({ access_token: '', expires_in: 1800 })],
      ['a missing expires_in', okJson({ access_token: 'a' })],
      [
        'a string expires_in',
        okJson({ access_token: 'a', expires_in: '1800' }),
      ],
      [
        'a non-JSON body',
        {
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError('Unexpected token <')),
        },
      ],
    ])(
      'refresh: %s is a captured token_error that keeps the stored tokens',
      async (_label, response) => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

        const result = await getAccessToken();

        expect('error' in result && result.error.type).toBe('token_error');
        expect(mockSentry.captureException).toHaveBeenCalledTimes(1);
        expect(tokenWrites()).toHaveLength(0);
        expect(tokenEvals()).toHaveLength(0);
      },
    );

    it('names the bad fields without echoing token values', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          okJson({
            access_token: '',
            refresh_token: 'secret-ref-value',
            expires_in: 'soon',
          }),
        ),
      );

      const result = await getAccessToken();

      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.message).toContain('access_token');
        expect(result.error.message).toContain('expires_in');
        expect(result.error.message).not.toContain('secret-ref-value');
      }
    });

    it.each([
      ['an empty body {}', okJson({})],
      [
        'a missing refresh_token',
        okJson({ access_token: 'a', expires_in: 1800 }),
      ],
    ])(
      'code exchange: %s is a token_error and nothing is stored',
      async (_label, response) => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

        const result = await storeInitialTokens('code', 'https://e.x/cb');

        expect('error' in result && result.error.type).toBe('token_error');
        expect(tokenWrites()).toHaveLength(0);
      },
    );
  });

  // ============================================================
  // storeInitialTokens
  // ============================================================

  describe('storeInitialTokens', () => {
    it('returns missing_config error when credentials are not set', async () => {
      delete process.env.SCHWAB_CLIENT_ID;
      delete process.env.SCHWAB_CLIENT_SECRET;
      const result = await storeInitialTokens('code', 'http://example.com');
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('missing_config');
      }
    });

    it('returns token_error when Schwab returns non-ok', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 401,
          text: () => Promise.resolve('Unauthorized'),
        }),
      );

      const result = await storeInitialTokens('bad-code', 'http://example.com');
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('token_error');
        expect(result.error.message).toContain('401');
      }

      vi.unstubAllGlobals();
    });

    it('stores tokens and returns success on valid exchange', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      mockRedisSet.mockResolvedValue('OK');

      vi.stubGlobal(
        'fetch',
        loginFetch({
          ok: true,
          json: () =>
            Promise.resolve({
              access_token: 'access-tok',
              refresh_token: 'refresh-tok',
              expires_in: 1800,
              token_type: 'Bearer',
              scope: 'api',
              id_token: '',
            }),
        }),
      );

      const result = await storeInitialTokens(
        'good-code',
        'http://example.com',
      );
      expect(result).toEqual({ success: true });
      // Should have stored tokens in Redis
      expect(mockRedisSet).toHaveBeenCalled();

      vi.unstubAllGlobals();
    });

    it('returns token_error when fetch times out (AbortError)', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';

      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockRejectedValue(
            new DOMException('The operation was aborted.', 'AbortError'),
          ),
      );

      const result = await storeInitialTokens(
        'auth-code',
        'http://example.com',
      );
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect(result.error.type).toBe('token_error');
      }

      vi.unstubAllGlobals();
    });

    it('returns token_error when the code exchange rejects with a non-Error', async () => {
      process.env.SCHWAB_CLIENT_ID = 'id';
      process.env.SCHWAB_CLIENT_SECRET = 'secret';
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue('socket closed'));

      const result = await storeInitialTokens(
        'auth-code',
        'http://example.com',
      );

      expect(result).toEqual({
        error: { type: 'token_error', message: 'Token exchange failed' },
      });
      expect(mockRedisSet).not.toHaveBeenCalled();
    });

    it('sends correct auth header and body', async () => {
      process.env.SCHWAB_CLIENT_ID = 'my-id';
      process.env.SCHWAB_CLIENT_SECRET = 'my-secret';
      mockRedisSet.mockResolvedValue('OK');

      const mockFetch = loginFetch({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: 'tok',
            refresh_token: 'ref',
            expires_in: 1800,
            token_type: 'Bearer',
            scope: 'api',
            id_token: '',
          }),
      });
      vi.stubGlobal('fetch', mockFetch);

      expect(
        await storeInitialTokens('auth-code', 'https://example.com/callback'),
      ).toEqual({ success: true });

      const [url, opts] = mockFetch.mock.calls[0]!;
      expect(url).toBe(TOKEN_URL);
      expect(opts!.method).toBe('POST');

      // Check basic auth header
      const expectedAuth = `Basic ${Buffer.from('my-id:my-secret').toString('base64')}`;
      expect((opts!.headers as Record<string, string>).Authorization).toBe(
        expectedAuth,
      );

      // Check body params
      const body = opts!.body as URLSearchParams;
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('auth-code');
      expect(body.get('redirect_uri')).toBe('https://example.com/callback');

      vi.unstubAllGlobals();
    });
  });
});
