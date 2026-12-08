// @vitest-environment node

/**
 * Unit tests for api/_lib/uw-fetch.ts that no other file owns: the budget
 * header reader behind `uwFetch`, `parseUwHttpStatus` and the query-string
 * cut in `uwEndpointTemplate`. (`api-helpers.test.ts` covers the rest of
 * `uwFetch` and is too slow to take more; `uw-rate-limit-reporting.test.ts`
 * covers the 429 reporting.)
 *
 * The global `fetch` is the module boundary. The Redis-backed gates, the
 * logger and Sentry are mocked, as in `uw-option-contract-bars.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
  metrics: { uwRateLimit: vi.fn(), uwBudget: vi.fn() },
}));
const mockAcquire = vi.hoisted(() => vi.fn());
const mockRelease = vi.hoisted(() => vi.fn());
vi.mock('../_lib/uw-concurrency.js', () => ({
  acquireConcurrencySlot: mockAcquire,
  releaseConcurrencySlot: mockRelease,
}));
const mockAcquireUWSlot = vi.hoisted(() => vi.fn());
vi.mock('../_lib/uw-rate-limit.js', () => ({
  acquireUWSlot: mockAcquireUWSlot,
}));

import { metrics } from '../_lib/sentry.js';
import {
  UwHttpError,
  parseUwHttpStatus,
  uwEndpointTemplate,
  uwFetch,
} from '../_lib/uw-fetch.js';

/** A 200 response whose budget headers are `headers` (anything else is null). */
function okWithHeaders(headers: Record<string, string>): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers[name] ?? null },
    json: () => Promise.resolve({ data: [] }),
  } as unknown as Response;
}

describe('uwFetch budget headers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAcquire.mockResolvedValue('slot-1');
    mockAcquireUWSlot.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // Math.random() of 0 forces the 1% sample, so the gauge is emitted.
  it('reports a header that does not parse as null, and never fails the fetch', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okWithHeaders({
          'x-uw-req-per-minute-remaining': 'abc',
          'x-uw-token-req-limit': '',
          'x-uw-daily-req-count': '12.9',
        }),
      ),
    );

    const rows = await uwFetch('k', '/path');

    expect(rows).toEqual([]);
    expect(metrics.uwBudget).toHaveBeenCalledExactlyOnceWith({
      minuteRemaining: null,
      dailyLimit: null,
      dailyUsed: 12,
    });
    expect(mockRelease).toHaveBeenCalledExactlyOnceWith('slot-1');
  });

  it('reports every header that does parse', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okWithHeaders({
          'x-uw-req-per-minute-remaining': '999000',
          'x-uw-token-req-limit': '1000000',
          'x-uw-daily-req-count': '42',
        }),
      ),
    );

    await uwFetch('k', '/path');

    expect(metrics.uwBudget).toHaveBeenCalledExactlyOnceWith({
      minuteRemaining: 999000,
      dailyLimit: 1_000_000,
      dailyUsed: 42,
    });
  });

  it('reports nothing for an unsampled response with plenty of budget left', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          okWithHeaders({ 'x-uw-req-per-minute-remaining': '999000' }),
        ),
    );

    await uwFetch('k', '/path');

    expect(metrics.uwBudget).not.toHaveBeenCalled();
  });

  it('reports an unsampled response when the per-minute budget is low', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          okWithHeaders({ 'x-uw-req-per-minute-remaining': '120' }),
        ),
    );

    await uwFetch('k', '/path');

    expect(metrics.uwBudget).toHaveBeenCalledExactlyOnceWith({
      minuteRemaining: 120,
      dailyLimit: null,
      dailyUsed: null,
    });
  });
});

describe('parseUwHttpStatus', () => {
  it.each<[string, string, number | null]>([
    ['a 404', 'UW API 404: not found', 404],
    ['a 429', 'UW API 429: slow down', 429],
    ['a prefix with no colon', 'UW API 404', null],
    ['a status that is not a number', 'UW API abc: boom', null],
    ['an empty status', 'UW API : boom', null],
    ['a wrong prefix', 'timeout', null],
    ['an empty message', '', null],
  ])('reads %s', (_label, message, expected) => {
    expect(parseUwHttpStatus(message)).toBe(expected);
  });

  it('reads back the status of the message UwHttpError builds', () => {
    expect(
      parseUwHttpStatus(new UwHttpError(503, '/x', 'down', null).message),
    ).toBe(503);
  });
});

describe('uwEndpointTemplate', () => {
  it.each<[string, string, string]>([
    ['a path with no query', '/stock/SPY/ohlc/5m', '/stock/{id}/ohlc/{id}'],
    ['a query string', '/stock/SPY/ohlc/5m?limit=500', '/stock/{id}/ohlc/{id}'],
    ['a fragment', '/stock/SPY/ohlc/5m#top', '/stock/{id}/ohlc/{id}'],
    [
      'a query and a fragment',
      '/stock/SPY/greek-flow?date=2026-11-13#x',
      '/stock/{id}/greek-flow',
    ],
    [
      'a date segment',
      '/stock/SPY/greek-flow/2026-11-13',
      '/stock/{id}/greek-flow/{date}',
    ],
    ['a query on the root', '/?x=1', '/'],
    ['an empty path', '', ''],
  ])('cuts %s down to the route shape', (_label, path, expected) => {
    expect(uwEndpointTemplate(path)).toBe(expected);
  });
});
