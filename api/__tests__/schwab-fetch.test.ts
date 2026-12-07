// @vitest-environment node

/**
 * api/_lib/schwab-fetch.ts on its own: the token step, the endpoint label,
 * retry on 5xx and on a network failure, and the shape of every failure
 * result. A focused file, because the only other direct coverage sits in the
 * 13 s api-helpers suite. Fake timers keep the retry waits instant.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDone } = vi.hoisted(() => ({ mockDone: vi.fn() }));

vi.mock('../_lib/schwab.js', () => ({ getAccessToken: vi.fn() }));
vi.mock('../_lib/sentry.js', () => ({
  metrics: {
    tokenRefresh: vi.fn(),
    schwabCall: vi.fn(() => mockDone),
  },
}));
vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import logger from '../_lib/logger.js';
import { getAccessToken } from '../_lib/schwab.js';
import { schwabFetch, schwabTraderFetch } from '../_lib/schwab-fetch.js';
import type { ApiResult } from '../_lib/schwab-fetch.js';
import { metrics } from '../_lib/sentry.js';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.mocked(metrics.schwabCall).mockReturnValue(mockDone);
  vi.mocked(getAccessToken).mockResolvedValue({ token: 'tok123' });
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
  // Jitter at the midpoint: the waits are exactly 1 s, then 2 s.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Start a call and let every retry wait pass. */
async function run<T = unknown>(
  path = '/quotes',
  call: typeof schwabFetch = schwabFetch,
): Promise<ApiResult<T>> {
  const pending = call<T>(path);
  await vi.runAllTimersAsync();
  return pending;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

/** A Response whose body stream fails partway, as a reset or timeout does. */
const brokenBody = (status: number): Response =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('terminated'));
      },
    }),
    { status },
  );

/**
 * A Response whose body is a stream that is still open when nobody has read
 * it, so `cancel` reaches the underlying source. Reading it yields `text`.
 */
const openBody = (
  status: number,
  text: string,
  cancel: () => void | PromiseLike<void>,
): Response => {
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (sent) {
          controller.close();
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode(text));
      },
      cancel,
    }),
    { status },
  );
};

describe('the token step', () => {
  it('returns a 401 SCHWAB_TOKEN_EXPIRED when the refresh token is gone', async () => {
    vi.mocked(getAccessToken).mockResolvedValue({
      error: { type: 'expired_refresh', message: 'Token expired' },
    });

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_TOKEN_EXPIRED] Token expired',
      status: 401,
      code: 'SCHWAB_TOKEN_EXPIRED',
    });
    expect(metrics.tokenRefresh).toHaveBeenCalledWith(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(metrics.schwabCall).not.toHaveBeenCalled();
  });

  it('returns a 500 SCHWAB_TOKEN_ERROR for any other token failure', async () => {
    vi.mocked(getAccessToken).mockResolvedValue({
      error: { type: 'token_error', message: 'Token store read failed' },
    });

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_TOKEN_ERROR] Token store read failed',
      status: 500,
      code: 'SCHWAB_TOKEN_ERROR',
    });
    expect(metrics.tokenRefresh).toHaveBeenCalledWith(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('a successful call', () => {
  it('sends the bearer token to the Market Data base and returns the JSON', async () => {
    const data = { SPY: { quote: { lastPrice: 500 } } };
    fetchMock.mockResolvedValueOnce(json(data));

    expect(await run('/quotes?symbols=SPY')).toEqual({ ok: true, data });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://api.schwabapi.com/marketdata/v1/quotes?symbols=SPY',
    );
    expect(init.headers).toEqual({
      Authorization: 'Bearer tok123',
      Accept: 'application/json',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(mockDone).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledWith(true);
  });

  it('schwabTraderFetch goes to the Trader base', async () => {
    fetchMock.mockResolvedValueOnce(json([{ hashValue: 'h' }]));

    const result = await run('/accounts/accountNumbers', schwabTraderFetch);

    expect(result).toEqual({ ok: true, data: [{ hashValue: 'h' }] });
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api.schwabapi.com/trader/v1/accounts/accountNumbers',
    );
  });
});

describe('the endpoint label in metrics and retry logs', () => {
  it.each([
    ['drops the query', '/quotes?symbols=SPY,VIX', '/quotes'],
    ['keeps a path with no query', '/pricehistory', '/pricehistory'],
    [
      'masks an account hash and drops the query',
      '/accounts/ABCDEF0123456789/positions?fields=positions',
      '/accounts/:hash/positions',
    ],
    [
      'masks a bare account hash',
      '/accounts/ABCDEF0123456789',
      '/accounts/:hash',
    ],
    [
      'keeps the accountNumbers list call by name',
      '/accounts/accountNumbers',
      '/accounts/accountNumbers',
    ],
  ])('%s', async (_name, path, label) => {
    fetchMock.mockResolvedValueOnce(json({}));
    await run(path);
    expect(metrics.schwabCall).toHaveBeenCalledWith(label);
  });
});

describe('a failed response from the data API', () => {
  it('maps a 401 to SCHWAB_API_REJECTED with status 401', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('unauthorized', { status: 401 }),
    );

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_API_REJECTED] Schwab API error (401): unauthorized',
      status: 401,
      code: 'SCHWAB_API_REJECTED',
    });
    expect(mockDone).toHaveBeenCalledWith(false);
    // A 4xx is final: no retry.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a 429 as status 429', async () => {
    fetchMock.mockResolvedValueOnce(new Response('slow down', { status: 429 }));

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_API_429] Schwab API error (429): slow down',
      status: 429,
      code: 'SCHWAB_API_429',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports any other 4xx as a 502 with its own code', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('no such symbol', { status: 404 }),
    );

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_API_404] Schwab API error (404): no such symbol',
      status: 502,
      code: 'SCHWAB_API_404',
    });
  });

  it('masks a token echoed in the upstream body', async () => {
    const echoed = 'A'.repeat(40);
    fetchMock.mockResolvedValueOnce(
      new Response(`bad request for ${echoed}`, { status: 400 }),
    );

    const result = await run();

    expect(result).toMatchObject({ ok: false, code: 'SCHWAB_API_400' });
    const error = result.ok ? '' : result.error;
    expect(error).toBe(
      '[SCHWAB_API_400] Schwab API error (400): bad request for [redacted]',
    );
    expect(error).not.toContain(echoed);
  });

  it.each([
    [401, 401, 'SCHWAB_API_REJECTED'],
    [403, 502, 'SCHWAB_API_403'],
    [429, 429, 'SCHWAB_API_429'],
  ])(
    'still returns ok:false, with (body unreadable), when the body of a %i fails mid-read',
    async (status, mapped, code) => {
      fetchMock.mockResolvedValueOnce(brokenBody(status));

      expect(await run()).toEqual({
        ok: false,
        error: `[${code}] Schwab API error (${status}): (body unreadable)`,
        status: mapped,
        code,
      });
      expect(mockDone).toHaveBeenCalledTimes(1);
      expect(mockDone).toHaveBeenCalledWith(false);
      // A 4xx is final: no retry.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // The placeholder drops the cause, so the warn keeps it: the class
      // name only, never the message or any body text.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { endpoint: '/quotes', status, errName: 'Error' },
        'Schwab error body unreadable',
      );
    },
  );

  it('still returns ok:false, with (body unreadable), when the body of the last 5xx attempt fails mid-read', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('boom', { status: 500 }))
      .mockResolvedValueOnce(new Response('boom', { status: 502 }))
      .mockResolvedValueOnce(brokenBody(500));

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_API_500] Schwab API error (500): (body unreadable)',
      status: 502,
      code: 'SCHWAB_API_500',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mockDone).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledWith(false);
    // Two retry warns, then the one for the unreadable final body.
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenLastCalledWith(
      { endpoint: '/quotes', status: 500, errName: 'Error' },
      'Schwab error body unreadable',
    );
  });

  it('names a body read that rejects with something that is not an Error by its type', async () => {
    const res = new Response('x', { status: 403 });
    vi.spyOn(res, 'text').mockRejectedValue('connection reset');
    fetchMock.mockResolvedValueOnce(res);

    expect(await run()).toMatchObject({
      ok: false,
      error: '[SCHWAB_API_403] Schwab API error (403): (body unreadable)',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      { endpoint: '/quotes', status: 403, errName: 'string' },
      'Schwab error body unreadable',
    );
  });
});

describe('a 2xx response whose body cannot be read as JSON', () => {
  it.each([
    ['an empty 200', 200, ''],
    ['an HTML page on a 200', 200, '<html>bad gateway</html>'],
    ['a 204 with no body', 204, null],
  ])(
    'returns ok:false with SCHWAB_API_BAD_BODY, not a thrown SyntaxError (%s)',
    async (_label, status, body) => {
      fetchMock.mockResolvedValueOnce(new Response(body, { status }));

      expect(await run()).toEqual({
        ok: false,
        error: `[SCHWAB_API_BAD_BODY] Schwab API returned an unreadable body (${status})`,
        status: 502,
        code: 'SCHWAB_API_BAD_BODY',
      });
      // A 2xx is final: it is not retried like a 5xx.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // The failure kind is named by its class, never by its message.
      expect(logger.warn).toHaveBeenCalledWith(
        { endpoint: '/quotes', status, errName: 'SyntaxError' },
        'Schwab returned an unreadable 2xx body',
      );
    },
  );

  it('returns the same ok:false when the body stream fails mid-read, not only when it fails to parse', async () => {
    fetchMock.mockResolvedValueOnce(brokenBody(200));

    expect(await run()).toEqual({
      ok: false,
      error:
        '[SCHWAB_API_BAD_BODY] Schwab API returned an unreadable body (200)',
      status: 502,
      code: 'SCHWAB_API_BAD_BODY',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledWith(false);
    expect(logger.warn).toHaveBeenCalledWith(
      { endpoint: '/quotes', status: 200, errName: expect.any(String) },
      'Schwab returned an unreadable 2xx body',
    );
  });

  it('records the call as a failure, once, never as a success', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));

    await run();

    expect(mockDone).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledWith(false);
    expect(mockDone).not.toHaveBeenCalledWith(true);
  });

  it('warns with the endpoint label, the status and the error class, and nothing from the body', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('secret-looking text', { status: 200 }),
    );

    await run('/accounts/ABC123HASH/orders?status=OPEN');

    // Exact fields: the account hash is masked, and neither the body nor the
    // SyntaxError message (which quotes it) is logged.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      {
        endpoint: '/accounts/:hash/orders',
        status: 200,
        errName: 'SyntaxError',
      },
      'Schwab returned an unreadable 2xx body',
    );
  });

  it('names a read that rejects with something that is not an Error by its type', async () => {
    const res = new Response('{}', { status: 200 });
    vi.spyOn(res, 'json').mockRejectedValue('connection reset');
    fetchMock.mockResolvedValueOnce(res);

    expect(await run()).toMatchObject({
      ok: false,
      code: 'SCHWAB_API_BAD_BODY',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      { endpoint: '/quotes', status: 200, errName: 'string' },
      'Schwab returned an unreadable 2xx body',
    );
  });
});

describe('the body of a 5xx that is retried', () => {
  it('is cancelled before the backoff wait, not after it, so its connection is released at once', async () => {
    const cancelFirst = vi.fn();
    fetchMock
      .mockResolvedValueOnce(openBody(503, 'busy', cancelFirst))
      .mockResolvedValueOnce(json({ ok: 1 }));

    const pending = schwabFetch('/quotes');
    // Run the first attempt up to the start of its 1 s backoff. No timer has
    // fired, so the second fetch has not started, yet the body is released.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancelFirst).toHaveBeenCalledTimes(1);

    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ ok: true, data: { ok: 1 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancelFirst).toHaveBeenCalledTimes(1);
  });

  it('is cancelled for every retried attempt, but the final attempt body is read, not cancelled', async () => {
    const cancels = [vi.fn(), vi.fn(), vi.fn()];
    fetchMock
      .mockResolvedValueOnce(openBody(500, 'first', cancels[0]!))
      .mockResolvedValueOnce(openBody(502, 'second', cancels[1]!))
      .mockResolvedValueOnce(openBody(503, 'upstream down', cancels[2]!));

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_API_503] Schwab API error (503): upstream down',
      status: 502,
      code: 'SCHWAB_API_503',
    });

    expect(cancels[0]).toHaveBeenCalledTimes(1);
    expect(cancels[1]).toHaveBeenCalledTimes(1);
    expect(cancels[2]).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('is not cancelled for a 4xx, which is final and read for its error text', async () => {
    const cancel = vi.fn();
    fetchMock.mockResolvedValueOnce(openBody(404, 'no such symbol', cancel));

    expect(await run()).toMatchObject({
      ok: false,
      error: '[SCHWAB_API_404] Schwab API error (404): no such symbol',
    });
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each([
    ['an Error', new Error('reset by peer'), 'Error'],
    ['a string', 'reset by peer', 'string'],
  ])(
    'still retries, and logs at debug, when cancelling the body rejects with %s',
    async (_label, failure, errName) => {
      fetchMock
        .mockResolvedValueOnce(
          openBody(503, 'busy', () => Promise.reject(failure)),
        )
        .mockResolvedValueOnce(json({ ok: 1 }));

      // The normal result, as if the cancel had worked.
      expect(await run()).toEqual({ ok: true, data: { ok: 1 } });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(logger.debug).toHaveBeenCalledTimes(1);
      expect(logger.debug).toHaveBeenCalledWith(
        { endpoint: '/quotes', errName },
        'Schwab 5xx body cancel failed',
      );
      // The retry warn is the only warn: a failed cancel is not a warning.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(mockDone).toHaveBeenCalledWith(true);
    },
  );

  it('does not break a retried 5xx that has no body at all', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(json({ ok: 1 }));

    expect(await run()).toEqual({ ok: true, data: { ok: 1 } });
    expect(logger.debug).not.toHaveBeenCalled();
  });
});

describe('retry on a 5xx', () => {
  it('retries a 500, waiting 1 s then 2 s, and lands the third answer', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('boom', { status: 500 }))
      .mockResolvedValueOnce(new Response('boom', { status: 503 }))
      .mockResolvedValueOnce(json({ ok: 1 }));

    const pending = schwabFetch('/quotes');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    expect(await pending).toEqual({ ok: true, data: { ok: 1 } });
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenNthCalledWith(
      1,
      { status: 500, attempt: 0, endpoint: '/quotes' },
      'Schwab transient error, retrying',
    );
    expect(logger.warn).toHaveBeenNthCalledWith(
      2,
      { status: 503, attempt: 1, endpoint: '/quotes' },
      'Schwab transient error, retrying',
    );
    expect(mockDone).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledWith(true);
  });

  it('gives up after three 5xx answers and reports the last one as a 502', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response('upstream down', { status: 503 })),
    );

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_API_503] Schwab API error (503): upstream down',
      status: 502,
      code: 'SCHWAB_API_503',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mockDone).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledWith(false);
  });
});

describe('a network failure with no response', () => {
  it('retries an Error, logs its message, and lands a later answer', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(json({ ok: 1 }));

    expect(await run()).toEqual({ ok: true, data: { ok: 1 } });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { status: undefined, attempt: 0, endpoint: '/quotes', err: 'ECONNRESET' },
      'Schwab transient error, retrying',
    );
    expect(mockDone).toHaveBeenCalledWith(true);
  });

  it('reports a 504 SCHWAB_API_NETWORK with the Error message after three tries', async () => {
    fetchMock.mockRejectedValue(new Error('The operation timed out'));

    expect(await run()).toEqual({
      ok: false,
      error:
        '[SCHWAB_API_NETWORK] Schwab API network error: The operation timed out',
      status: 504,
      code: 'SCHWAB_API_NETWORK',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(mockDone).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledWith(false);
  });

  it('reports a rejection that is not an Error by its text, and logs no err field', async () => {
    fetchMock.mockRejectedValue('socket hang up');

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_API_NETWORK] Schwab API network error: socket hang up',
      status: 504,
      code: 'SCHWAB_API_NETWORK',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenNthCalledWith(
      1,
      { status: undefined, attempt: 0, endpoint: '/quotes' },
      'Schwab transient error, retrying',
    );
    expect(logger.warn).toHaveBeenNthCalledWith(
      2,
      { status: undefined, attempt: 1, endpoint: '/quotes' },
      'Schwab transient error, retrying',
    );
    // toHaveBeenCalledWith ignores an `err: undefined` key, so check it.
    for (const [fields] of vi.mocked(logger.warn).mock.calls) {
      expect(fields).not.toHaveProperty('err');
    }
    expect(mockDone).toHaveBeenCalledTimes(1);
    expect(mockDone).toHaveBeenCalledWith(false);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
  ])('says unknown error for a rejection of %s', async (_name, reason) => {
    fetchMock.mockRejectedValue(reason);

    expect(await run()).toEqual({
      ok: false,
      error: '[SCHWAB_API_NETWORK] Schwab API network error: unknown error',
      status: 504,
      code: 'SCHWAB_API_NETWORK',
    });
  });
});
