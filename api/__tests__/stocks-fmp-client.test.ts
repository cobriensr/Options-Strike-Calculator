// @vitest-environment node
import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../_lib/logger.js', () => ({
  default: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { _resetEnvCache } from '../_lib/env.js';
import logger from '../_lib/logger.js';
import {
  FMP_ANALYST_FIELDS,
  FMP_BASE,
  FMP_LOOKUP_CONCURRENCY,
  FMP_TIMEOUT_MS,
  FmpError,
  FmpHttpError,
  FmpPayloadError,
  FmpUnreachableError,
  createFmpSession,
} from '../_lib/stocks/fmp-client.js';
import type { FmpEndpoint } from '../_lib/stocks/fmp-client.js';
import {
  FMP_RECORD_SCHEMAS,
  parseRecords,
} from '../_lib/stocks/fmp-schemas.js';

// Every body below is hand-made. No recorded FMP payload is committed (FMP's
// personal licence), so the numbers mean nothing.

const KEY = 'SECRETKEY';
const RETRY_DELAY_MS = 500;

const fetchMock = vi.fn();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Queue one answer for the next fetch. */
function fetchReturns(body: unknown, status = 200): void {
  fetchMock.mockResolvedValueOnce(json(body, status));
}

type Outcome = { ok: true; value: unknown[] } | { ok: false; error: unknown };

/**
 * Start a get and keep how it ended, so a rejection that lands while a test is
 * still advancing the clock isn't reported as unhandled.
 */
function start(
  endpoint: FmpEndpoint,
  params: Record<string, string | number | boolean> = { symbol: 'KO' },
  session = createFmpSession(),
): Promise<Outcome> {
  return session.get(endpoint, params).then(
    (value): Outcome => ({ ok: true, value }),
    (error: unknown): Outcome => ({ ok: false, error }),
  );
}

async function failure(outcome: Promise<Outcome>): Promise<unknown> {
  const done = await outcome;
  if (done.ok) throw new Error('expected the call to fail');
  return done.error;
}

/** The request URL fetch was called with, as a URL. */
function requested(call = 0): URL {
  return new URL(String(fetchMock.mock.calls[call]![0]));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('FMP_API_KEY', KEY);
  _resetEnvCache();
  fetchMock.mockReset();
  vi.mocked(logger.warn).mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  _resetEnvCache();
});

describe('constants', () => {
  it('holds the values the plan fixes', () => {
    expect(FMP_BASE).toBe('https://financialmodelingprep.com/stable/');
    expect(FMP_LOOKUP_CONCURRENCY).toBe(10);
    expect(FMP_TIMEOUT_MS).toBe(10_000);
    expect([...FMP_ANALYST_FIELDS]).toEqual([
      'epsEstimated',
      'revenueEstimated',
      'forwardPriceToEarningsGrowthRatio',
      'priceToFairValue',
    ]);
  });
});

describe('the request', () => {
  it('calls the stable API with the params and the key', async () => {
    fetchReturns([]);
    await start('historical-price-eod/full', {
      symbol: 'KO',
      from: '2000-01-01',
      limit: 5,
      adjusted: true,
    });

    const url = requested();
    expect(url.origin + url.pathname).toBe(
      'https://financialmodelingprep.com/stable/historical-price-eod/full',
    );
    expect(url.searchParams.get('symbol')).toBe('KO');
    expect(url.searchParams.get('from')).toBe('2000-01-01');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.get('adjusted')).toBe('true');
    expect(url.searchParams.get('apikey')).toBe(KEY);
  });

  it('lets no caller param replace the key', async () => {
    fetchReturns([]);
    await start('quote', { symbol: 'KO', apikey: 'OTHERKEY' });

    expect(requested().searchParams.getAll('apikey')).toEqual([KEY]);
  });

  it('returns the records of a 200', async () => {
    fetchReturns([{ symbol: 'KO', price: 61.2 }]);

    const out = await start('quote');

    expect(out).toEqual({ ok: true, value: [{ symbol: 'KO', price: 61.2 }] });
  });

  it('returns an empty list for an empty array', async () => {
    fetchReturns([]);

    expect(await start('splits')).toEqual({ ok: true, value: [] });
  });

  it('clears its timeout timer once the answer is in', async () => {
    fetchReturns([{ symbol: 'KO' }]);
    await start('profile');

    expect(vi.getTimerCount()).toBe(0);
  });

  it('every typed endpoint passes the banned-path guard', async () => {
    for (const endpoint of Object.keys(FMP_RECORD_SCHEMAS) as FmpEndpoint[]) {
      fetchReturns([]);
      expect(await start(endpoint)).toEqual({ ok: true, value: [] });
    }
    expect(fetchMock).toHaveBeenCalledTimes(
      Object.keys(FMP_RECORD_SCHEMAS).length,
    );
  });
});

describe('analyst data', () => {
  it('strips analyst fields at the boundary', async () => {
    fetchReturns([
      {
        symbol: 'KO',
        date: '2026-10-21',
        epsEstimated: 0.7,
        revenueEstimated: 1e10,
        epsActual: 0.8,
      },
    ]);

    const out = await start('earnings');

    expect(out.ok).toBe(true);
    const [row] = (out as { value: Record<string, unknown>[] }).value;
    expect(row).not.toHaveProperty('epsEstimated');
    expect(row).not.toHaveProperty('revenueEstimated');
    expect(row!.date).toBe('2026-10-21');
    expect(row!.epsActual).toBe(0.8);
  });

  it.each([...FMP_ANALYST_FIELDS])('strips %s from every record', async (f) => {
    fetchReturns([
      { symbol: 'AAA', [f]: 1, keep: 2 },
      { symbol: 'BBB', [f]: null, keep: 3 },
    ]);

    const out = await start('quote');

    expect(out).toEqual({
      ok: true,
      value: [
        { symbol: 'AAA', keep: 2 },
        { symbol: 'BBB', keep: 3 },
      ],
    });
  });

  it('refuses a banned endpoint before fetching', async () => {
    const error = await failure(start('analyst-estimates' as never, {}));

    expect(error).toBeInstanceOf(FmpError);
    expect((error as Error).message).toMatch(/banned/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'analyst-estimates',
    'price-target-summary',
    'price-target-consensus',
    'price-target-news',
    'grades',
    'grades-historical',
    'grades-consensus',
    'ratings-snapshot',
    'ratings-historical',
    'discounted-cash-flow',
    'levered-discounted-cash-flow',
    'custom-discounted-cash-flow',
    'esg-ratings',
    'tipranks-news',
    'market-risk-premium',
    'earnings-surprises-bulk',
    'upgrades-downgrades-consensus-bulk',
    'rating-bulk',
    'dcf-bulk',
    'price-target-bulk',
    'Analyst-Estimates',
  ])('refuses %s', async (path) => {
    const error = await failure(start(path as never, { symbol: 'KO' }));

    expect(error).toBeInstanceOf(FmpError);
    expect((error as Error).message).toMatch(/banned/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks the path, not a param: a symbol that spells a banned word is fine', async () => {
    fetchReturns([]);

    const out = await start('quote', { symbol: 'ESGU' });

    expect(out.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    'analyst%2Destimates',
    'price%2Dtarget-summary',
    '%41nalyst-estimates',
    'gra%64es-historical',
    '%zz',
  ])('refuses the encoded or undecodable path %s', async (path) => {
    const error = await failure(start(path as never, { symbol: 'KO' }));

    expect(error).toBeInstanceOf(FmpError);
    expect((error as Error).message).toMatch(/banned/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the host', () => {
  it.each([
    'https://evil.example/x',
    '//evil.example/x',
    'https://financialmodelingprep.com@evil.example/x',
    'https://financialmodelingprep.com.evil.example/stable/quote',
    '/v3/quote',
    '../v3/quote',
  ])('refuses %s, so the key only reaches the stable API', async (path) => {
    const error = await failure(start(path as never, { symbol: 'KO' }));

    expect(error).toBeInstanceOf(FmpError);
    expect((error as Error).message).toMatch(/outside/);
    expect(fetchMock).not.toHaveBeenCalled();
    const text = [
      (error as Error).message,
      (error as Error).stack,
      inspect(error, { depth: 6 }),
    ].join('\n');
    expect(text).not.toContain(KEY);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
      KEY,
    );
  });

  it('still sends a typed endpoint to the stable API', async () => {
    fetchReturns([]);
    await start('historical-price-eod/full');

    expect(requested().origin).toBe('https://financialmodelingprep.com');
    expect(requested().pathname).toBe('/stable/historical-price-eod/full');
  });
});

describe('retries', () => {
  it('retries a 429 once, then throws FmpHttpError 429', async () => {
    fetchReturns('slow down', 429);
    fetchReturns('slow down', 429);

    const out = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    const error = await failure(out);

    expect(error).toBeInstanceOf(FmpHttpError);
    expect((error as FmpHttpError).status).toBe(429);
    expect((error as FmpHttpError).endpoint).toBe('quote');
    expect((error as FmpHttpError).message).toBe('FMP 429 quote');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits 500 ms before the second request', async () => {
    fetchReturns('slow down', 429);
    fetchReturns([{ symbol: 'KO', price: 1 }]);

    const out = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await out).toEqual({
      ok: true,
      value: [{ symbol: 'KO', price: 1 }],
    });
  });

  it('throws FmpHttpError on a 500 after one retry', async () => {
    fetchReturns('boom', 500);
    fetchReturns('boom', 500);

    const out = start('profile');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    const error = await failure(out);

    expect(error).toBeInstanceOf(FmpHttpError);
    expect((error as FmpHttpError).status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([500, 502, 503, 504, 599])('retries a %i', async (status) => {
    fetchReturns('boom', status);
    fetchReturns([{ symbol: 'KO' }]);

    const out = start('profile');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

    expect(await out).toEqual({ ok: true, value: [{ symbol: 'KO' }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 402, 403, 404])('does not retry a %i', async (status) => {
    fetchReturns('no', status);

    const error = await failure(start('income-statement'));

    expect(error).toBeInstanceOf(FmpHttpError);
    expect((error as FmpHttpError).status).toBe(status);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a network error retries once, then throws FmpUnreachableError network', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    const out = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    const error = await failure(out);

    expect(error).toBeInstanceOf(FmpUnreachableError);
    expect((error as FmpUnreachableError).reason).toBe('network');
    expect((error as FmpUnreachableError).message).toBe('FMP network quote');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a network error then a good answer returns the answer', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    fetchReturns([{ symbol: 'KO' }]);

    const out = start('profile');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

    expect(await out).toEqual({ ok: true, value: [{ symbol: 'KO' }] });
  });

  it('a body cut off mid-read counts as a network error and retries', async () => {
    const cut = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError('terminated'));
        },
      }),
    );
    fetchMock.mockResolvedValueOnce(cut);
    fetchReturns([{ symbol: 'KO' }]);

    const out = start('profile');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

    expect(await out).toEqual({ ok: true, value: [{ symbol: 'KO' }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries only once, whatever the mix of failures', async () => {
    fetchReturns('slow down', 429);
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    fetchReturns([{ symbol: 'KO' }]);

    const out = start('profile');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 4);
    const error = await failure(out);

    expect(error).toBeInstanceOf(FmpUnreachableError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a body that is not the shape promised', async () => {
    fetchReturns({});

    const error = await failure(start('profile'));

    expect(error).toBeInstanceOf(FmpPayloadError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('an error answer', () => {
  /** An error response whose body never ends; `onCancel` runs when the client lets go of it. */
  function openBody(
    status: number,
    onCancel: () => void | PromiseLike<void>,
  ): Response {
    return new Response(
      new ReadableStream({
        pull: () => new Promise<void>(() => undefined),
        cancel: onCancel,
      }),
      { status },
    );
  }

  it('lets go of the body without reading it', async () => {
    const onCancel = vi.fn();
    fetchMock.mockResolvedValueOnce(openBody(404, onCancel));

    const error = await failure(start('quote'));

    expect(error).toBeInstanceOf(FmpHttpError);
    expect((error as FmpHttpError).status).toBe(404);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('lets go of the body of each attempt', async () => {
    const onCancel = vi.fn();
    fetchMock.mockResolvedValueOnce(openBody(503, onCancel));
    fetchMock.mockResolvedValueOnce(openBody(503, onCancel));

    const out = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    const error = await failure(out);

    expect((error as FmpHttpError).status).toBe(503);
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('does not wait for the body to finish closing', async () => {
    fetchMock.mockResolvedValueOnce(
      openBody(404, () => new Promise<void>(() => undefined)),
    );

    // No clock advance: waiting on the cancel would hold the call to its timer.
    const error = await failure(start('quote'));

    expect((error as FmpHttpError).status).toBe(404);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still throws FmpHttpError when the body fails to cancel', async () => {
    fetchMock.mockResolvedValueOnce(
      openBody(404, () => Promise.reject(new Error('already closed'))),
    );

    const error = await failure(start('quote'));

    expect(error).toBeInstanceOf(FmpHttpError);
    expect((error as FmpHttpError).status).toBe(404);
  });
});

describe('the timeout', () => {
  /** A fetch that never answers; it fails when its signal aborts. */
  function stalls(_url: unknown, init: RequestInit): Promise<Response> {
    return new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  }

  function stallForever(): void {
    fetchMock.mockImplementation(stalls);
  }

  /** The longest one `get` can run: two full timers and the pause between. */
  const WORST_CASE_MS = 2 * FMP_TIMEOUT_MS + RETRY_DELAY_MS;

  it('a 429 then a timeout on the retry throws FmpUnreachableError timeout, 10.5 s in', async () => {
    fetchReturns('slow down', 429);
    fetchMock.mockImplementationOnce(stalls);

    const out = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS + FMP_TIMEOUT_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    const error = await failure(out);
    await vi.advanceTimersByTimeAsync(WORST_CASE_MS);

    expect(error).toBeInstanceOf(FmpUnreachableError);
    expect((error as FmpUnreachableError).reason).toBe('timeout');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    const [first, second] = fetchMock.mock.calls.map(
      (call) => (call[1] as RequestInit).signal,
    );
    expect(second).not.toBe(first);
  });

  it('a slow 5xx then a stalled retry settles by 20.5 s, each request on its own 10 s timer', async () => {
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(() => {
            resolve(json('boom', 503));
          }, FMP_TIMEOUT_MS - 100);
        }),
    );
    fetchMock.mockImplementationOnce(stalls);

    let settled = false;
    const out = start('quote').then((outcome) => {
      settled = true;
      return outcome;
    });

    // The first request ends at 9.9 s, the retry starts at 10.4 s and times
    // out at 20.4 s: past the 10 s of one timer, inside the 20.5 s bound.
    await vi.advanceTimersByTimeAsync(FMP_TIMEOUT_MS + RETRY_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(
      WORST_CASE_MS - 101 - FMP_TIMEOUT_MS - RETRY_DELAY_MS,
    );
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const error = await failure(out);

    expect(error).toBeInstanceOf(FmpUnreachableError);
    expect((error as FmpUnreachableError).reason).toBe('timeout');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a timeout throws FmpUnreachableError timeout after 10 s, with no retry', async () => {
    stallForever();

    const out = start('quote');
    await vi.advanceTimersByTimeAsync(FMP_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    const error = await failure(out);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 10);

    expect(error).toBeInstanceOf(FmpUnreachableError);
    expect((error as FmpUnreachableError).reason).toBe('timeout');
    expect((error as FmpUnreachableError).message).toBe('FMP timeout quote');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a body that stalls after the headers arrive', async () => {
    fetchMock.mockImplementation((_url: unknown, init: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              init.signal!.addEventListener('abort', () => {
                controller.error(new DOMException('aborted', 'AbortError'));
              });
            },
          }),
        ),
      ),
    );

    const out = start('historical-price-eod/full');
    await vi.advanceTimersByTimeAsync(FMP_TIMEOUT_MS);
    const error = await failure(out);

    expect(error).toBeInstanceOf(FmpUnreachableError);
    expect((error as FmpUnreachableError).reason).toBe('timeout');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives each request its own signal', async () => {
    fetchReturns([]);
    await start('splits');

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal!.aborted).toBe(false);
  });
});

describe('every failure is an FmpError', () => {
  it('covers an HTTP status, a malformed body, a timeout and a network error', async () => {
    const errors: unknown[] = [];

    fetchReturns('no', 404);
    errors.push(await failure(start('quote')));

    fetchReturns({});
    errors.push(await failure(start('quote')));

    fetchMock.mockImplementationOnce(
      (_url: unknown, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const timeout = start('quote');
    await vi.advanceTimersByTimeAsync(FMP_TIMEOUT_MS);
    errors.push(await failure(timeout));

    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const network = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    errors.push(await failure(network));

    expect(errors.map((e) => e?.constructor)).toEqual([
      FmpHttpError,
      FmpPayloadError,
      FmpUnreachableError,
      FmpUnreachableError,
    ]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(FmpError);
      expect((error as FmpError).endpoint).toBe('quote');
    }
  });
});

describe('the body', () => {
  it('throws FmpPayloadError when profile is not an array', async () => {
    fetchReturns({});

    const error = await failure(start('profile'));

    expect(error).toBeInstanceOf(FmpPayloadError);
    expect((error as FmpPayloadError).endpoint).toBe('profile');
    expect((error as FmpPayloadError).message).toContain('profile');
  });

  it.each([
    ['null', null],
    ['a string', 'Limit Reach'],
    ['a number', 7],
    ['an error object', { 'Error Message': 'Invalid API KEY.' }],
  ])('throws FmpPayloadError when the body is %s', async (_label, body) => {
    fetchReturns(body);

    const error = await failure(start('quote'));

    expect(error).toBeInstanceOf(FmpPayloadError);
  });

  it.each([
    ['a number', [1]],
    ['null', [null]],
    ['a string', ['x']],
    ['an array', [[1]]],
  ])('throws FmpPayloadError when a record is %s', async (_label, body) => {
    fetchReturns([{ symbol: 'KO' }, ...body]);

    const error = await failure(start('quote'));

    expect(error).toBeInstanceOf(FmpPayloadError);
    expect((error as FmpPayloadError).issues[0]).toMatch(/record 1/);
  });

  it('throws FmpPayloadError when a 200 is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>oops</html>'));

    const error = await failure(start('quote'));

    expect(error).toBeInstanceOf(FmpPayloadError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('passes a record with a bad field through; parseRecords then throws naming the field', async () => {
    fetchReturns([{ symbol: 'KO', price: 'not a number' }]);

    const out = await start('quote');

    expect(out.ok).toBe(true);
    const records = (out as { value: unknown[] }).value;
    expect(records).toEqual([{ symbol: 'KO', price: 'not a number' }]);
    expect(() => parseRecords('quote', records)).toThrow(FmpPayloadError);
    expect(() => parseRecords('quote', records)).toThrow(/quote.*price/);
  });
});

describe('the key', () => {
  it('never puts the key in an error or a log line', async () => {
    const echo = `fetch failed: https://financialmodelingprep.com/stable/quote?symbol=KO&apikey=${KEY}`;
    const errors: unknown[] = [];

    // A runtime that echoes the URL in its error text, retried then given up.
    fetchMock.mockRejectedValue(new TypeError(echo));
    const network = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    errors.push(await failure(network));

    // A 429 whose body echoes the URL, retried then given up.
    fetchMock.mockReset();
    fetchReturns(echo, 429);
    fetchReturns(echo, 429);
    const limited = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    errors.push(await failure(limited));

    // A 500 and a body that is not JSON.
    fetchMock.mockReset();
    fetchReturns(echo, 500);
    fetchReturns(echo, 500);
    const server = start('quote');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    errors.push(await failure(server));

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(new Response(echo));
    errors.push(await failure(start('quote')));

    // A malformed record.
    fetchMock.mockReset();
    fetchReturns([{ symbol: KEY, price: KEY }]);
    const out = await start('quote');
    try {
      parseRecords('quote', (out as { value: unknown[] }).value);
    } catch (err) {
      errors.push(err);
    }

    // A body that keeps the key out of nothing: the banned guard.
    errors.push(await failure(start('analyst-estimates' as never, {})));

    expect(errors).toHaveLength(6);
    for (const error of errors) {
      const text = [
        (error as Error).message,
        (error as Error).stack,
        String(error),
        inspect(error, { depth: 6 }),
        JSON.stringify(error),
      ].join('\n');
      expect(text).not.toContain(KEY);
    }
    expect(logger.warn).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
      KEY,
    );
  });

  it('does send the key to FMP', async () => {
    fetchReturns([]);
    await start('quote');

    expect(requested().searchParams.get('apikey')).toBe(KEY);
  });

  it('throws a named error when FMP_API_KEY is unset', async () => {
    vi.stubEnv('FMP_API_KEY', undefined);
    _resetEnvCache();

    const error = await failure(start('quote'));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/FMP_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats an empty FMP_API_KEY as unset', async () => {
    vi.stubEnv('FMP_API_KEY', '');
    _resetEnvCache();

    const error = await failure(start('quote'));

    expect((error as Error).message).toMatch(/FMP_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('concurrency', () => {
  /** Fetches that stay open until a test lets them go. */
  function holdFetches() {
    const state = {
      inFlight: 0,
      peak: 0,
      calls: 0,
      pending: [] as (() => void)[],
    };
    fetchMock.mockImplementation(() => {
      state.calls += 1;
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      return new Promise<Response>((resolve) => {
        state.pending.push(() => {
          state.inFlight -= 1;
          resolve(json([{ symbol: 'KO' }]));
        });
      });
    });
    return state;
  }

  /** Let the pending fetches go, wave after wave, until every call is done. */
  async function drain(
    state: ReturnType<typeof holdFetches>,
    total: number,
  ): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
    while (state.pending.length > 0) {
      for (const release of state.pending.splice(0)) release();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(state.calls).toBe(total);
  }

  it('runs at most 10 requests at once per session', async () => {
    const state = holdFetches();
    const session = createFmpSession();

    const calls = Array.from({ length: 25 }, () =>
      start('quote', { symbol: 'KO' }, session),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(state.inFlight).toBe(FMP_LOOKUP_CONCURRENCY);
    expect(fetchMock).toHaveBeenCalledTimes(FMP_LOOKUP_CONCURRENCY);

    await drain(state, 25);
    const outcomes = await Promise.all(calls);

    expect(state.peak).toBe(FMP_LOOKUP_CONCURRENCY);
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });

  it('starts a queued request when a slot frees', async () => {
    const state = holdFetches();
    const session = createFmpSession();
    const calls = Array.from({ length: 11 }, () =>
      start('quote', { symbol: 'KO' }, session),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(10);

    state.pending.shift()!();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(11);
    await drain(state, 11);
    await Promise.all(calls);
  });

  it('gives each session its own limiter', async () => {
    const state = holdFetches();
    const a = createFmpSession();
    const b = createFmpSession();

    const calls = [
      ...Array.from({ length: 10 }, () => start('quote', { symbol: 'A' }, a)),
      ...Array.from({ length: 10 }, () => start('quote', { symbol: 'B' }, b)),
    ];
    await vi.advanceTimersByTimeAsync(0);

    expect(state.inFlight).toBe(20);
    await drain(state, 20);
    await Promise.all(calls);
  });

  it('frees a slot when a request fails', async () => {
    const session = createFmpSession();
    for (let i = 0; i < 10; i += 1) fetchReturns('missing', 404);
    fetchReturns([{ symbol: 'KO' }]);

    const failed = Array.from({ length: 10 }, () =>
      start('quote', { symbol: 'KO' }, session),
    );
    const last = start('quote', { symbol: 'KO' }, session);
    await vi.advanceTimersByTimeAsync(0);

    expect((await Promise.all(failed)).every((o) => !o.ok)).toBe(true);
    expect(await last).toEqual({ ok: true, value: [{ symbol: 'KO' }] });
  });
});
