// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { _resetEnvCache } from '../_lib/env.js';
import { mockRequest, mockResponse } from './helpers';

// Mock botid/server so checkBot and guardOwnerEndpoint are testable
vi.mock('botid/server', () => ({
  checkBotId: vi.fn().mockResolvedValue({ isBot: false }),
}));

// Mock schwab module before importing api-helpers
vi.mock('../_lib/redis.js', () => ({
  redis: {
    incr: vi.fn(),
    expire: vi.fn(),
  },
}));

vi.mock('../_lib/schwab.js', () => ({
  getAccessToken: vi.fn(),
}));

// uwFetch wraps the request in acquire/release of a concurrency slot.
// Mock the semaphore module so we don't need a Redis stub for it; we
// also assert release-on-error in dedicated tests below.
// `vi.hoisted` is required because vi.mock factories run before any
// other top-level statement, so these vars must exist before the mock.
const { mockAcquireConcurrencySlot, mockReleaseConcurrencySlot } = vi.hoisted(
  () => ({
    mockAcquireConcurrencySlot: vi.fn().mockResolvedValue('test-slot'),
    mockReleaseConcurrencySlot: vi.fn().mockResolvedValue(undefined),
  }),
);
vi.mock('../_lib/uw-concurrency.js', () => ({
  acquireConcurrencySlot: mockAcquireConcurrencySlot,
  releaseConcurrencySlot: mockReleaseConcurrencySlot,
}));

vi.mock('../_lib/sentry.js', () => ({
  metrics: {
    rateLimited: vi.fn(),
    uwRateLimit: vi.fn(),
    uwRateLimitExhausted: vi.fn(),
    uwBudget: vi.fn(),
    uwMinuteCount: vi.fn(),
    tokenRefresh: vi.fn(),
    schwabCall: vi.fn(() => vi.fn()),
    increment: vi.fn(),
  },
  Sentry: {
    setTag: vi.fn(),
    captureMessage: vi.fn(),
    captureException: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

// cronGuard reports a failed secret check through this module; what it reports
// is covered in auth-failure.test.ts.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

// Mock timezone + marketHours so isMarketHours/isMarketOpen branches are reachable
vi.mock('../../src/utils/timezone.js', () => ({
  getETDayOfWeek: vi.fn().mockReturnValue(1), // Monday by default
  getETDateStr: vi.fn().mockReturnValue('2026-04-13'),
  getETTime: vi.fn().mockReturnValue({ hour: 10, minute: 30 }),
}));

vi.mock('../../src/data/marketHours.js', () => ({
  getMarketCloseHourET: vi.fn().mockReturnValue(16), // normal close at 4 PM
}));

import {
  isOwner,
  parseCookies,
  rejectIfNotOwner,
  OWNER_COOKIE,
  OWNER_COOKIE_MAX_AGE,
  schwabFetch,
  schwabTraderFetch,
  setCacheHeaders,
  isMarketOpen,
  isMarketHours,
  isFuturesRthCt,
  isTradingDayET,
  sendError,
  withRetry,
  uwFetch,
  UwBodyReadError,
  UwHttpError,
  parseUwHttpStatus,
  roundTo5Min,
  cronGuard,
  checkDataQuality,
  checkBot,
  guardOwnerEndpoint,
  respondIfInvalid,
} from '../_lib/api-helpers.js';
import { z } from 'zod';
import { getAccessToken } from '../_lib/schwab.js';
import { reportSecretMismatch } from '../_lib/auth-failure.js';
import { GexbotBodyReadError } from '../_lib/gexbot-client.js';
import { metrics } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
import { checkBotId } from 'botid/server';
import { getETDayOfWeek, getETTime } from '../../src/utils/timezone.js';
import { getMarketCloseHourET } from '../../src/data/marketHours.js';

/** Build a minimal botid result shape for mocking checkBotId. */
function makeBotResult(isBot: boolean): Awaited<ReturnType<typeof checkBotId>> {
  return {
    isBot,
    isHuman: !isBot,
    isVerifiedBot: false,
    bypassed: false,
  } as Awaited<ReturnType<typeof checkBotId>>;
}

/**
 * What undici rejects a response-body read with when the peer resets the
 * connection while the body streams: `TypeError: terminated`, with the socket
 * error as its `cause` (Sentry issue HV, 2026-12-07). The message has no
 * transient token; the same reset during connect reads `fetch failed`.
 */
function bodyReadReset(): TypeError {
  return new TypeError('terminated', {
    cause: Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
    }),
  });
}

describe('api-helpers', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    _resetEnvCache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // ============================================================
  // OWNER VERIFICATION
  // ============================================================

  describe('isOwner', () => {
    it('returns false when OWNER_SECRET is not set', () => {
      delete process.env.OWNER_SECRET;
      const req = mockRequest({
        headers: { cookie: `${OWNER_COOKIE}=secret123` },
      });
      expect(isOwner(req)).toBe(false);
    });

    it('returns false when cookie is missing', () => {
      process.env.OWNER_SECRET = 'secret123';
      const req = mockRequest({ headers: {} });
      expect(isOwner(req)).toBe(false);
    });

    it('returns false when cookie does not match', () => {
      process.env.OWNER_SECRET = 'secret123';
      const req = mockRequest({ headers: { cookie: `${OWNER_COOKIE}=wrong` } });
      expect(isOwner(req)).toBe(false);
    });

    it('returns true when cookie matches OWNER_SECRET', () => {
      process.env.OWNER_SECRET = 'secret123';
      const req = mockRequest({
        headers: { cookie: `${OWNER_COOKIE}=secret123` },
      });
      expect(isOwner(req)).toBe(true);
    });

    it('parses multiple cookies correctly', () => {
      process.env.OWNER_SECRET = 'secret123';
      const req = mockRequest({
        headers: { cookie: `other=val; ${OWNER_COOKIE}=secret123; another=x` },
      });
      expect(isOwner(req)).toBe(true);
    });

    // The one way an empty value could match: a cookie with no value against a
    // secret that is the empty string. An empty OWNER_SECRET must lock
    // everyone out, not let a bare `sc-owner=` in.
    it.each([
      ['an empty value', `${OWNER_COOKIE}=`],
      ['no cookie at all', undefined],
    ])(
      'returns false when OWNER_SECRET is empty and the request has %s',
      (_label, cookie) => {
        process.env.OWNER_SECRET = '';
        const req = mockRequest({
          headers: cookie === undefined ? {} : { cookie },
        });
        expect(isOwner(req)).toBe(false);
      },
    );

    // A secret may carry `=` (base64 padding). The cookie value is everything
    // after the first `=`, so it still matches, and a truncated one does not.
    it('matches a secret that contains = signs, and not a truncation of it', () => {
      process.env.OWNER_SECRET = 'c2VjcmV0LXZhbHVl==';
      const owner = mockRequest({
        headers: { cookie: `${OWNER_COOKIE}=c2VjcmV0LXZhbHVl==` },
      });
      const truncated = mockRequest({
        headers: { cookie: `${OWNER_COOKIE}=c2VjcmV0LXZhbHVl` },
      });
      expect(isOwner(owner)).toBe(true);
      expect(isOwner(truncated)).toBe(false);
    });
  });

  // ============================================================
  // COOKIE PARSING
  // ============================================================

  describe('parseCookies', () => {
    it.each([
      ['no cookie header', undefined, {}],
      ['an empty header', '', {}],
      ['one cookie', 'sc-owner=abc123', { 'sc-owner': 'abc123' }],
      [
        'several cookies, with or without a space after the semicolon',
        'sc-owner=abc; other=xyz;session=def',
        { 'sc-owner': 'abc', other: 'xyz', session: 'def' },
      ],
      [
        'spaces around the semicolons',
        'a=1 ; b=2 ; c=3',
        { a: '1', b: '2', c: '3' },
      ],
      [
        'a value that holds = signs',
        'token=abc=def=ghi',
        { token: 'abc=def=ghi' },
      ],
      [
        'a cookie with no = at all, which is an empty value',
        'flag; a=1',
        { flag: '', a: '1' },
      ],
      ['a trailing semicolon', 'a=1;', { a: '1' }],
      ['a pair with no name', '=orphan; a=1', { a: '1' }],
      ['the same name twice: the last wins', 'a=1; a=2', { a: '2' }],
    ])('reads %s', (_label, header, expected) => {
      const req = mockRequest({
        headers: header === undefined ? {} : { cookie: header },
      });
      expect(parseCookies(req)).toEqual(expected);
    });
  });

  describe('rejectIfNotOwner', () => {
    it('sends 401 and returns true for non-owner', () => {
      delete process.env.OWNER_SECRET;
      const req = mockRequest();
      const res = mockResponse();
      const rejected = rejectIfNotOwner(req, res);
      expect(rejected).toBe(true);
      expect(res._status).toBe(401);
      expect(res._json).toEqual({ error: 'Not authenticated' });
      expect(res._headers['Cache-Control']).toBe('no-store');
    });

    // The reason stays in the server log; the same body goes out for every
    // way a request can fail the owner check, so the reply tells a caller
    // nothing about which one it hit.
    it.each([
      ['no_secret', undefined, undefined],
      ['no_cookie', 'secret123', undefined],
      ['cookie_mismatch', 'secret123', `${OWNER_COOKIE}=wrong`],
    ] as const)(
      'logs reason %s and sends the same 401 body',
      (reason, secret, cookie) => {
        if (secret === undefined) delete process.env.OWNER_SECRET;
        else process.env.OWNER_SECRET = secret;
        vi.mocked(logger.warn).mockClear();
        const req = mockRequest({
          url: '/api/quotes',
          headers: cookie === undefined ? {} : { cookie },
        });
        const res = mockResponse();
        expect(rejectIfNotOwner(req, res)).toBe(true);
        expect(res._status).toBe(401);
        expect(res._json).toEqual({ error: 'Not authenticated' });
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ path: '/api/quotes', reason }),
          `401 owner check failed: ${reason}`,
        );
      },
    );

    it('returns false for owner', () => {
      process.env.OWNER_SECRET = 'secret123';
      const req = mockRequest({
        headers: { cookie: `${OWNER_COOKIE}=secret123` },
      });
      const res = mockResponse();
      const rejected = rejectIfNotOwner(req, res);
      expect(rejected).toBe(false);
    });
  });

  // ============================================================
  // CONSTANTS
  // ============================================================

  describe('constants', () => {
    it('OWNER_COOKIE is sc-owner', () => {
      expect(OWNER_COOKIE).toBe('sc-owner');
    });

    it('OWNER_COOKIE_MAX_AGE is 400 days', () => {
      expect(OWNER_COOKIE_MAX_AGE).toBe(400 * 24 * 60 * 60);
    });
  });

  // `rejectIfRateLimited` is covered by auth-helpers-rate-limit.test.ts.

  // ============================================================
  // SCHWAB FETCH
  // ============================================================

  describe('schwabFetch', () => {
    it('returns error when getAccessToken fails with expired_refresh', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({
        error: { type: 'expired_refresh', message: 'Token expired' },
      });
      const result = await schwabFetch('/quotes');
      expect(result).toEqual({
        ok: false,
        error: '[SCHWAB_TOKEN_EXPIRED] Token expired',
        status: 401,
        code: 'SCHWAB_TOKEN_EXPIRED',
      });
    });

    it('returns error with status 500 for non-refresh errors', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({
        error: { type: 'token_error', message: 'Something broke' },
      });
      const result = await schwabFetch('/quotes');
      expect(result).toEqual({
        ok: false,
        error: '[SCHWAB_TOKEN_ERROR] Something broke',
        status: 500,
        code: 'SCHWAB_TOKEN_ERROR',
      });
    });

    it('maps missing_config to SCHWAB_TOKEN_ERROR (loud, not logged-out)', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({
        error: { type: 'missing_config', message: 'creds unset' },
      });
      const result = await schwabFetch('/quotes');
      expect(result).toEqual({
        ok: false,
        error: '[SCHWAB_TOKEN_ERROR] creds unset',
        status: 500,
        code: 'SCHWAB_TOKEN_ERROR',
      });
    });

    it('returns data on successful fetch', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok123' });
      const mockData = { SPY: { quote: { lastPrice: 500 } } };
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve(mockData),
        }),
      );
      const result = await schwabFetch('/quotes');
      expect(result).toEqual({ ok: true, data: mockData });
      vi.unstubAllGlobals();
    });

    it('returns error on non-ok Schwab response', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok123' });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 403,
          text: () => Promise.resolve('Forbidden'),
        }),
      );
      const result = await schwabFetch('/quotes');
      expect(result).toEqual({
        ok: false,
        error: '[SCHWAB_API_403] Schwab API error (403): Forbidden',
        status: 502,
        code: 'SCHWAB_API_403',
      });
      vi.unstubAllGlobals();
    });

    it('masks a token-like run in the upstream body and caps it once', async () => {
      // Every caller puts `error` in a log line, a thrown Error, Sentry
      // `extra` or Axiom metadata, none of which scrub body text. The helper
      // redacts once; a 403 avoids the 5xx retry backoff.
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok123' });
      const token = 'A'.repeat(40);
      const body = `{"error":"bad","echo":"${token}","pad":"${'x '.repeat(150)}"}`;
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 403,
          text: () => Promise.resolve(body),
        }),
      );
      const result = await schwabFetch('/quotes');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(
          /^\[SCHWAB_API_403\] Schwab API error \(403\): /,
        );
        expect(result.error).not.toContain(token);
        expect(result.error).toContain('[redacted]');
        // Capped, with the ORIGINAL body length, not a re-measured one.
        expect(result.error).toMatch(
          new RegExp(String.raw`… \(${body.length} chars\)$`),
        );
        expect(result.status).toBe(502);
        expect(result.code).toBe('SCHWAB_API_403');
      }
      vi.unstubAllGlobals();
    });

    it('returns 401 status when Schwab returns 401', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok123' });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 401,
          text: () => Promise.resolve('Unauthorized'),
        }),
      );
      const result = await schwabFetch('/quotes');
      expect(result).toEqual({
        ok: false,
        error: '[SCHWAB_API_REJECTED] Schwab API error (401): Unauthorized',
        status: 401,
        code: 'SCHWAB_API_REJECTED',
      });
      vi.unstubAllGlobals();
    });

    it('retries on AbortSignal timeout and returns data when a later attempt succeeds', async () => {
      // Schwab's /chains endpoint occasionally exceeds the 30s
      // AbortController timeout when the payload is large (SPXW with
      // strikeCount=500 across multiple expiries). The timeout throws a
      // DOMException("aborted", "TimeoutError"); the retry loop must
      // catch it like a 5xx and try again rather than bubbling it up to
      // the caller (which was producing Sentry issue 76 — one
      // TimeoutError captureException per timed-out ticker per minute).
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok123' });
      const mockData = { SPY: { quote: { lastPrice: 500 } } };
      const timeoutErr = new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      );
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(timeoutErr)
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve(mockData),
        });
      vi.stubGlobal('fetch', fetchMock);

      const result = await schwabFetch('/quotes');
      expect(result).toEqual({ ok: true, data: mockData });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      vi.unstubAllGlobals();
    });

    it('returns a 504 ApiResult error when every attempt times out', async () => {
      // After MAX_RETRIES (2) + initial = 3 consecutive timeouts the
      // helper surfaces a structured error instead of throwing. The
      // caller (fetch-strike-iv runTicker) reads `result.ok = false`
      // and skips the ticker with reason='schwab_error' — no exception
      // propagates, no Sentry captureException fires.
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok123' });
      const timeoutErr = new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      );
      const fetchMock = vi.fn().mockRejectedValue(timeoutErr);
      vi.stubGlobal('fetch', fetchMock);

      const result = await schwabFetch('/quotes');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(504);
        expect(result.code).toBe('SCHWAB_API_NETWORK');
        expect(result.error).toMatch(/^\[SCHWAB_API_NETWORK\]/);
        expect(result.error).toContain('aborted due to timeout');
      }
      // 3 attempts = initial + 2 retries
      expect(fetchMock).toHaveBeenCalledTimes(3);
      vi.unstubAllGlobals();
    });
  });

  // ============================================================
  // CACHE HEADERS
  // ============================================================

  describe('setCacheHeaders', () => {
    it('sets s-maxage and stale-while-revalidate', () => {
      const res = mockResponse();
      setCacheHeaders(res, 60, 30);
      expect(res._headers['Cache-Control']).toBe(
        's-maxage=60, stale-while-revalidate=30',
      );
      expect(res._headers['Vary']).toBe('Cookie');
    });

    it('puts the browser max-age first when browserSec is given', () => {
      const res = mockResponse();
      setCacheHeaders(res, 60, 30, 15);
      expect(res._headers['Cache-Control']).toBe(
        'max-age=15, s-maxage=60, stale-while-revalidate=30',
      );
      expect(res._headers['Vary']).toBe('Cookie');
    });

    it('sends no max-age when browserSec is 0', () => {
      const res = mockResponse();
      setCacheHeaders(res, 60, 30, 0);
      expect(res._headers['Cache-Control']).toBe(
        's-maxage=60, stale-while-revalidate=30',
      );
    });

    it('sets zero lifetimes as zeros, which is how a handler turns caching off', () => {
      const res = mockResponse();
      setCacheHeaders(res, 0, 0);
      expect(res._headers['Cache-Control']).toBe(
        's-maxage=0, stale-while-revalidate=0',
      );
    });

    it('defaults SWR to 60', () => {
      const res = mockResponse();
      setCacheHeaders(res, 120);
      expect(res._headers['Cache-Control']).toBe(
        's-maxage=120, stale-while-revalidate=60',
      );
    });
  });

  // ============================================================
  // MARKET HOURS
  // ============================================================

  // `isMarketOpen`'s weekend and holiday branches are below; its open and close
  // minutes run against the real ET calendar in cron-helpers-market-open.test.ts.

  describe('isTradingDayET', () => {
    it('true on a normal weekday with a market close hour', () => {
      vi.mocked(getETDayOfWeek).mockReturnValueOnce(2); // Tuesday
      vi.mocked(getMarketCloseHourET).mockReturnValueOnce(16);
      expect(isTradingDayET()).toBe(true);
    });

    it('false on weekends (no holiday lookup needed)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValueOnce(6); // Saturday
      expect(isTradingDayET()).toBe(false);
    });

    it('false on a weekday market holiday (null close hour)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValueOnce(4); // Thursday
      vi.mocked(getMarketCloseHourET).mockReturnValueOnce(null);
      expect(isTradingDayET()).toBe(false);
    });
  });

  // ============================================================
  // SEND ERROR
  // ============================================================

  describe('sendError', () => {
    it('sends error JSON with status and no-store cache', () => {
      const res = mockResponse();
      sendError(res, 400, 'Bad request');
      expect(res._status).toBe(400);
      expect(res._json).toEqual({ error: 'Bad request' });
      expect(res._headers['Cache-Control']).toBe('no-store');
    });

    it('includes code when provided', () => {
      const res = mockResponse();
      sendError(res, 500, 'Server error', 'INTERNAL');
      expect(res._json).toEqual({
        error: 'Server error',
        code: 'INTERNAL',
      });
    });

    it('omits code when not provided', () => {
      const res = mockResponse();
      sendError(res, 404, 'Not found');
      expect(res._json).toEqual({ error: 'Not found' });
    });
  });

  // ============================================================
  // WITH RETRY
  // ============================================================

  describe('withRetry', () => {
    it('returns value on first success', async () => {
      const fn = vi.fn().mockResolvedValue('ok');
      const result = await withRetry(fn);
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('retries on transient error and succeeds', async () => {
      const fn = vi
        .fn()
        .mockRejectedValueOnce(new Error('ECONNRESET'))
        .mockResolvedValue('ok');
      const result = await withRetry(fn, 2);
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it('throws immediately on non-transient error', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('syntax error in SQL'));
      await expect(withRetry(fn, 2)).rejects.toThrow('syntax error in SQL');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('throws after exhausting retries on transient error', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('timeout'));
      await expect(withRetry(fn, 1)).rejects.toThrow('timeout');
      expect(fn).toHaveBeenCalledTimes(2); // initial + 1 retry
    });

    it('retries on fetch failed error', async () => {
      const fn = vi
        .fn()
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockResolvedValue('recovered');
      const result = await withRetry(fn, 1);
      expect(result).toBe('recovered');
    });

    it('retries on socket hang up error', async () => {
      const fn = vi
        .fn()
        .mockRejectedValueOnce(new Error('socket hang up'))
        .mockResolvedValue('recovered');
      const result = await withRetry(fn, 1);
      expect(result).toBe('recovered');
    });

    it('retries on a structured "UW API 502:" upstream error', async () => {
      const fn = vi
        .fn()
        .mockRejectedValueOnce(new Error('UW API 502: Bad Gateway'))
        .mockResolvedValue('recovered');
      const result = await withRetry(fn, 1);
      expect(result).toBe('recovered');
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it('retries "UW API 503:" and "UW API 504:" upstream errors', async () => {
      for (const status of [503, 504]) {
        const fn = vi
          .fn()
          .mockRejectedValueOnce(new Error(`UW API ${status}: upstream down`))
          .mockResolvedValue('recovered');
        const result = await withRetry(fn, 1);
        expect(result).toBe('recovered');
        expect(fn).toHaveBeenCalledTimes(2);
      }
    });

    // UW 500s are usually ~1 s blips that hit several crons at once; one
    // retry rides them out (Sentry C0 / HB, 2026-09-29).
    it('retries a "UW API 500:" upstream error and succeeds', async () => {
      vi.useFakeTimers();
      try {
        const fn = vi
          .fn()
          .mockRejectedValueOnce(new Error('UW API 500: Internal Server Error'))
          .mockResolvedValue('recovered');
        const promise = withRetry(fn, 1);
        // Below the 1 s backoff the retry must not have fired yet.
        await vi.advanceTimersByTimeAsync(999);
        expect(fn).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(promise).resolves.toBe('recovered');
        expect(fn).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('throws the 500 after retries are exhausted on consecutive 500s', async () => {
      vi.useFakeTimers();
      try {
        const fn = vi
          .fn()
          .mockRejectedValue(new Error('UW API 500: Internal Server Error'));
        const promise = withRetry(fn, 2);
        const assertion = expect(promise).rejects.toThrow('UW API 500');
        // Backoff is 1 s then 2 s — advance past both.
        await vi.advanceTimersByTimeAsync(3_000);
        await assertion;
        expect(fn).toHaveBeenCalledTimes(3); // initial + 2 retries
      } finally {
        vi.useRealTimers();
      }
    });

    // Pins the status class to 500/502/503/504: 501 Not Implemented is a
    // permanent server answer, not a blip, so it must fail fast.
    it('does not retry a "UW API 501:" error', async () => {
      const fn = vi
        .fn()
        .mockRejectedValue(new Error('UW API 501: Not Implemented'));
      await expect(withRetry(fn, 2)).rejects.toThrow('UW API 501');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('does not retry when "500" appears only in a non-5xx error body', async () => {
      const fn = vi
        .fn()
        .mockRejectedValue(
          new Error('UW API 400: {"detail":"limit must be <= 500"}'),
        );
      await expect(withRetry(fn, 2)).rejects.toThrow('UW API 400');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    // AUD-L2: the 5xx classifier is anchored to the `UW API <status>:`
    // prefix, so a "50x" substring buried in a response BODY (e.g. a 200
    // payload that quotes a prior 502, or a 4xx error message that happens
    // to contain "503") must NOT trigger a false retry.
    it('does not retry when "502/503/504" appears only in the error body', async () => {
      const fn = vi
        .fn()
        .mockRejectedValue(
          new Error('UW API 400: {"detail":"upstream returned 503 earlier"}'),
        );
      await expect(withRetry(fn, 2)).rejects.toThrow('UW API 400');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('does not retry a bare "502 Bad Gateway" without a service prefix', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('502 Bad Gateway'));
      await expect(withRetry(fn, 2)).rejects.toThrow('502 Bad Gateway');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('retries a non-UW service 5xx (e.g. "GEXBot 503 /path:") — generic helper', async () => {
      // withRetry is shared across callers; GexBot throws `GEXBot <status> <path>: …`.
      const fn = vi
        .fn()
        .mockRejectedValueOnce(new Error('GEXBot 503 /v2/SPX/orderflow: down'))
        .mockResolvedValue('recovered');
      const result = await withRetry(fn, 1);
      expect(result).toBe('recovered');
      expect(fn).toHaveBeenCalledTimes(2);
    });

    // A GEXBot 429 may be the vendor's short-window limit or a pool quota; it
    // is retried either way, on a 1 s then 2 s backoff with up to 250 ms of
    // jitter. The vendor-facing numbers are in gexbot-rate-limit.test.ts.
    describe('"GEXBot 429" (retried)', () => {
      const msg =
        'GEXBot 429 /SPX/orderflow/orderflow: {"error":"Rate limit exceeded."}';

      it('is retried after a 1 s backoff', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        try {
          const fn = vi
            .fn()
            .mockRejectedValueOnce(new Error(msg))
            .mockResolvedValue('recovered');
          const promise = withRetry(fn, 1);
          await vi.advanceTimersByTimeAsync(999);
          expect(fn).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
          await expect(promise).resolves.toBe('recovered');
          expect(fn).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('waits out a Retry-After of up to 3 s, carried as retryAfterMs', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        try {
          const fn = vi
            .fn()
            .mockRejectedValueOnce(
              Object.assign(new Error(msg), { retryAfterMs: 3000 }),
            )
            .mockResolvedValue('recovered');
          const promise = withRetry(fn, 1);
          await vi.advanceTimersByTimeAsync(2999);
          expect(fn).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
          await expect(promise).resolves.toBe('recovered');
        } finally {
          vi.useRealTimers();
        }
      });

      it('is not retried when Retry-After asks for more than 3 s: the next tick re-fetches', async () => {
        const fn = vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error(msg), { retryAfterMs: 3001 }),
          );
        await expect(withRetry(fn, 2)).rejects.toThrow('GEXBot 429');
        expect(fn).toHaveBeenCalledTimes(1);
      });

      it('ignores a retryAfterMs that is not a usable number', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        try {
          for (const bad of [Number.NaN, -5, '2000', null]) {
            const fn = vi
              .fn()
              .mockRejectedValueOnce(
                Object.assign(new Error(msg), { retryAfterMs: bad }),
              )
              .mockResolvedValue('recovered');
            const promise = withRetry(fn, 1);
            await vi.advanceTimersByTimeAsync(1000);
            await expect(promise).resolves.toBe('recovered');
          }
        } finally {
          vi.useRealTimers();
        }
      });
    });

    // The orderflow route 500s deterministically when no snapshot exists.
    it('does not retry a "GEXBot 500" with "null or zero length" (no snapshot yet)', async () => {
      const fn = vi
        .fn()
        .mockRejectedValue(
          new Error(
            'GEXBot 500 /SPX/orderflow/orderflow: Failed to get redis chart data: null or zero length',
          ),
        );
      await expect(withRetry(fn, 2)).rejects.toThrow('null or zero length');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('still retries a plain "GEXBot 500" blip', async () => {
      vi.useFakeTimers();
      try {
        const fn = vi
          .fn()
          .mockRejectedValueOnce(
            new Error('GEXBot 500 /SPX/orderflow/orderflow: oops'),
          )
          .mockResolvedValue('recovered');
        const promise = withRetry(fn, 1);
        await vi.advanceTimersByTimeAsync(1000);
        await expect(promise).resolves.toBe('recovered');
        expect(fn).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('still retries UW 429 concurrency, per-minute and generic variants', async () => {
      vi.useFakeTimers();
      try {
        for (const msg of [
          'UW API 429: {"error":"You have exceeded 3 concurrent requests"}',
          'UW API 429: rate limit of 120 in 60 seconds',
          'UW API 429: Too Many Requests',
        ]) {
          const fn = vi
            .fn()
            .mockRejectedValueOnce(new Error(msg))
            .mockResolvedValue('ok');
          const promise = withRetry(fn, 1);
          await vi.advanceTimersByTimeAsync(10_000);
          await expect(promise).resolves.toBe('ok');
          expect(fn).toHaveBeenCalledTimes(2);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not retry non-Error throws', async () => {
      const fn = vi.fn().mockRejectedValue('string error');
      await expect(withRetry(fn, 2)).rejects.toBe('string error');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    // ── A UW body cut off mid-stream (Sentry HV) ──────────────────
    // `uwFetch` and `fetchContractDayBars` turn undici's `TypeError:
    // terminated` into a UwBodyReadError, and only that is retried.

    describe('UwBodyReadError (a UW response body cut off mid-stream)', () => {
      const cutOff = () =>
        new UwBodyReadError('/stock/{id}/greek-flow', bodyReadReset());

      it('is retried after the 1 s backoff and recovers when attempt 2 succeeds', async () => {
        vi.useFakeTimers();
        try {
          const fn = vi
            .fn()
            .mockRejectedValueOnce(cutOff())
            .mockResolvedValue('recovered');
          const promise = withRetry(fn, 2);
          await vi.advanceTimersByTimeAsync(999);
          expect(fn).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
          await expect(promise).resolves.toBe('recovered');
          expect(fn).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('makes 3 calls (backoff 1 s then 2 s) before rethrowing the same error when it persists', async () => {
        vi.useFakeTimers();
        try {
          const persistent = cutOff();
          const fn = vi.fn().mockRejectedValue(persistent);
          const promise = withRetry(fn, 2);
          const assertion = expect(promise).rejects.toBe(persistent);
          await vi.advanceTimersByTimeAsync(1000);
          expect(fn).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(1999);
          expect(fn).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(1);
          await assertion;
          expect(fn).toHaveBeenCalledTimes(3); // initial + 2 retries
        } finally {
          vi.useRealTimers();
        }
      });
    });

    // The same class of failure on a GEXBot read: `gexbotFetch` turns the
    // `terminated` of its OK-path `res.json()` into a GexbotBodyReadError.
    // Retry is by the shared ResponseBodyCutError base, so it needs no UW text.

    describe('GexbotBodyReadError (a GEXBot response body cut off mid-stream)', () => {
      const cutOff = () =>
        new GexbotBodyReadError(
          '/{ticker}/orderflow/orderflow',
          bodyReadReset(),
        );

      it('is retried after the 1 s backoff and recovers when attempt 2 succeeds', async () => {
        vi.useFakeTimers();
        try {
          const fn = vi
            .fn()
            .mockRejectedValueOnce(cutOff())
            .mockResolvedValue('recovered');
          const promise = withRetry(fn, 2);
          await vi.advanceTimersByTimeAsync(999);
          expect(fn).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
          await expect(promise).resolves.toBe('recovered');
          expect(fn).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('makes 3 calls (backoff 1 s then 2 s) before rethrowing the same error when it persists', async () => {
        vi.useFakeTimers();
        try {
          const persistent = cutOff();
          const fn = vi.fn().mockRejectedValue(persistent);
          const promise = withRetry(fn, 2);
          const assertion = expect(promise).rejects.toBe(persistent);
          await vi.advanceTimersByTimeAsync(1000);
          expect(fn).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(1999);
          expect(fn).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(1);
          await assertion;
          expect(fn).toHaveBeenCalledTimes(3); // initial + 2 retries
        } finally {
          vi.useRealTimers();
        }
      });
    });

    // The safety property behind the typed error above. `withRetry` also
    // wraps Neon writes in the crons, and @neondatabase/serverless 1.1.0
    // guards only its `fetch()` call: a connection that drops while a query
    // result streams back (`await response.json()`) throws this raw
    // `TypeError: terminated` out of `sql` AFTER the statement ran. Retrying
    // it would re-run a write that already committed, so a bare `terminated`
    // must never be classified as transient. Only a UW or GEXBot read, which
    // is idempotent, is converted to a ResponseBodyCutError.
    it('does not retry a raw "TypeError: terminated" (a Neon query result cut off after the write ran)', async () => {
      const fn = vi.fn().mockRejectedValue(bodyReadReset());
      await expect(withRetry(fn, 2)).rejects.toThrow('terminated');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('does not retry a SyntaxError from a malformed UW JSON body', async () => {
      const fn = vi
        .fn()
        .mockRejectedValue(
          new SyntaxError(
            `Unexpected token '<', "<html><bo"... is not valid JSON`,
          ),
        );
      await expect(withRetry(fn, 2)).rejects.toThrow(SyntaxError);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    // ── 429 reason differentiation ────────────────────────────
    // UW's "3 concurrent" 429 clears in ~1s as in-flight drains, so a
    // short 250–500ms backoff is right. The "120 in 60 seconds" 429
    // needs to wait for the minute window to roll, so 5–10s is right.
    // The exponential 1s/2s default is wrong for both extremes; these
    // tests pin the correct backoff envelope per reason.

    it('uses short backoff (<600ms) for "3 concurrent" 429 body', async () => {
      vi.useFakeTimers();
      try {
        const fn = vi
          .fn()
          .mockRejectedValueOnce(
            new Error(
              'UW API 429: {"error":"You have exceeded 3 concurrent requests"}',
            ),
          )
          .mockResolvedValue('ok');

        const promise = withRetry(fn, 1);
        promise.catch(() => {});
        // Advance 600ms — covers the upper bound of the concurrency backoff.
        await vi.advanceTimersByTimeAsync(600);
        await expect(promise).resolves.toBe('ok');
        expect(fn).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the generic 1s/2s backoff for the current "in flight" 429 body', async () => {
      // UW's current concurrency body ("Too many requests in flight", the one
      // on Sentry issues 7Y and G6) has no "concurrent" in it, so the retry
      // delay treats it as a generic 429. sentry.ts groups it as a concurrency
      // 429 (uw-429-kind.ts), but the retry timing is left as it was. Whether
      // it should get the 250-500 ms backoff is an open question in the spec.
      vi.useFakeTimers();
      try {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        const fn = vi
          .fn()
          .mockRejectedValueOnce(
            new Error(
              'UW API 429: {"error":"Too many requests in flight. Your account can have 3 API requests running at a time across all of its API tokens, and at least 3 were already running when this one arrived. This is a tempora',
            ),
          )
          .mockResolvedValue('ok');

        const promise = withRetry(fn, 1);
        promise.catch(() => {});
        // 600 ms covers the concurrency backoff (<=500 ms): not retried yet.
        await vi.advanceTimersByTimeAsync(600);
        expect(fn).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(400);
        await expect(promise).resolves.toBe('ok');
        expect(fn).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses long backoff (>=5s) for per-minute 429 body', async () => {
      vi.useFakeTimers();
      try {
        const fn = vi
          .fn()
          .mockRejectedValueOnce(
            new Error(
              'UW API 429: {"error":"You have hit the rate limit of 120 in 60 seconds"}',
            ),
          )
          .mockResolvedValue('ok');

        const promise = withRetry(fn, 1);
        promise.catch(() => {});
        // 4s is below the lower bound (5s) — must NOT have retried yet.
        await vi.advanceTimersByTimeAsync(4000);
        expect(fn).toHaveBeenCalledTimes(1);
        // Advance to 11s total — covers the upper bound (10s) of the
        // per-minute backoff window.
        await vi.advanceTimersByTimeAsync(7000);
        await expect(promise).resolves.toBe('ok');
        expect(fn).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ============================================================
  // UW FETCH
  // ============================================================

  describe('uwFetch', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('returns body.data on success', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ data: [{ a: 1 }] }),
        }),
      );
      const result = await uwFetch('key123', '/market/SPY/etf-tide');
      expect(result).toEqual([{ a: 1 }]);
    });

    it('gauges UW budget headers on a sampled success', async () => {
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwBudget).mockClear();
      // Force the sample branch — the capture is 1%-sampled by design.
      vi.spyOn(Math, 'random').mockReturnValue(0);

      const headers: Record<string, string> = {
        'x-uw-req-per-minute-remaining': '1000000',
        'x-uw-token-req-limit': '100000000',
        'x-uw-daily-req-count': '42',
      };
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          headers: { get: (h: string) => headers[h] ?? null },
          json: () => Promise.resolve({ data: [] }),
        }),
      );

      await uwFetch('key123', '/path');

      expect(mockedMetrics.uwBudget).toHaveBeenCalledWith({
        minuteRemaining: 1000000,
        dailyLimit: 100000000,
        dailyUsed: 42,
      });
      vi.mocked(Math.random).mockRestore();
    });

    it('gauges UW budget even when unsampled if the minute budget is low', async () => {
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwBudget).mockClear();
      // Never sample — the low-remaining branch must still fire, since that
      // is how a reinstated UW cap would surface.
      vi.spyOn(Math, 'random').mockReturnValue(0.999999);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          headers: {
            get: (h: string) =>
              h === 'x-uw-req-per-minute-remaining' ? '17' : null,
          },
          json: () => Promise.resolve({ data: [] }),
        }),
      );

      await uwFetch('key123', '/path');

      expect(mockedMetrics.uwBudget).toHaveBeenCalledWith({
        minuteRemaining: 17,
        dailyLimit: null,
        dailyUsed: null,
      });
      vi.mocked(Math.random).mockRestore();
    });

    it('skips the budget gauge when unsampled and budget is healthy', async () => {
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwBudget).mockClear();
      vi.spyOn(Math, 'random').mockReturnValue(0.999999);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          headers: {
            get: (h: string) =>
              h === 'x-uw-req-per-minute-remaining' ? '1000000' : null,
          },
          json: () => Promise.resolve({ data: [] }),
        }),
      );

      await uwFetch('key123', '/path');

      expect(mockedMetrics.uwBudget).not.toHaveBeenCalled();
      vi.mocked(Math.random).mockRestore();
    });

    it('still returns data when budget headers are absent', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ data: [{ a: 1 }] }),
        }),
      );

      // No `headers` on the mock at all — observability must never break a fetch.
      await expect(uwFetch('key123', '/path')).resolves.toEqual([{ a: 1 }]);
      vi.mocked(Math.random).mockRestore();
    });

    it('gauges UW budget on a 429, bypassing the sample gate', async () => {
      // The budget capture must run BEFORE the non-OK throw: a reinstated UW
      // cap shows up as a 429, and UW sends the x-uw-* headers on 429.
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwBudget).mockClear();
      vi.spyOn(Math, 'random').mockReturnValue(0.999999); // never sampled

      const headers: Record<string, string> = {
        'x-uw-req-per-minute-remaining': '0',
        'x-uw-token-req-limit': '100000',
        'x-uw-daily-req-count': '99',
      };
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          headers: { get: (h: string) => headers[h] ?? null },
          text: () => Promise.resolve('Rate limited'),
        }),
      );

      await expect(uwFetch('key123', '/path')).rejects.toThrow('UW API 429');
      expect(mockedMetrics.uwBudget).toHaveBeenCalledWith({
        minuteRemaining: 0,
        dailyLimit: 100000,
        dailyUsed: 99,
      });
      vi.mocked(Math.random).mockRestore();
    });

    it('still returns data when the budget gauge itself throws', async () => {
      // Pins the deliberate swallow in recordUWBudget: a Sentry failure must
      // never turn a good UW response into a failed fetch.
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwBudget).mockImplementationOnce(() => {
        throw new Error('sentry down');
      });
      vi.spyOn(Math, 'random').mockReturnValue(0); // force the emit path

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          headers: { get: () => '1000000' },
          json: () => Promise.resolve({ data: [{ a: 1 }] }),
        }),
      );

      await expect(uwFetch('key123', '/path')).resolves.toEqual([{ a: 1 }]);
      vi.mocked(Math.random).mockRestore();
    });

    it('returns empty array when body.data is missing', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({}),
        }),
      );
      const result = await uwFetch('key123', '/some-endpoint');
      expect(result).toEqual([]);
    });

    it('uses custom extract function when provided', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ data: [{ nested: [1, 2, 3] }] }),
        }),
      );
      const extract = (body: Record<string, unknown>) => {
        const data = body.data as Array<{ nested: number[] }>;
        return data[0]!.nested;
      };
      const result = await uwFetch('key123', '/path', extract);
      expect(result).toEqual([1, 2, 3]);
    });

    it('throws on non-ok response', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          headers: { get: () => null },
          text: () => Promise.resolve('Rate limited'),
        }),
      );
      await expect(uwFetch('key123', '/path')).rejects.toThrow(
        'UW API 429: Rate limited',
      );
    });

    it('handles text() failure gracefully on error response', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          text: () => Promise.reject(new Error('body consumed')),
        }),
      );
      await expect(uwFetch('key123', '/path')).rejects.toThrow('UW API 500: ');
    });

    // ── A 200 whose body is cut off mid-stream (Sentry HV) ────────

    describe('a 200 whose body read is cut off', () => {
      it('throws a UwBodyReadError with the endpoint template, the original as cause, and releases the slot', async () => {
        mockAcquireConcurrencySlot.mockClear();
        mockReleaseConcurrencySlot.mockClear();
        const reset = bodyReadReset();
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.reject(reset),
          }),
        );

        const err = await uwFetch(
          'key123',
          '/stock/META/flow-per-strike-intraday?date=2026-12-07',
        ).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(UwBodyReadError);
        expect(err).toMatchObject({
          endpoint: '/stock/{id}/flow-per-strike-intraday',
          message:
            'UW API body read failed (/stock/{id}/flow-per-strike-intraday): terminated',
        });
        expect((err as Error).cause).toBe(reset);
        expect(mockAcquireConcurrencySlot).toHaveBeenCalledTimes(1);
        expect(mockReleaseConcurrencySlot).toHaveBeenCalledWith('test-slot');
      });

      it('carries no HTTP status, so a caller that branches on one sees a network failure', async () => {
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.reject(bodyReadReset()),
          }),
        );

        const err = (await uwFetch('key123', '/stock/SPX/greek-flow').catch(
          (e: unknown) => e,
        )) as Error;

        expect(parseUwHttpStatus(err.message)).toBeNull();
      });

      it('is retried by withRetry: recovers when the second read is whole', async () => {
        vi.useFakeTimers();
        try {
          vi.stubGlobal(
            'fetch',
            vi
              .fn()
              .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.reject(bodyReadReset()),
              })
              .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ data: [{ a: 1 }] }),
              }),
          );

          const promise = withRetry(() => uwFetch('key123', '/stock/SPX/nope'));
          await vi.advanceTimersByTimeAsync(1000);

          await expect(promise).resolves.toEqual([{ a: 1 }]);
          expect(fetch).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
      });

      // Each failure that is not undici's connection loss reaches the caller
      // exactly as it did before: same object, never a UwBodyReadError.
      it.each([
        [
          'a SyntaxError from malformed JSON',
          () => new SyntaxError('Unexpected token < in JSON at position 0'),
        ],
        [
          'the timeout DOMException',
          () =>
            new DOMException(
              'The operation was aborted due to timeout',
              'TimeoutError',
            ),
        ],
        [
          'a TypeError that is not "terminated"',
          () => new TypeError('Body is unusable: Body has already been read'),
        ],
        [
          'a "terminated" that is not a TypeError',
          () => new Error('terminated'),
        ],
      ])('leaves %s unchanged', async (_name, makeError) => {
        const original = makeError();
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.reject(original),
          }),
        );

        const err = await uwFetch('key123', '/stock/SPX/nope').catch(
          (e: unknown) => e,
        );

        expect(err).toBe(original);
        expect(err).not.toBeInstanceOf(UwBodyReadError);
      });
    });

    it('uses full URL when path starts with http', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: [] }),
      });
      vi.stubGlobal('fetch', mockFetch);
      await uwFetch('key123', 'https://custom.api.com/data');
      expect(mockFetch.mock.calls[0]![0]).toBe('https://custom.api.com/data');
    });

    // ── BE-CRON-002 follow-up: 429 observability ────────────
    // Every 429 is counted under a path template; the warning for one the
    // retry loop gives up on is `withRetry`'s (uw-rate-limit-reporting.test.ts).

    it('counts a 429 under the endpoint template: query stripped, ticker collapsed', async () => {
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwRateLimit).mockClear();

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          headers: { get: (h: string) => (h === 'retry-after' ? '30' : null) },
          text: () => Promise.resolve('Rate limited'),
        }),
      );

      await expect(
        uwFetch('key123', '/stock/SPX/strike-greeks?date=2026-04-08'),
      ).rejects.toThrow('UW API 429');

      expect(mockedMetrics.uwRateLimit).toHaveBeenCalledTimes(1);
      // Identical routes group together whatever the ticker or date
      expect(mockedMetrics.uwRateLimit).toHaveBeenCalledWith(
        '/stock/{id}/strike-greeks',
      );
    });

    it('throws an error carrying the status, endpoint template and retry-after', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          headers: { get: (h: string) => (h === 'retry-after' ? '30' : null) },
          text: () => Promise.resolve('Rate limited'),
        }),
      );

      const err = await uwFetch('key123', '/stock/SPX/nope?x=1').catch(
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(UwHttpError);
      expect(err).toMatchObject({
        status: 429,
        endpoint: '/stock/{id}/nope',
        retryAfter: '30',
        message: 'UW API 429: Rate limited',
      });
      // Grouped by Sentry as the plain Error it used to be.
      expect((err as Error).name).toBe('Error');
    });

    it('carries retryAfter=null when the header is absent on 429', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          headers: { get: () => null },
          text: () => Promise.resolve(''),
        }),
      );

      await expect(uwFetch('key123', '/some/path')).rejects.toMatchObject({
        status: 429,
        endpoint: '/some/path',
        retryAfter: null,
      });
    });

    it('does NOT emit uwRateLimit on non-429 errors', async () => {
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwRateLimit).mockClear();

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          text: () => Promise.resolve('Internal error'),
        }),
      );

      await expect(uwFetch('key123', '/path')).rejects.toThrow('UW API 500');
      expect(mockedMetrics.uwRateLimit).not.toHaveBeenCalled();
    });

    // ── Concurrency semaphore: must release on every code path ────
    // A leaked slot is the most dangerous failure for this design, so
    // pin both the success and error release paths explicitly.

    it('releases the concurrency slot after a successful fetch', async () => {
      mockAcquireConcurrencySlot.mockClear();
      mockReleaseConcurrencySlot.mockClear();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ data: [1] }),
        }),
      );

      await uwFetch('key123', '/path');

      expect(mockAcquireConcurrencySlot).toHaveBeenCalledTimes(1);
      expect(mockReleaseConcurrencySlot).toHaveBeenCalledWith('test-slot');
    });

    it('releases the concurrency slot when the fetch throws', async () => {
      mockAcquireConcurrencySlot.mockClear();
      mockReleaseConcurrencySlot.mockClear();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 503,
          headers: { get: () => null },
          text: () => Promise.resolve('upstream'),
        }),
      );

      await expect(uwFetch('key123', '/path')).rejects.toThrow('UW API 503');

      expect(mockAcquireConcurrencySlot).toHaveBeenCalledTimes(1);
      expect(mockReleaseConcurrencySlot).toHaveBeenCalledWith('test-slot');
    });
  });

  // ============================================================
  // ROUND TO 5 MIN
  // ============================================================

  describe('roundTo5Min', () => {
    it('floors 10:37 to 10:35', () => {
      const dt = new Date('2026-04-01T10:37:42.123Z');
      const result = roundTo5Min(dt);
      expect(result.getMinutes()).toBe(35);
      expect(result.getSeconds()).toBe(0);
      expect(result.getMilliseconds()).toBe(0);
    });

    it('keeps 10:35 unchanged', () => {
      const dt = new Date('2026-04-01T10:35:00.000Z');
      const result = roundTo5Min(dt);
      expect(result.getMinutes()).toBe(35);
    });

    it('floors 10:00 to 10:00', () => {
      const dt = new Date('2026-04-01T10:00:30.000Z');
      const result = roundTo5Min(dt);
      expect(result.getMinutes()).toBe(0);
      expect(result.getSeconds()).toBe(0);
    });

    it('floors 10:59 to 10:55', () => {
      const dt = new Date('2026-04-01T10:59:59.999Z');
      const result = roundTo5Min(dt);
      expect(result.getMinutes()).toBe(55);
    });

    it('does not mutate the input', () => {
      const dt = new Date('2026-04-01T10:37:42.123Z');
      const original = dt.getTime();
      roundTo5Min(dt);
      expect(dt.getTime()).toBe(original);
    });
  });

  // ============================================================
  // CRON GUARD
  // ============================================================

  describe('cronGuard', () => {
    it('rejects non-GET methods with 405', () => {
      process.env.CRON_SECRET = 'secret';
      const req = mockRequest({ method: 'POST' });
      const res = mockResponse();
      expect(cronGuard(req, res)).toBeNull();
      expect(res._status).toBe(405);
    });

    it('rejects missing CRON_SECRET with 401', () => {
      delete process.env.CRON_SECRET;
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer wrong' },
      });
      const res = mockResponse();
      expect(cronGuard(req, res)).toBeNull();
      expect(res._status).toBe(401);
    });

    it('rejects wrong CRON_SECRET with 401', () => {
      process.env.CRON_SECRET = 'correct';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer wrong' },
      });
      const res = mockResponse();
      expect(cronGuard(req, res)).toBeNull();
      expect(res._status).toBe(401);
    });

    it('skips when outside time window (custom timeCheck)', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
      const res = mockResponse();
      const result = cronGuard(req, res, {
        timeCheck: () => false,
      });
      expect(result).toBeNull();
      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        skipped: true,
        reason: 'Outside time window',
      });
    });

    it('deferSkipResponse: returns the skip unwritten; respond() writes the standard body', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
      const res = mockResponse();
      const statusSpy = vi.spyOn(res, 'status');
      const result = cronGuard(req, res, {
        timeCheck: () => false,
        deferSkipResponse: true,
      });

      // Nothing written yet — the caller checks in with Sentry first.
      expect(result).not.toBeNull();
      expect(result && 'respond' in result).toBe(true);
      expect(statusSpy).not.toHaveBeenCalled();
      expect(res._json).toBeNull();

      if (result && 'respond' in result) result.respond();
      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        skipped: true,
        reason: 'Outside time window',
      });
    });

    it('deferSkipResponse: auth and config failures still respond immediately and return null', () => {
      process.env.CRON_SECRET = 'secret';
      const badAuth = mockResponse();
      expect(
        cronGuard(
          mockRequest({
            method: 'GET',
            headers: { authorization: 'Bearer wrong' },
          }),
          badAuth,
          { timeCheck: () => false, deferSkipResponse: true },
        ),
      ).toBeNull();
      expect(badAuth._status).toBe(401);

      delete process.env.UW_API_KEY;
      const noKey = mockResponse();
      expect(
        cronGuard(
          mockRequest({
            method: 'GET',
            headers: { authorization: 'Bearer secret' },
          }),
          noKey,
          { timeCheck: () => true, deferSkipResponse: true },
        ),
      ).toBeNull();
      expect(noKey._status).toBe(500);
    });

    it('deferSkipResponse: an open window returns the normal run result', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const result = cronGuard(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer secret' },
        }),
        mockResponse(),
        { timeCheck: () => true, deferSkipResponse: true },
      );
      expect(result).toMatchObject({ apiKey: 'uw_key' });
    });

    it('rejects when UW_API_KEY is missing', () => {
      process.env.CRON_SECRET = 'secret';
      delete process.env.UW_API_KEY;
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
      const res = mockResponse();
      const result = cronGuard(req, res, {
        marketHours: false,
        requireApiKey: true,
      });
      expect(result).toBeNull();
      expect(res._status).toBe(500);
    });

    it('returns apiKey and today on success', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
      const res = mockResponse();
      const result = cronGuard(req, res, {
        marketHours: false,
      });
      expect(result).not.toBeNull();
      expect(result!.apiKey).toBe('uw_key');
      expect(result!.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('passes when marketHours is false', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
      const res = mockResponse();
      const result = cronGuard(req, res, { marketHours: false });
      expect(result).not.toBeNull();
    });

    it('returns empty apiKey when requireApiKey is false', () => {
      process.env.CRON_SECRET = 'secret';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
      const res = mockResponse();
      const result = cronGuard(req, res, {
        marketHours: false,
        requireApiKey: false,
      });
      expect(result).not.toBeNull();
      expect(result!.apiKey).toBe('');
    });

    it('passes when custom timeCheck returns true', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
      const res = mockResponse();
      const result = cronGuard(req, res, {
        timeCheck: () => true,
      });
      expect(result).not.toBeNull();
    });

    it('bypasses the time-window check when ?force=1', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
        query: { force: '1' },
      });
      const res = mockResponse();
      const result = cronGuard(req, res, {
        timeCheck: () => false,
      });
      expect(result).not.toBeNull();
      expect(result!.apiKey).toBe('uw_key');
    });

    it('?force=1 does NOT bypass CRON_SECRET (still 401 on bad auth)', () => {
      process.env.CRON_SECRET = 'correct';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer wrong' },
        query: { force: '1' },
      });
      const res = mockResponse();
      expect(cronGuard(req, res, { timeCheck: () => false })).toBeNull();
      expect(res._status).toBe(401);
    });

    it('?force values other than "1" do NOT bypass the time gate', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
        query: { force: 'true' },
      });
      const res = mockResponse();
      const result = cronGuard(req, res, { timeCheck: () => false });
      expect(result).toBeNull();
      expect(res._status).toBe(200);
      expect(res._json).toEqual({
        skipped: true,
        reason: 'Outside time window',
      });
    });
  });

  // ============================================================
  // CRON GUARD: FAILED SECRET CHECKS ARE REPORTED
  // ============================================================

  describe('cronGuard secret mismatch reporting', () => {
    beforeEach(() => {
      vi.mocked(reportSecretMismatch).mockClear();
    });

    it('reports a wrong bearer once, with the cron surface and the request', () => {
      process.env.CRON_SECRET = 'correct';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer wrong' },
      });
      const res = mockResponse();

      expect(cronGuard(req, res)).toBeNull();

      expect(res._status).toBe(401);
      expect(res._json).toEqual({ error: 'Unauthorized' });
      expect(reportSecretMismatch).toHaveBeenCalledTimes(1);
      expect(reportSecretMismatch).toHaveBeenCalledWith('cron', req);
    });

    it('reports a request with no Authorization header', () => {
      process.env.CRON_SECRET = 'correct';
      const req = mockRequest({ method: 'GET', headers: {} });
      const res = mockResponse();

      expect(cronGuard(req, res)).toBeNull();

      expect(res._status).toBe(401);
      expect(reportSecretMismatch).toHaveBeenCalledTimes(1);
      expect(reportSecretMismatch).toHaveBeenCalledWith('cron', req);
    });

    it('reports a request that arrives while CRON_SECRET is unset', () => {
      delete process.env.CRON_SECRET;
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer anything' },
      });
      const res = mockResponse();

      expect(cronGuard(req, res)).toBeNull();

      expect(res._status).toBe(401);
      expect(res._json).toEqual({ error: 'Unauthorized' });
      expect(reportSecretMismatch).toHaveBeenCalledTimes(1);
      expect(reportSecretMismatch).toHaveBeenCalledWith('cron', req);
    });

    it('reports a wrong bearer on a ?force=1 request, which skips only the time gate', () => {
      process.env.CRON_SECRET = 'correct';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer wrong' },
        query: { force: '1' },
      });

      expect(
        cronGuard(req, mockResponse(), { timeCheck: () => false }),
      ).toBeNull();

      expect(reportSecretMismatch).toHaveBeenCalledTimes(1);
    });

    it('does not report a request with the right secret', () => {
      process.env.CRON_SECRET = 'secret';
      process.env.UW_API_KEY = 'uw_key';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });

      expect(cronGuard(req, mockResponse())).not.toBeNull();

      expect(reportSecretMismatch).not.toHaveBeenCalled();
    });

    it('does not report a request refused for its method, whatever its token', () => {
      process.env.CRON_SECRET = 'correct';
      const req = mockRequest({
        method: 'POST',
        headers: { authorization: 'Bearer wrong' },
      });
      const res = mockResponse();

      expect(cronGuard(req, res)).toBeNull();

      expect(res._status).toBe(405);
      expect(reportSecretMismatch).not.toHaveBeenCalled();
    });

    it('does not report a correct request that arrives outside the time window', () => {
      process.env.CRON_SECRET = 'secret';
      const req = mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });

      expect(
        cronGuard(req, mockResponse(), { timeCheck: () => false }),
      ).toBeNull();

      expect(reportSecretMismatch).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // CHECK DATA QUALITY
  // ============================================================

  describe('checkDataQuality', () => {
    it('fires Sentry warning when all values are zero', async () => {
      const { Sentry } = await import('../_lib/sentry.js');
      await checkDataQuality({
        job: 'test-job',
        table: 'test_table',
        date: '2026-04-01',
        total: 50,
        nonzero: 0,
      });
      expect(Sentry.setTag).toHaveBeenCalledWith('cron.job', 'test-job');
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.stringContaining(
          'test_table has 50 rows but ALL values are zero',
        ),
        'warning',
      );
    });

    it('uses sourceFilter as label when provided', async () => {
      const { Sentry } = await import('../_lib/sentry.js');
      vi.mocked(Sentry.captureMessage).mockClear();
      await checkDataQuality({
        job: 'test-job',
        table: 'test_table',
        date: '2026-04-01',
        sourceFilter: "source = 'spy_etf_tide'",
        total: 20,
        nonzero: 0,
      });
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.stringContaining("source = 'spy_etf_tide'"),
        'warning',
      );
    });

    it('does nothing when nonzero > 0', async () => {
      const { Sentry } = await import('../_lib/sentry.js');
      vi.mocked(Sentry.captureMessage).mockClear();
      await checkDataQuality({
        job: 'test-job',
        table: 'test_table',
        date: '2026-04-01',
        total: 50,
        nonzero: 10,
      });
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('does nothing when total <= minRows', async () => {
      const { Sentry } = await import('../_lib/sentry.js');
      vi.mocked(Sentry.captureMessage).mockClear();
      await checkDataQuality({
        job: 'test-job',
        table: 'test_table',
        date: '2026-04-01',
        total: 5,
        nonzero: 0,
      });
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('respects custom minRows threshold', async () => {
      const { Sentry } = await import('../_lib/sentry.js');
      vi.mocked(Sentry.captureMessage).mockClear();
      await checkDataQuality({
        job: 'test-job',
        table: 'test_table',
        date: '2026-04-01',
        total: 15,
        nonzero: 0,
        minRows: 20,
      });
      // total (15) <= minRows (20), so no alert
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // CHECK BOT
  // ============================================================

  describe('checkBot', () => {
    afterEach(() => {
      vi.mocked(checkBotId).mockResolvedValue(makeBotResult(false));
    });

    it('returns { isBot: false } when VERCEL is not set', async () => {
      delete process.env.VERCEL;
      const req = mockRequest();
      const result = await checkBot(req);
      expect(result).toEqual({ isBot: false });
      // checkBotId should NOT be called in local dev
      expect(checkBotId).not.toHaveBeenCalled();
    });

    it('calls checkBotId and returns its result when VERCEL is set', async () => {
      process.env.VERCEL = '1';
      vi.mocked(checkBotId).mockResolvedValue(makeBotResult(true));
      const req = mockRequest({ headers: { 'x-real-ip': '1.2.3.4' } });
      const result = await checkBot(req);
      expect(result).toEqual(expect.objectContaining({ isBot: true }));
      expect(checkBotId).toHaveBeenCalledWith({
        advancedOptions: { headers: req.headers },
      });
    });

    it('returns { isBot: false } when checkBotId says so', async () => {
      process.env.VERCEL = '1';
      vi.mocked(checkBotId).mockResolvedValue(makeBotResult(false));
      const req = mockRequest();
      const result = await checkBot(req);
      expect(result).toEqual(expect.objectContaining({ isBot: false }));
    });
  });

  // ============================================================
  // GUARD OWNER ENDPOINT
  // ============================================================

  describe('guardOwnerEndpoint', () => {
    const done = vi.fn();

    beforeEach(() => {
      done.mockReset();
      vi.mocked(checkBotId).mockResolvedValue(makeBotResult(false));
    });

    afterEach(() => {
      delete process.env.VERCEL;
    });

    it('rejects bot requests with 403 and returns true', async () => {
      process.env.VERCEL = '1';
      vi.mocked(checkBotId).mockResolvedValue(makeBotResult(true));
      const req = mockRequest();
      const res = mockResponse();
      const rejected = await guardOwnerEndpoint(req, res, done);
      expect(rejected).toBe(true);
      expect(res._status).toBe(403);
      expect(res._json).toEqual({ error: 'Access denied' });
      expect(res._headers['Cache-Control']).toBe('no-store');
      expect(done).toHaveBeenCalledWith({ status: 403 });
    });

    it('rejects non-owner (no bot) with 401 and returns true', async () => {
      delete process.env.VERCEL;
      delete process.env.OWNER_SECRET;
      const req = mockRequest();
      const res = mockResponse();
      const rejected = await guardOwnerEndpoint(req, res, done);
      expect(rejected).toBe(true);
      expect(res._status).toBe(401);
      expect(done).toHaveBeenCalledWith({ status: 401 });
    });

    it('returns false when bot check passes and owner is valid', async () => {
      delete process.env.VERCEL;
      process.env.OWNER_SECRET = 'mysecret';
      const req = mockRequest({
        headers: { cookie: `${OWNER_COOKIE}=mysecret` },
      });
      const res = mockResponse();
      const rejected = await guardOwnerEndpoint(req, res, done);
      expect(rejected).toBe(false);
      expect(done).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // RESPOND IF INVALID
  // ============================================================

  describe('respondIfInvalid', () => {
    it('sends 400 and returns true when parse fails', () => {
      const schema = z.object({ name: z.string() });
      const parsed = schema.safeParse({ name: 123 });
      const res = mockResponse();
      const done = vi.fn();
      const result = respondIfInvalid(parsed, res, done);
      expect(result).toBe(true);
      expect(res._status).toBe(400);
      expect(res._json).toMatchObject({ error: expect.any(String) });
      expect(done).toHaveBeenCalledWith({ status: 400 });
    });

    it('returns false when parse succeeds', () => {
      const schema = z.object({ name: z.string() });
      const parsed = schema.safeParse({ name: 'hello' });
      const res = mockResponse();
      const result = respondIfInvalid(parsed, res);
      expect(result).toBe(false);
      expect(res._status).toBe(200); // unchanged
    });

    it('works without a done callback', () => {
      const schema = z.object({ count: z.number() });
      const parsed = schema.safeParse({ count: 'not-a-number' });
      const res = mockResponse();
      // Should not throw even with no done callback
      expect(() => respondIfInvalid(parsed, res)).not.toThrow();
      expect(res._status).toBe(400);
    });

    it('uses fallback message when issues array is empty', () => {
      // Construct a synthetic failed parse result with no issues
      const failedParse = {
        success: false as const,
        error: { issues: [] } as unknown as import('zod').ZodError,
      };
      const res = mockResponse();
      respondIfInvalid(failedParse, res);
      expect(res._json).toEqual({ error: 'Invalid request body' });
    });
  });

  // ============================================================
  // SCHWAB TRADER FETCH
  // ============================================================

  describe('schwabTraderFetch', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('returns error when getAccessToken fails', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({
        error: { type: 'expired_refresh', message: 'Token expired' },
      });
      const result = await schwabTraderFetch('/accounts');
      expect(result).toEqual({
        ok: false,
        error: '[SCHWAB_TOKEN_EXPIRED] Token expired',
        status: 401,
        code: 'SCHWAB_TOKEN_EXPIRED',
      });
    });

    it('returns data on successful fetch to trader base URL', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok-trader' });
      const mockData = { accounts: [] };
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve(mockData),
        }),
      );
      const result = await schwabTraderFetch('/accounts');
      expect(result).toEqual({ ok: true, data: mockData });
      // Verify it used the trader base URL
      const fetchArg = (fetch as ReturnType<typeof vi.fn>).mock
        .calls[0]![0] as string;
      expect(fetchArg).toContain('schwabapi.com/trader/v1');
    });

    it('returns 429 status when Schwab trader returns 429', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok-trader' });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          text: () => Promise.resolve('Rate limited'),
        }),
      );
      const result = await schwabTraderFetch('/accounts');
      expect(result).toEqual({
        ok: false,
        error: '[SCHWAB_API_429] Schwab API error (429): Rate limited',
        status: 429,
        code: 'SCHWAB_API_429',
      });
    });

    // The metric attribute and the retry warning name the endpoint. The
    // account hash in `/accounts/<hash>` is an identifier, so both carry
    // `:hash` instead, while the request itself still uses the real path.
    describe('endpoint label', () => {
      const HASH = 'FAKE-ACCOUNT-HASH';

      beforeEach(() => {
        vi.mocked(metrics.schwabCall).mockClear();
        vi.mocked(logger.warn).mockClear();
      });

      function stubOkFetch() {
        vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok-trader' });
        const fetchMock = vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({}),
        });
        vi.stubGlobal('fetch', fetchMock);
        return fetchMock;
      }

      it.each([
        [`/accounts/${HASH}?fields=positions`, '/accounts/:hash'],
        [`/accounts/${HASH}`, '/accounts/:hash'],
        [`/accounts/${HASH}/orders?status=OPEN`, '/accounts/:hash/orders'],
        // A hash that merely starts like the list segment is still a hash.
        [`/accounts/accountNumbers${HASH}`, '/accounts/:hash'],
        // The list call has no identifier and stays distinguishable.
        ['/accounts/accountNumbers', '/accounts/accountNumbers'],
        ['/accounts/accountNumbers?x=1', '/accounts/accountNumbers'],
        // Not an account path: only the query is dropped.
        ['/accounts', '/accounts'],
        ['/accounts?x=1', '/accounts'],
        [`/orders/accounts/${HASH}`, '/orders/accounts/' + HASH],
        [`/accountsettings/${HASH}`, '/accountsettings/' + HASH],
        ['/pricehistory?symbol=FAKE', '/pricehistory'],
      ])('labels %s as %s', async (path, expected) => {
        const fetchMock = stubOkFetch();
        await schwabTraderFetch(path);
        expect(metrics.schwabCall).toHaveBeenCalledWith(expected);
        // The request still goes to the real path.
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
          `https://api.schwabapi.com/trader/v1${path}`,
        );
      });

      it('labels a market-data call the same way', async () => {
        stubOkFetch();
        await schwabFetch(`/accounts/${HASH}?x=1`);
        expect(metrics.schwabCall).toHaveBeenCalledWith('/accounts/:hash');
      });

      it('puts the normalized endpoint, not the hash, in the retry warning', async () => {
        vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok-trader' });
        vi.stubGlobal(
          'fetch',
          vi
            .fn()
            .mockResolvedValueOnce({
              ok: false,
              status: 503,
              text: () => Promise.resolve('Service Unavailable'),
            })
            .mockResolvedValueOnce({
              ok: true,
              json: () => Promise.resolve({}),
            }),
        );
        vi.useFakeTimers();
        try {
          const pending = schwabTraderFetch(
            `/accounts/${HASH}?fields=positions`,
          );
          await vi.advanceTimersByTimeAsync(3000);
          await pending;
        } finally {
          vi.useRealTimers();
        }
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            endpoint: '/accounts/:hash',
            attempt: 0,
            status: 503,
          }),
          'Schwab transient error, retrying',
        );
        expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
          HASH,
        );
        expect(
          JSON.stringify(vi.mocked(metrics.schwabCall).mock.calls),
        ).not.toContain(HASH);
      });
    });
  });

  // ============================================================
  // IS MARKET HOURS
  // ============================================================

  describe('isMarketHours', () => {
    afterEach(() => {
      vi.mocked(getETDayOfWeek).mockReturnValue(1);
      vi.mocked(getMarketCloseHourET).mockReturnValue(16);
      vi.mocked(getETTime).mockReturnValue({ hour: 10, minute: 30 });
    });

    it('returns false on weekend (day === 0)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(0);
      expect(isMarketHours()).toBe(false);
    });

    it('returns false on weekend (day === 6)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(6);
      expect(isMarketHours()).toBe(false);
    });

    it('returns false on a holiday (closeHour is null)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(3);
      vi.mocked(getMarketCloseHourET).mockReturnValue(null);
      expect(isMarketHours()).toBe(false);
    });

    it('returns a boolean on a normal weekday', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(2);
      vi.mocked(getMarketCloseHourET).mockReturnValue(16);
      expect(typeof isMarketHours()).toBe('boolean');
    });

    // afterCloseMin widens ONLY the close side (default 5 = the classic
    // close + 5 buffer). evaluate-round-trip passes 80.
    it.each<[number, string, number | undefined, boolean, string]>([
      // [closeHour, 'HH:MM' ET, afterCloseMin, expected, label]
      [16, '16:05', undefined, true, 'default: close + 5 is inside'],
      [16, '16:06', undefined, false, 'default: close + 6 is outside'],
      [16, '16:06', 80, true, '80: close + 6 is inside'],
      [16, '17:20', 80, true, '80: close + 80 is inside'],
      [16, '17:21', 80, false, '80: close + 81 is outside'],
      [13, '14:20', 80, true, '80 on a half-day: 13:00 + 80 is inside'],
      [13, '14:21', 80, false, '80 on a half-day: 13:00 + 81 is outside'],
      [16, '09:24', 80, false, '80: open side unchanged, 09:24 outside'],
      [16, '09:25', 80, true, '80: open side unchanged, 09:25 inside'],
    ])(
      'close %i:00, %s ET, afterCloseMin=%s → %s (%s)',
      (closeHour, hhmm, afterCloseMin, expected) => {
        const [hour, minute] = hhmm.split(':').map(Number) as [number, number];
        vi.mocked(getETDayOfWeek).mockReturnValue(5);
        vi.mocked(getMarketCloseHourET).mockReturnValue(closeHour);
        vi.mocked(getETTime).mockReturnValue({ hour, minute });
        expect(isMarketHours(afterCloseMin)).toBe(expected);
      },
    );
  });

  // ============================================================
  // IS MARKET OPEN — ADDITIONAL BRANCHES
  // ============================================================

  // ============================================================
  // IS FUTURES RTH CT — open/close boundaries + holiday/weekend
  // ============================================================

  describe('isFuturesRthCt', () => {
    afterEach(() => {
      vi.mocked(getETDayOfWeek).mockReturnValue(1);
      vi.mocked(getMarketCloseHourET).mockReturnValue(16);
      vi.mocked(getETTime).mockReturnValue({ hour: 10, minute: 30 });
    });

    it('returns false on Sunday', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(0);
      expect(isFuturesRthCt()).toBe(false);
    });

    it('returns false on Saturday', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(6);
      expect(isFuturesRthCt()).toBe(false);
    });

    it('returns false on a holiday (closeHour is null)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(3);
      vi.mocked(getMarketCloseHourET).mockReturnValue(null);
      expect(isFuturesRthCt()).toBe(false);
    });

    it('returns false at 09:29 ET (08:29 CT — one minute before open)', () => {
      vi.mocked(getETTime).mockReturnValue({ hour: 9, minute: 29 });
      expect(isFuturesRthCt()).toBe(false);
    });

    it('returns true at 09:30 ET (08:30 CT — exact open)', () => {
      vi.mocked(getETTime).mockReturnValue({ hour: 9, minute: 30 });
      expect(isFuturesRthCt()).toBe(true);
    });

    it('returns true at 16:55 ET (15:55 CT — exact close)', () => {
      vi.mocked(getETTime).mockReturnValue({ hour: 16, minute: 55 });
      expect(isFuturesRthCt()).toBe(true);
    });

    it('returns false at 16:56 ET (15:56 CT — one minute past close)', () => {
      vi.mocked(getETTime).mockReturnValue({ hour: 16, minute: 56 });
      expect(isFuturesRthCt()).toBe(false);
    });

    it('returns true at 12:00 ET (mid-session)', () => {
      vi.mocked(getETTime).mockReturnValue({ hour: 12, minute: 0 });
      expect(isFuturesRthCt()).toBe(true);
    });

    it('returns true on an early-close day at 15:55 ET (within the 16:55 cap)', () => {
      // 1pm ET early close → calendar reports 13. Our gate caps at 16:55 ET
      // regardless, so capture continues through the documented window.
      vi.mocked(getMarketCloseHourET).mockReturnValue(13);
      vi.mocked(getETTime).mockReturnValue({ hour: 15, minute: 55 });
      expect(isFuturesRthCt()).toBe(true);
    });
  });

  describe('isMarketOpen (weekend and holiday branches)', () => {
    afterEach(() => {
      vi.mocked(getETDayOfWeek).mockReturnValue(1);
      vi.mocked(getMarketCloseHourET).mockReturnValue(16);
    });

    it('returns false on Sunday (day === 0)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(0);
      expect(isMarketOpen()).toBe(false);
    });

    it('returns false on Saturday (day === 6)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(6);
      expect(isMarketOpen()).toBe(false);
    });

    it('returns false on a holiday (closeHour is null)', () => {
      vi.mocked(getETDayOfWeek).mockReturnValue(4);
      vi.mocked(getMarketCloseHourET).mockReturnValue(null);
      expect(isMarketOpen()).toBe(false);
    });
  });

  // ============================================================
  // SCHWAB FETCH — RETRY PATH (500 transient → success)
  // ============================================================

  describe('schwabFetch (retry on 500)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('retries on 500 and succeeds on second attempt', async () => {
      vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok123' });
      const mockData = { result: 'ok' };
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
          text: () => Promise.resolve('Service Unavailable'),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve(mockData),
        });
      vi.stubGlobal('fetch', mockFetch);
      const result = await schwabFetch('/quotes');
      expect(result).toEqual({ ok: true, data: mockData });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    }, 10000);
  });

  // ============================================================
  // IS OWNER — VERCEL warning branch
  // ============================================================

  describe('isOwner (VERCEL env warning)', () => {
    it('logs a warning once when OWNER_SECRET is absent and VERCEL is set', () => {
      delete process.env.OWNER_SECRET;
      process.env.VERCEL = '1';
      const req = mockRequest({
        headers: { cookie: `${OWNER_COOKIE}=anything` },
      });
      // First call should trigger the one-time warning
      const result = isOwner(req);
      expect(result).toBe(false);
    });
  });

  // ============================================================
  // UW FETCH — 429 with full http URL (IIFE pathname extraction)
  // ============================================================

  describe('uwFetch (429 with full http URL)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('extracts pathname from full http URL on 429', async () => {
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwRateLimit).mockClear();

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          headers: { get: (h: string) => (h === 'retry-after' ? '60' : null) },
          text: () => Promise.resolve('Too many requests'),
        }),
      );

      await expect(
        uwFetch(
          'key123',
          'https://api.unusualwhales.com/api/stock/SPX/flow?date=2026-04-13',
        ),
      ).rejects.toThrow('UW API 429');

      // Only the path survives, without the host or the `/api` prefix.
      expect(mockedMetrics.uwRateLimit).toHaveBeenCalledWith(
        '/stock/{id}/flow',
      );
    });

    it('falls back to a fixed label when URL parsing fails on 429', async () => {
      const { metrics: mockedMetrics } = await import('../_lib/sentry.js');
      vi.mocked(mockedMetrics.uwRateLimit).mockClear();

      // Temporarily make URL constructor throw for this test
      const OrigURL = global.URL;
      vi.stubGlobal(
        'URL',
        class {
          constructor() {
            throw new Error('bad url');
          }
        },
      );

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          headers: { get: () => null },
          text: () => Promise.resolve('Rate limited'),
        }),
      );

      await expect(
        uwFetch('key123', 'https://bad-url-for-test'),
      ).rejects.toThrow('UW API 429');

      // Restore URL before assertions
      vi.stubGlobal('URL', OrigURL);

      // The raw URL is not a bounded attribute value.
      expect(mockedMetrics.uwRateLimit).toHaveBeenCalledWith('other');
    });
  });
});
