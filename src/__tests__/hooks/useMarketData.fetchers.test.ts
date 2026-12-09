/**
 * `fetchJson` from `useMarketData.fetchers`, called directly.
 *
 * `useMarketData.test.ts` reaches `fetchJson` only through the hook and runs
 * over 10 s, so the error-body paths get their own fast file here. No hook
 * and no fake timers: `fetch` is a stub and `Math.random` is pinned.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../lib/sentry-helpers', () => ({
  captureUnlessAuth: vi.fn(),
}));

import { captureUnlessAuth } from '../../lib/sentry-helpers';
import { fetchJson } from '../../hooks/useMarketData.fetchers';

const fetchMock = vi.fn();

/** A non-2xx response whose body is not JSON (an HTML gateway page). */
function htmlErrorResponse(status: number, parseError: Error) {
  return {
    ok: false,
    status,
    json: () => Promise.reject(parseError),
  };
}

/** A non-2xx response with a JSON body. */
function jsonErrorResponse(status: number, body: unknown) {
  return { ok: false, status, json: async () => body };
}

beforeEach(() => {
  vi.mocked(captureUnlessAuth).mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('fetchJson: error body that is not JSON', () => {
  it('captures the parse failure when the 5% sample is drawn, and still reports the status', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const parseError = new Error('html');
    fetchMock.mockResolvedValue(htmlErrorResponse(502, parseError));

    const result = await fetchJson('/api/quotes');

    expect(result).toEqual({ error: 'HTTP 502', status: 502 });
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
    expect(captureUnlessAuth).toHaveBeenCalledWith(parseError, {
      level: 'info',
      tags: { context: 'fetch_error_body_parse', sampled: '5%' },
      extra: { status: 502 },
    });
  });

  it('does not capture when the draw misses the sample, and still reports the status', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    fetchMock.mockResolvedValue(htmlErrorResponse(502, new Error('html')));

    const result = await fetchJson('/api/quotes');

    expect(result).toEqual({ error: 'HTTP 502', status: 502 });
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it('samples strictly below 5%: a draw of exactly 0.05 is not captured', async () => {
    const random = vi.spyOn(Math, 'random');
    fetchMock.mockResolvedValue(htmlErrorResponse(500, new Error('html')));

    random.mockReturnValue(0.05);
    await fetchJson('/api/quotes');
    expect(captureUnlessAuth).not.toHaveBeenCalled();

    random.mockReturnValue(0.0499);
    await fetchJson('/api/quotes');
    expect(captureUnlessAuth).toHaveBeenCalledTimes(1);
  });
});

describe('fetchJson: error body that is JSON', () => {
  it("reports the server's own error text with the status", async () => {
    fetchMock.mockResolvedValue(
      jsonErrorResponse(503, { error: 'Schwab down' }),
    );

    const result = await fetchJson('/api/quotes');

    expect(result).toEqual({ error: 'Schwab down', status: 503 });
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });

  it.each([
    ['no error field', { message: 'x' }],
    ['an empty error string', { error: '' }],
  ])('falls back to the HTTP status for %s', async (_label, body) => {
    fetchMock.mockResolvedValue(jsonErrorResponse(500, body));

    const result = await fetchJson('/api/quotes');

    expect(result).toEqual({ error: 'HTTP 500', status: 500 });
    expect(captureUnlessAuth).not.toHaveBeenCalled();
  });
});
