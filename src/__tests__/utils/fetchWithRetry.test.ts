// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  fetchWithRetry,
  isTransientHttpStatus,
} from '../../utils/fetchWithRetry';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function mockResponse(status: number, body: unknown = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

describe('fetchWithRetry', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns immediately on success (200)', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, { ok: true }));

    const res = await fetchWithRetry('/api/test');

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('does not retry on 400 (client error)', async () => {
    mockFetch.mockResolvedValue(mockResponse(400, { error: 'Bad request' }));

    const res = await fetchWithRetry('/api/test');

    expect(res.status).toBe(400);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('does not retry on 401 (auth error)', async () => {
    mockFetch.mockResolvedValue(mockResponse(401));

    const res = await fetchWithRetry('/api/test');

    expect(res.status).toBe(401);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('does not retry on 429 (rate limit)', async () => {
    mockFetch.mockResolvedValue(mockResponse(429));

    const res = await fetchWithRetry('/api/test');

    expect(res.status).toBe(429);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('retries on 502 and succeeds on second attempt', async () => {
    mockFetch
      .mockResolvedValueOnce(mockResponse(502))
      .mockResolvedValueOnce(mockResponse(200, { ok: true }));

    const promise = fetchWithRetry('/api/test', { maxRetries: 2 });
    await vi.advanceTimersByTimeAsync(1500);
    const res = await promise;

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry on 503 (deliberate soft-degrade signal) — returns immediately', async () => {
    // 503 from our API means "the server already retried via withDbRetry;
    // back off". The client must not hammer it — the caller's own poll
    // cadence is the retry. So the 503 returns on the first attempt.
    mockFetch.mockResolvedValue(mockResponse(503));

    const res = await fetchWithRetry('/api/test', { maxRetries: 2 });

    expect(res.status).toBe(503);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('returns last error response after exhausting retries', async () => {
    mockFetch.mockResolvedValue(mockResponse(502));

    const promise = fetchWithRetry('/api/test', { maxRetries: 2 });
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(2500);
    const res = await promise;

    expect(res.status).toBe(502);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('retries on network error (TypeError) and succeeds', async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(mockResponse(200, { ok: true }));

    const promise = fetchWithRetry('/api/test', { maxRetries: 2 });
    await vi.advanceTimersByTimeAsync(1500);
    const res = await promise;

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('throws network error with no retries left', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    // maxRetries=0 means no retries, just the initial attempt
    await expect(
      fetchWithRetry('/api/test', { maxRetries: 0 }),
    ).rejects.toThrow('Failed to fetch');
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('does not retry on AbortError (user cancellation)', async () => {
    const abortError = new DOMException('Aborted', 'AbortError');
    mockFetch.mockRejectedValue(abortError);

    await expect(
      fetchWithRetry('/api/test', { maxRetries: 2 }),
    ).rejects.toThrow('Aborted');
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('retries on 504 (gateway timeout)', async () => {
    mockFetch
      .mockResolvedValueOnce(mockResponse(504))
      .mockResolvedValueOnce(mockResponse(200));

    const promise = fetchWithRetry('/api/test', { maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(1500);
    const res = await promise;

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry on 500 (not in retryable set)', async () => {
    mockFetch.mockResolvedValue(mockResponse(500));

    const res = await fetchWithRetry('/api/test', { maxRetries: 2 });

    expect(res.status).toBe(500);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('passes through fetch options correctly', async () => {
    mockFetch.mockResolvedValue(mockResponse(200));

    await fetchWithRetry('/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"foo":"bar"}',
    });

    expect(mockFetch).toHaveBeenCalledWith('/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"foo":"bar"}',
    });
  });

  it('defaults to maxRetries=2 when not specified', async () => {
    // Use 502 (a still-retryable status) to exercise the default retry
    // count — 503 is no longer retried.
    mockFetch.mockResolvedValue(mockResponse(502));

    const promise = fetchWithRetry('/api/test');
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(2500);
    const res = await promise;

    expect(res.status).toBe(502);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('returns a 502 straight away when maxRetries is 0', async () => {
    mockFetch.mockResolvedValue(mockResponse(502));

    const res = await fetchWithRetry('/api/test', { maxRetries: 0 });

    expect(res.status).toBe(502);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  // The waits double (1 s, 2 s, 4 s). A third wait is needed to tell doubling
  // from a linear 1 s, 2 s, 3 s ramp.
  async function expectDoublingWaits() {
    await vi.advanceTimersByTimeAsync(999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3999);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  }

  it('waits 1 s, 2 s, then 4 s between attempts after a 502', async () => {
    mockFetch.mockResolvedValue(mockResponse(502));

    const promise = fetchWithRetry('/api/test', { maxRetries: 3 });
    await expectDoublingWaits();
    await expect(promise).resolves.toMatchObject({ status: 502 });
  });

  it('waits the same 1 s, 2 s, 4 s after a network error, then rethrows', async () => {
    mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

    const promise = fetchWithRetry('/api/test', { maxRetries: 3 });
    const settled = expect(promise).rejects.toThrow('Failed to fetch');
    await expectDoublingWaits();
    await settled;
  });

  // The post-loop throw is reached only for a negative or NaN `maxRetries`:
  // `0 <= maxRetries` is false, so no attempt is made and fetch is never
  // called.
  it.each([-1, Number.NaN])(
    'rejects with "exhausted retries" without calling fetch when maxRetries is %s',
    async (maxRetries) => {
      mockFetch.mockResolvedValue(mockResponse(502));

      await expect(fetchWithRetry('/api/test', { maxRetries })).rejects.toThrow(
        'fetchWithRetry: exhausted retries',
      );

      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  // A fractional `maxRetries` counts as its whole part: 1.5 is 1, so the call
  // makes two attempts with one wait between them and the last attempt's
  // outcome is returned (a 502) or rethrown (a network error), the same as a
  // plain 1. It never falls through to "exhausted retries".
  it('treats a fractional maxRetries as its whole part and returns the last 502', async () => {
    mockFetch.mockResolvedValue(mockResponse(502));

    const promise = fetchWithRetry('/api/test', { maxRetries: 1.5 });
    await vi.advanceTimersByTimeAsync(999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    await expect(promise).resolves.toMatchObject({ status: 502 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('treats a fractional maxRetries as its whole part for a network error too', async () => {
    mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

    const settled = expect(
      fetchWithRetry('/api/test', { maxRetries: 1.5 }),
    ).rejects.toThrow('Failed to fetch');
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('returns a 502 straight away when maxRetries is a fraction below 1', async () => {
    mockFetch.mockResolvedValue(mockResponse(502));

    const res = await fetchWithRetry('/api/test', { maxRetries: 0.5 });

    expect(res.status).toBe(502);
    expect(mockFetch).toHaveBeenCalledOnce();
  });
});

describe('isTransientHttpStatus', () => {
  it('classifies 502, 503, 504 as transient', () => {
    expect(isTransientHttpStatus(502)).toBe(true);
    expect(isTransientHttpStatus(503)).toBe(true);
    expect(isTransientHttpStatus(504)).toBe(true);
  });

  it('classifies non-transient statuses as false', () => {
    for (const status of [200, 400, 401, 429, 500, 501]) {
      expect(isTransientHttpStatus(status)).toBe(false);
    }
  });
});
