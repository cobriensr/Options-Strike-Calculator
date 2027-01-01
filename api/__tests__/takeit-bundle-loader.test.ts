// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Only list() is replaced: the loader tells a transient Blob failure from
// a config one by the SDK's real error classes. The rest of the package goes
// through blockBlobExports, because this mock replaces the global one in
// setup.ts and would otherwise leave the writers (put, del) real.
vi.mock('@vercel/blob', async (importOriginal) => {
  const { blockBlobExports } = await import('../../src/__tests__/db-guard.js');
  return {
    ...blockBlobExports(await importOriginal<typeof import('@vercel/blob')>()),
    list: vi.fn(),
  };
});

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureMessage: vi.fn(),
    captureException: vi.fn(),
  },
}));

// The last-good record (Upstash), at its module boundary. Each suite's
// beforeEach answers it as the real helpers do: a read with nothing
// recorded, and a write that resolves.
vi.mock('../_lib/last-good-cache.js', () => ({
  readLastGood: vi.fn(),
  writeLastGood: vi.fn(),
}));

import {
  BlobAccessError,
  BlobRequestAbortedError,
  BlobServiceNotAvailable,
  BlobServiceRateLimited,
  BlobStoreNotFoundError,
  BlobUnknownError,
  list,
  put,
} from '@vercel/blob';

import {
  STORE_BLOCK_MESSAGE,
  trackDbAttempts,
} from '../../src/__tests__/db-guard.js';
import { readLastGood, writeLastGood } from '../_lib/last-good-cache.js';
import { Sentry } from '../_lib/sentry.js';
import {
  _resetBundleCacheForTests,
  getBundle,
} from '../_lib/takeit-bundle-loader.js';
import type { TakeitBundle } from '../_lib/takeit-score.js';

function mockBundle(version: string): TakeitBundle {
  return {
    version,
    alert_type: 'lottery',
    trained_on_date: '2026-05-16',
    win_label_threshold_pct: 20.0,
    xgb_json_schema: '2.1',
    feature_cols: ['a'],
    top_tickers: [],
    categorical_cols: [],
    feature_derivation_constants: {},
    xgb_model: {
      learner: {
        learner_model_param: { base_score: '[5.0E-1]' },
        gradient_booster: {
          model: {
            trees: [
              {
                left_children: [-1],
                right_children: [-1],
                split_indices: [0],
                split_conditions: [0.5],
                default_left: [1],
                base_weights: [0.1],
              },
            ],
          },
        },
      },
    },
    isotonic: {
      x_thresholds: [0, 1],
      y_thresholds: [0, 1],
      out_of_bounds: 'clip',
    },
  };
}

function mockListResponse(blobs: { pathname: string; url: string }[]) {
  // The loader fetches `entry.downloadUrl`, not `entry.url`, since
  // private blob stores reject the raw store URL with 403. Default
  // downloadUrl to the same value as url so existing test fixtures
  // (which only set `url`) keep matching against the fetch spy.
  vi.mocked(list).mockResolvedValueOnce({
    blobs: blobs.map((b) => ({ ...b, downloadUrl: b.url })),
    cursor: undefined,
    hasMore: false,
  } as Awaited<ReturnType<typeof list>>);
}

const MANIFEST_URL = 'https://blob.example/latest.json';
const BUNDLE_URL = 'https://blob.example/bundle.json';

/** An empty last-good record that takes writes. */
function emptyLastGoodRecord() {
  vi.mocked(readLastGood).mockResolvedValue(null);
  vi.mocked(writeLastGood).mockResolvedValue(undefined);
}

/** Whether `pending` has settled, readable at any point. */
function settledFlag(pending: Promise<unknown>): () => boolean {
  let done = false;
  const markDone = () => {
    done = true;
  };
  pending.then(markDone, markDone);
  return () => done;
}

describe('getBundle', () => {
  beforeEach(() => {
    _resetBundleCacheForTests();
    // resetAllMocks drains queued mockResolvedValueOnce values that would
    // otherwise leak between tests.
    vi.resetAllMocks();
    emptyLastGoodRecord();
    // Required by blobAuthHeaders() in takeit-bundle-loader; private store
    // fetches need an Authorization: Bearer header.
    process.env.BLOB_READ_WRITE_TOKEN = 'test-token';
  });

  it('fetches manifest then bundle on cold cache and caches the result', async () => {
    // First call: list manifest, fetch manifest JSON.
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    // Then list bundle, fetch bundle JSON.
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);

    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        if (url === MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              lottery: 'takeit/lottery_classifier_v2026-05-16.json',
              silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
            }),
          );
        }
        if (url === BUNDLE_URL) {
          return new Response(JSON.stringify(mockBundle('v2026-05-16')));
        }
        throw new Error(`unexpected fetch url ${url as string}`);
      });

    const bundle = await getBundle('lottery');
    expect(bundle).not.toBeNull();
    expect(bundle?.version).toBe('v2026-05-16');
    expect(fetchSpy).toHaveBeenCalledTimes(2); // manifest + bundle
    // Regression for 2026-05-20: both fetches must carry an Authorization
    // header — without it, private-store blob URLs 403.
    for (const call of fetchSpy.mock.calls) {
      const init = call[1] as RequestInit | undefined;
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.Authorization).toBe('Bearer test-token');
    }
    fetchSpy.mockRestore();
  });

  it('returns null + Sentry warn when manifest fetch fails and no cached bundle exists', async () => {
    // With retry logic: 3 total attempts (initial + 2 retries), all fail.
    vi.useFakeTimers();
    vi.mocked(list)
      .mockRejectedValueOnce(new Error('blob unreachable'))
      .mockRejectedValueOnce(new Error('blob unreachable'))
      .mockRejectedValueOnce(new Error('blob unreachable'));
    const bundlePromise = getBundle('lottery');
    await vi.runAllTimersAsync();
    const bundle = await bundlePromise;
    expect(bundle).toBeNull();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_fetch_failed',
      expect.objectContaining({ level: 'warning' }),
    );
    vi.useRealTimers();
  });

  it('returns stale cached bundle when subsequent refresh fails (TTL expired)', async () => {
    // Use fake timers so we can advance past BUNDLE_REFRESH_TTL_MS and force
    // the loader down the refresh path, then break the refresh.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-16T12:00:00Z'));

    // First call: cold load succeeds.
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);
    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        if (url === MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              lottery: 'takeit/lottery_classifier_v2026-05-16.json',
              silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
            }),
          );
        }
        return new Response(JSON.stringify(mockBundle('v2026-05-16')));
      });

    const fresh = await getBundle('lottery');
    expect(fresh?.version).toBe('v2026-05-16');

    // Advance system time past the 15-min TTL — the next getBundle() MUST
    // re-attempt the manifest fetch instead of short-circuiting on cache.
    vi.setSystemTime(new Date('2026-05-16T12:20:00Z'));

    // Break the refresh by failing all 3 attempts (initial + 2 retries).
    fetchSpy.mockRestore();
    vi.mocked(list)
      .mockRejectedValueOnce(new Error('intermittent blob 503'))
      .mockRejectedValueOnce(new Error('intermittent blob 503'))
      .mockRejectedValueOnce(new Error('intermittent blob 503'));

    const stalePromise = getBundle('lottery');
    // Drain backoff delays so the retries complete without real wall-clock time.
    await vi.runAllTimersAsync();
    const stale = await stalePromise;
    // Fail-open: stale bundle is returned, NOT null.
    expect(stale?.version).toBe('v2026-05-16');
    // Sentry was alerted about the failed refresh.
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_fetch_failed',
      expect.objectContaining({ level: 'warning' }),
    );

    vi.useRealTimers();
  });

  it('retries transient manifest failures and succeeds on the third attempt', async () => {
    // list() fails twice, then succeeds on the third attempt (attempt 0,1 fail; attempt 2 succeeds).
    vi.mocked(list)
      .mockRejectedValueOnce(new Error('blob 503 attempt 1'))
      .mockRejectedValueOnce(new Error('blob 503 attempt 2'))
      .mockResolvedValueOnce({
        blobs: [
          {
            pathname: 'takeit/latest.json',
            url: MANIFEST_URL,
            downloadUrl: MANIFEST_URL,
          },
        ],
        cursor: undefined,
        hasMore: false,
      } as Awaited<ReturnType<typeof list>>);
    // Bundle list succeeds on the first attempt.
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);

    // Use fake timers so the backoff delays don't actually wait.
    vi.useFakeTimers();
    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        if (url === MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              lottery: 'takeit/lottery_classifier_v2026-05-16.json',
              silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
            }),
          );
        }
        return new Response(JSON.stringify(mockBundle('v2026-05-16')));
      });

    const bundlePromise = getBundle('lottery');
    // Drain all pending timers to flush the backoff delays.
    await vi.runAllTimersAsync();
    const bundle = await bundlePromise;

    expect(bundle).not.toBeNull();
    expect(bundle?.version).toBe('v2026-05-16');
    // list() should have been called 3 times for manifest (2 failures + 1 success)
    // plus 1 time for the bundle = 4 total.
    expect(vi.mocked(list)).toHaveBeenCalledTimes(4);
    // Sentry should have been notified about each retry attempt (2 retries).
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('takeit-bundle'),
      expect.objectContaining({ level: 'info' }),
    );

    fetchSpy.mockRestore();
    vi.useRealTimers();
  });

  it('falls back to cached bundle when all manifest retries are exhausted', async () => {
    // First call: warm the cache with a successful load.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-16T12:00:00Z'));

    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);
    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        if (url === MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              lottery: 'takeit/lottery_classifier_v2026-05-16.json',
              silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
            }),
          );
        }
        return new Response(JSON.stringify(mockBundle('v2026-05-16')));
      });

    const warmBundle = await getBundle('lottery');
    expect(warmBundle?.version).toBe('v2026-05-16');
    fetchSpy.mockRestore();

    // Advance past TTL so the next call re-attempts the manifest.
    vi.setSystemTime(new Date('2026-05-16T12:20:00Z'));

    // All 3 attempts (initial + 2 retries = MAX_RETRIES+1) fail.
    vi.mocked(list)
      .mockRejectedValueOnce(new Error('persistent failure 1'))
      .mockRejectedValueOnce(new Error('persistent failure 2'))
      .mockRejectedValueOnce(new Error('persistent failure 3'));

    const staleBundlePromise = getBundle('lottery');
    await vi.runAllTimersAsync();
    const staleBundle = await staleBundlePromise;

    // Fail-open: stale cached bundle returned, not null.
    expect(staleBundle).not.toBeNull();
    expect(staleBundle?.version).toBe('v2026-05-16');
    // Sentry captured the final failure.
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_fetch_failed',
      expect.objectContaining({ level: 'warning' }),
    );
    // list() was called 2 times during warm load (manifest + bundle) and
    // 3 times during the retry-exhaustion phase = 5 total.
    expect(vi.mocked(list)).toHaveBeenCalledTimes(5);
    // One retry message per backoff slept: none after the last attempt, which
    // has no backoff left.
    const retryMessages = vi
      .mocked(Sentry.captureMessage)
      .mock.calls.map(([message]) => message)
      .filter((message) => message.includes('failed, retrying'));
    expect(retryMessages).toEqual([
      'takeit-bundle: fetchManifest attempt 1 failed, retrying',
      'takeit-bundle: fetchManifest attempt 2 failed, retrying',
    ]);

    vi.useRealTimers();
  });

  it('serves the fresh cached bundle without re-listing or re-fetching', async () => {
    // First call warms the cache.
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);
    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        if (url === MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              lottery: 'takeit/lottery_classifier_v2026-05-16.json',
              silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
            }),
          );
        }
        return new Response(JSON.stringify(mockBundle('v2026-05-16')));
      });

    const first = await getBundle('lottery');
    expect(first?.version).toBe('v2026-05-16');
    expect(vi.mocked(list)).toHaveBeenCalledTimes(2);

    // Second call within the TTL must short-circuit on the fresh cache:
    // no additional list() (manifest discovery) and no additional fetch().
    const second = await getBundle('lottery');
    expect(second).toBe(first); // identical cached object reference
    expect(vi.mocked(list)).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    fetchSpy.mockRestore();
  });

  it('refreshes TTL without a bundle fetch when manifest points to the cached version', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-16T12:00:00Z'));

    // Cold load.
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);
    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        if (url === MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              lottery: 'takeit/lottery_classifier_v2026-05-16.json',
              silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
            }),
          );
        }
        return new Response(JSON.stringify(mockBundle('v2026-05-16')));
      });

    const warm = await getBundle('lottery');
    expect(warm?.version).toBe('v2026-05-16');
    expect(fetchSpy).toHaveBeenCalledTimes(2); // manifest + bundle

    // Advance past the TTL so the cache is stale and the refresh path runs.
    vi.setSystemTime(new Date('2026-05-16T12:20:00Z'));
    // Only the manifest list is needed now — the version is unchanged so the
    // bundle fetch is skipped entirely.
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);

    const refreshed = await getBundle('lottery');
    // Same bundle object reference, TTL refreshed, no second bundle fetch.
    expect(refreshed).toBe(warm);
    // 3 fetches total: manifest + bundle (cold) + manifest only (refresh).
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    fetchSpy.mockRestore();
    vi.useRealTimers();
  });

  it('returns fallback + Sentry warn when manifest lacks the requested alert type', async () => {
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(
      // Manifest is missing the `lottery` key entirely.
      new Response(
        JSON.stringify({
          silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
        }),
      ),
    );

    const bundle = await getBundle('lottery');
    expect(bundle).toBeNull(); // no cached fallback exists
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_missing_alert_type',
      expect.objectContaining({ level: 'warning' }),
    );
    fetchSpy.mockRestore();
  });

  it('throws when BLOB_READ_WRITE_TOKEN is not set', async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    // The manifest list succeeds, but blobAuthHeaders() throws before fetch.
    // The throw is non-schema, so withRetry retries it 3x then rethrows; the
    // outer catch returns the fallback (null here, no cache warmed). The
    // caller hears it as a config error (see "why it has no bundle" below).
    vi.useFakeTimers();
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);

    const bundlePromise = getBundle('lottery');
    await vi.runAllTimersAsync();
    const bundle = await bundlePromise;
    expect(bundle).toBeNull();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_fetch_failed',
      expect.objectContaining({ level: 'warning' }),
    );
    vi.useRealTimers();
  });

  it('returns fallback when the manifest list entry is missing', async () => {
    vi.useFakeTimers();
    // list() resolves with no matching pathname → fetchManifest throws,
    // withRetry exhausts, outer catch returns fallback (null).
    vi.mocked(list).mockResolvedValue({
      blobs: [],
      cursor: undefined,
      hasMore: false,
    } as Awaited<ReturnType<typeof list>>);

    const bundlePromise = getBundle('lottery');
    await vi.runAllTimersAsync();
    const bundle = await bundlePromise;
    expect(bundle).toBeNull();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_fetch_failed',
      expect.objectContaining({ level: 'warning' }),
    );
    vi.useRealTimers();
  });

  it('returns fallback when the manifest fetch responds non-OK', async () => {
    vi.useFakeTimers();
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response('nope', { status: 500, statusText: 'Server Error' }),
      );

    const bundlePromise = getBundle('lottery');
    await vi.runAllTimersAsync();
    const bundle = await bundlePromise;
    expect(bundle).toBeNull();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_fetch_failed',
      expect.objectContaining({ level: 'warning' }),
    );
    fetchSpy.mockRestore();
    vi.useRealTimers();
  });

  it('returns fallback when the bundle list entry is missing', async () => {
    vi.useFakeTimers();
    // Manifest list resolves once; bundle list resolves with no match (x3 retries).
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    vi.mocked(list).mockResolvedValue({
      blobs: [],
      cursor: undefined,
      hasMore: false,
    } as Awaited<ReturnType<typeof list>>);
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          lottery: 'takeit/lottery_classifier_v2026-05-16.json',
          silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
        }),
      ),
    );

    const bundlePromise = getBundle('lottery');
    await vi.runAllTimersAsync();
    const bundle = await bundlePromise;
    // Non-schema error in bundle fetch → fail-open fallback (null, no cache).
    expect(bundle).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalled();
    fetchSpy.mockRestore();
    vi.useRealTimers();
  });

  it('returns fallback when the bundle fetch responds non-OK', async () => {
    vi.useFakeTimers();
    // Manifest list + 3 bundle list responses (one per bundle retry attempt).
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);
    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        if (url === MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              lottery: 'takeit/lottery_classifier_v2026-05-16.json',
              silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
            }),
          );
        }
        // Bundle fetch always 503s — non-schema error → fail-open fallback.
        return new Response('nope', {
          status: 503,
          statusText: 'Service Unavailable',
        });
      });

    const bundlePromise = getBundle('lottery');
    await vi.runAllTimersAsync();
    const bundle = await bundlePromise;
    expect(bundle).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalled();
    fetchSpy.mockRestore();
    vi.useRealTimers();
  });

  it('throws fail-closed when bundle has an unsupported xgb_json_schema', async () => {
    mockListResponse([{ pathname: 'takeit/latest.json', url: MANIFEST_URL }]);
    mockListResponse([
      {
        pathname: 'takeit/lottery_classifier_v2026-05-16.json',
        url: BUNDLE_URL,
      },
    ]);
    const fetchSpy = vi
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        if (url === MANIFEST_URL) {
          return new Response(
            JSON.stringify({
              lottery: 'takeit/lottery_classifier_v2026-05-16.json',
              silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
            }),
          );
        }
        const bad = mockBundle('v2026-05-16');
        bad.xgb_json_schema = '9.99';
        return new Response(JSON.stringify(bad));
      });

    await expect(getBundle('lottery')).rejects.toThrow(
      'unsupported xgb_json_schema',
    );
    expect(Sentry.captureException).toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// getBundle tells its caller why it resolves null, so a detect cron can
// report the run 'partial' (Blob unreachable: worth waiting out) or 'error'
// (a config problem every later run hits too) instead of 'success'.
describe('getBundle: why it has no bundle', () => {
  const MANIFEST_PATH = 'takeit/latest.json';
  const BUNDLE_PATH = 'takeit/lottery_classifier_v2026-05-16.json';
  const MANIFEST = {
    lottery: BUNDLE_PATH,
    silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
  };
  const blobUrl = (pathname: string) => `https://blob.example/${pathname}`;

  /**
   * Serve Blob paths: list() finds each path in `answers`, and fetch()
   * builds a fresh Response from it per call (a retry needs an unread body).
   */
  function serve(answers: Record<string, () => Response>) {
    vi.mocked(list).mockImplementation(async (opts) => {
      const pathname = opts?.prefix ?? '';
      const url = blobUrl(pathname);
      return {
        blobs:
          answers[pathname] == null
            ? []
            : [{ pathname, url, downloadUrl: url }],
        cursor: undefined,
        hasMore: false,
      } as unknown as Awaited<ReturnType<typeof list>>;
    });
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const answer = answers[String(url).replace(blobUrl(''), '')];
      if (answer == null)
        throw new Error(`unexpected fetch url ${String(url)}`);
      return answer();
    });
  }
  const json = (body: unknown) => () => new Response(JSON.stringify(body));
  const status = (code: number, text: string) => () =>
    new Response('nope', { status: code, statusText: text });

  /** Run getBundle through its retry backoffs, recording any report. */
  async function load() {
    const onUnavailable = vi.fn();
    const pending = getBundle('lottery', onUnavailable);
    await vi.runAllTimersAsync();
    return { bundle: await pending, onUnavailable };
  }

  beforeEach(() => {
    _resetBundleCacheForTests();
    vi.resetAllMocks();
    emptyLastGoodRecord();
    process.env.BLOB_READ_WRITE_TOKEN = 'test-token';
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    {
      label: 'a dropped connection',
      err: new TypeError('fetch failed'),
      kind: 'transient',
    },
    {
      label: 'a connection cut off mid-read',
      err: new TypeError('terminated'),
      kind: 'transient',
    },
    {
      // A code bug, or the SDK choking on a changed list() response: not a
      // Blob outage, so it must not read as one.
      label: 'a TypeError that is not a network failure',
      err: new TypeError("Cannot read properties of undefined (reading 'map')"),
      kind: 'error',
    },
    {
      label: 'Blob down',
      err: new BlobServiceNotAvailable(),
      kind: 'transient',
    },
    {
      label: 'Blob rate-limiting',
      err: new BlobServiceRateLimited(5),
      kind: 'transient',
    },
    {
      // Also what the SDK throws for a 'not_allowed' answer, which this
      // can't tell from an outage (see fetchFailureKind).
      label: 'an unknown Blob error',
      err: new BlobUnknownError(),
      kind: 'transient',
    },
    {
      label: 'an aborted request',
      err: new BlobRequestAbortedError(),
      kind: 'transient',
    },
    {
      // What fetch() rejects with when its signal aborts (Node 24, probed
      // 2026-11-06), and when the signal is AbortSignal.timeout().
      label: 'a fetch aborted by its signal',
      err: new DOMException('This operation was aborted', 'AbortError'),
      kind: 'transient',
    },
    {
      label: 'a fetch cut off by a timeout signal',
      err: new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      ),
      kind: 'transient',
    },
    {
      label: 'a token Blob refuses',
      err: new BlobAccessError(),
      kind: 'error',
    },
    {
      label: 'a missing store',
      err: new BlobStoreNotFoundError(),
      kind: 'error',
    },
  ] as const)(
    'reports $label while listing the manifest as $kind',
    async ({ err, kind }) => {
      vi.mocked(list).mockRejectedValue(err);

      const { bundle, onUnavailable } = await load();

      expect(bundle).toBeNull();
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
        reason: `Take-It manifest unavailable: ${err.message}`,
        kind,
      });
      // The existing warning is the run's one Sentry event for it.
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'takeit.bundle.manifest_fetch_failed',
        expect.objectContaining({ level: 'warning' }),
      );
    },
  );

  // Not an Error: a rejection the SDK or a mock may raise as a bare string.
  // Both the report to the caller and the Sentry warning carry its text, not
  // `undefined` (G03-S4).
  it('reports a manifest rejection that is not an Error by its text', async () => {
    vi.mocked(list).mockRejectedValue('blob exploded');

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: 'Take-It manifest unavailable: blob exploded',
      kind: 'error',
    });
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_fetch_failed',
      {
        level: 'warning',
        extra: { error: 'blob exploded', alertType: 'lottery' },
      },
    );
  });

  it('reports a bundle rejection that is not an Error by its text', async () => {
    const manifestUrl = blobUrl(MANIFEST_PATH);
    vi.mocked(list)
      .mockResolvedValueOnce({
        blobs: [
          {
            pathname: MANIFEST_PATH,
            url: manifestUrl,
            downloadUrl: manifestUrl,
          },
        ],
        cursor: undefined,
        hasMore: false,
      } as unknown as Awaited<ReturnType<typeof list>>)
      .mockRejectedValue('bundle blob exploded');
    vi.spyOn(global, 'fetch').mockImplementation(
      async () => new Response(JSON.stringify(MANIFEST)),
    );

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It bundle ${BUNDLE_PATH} unavailable: bundle blob exploded`,
      kind: 'error',
    });
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(
      'bundle blob exploded',
      { extra: { alertType: 'lottery', targetPath: BUNDLE_PATH } },
    );
  });

  it.each([
    { code: 500, kind: 'transient' },
    { code: 503, kind: 'transient' },
    { code: 429, kind: 'transient' },
    { code: 403, kind: 'error' },
    { code: 404, kind: 'error' },
  ] as const)(
    'reports a $code on the manifest download as $kind',
    async ({ code, kind }) => {
      serve({ [MANIFEST_PATH]: status(code, 'Nope') });

      const { bundle, onUnavailable } = await load();

      expect(bundle).toBeNull();
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
        reason: `Take-It manifest unavailable: take-it manifest fetch failed: ${code} Nope`,
        kind,
      });
    },
  );

  it('reports a manifest that is not in the store as an error', async () => {
    serve({});

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It manifest unavailable: take-it manifest missing at ${MANIFEST_PATH}`,
      kind: 'error',
    });
  });

  it('reports a missing BLOB_READ_WRITE_TOKEN as an error', async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    serve({ [MANIFEST_PATH]: json(MANIFEST) });

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: 'Take-It manifest unavailable: BLOB_READ_WRITE_TOKEN not set',
      kind: 'error',
    });
  });

  it('reports a manifest that is not JSON as an error', async () => {
    serve({ [MANIFEST_PATH]: () => new Response('<html>') });

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: expect.stringMatching(/^Take-It manifest unavailable: .*JSON/),
      kind: 'error',
    });
  });

  it('reports a bundle body that is not JSON as an error: a 2xx that does not parse is a bad upload or an error page, not an outage', async () => {
    serve({
      [MANIFEST_PATH]: json(MANIFEST),
      [BUNDLE_PATH]: () => new Response('<html>'),
    });

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    // The SyntaxError from res.json() is neither a network failure nor a
    // Blob class, so fetchFailureKind leaves it an 'error', as for the
    // manifest above.
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: expect.stringMatching(
        /^Take-It bundle takeit\/lottery_classifier_v2026-05-16\.json unavailable: .*JSON/,
      ),
      kind: 'error',
    });
    expect(Sentry.captureException).toHaveBeenCalledOnce();
  });

  it('reports a manifest with no bundle for the alert type as an error', async () => {
    serve({ [MANIFEST_PATH]: json({ silentboom: MANIFEST.silentboom }) });

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: 'Take-It manifest names no lottery bundle',
      kind: 'error',
    });
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.manifest_missing_alert_type',
      expect.objectContaining({ level: 'warning' }),
    );
  });

  it('reports a 503 on the bundle download as transient', async () => {
    serve({
      [MANIFEST_PATH]: json(MANIFEST),
      [BUNDLE_PATH]: status(503, 'Service Unavailable'),
    });

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It bundle ${BUNDLE_PATH} unavailable: take-it bundle fetch failed: 503 Service Unavailable`,
      kind: 'transient',
    });
    // The existing capture, unchanged: one per failed bundle fetch.
    expect(Sentry.captureException).toHaveBeenCalledOnce();
  });

  it('reports a bundle the manifest names but the store lacks as an error', async () => {
    serve({ [MANIFEST_PATH]: json(MANIFEST) });

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It bundle ${BUNDLE_PATH} unavailable: take-it bundle missing at ${BUNDLE_PATH}`,
      kind: 'error',
    });
  });

  it('reports nothing when it loads the bundle', async () => {
    serve({
      [MANIFEST_PATH]: json(MANIFEST),
      [BUNDLE_PATH]: json(mockBundle('v2026-05-16')),
    });

    const { bundle, onUnavailable } = await load();

    expect(bundle?.version).toBe('v2026-05-16');
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it('reports nothing when it serves the stale bundle in place of a failed refresh', async () => {
    vi.setSystemTime(new Date('2026-05-16T12:00:00Z'));
    serve({
      [MANIFEST_PATH]: json(MANIFEST),
      [BUNDLE_PATH]: json(mockBundle('v2026-05-16')),
    });
    await load();
    // Past the 15-min TTL, Blob goes down.
    vi.setSystemTime(new Date('2026-05-16T12:20:00Z'));
    vi.mocked(list).mockRejectedValue(new BlobServiceNotAvailable());

    const { bundle, onUnavailable } = await load();

    expect(bundle?.version).toBe('v2026-05-16');
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it('throws an invalid bundle instead of reporting it', async () => {
    const bad = mockBundle('v2026-05-16');
    bad.xgb_json_schema = '9.99';
    serve({ [MANIFEST_PATH]: json(MANIFEST), [BUNDLE_PATH]: json(bad) });
    const onUnavailable = vi.fn();

    await expect(getBundle('lottery', onUnavailable)).rejects.toThrow(
      'unsupported xgb_json_schema',
    );
    expect(onUnavailable).not.toHaveBeenCalled();
  });
});

// One deadline covers a whole getBundle() refresh (the manifest read, the
// bundle download and every retry between them) and one AbortSignal cancels
// every request in it, so a hung Blob request cannot hold a detect cron run
// until its 60 s maxDuration. The tests run on fake timers and name the
// deadline as 10 s, so changing the constant breaks them on purpose.
describe('getBundle: the load deadline', () => {
  const MANIFEST_PATH = 'takeit/latest.json';
  const BUNDLE_PATH = 'takeit/lottery_classifier_v2026-05-16.json';
  const NEW_BUNDLE_PATH = 'takeit/lottery_classifier_v2026-05-23.json';
  const MANIFEST = {
    lottery: BUNDLE_PATH,
    silentboom: 'takeit/silentboom_classifier_v2026-05-16.json',
  };
  const DEADLINE = 'bundle load passed its 10000 ms deadline';
  const blobUrl = (pathname: string) => `https://blob.example/${pathname}`;

  type Answer = (init: RequestInit | undefined) => Response | Promise<Response>;

  /** A list() that finds each path in `answers` (and no other). */
  const listing =
    (answers: Record<string, Answer>) => async (opts?: { prefix?: string }) => {
      const pathname = opts?.prefix ?? '';
      const url = blobUrl(pathname);
      return {
        blobs:
          answers[pathname] == null
            ? []
            : [{ pathname, url, downloadUrl: url }],
        cursor: undefined,
        hasMore: false,
      } as unknown as Awaited<ReturnType<typeof list>>;
    };
  /**
   * Serve Blob paths: list() finds each path in `answers` and fetch() answers
   * it. `answers` stays editable, so a test can change what Blob says
   * between two loads.
   */
  function serve(answers: Record<string, Answer>) {
    vi.mocked(list).mockImplementation(listing(answers));
    return vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const answer = answers[String(url).replace(blobUrl(''), '')];
      if (answer == null) {
        throw new Error(`unexpected fetch url ${String(url)}`);
      }
      return answer(init);
    });
  }
  const json =
    (body: unknown): Answer =>
    () =>
      new Response(JSON.stringify(body));
  const status =
    (code: number, text: string): Answer =>
    () =>
      new Response('nope', { status: code, statusText: text });
  const after =
    (ms: number, answer: Answer): Answer =>
    (init) =>
      new Promise((resolve) => {
        setTimeout(() => resolve(answer(init)), ms);
      });
  /**
   * A 200 whose body never arrives. Like a real fetch(), its body errors
   * when the request's signal aborts (probed on Node 24, 2026-11-06).
   */
  const hungBody: Answer = (init) =>
    new Response(
      new ReadableStream({
        start(controller) {
          const signal = init?.signal;
          if (signal) {
            signal.addEventListener('abort', () =>
              controller.error(signal.reason),
            );
          }
        },
      }),
    );

  const listSignals = () =>
    vi.mocked(list).mock.calls.map(([opts]) => opts?.abortSignal);
  const fetchSignals = (fetchSpy: ReturnType<typeof serve>) =>
    fetchSpy.mock.calls.map(([, init]) => init?.signal);

  beforeEach(() => {
    _resetBundleCacheForTests();
    vi.resetAllMocks();
    emptyLastGoodRecord();
    process.env.BLOB_READ_WRITE_TOKEN = 'test-token';
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // sleepUnlessAborted wakes at once for a signal that has already aborted
  // (its contract, whatever the caller checked before). The only caller checks
  // the signal first, with just the synchronous retry log between, so a test
  // reaches the guard by having that log call run the deadline out: a mock of
  // Sentry doing what the real one never does.
  it('sleeps no backoff when the deadline runs out during the retry log', async () => {
    vi.mocked(list).mockRejectedValue(new BlobServiceNotAvailable());
    vi.mocked(Sentry.captureMessage).mockImplementationOnce(() => {
      vi.advanceTimersByTime(10_000);
      return '';
    });
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(0);

    // Settled with no time passing after the deadline: the 200 ms backoff
    // was not slept, and no timer is left behind.
    expect(settled()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(await pending).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It manifest unavailable: ${DEADLINE}`,
      kind: 'transient',
    });
  });

  it('gives up at the deadline when list() never answers, and starts no further attempt', async () => {
    // Ignores the signal on purpose: the deadline must not depend on the
    // SDK honouring it. @vercel/blob 3.0.1 does honour it in its retry sleep
    // (`sleep` in dist/chunk-LNAVPVPL.js), so the race is belt and braces;
    // 2.x did not, and its credentials step is passed no signal even now.
    vi.mocked(list).mockImplementation(() => new Promise(() => {}));
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled()).toBe(true);
    expect(await pending).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It manifest unavailable: ${DEADLINE}`,
      kind: 'transient',
    });
    expect(Sentry.captureMessage).toHaveBeenCalledExactlyOnceWith(
      'takeit.bundle.manifest_fetch_failed',
      expect.objectContaining({ level: 'warning' }),
    );
    // list() was handed a signal, and the deadline aborted it, with the
    // default AbortError reason. The 2.x SDK stopped on that one only and
    // retried any other reason (AbortSignal.timeout() included) with its own
    // backoff (probed 2026-11-06); @vercel/blob 3.0.1 stops on every reason
    // (`requestApi` in dist/chunk-LNAVPVPL.js, probed 2026-12-27). A mock of
    // list() cannot show either.
    expect(listSignals()[0]?.aborted).toBe(true);
    expect(listSignals()[0]?.reason).toMatchObject({ name: 'AbortError' });

    // Long after: no second attempt, and no timer left armed.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up at the deadline when a download body never finishes, on the signal list() got', async () => {
    const fetchSpy = serve({ [MANIFEST_PATH]: hungBody });
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled()).toBe(true);
    expect(await pending).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It manifest unavailable: ${DEADLINE}`,
      kind: 'transient',
    });
    // The body was read under the request's signal: the one list() was
    // given, aborted by the deadline.
    const [downloadSignal] = fetchSignals(fetchSpy);
    expect(downloadSignal).toBe(listSignals()[0]);
    expect(downloadSignal?.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(list).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts the deadline over the whole load, not per request', async () => {
    // The manifest takes 6 s and the bundle download hangs: the deadline is
    // 10 s from the start, so 4 s into the download, not 10 s after it.
    const fetchSpy = serve({
      [MANIFEST_PATH]: after(6_000, json(MANIFEST)),
      [BUNDLE_PATH]: hungBody,
    });
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled()).toBe(true);
    expect(await pending).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It bundle ${BUNDLE_PATH} unavailable: ${DEADLINE}`,
      kind: 'transient',
    });
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    // One signal for all four requests (two list() calls, two downloads).
    const signals = [...listSignals(), ...fetchSignals(fetchSpy)];
    expect(signals).toHaveLength(4);
    expect(new Set(signals).size).toBe(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('serves the stale bundle when the refresh passes the deadline', async () => {
    vi.setSystemTime(new Date('2026-05-16T12:00:00Z'));
    const answers: Record<string, Answer> = {
      [MANIFEST_PATH]: json(MANIFEST),
      [BUNDLE_PATH]: json(mockBundle('v2026-05-16')),
    };
    serve(answers);
    expect((await getBundle('lottery'))?.version).toBe('v2026-05-16');

    // Past the 15-min TTL a new bundle is published, and its download hangs.
    vi.setSystemTime(new Date('2026-05-16T12:20:00Z'));
    answers[MANIFEST_PATH] = json({ ...MANIFEST, lottery: NEW_BUNDLE_PATH });
    answers[NEW_BUNDLE_PATH] = hungBody;
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled()).toBe(true);
    expect((await pending)?.version).toBe('v2026-05-16');
    // Scoring still works, so nothing is reported as unavailable; the
    // failed refresh is still the run's one Sentry event.
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops retrying when the deadline lands mid-backoff', async () => {
    // The first attempt fails at 9.9 s, so its 200 ms backoff is under way
    // when the deadline passes at 10 s. The failure is a transient one, so
    // the deadline is then why the load failed.
    vi.mocked(list).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new BlobServiceNotAvailable()), 9_900);
        }),
    );
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(settled()).toBe(false);
    expect(Sentry.captureMessage).toHaveBeenCalledExactlyOnceWith(
      'takeit-bundle: fetchManifest attempt 1 failed, retrying',
      expect.objectContaining({ level: 'info' }),
    );
    await vi.advanceTimersByTimeAsync(100);

    // Done at the deadline, not when the backoff would have ended.
    expect(settled()).toBe(true);
    expect(await pending).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It manifest unavailable: ${DEADLINE}`,
      kind: 'transient',
    });
    // The retry's info message plus the failure's one warning, no more.
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(2);

    // No second attempt starts, and the backoff timer is gone.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('keeps a deterministic failure the deadline cut short: a 403, then the deadline mid-backoff, is an error', async () => {
    // The download answers 403 at 9.9 s, so its backoff is under way at 10 s.
    // A retry would only repeat a 403, so the deadline is not why this load
    // failed and must not turn it into a 'transient' one.
    const fetchSpy = serve({
      [MANIFEST_PATH]: after(9_900, status(403, 'Forbidden')),
    });
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(100);

    expect(settled()).toBe(true);
    expect(await pending).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason:
        'Take-It manifest unavailable: take-it manifest fetch failed: 403 Forbidden',
      kind: 'error',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a deterministic failure when the retry after it hangs into the deadline', async () => {
    // Attempt 1 answers 403 at once; attempt 2 hangs until the deadline. The
    // hang is no evidence the 403 went away, so it stays the load's failure.
    let downloads = 0;
    serve({
      [MANIFEST_PATH]: (init) =>
        ++downloads === 1 ? status(403, 'Forbidden')(init) : hungBody(init),
    });
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await pending).toBeNull();
    expect(downloads).toBe(2);
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason:
        'Take-It manifest unavailable: take-it manifest fetch failed: 403 Forbidden',
      kind: 'error',
    });
  });

  it('writes no cache entry for a refresh that finishes after the deadline', async () => {
    // The bundle's list() ignores the signal and answers at 10.5 s, 0.5 s
    // after getBundle gave up. The download then runs to the end.
    const answers: Record<string, Answer> = {
      [MANIFEST_PATH]: json(MANIFEST),
      [BUNDLE_PATH]: json(mockBundle('v2026-05-16')),
    };
    const fetchSpy = serve(answers);
    let firstBundleList = true;
    vi.mocked(list).mockImplementation(async (opts) => {
      if (opts?.prefix === BUNDLE_PATH && firstBundleList) {
        firstBundleList = false;
        await new Promise((resolve) => setTimeout(resolve, 10_500));
      }
      return listing(answers)(opts);
    });

    const first = getBundle('lottery', vi.fn());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    // The late bundle was downloaded (manifest + bundle), and dropped.
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Blob is down now: a cache entry written by the late success would be
    // served here, fresh, without a word to Blob.
    vi.mocked(list).mockRejectedValue(new BlobServiceNotAvailable());
    const onUnavailable = vi.fn();
    const second = getBundle('lottery', onUnavailable);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await second).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: expect.stringContaining('Take-It manifest unavailable'),
      kind: 'transient',
    });
  });

  it('leaves no unhandled rejection when a request fails after the deadline', async () => {
    // list() ignores the signal and rejects at 10.5 s, after getBundle gave up.
    vi.mocked(list).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new BlobServiceNotAvailable()), 10_500);
        }),
    );
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const pending = getBundle('lottery', vi.fn());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toBeNull();
      await vi.advanceTimersByTimeAsync(1_000);

      // Node reports an unhandled rejection on a later turn of the real
      // event loop, so give it two.
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('loads as before inside the deadline, on one signal that stays unaborted', async () => {
    const fetchSpy = serve({
      [MANIFEST_PATH]: json(MANIFEST),
      [BUNDLE_PATH]: json(mockBundle('v2026-05-16')),
    });
    const onUnavailable = vi.fn();

    const bundle = await getBundle('lottery', onUnavailable);

    expect(bundle?.version).toBe('v2026-05-16');
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    const signals = [...listSignals(), ...fetchSignals(fetchSpy)];
    expect(signals).toHaveLength(4);
    expect(new Set(signals).size).toBe(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    // The deadline timer is cleared once the load settles, so it can
    // neither fire later nor hold the function open.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signals[0]?.aborted).toBe(false);
  });

  it('still throws an invalid bundle, and leaves no deadline timer armed', async () => {
    const bad = mockBundle('v2026-05-16');
    bad.xgb_json_schema = '9.99';
    serve({ [MANIFEST_PATH]: json(MANIFEST), [BUNDLE_PATH]: json(bad) });
    const onUnavailable = vi.fn();

    await expect(getBundle('lottery', onUnavailable)).rejects.toThrow(
      'unsupported xgb_json_schema',
    );

    expect(onUnavailable).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still ends at its deadline when the read of the last good record never answers', async () => {
    // The lottery entry names a silentboom model: refused at once, so only
    // the record read is left to wait on.
    serve({
      [MANIFEST_PATH]: json({ lottery: MANIFEST.silentboom }),
      [MANIFEST.silentboom]: json({
        ...mockBundle('v2026-05-16'),
        alert_type: 'silentboom',
      }),
    });
    vi.mocked(readLastGood).mockReturnValue(new Promise(() => {}));
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled()).toBe(true);
    expect(await pending).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: expect.stringContaining('is not the model asked for'),
      kind: 'error',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still ends at its deadline when the download of the recorded model hangs', async () => {
    // The lottery entry names a silentboom model, and the recorded model's
    // body never arrives.
    const recordedPath = 'takeit/lottery_classifier_v2026-05-09.json';
    const fetchSpy = serve({
      [MANIFEST_PATH]: json({ lottery: MANIFEST.silentboom }),
      [MANIFEST.silentboom]: json({
        ...mockBundle('v2026-05-16'),
        alert_type: 'silentboom',
      }),
      [recordedPath]: hungBody,
    });
    vi.mocked(readLastGood).mockResolvedValue(recordedPath);
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled()).toBe(true);
    expect(await pending).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: expect.stringContaining('is not the model asked for'),
      kind: 'error',
    });
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'takeit.bundle.last_good_load_failed',
      expect.objectContaining({ level: 'warning' }),
    );
    // The hung download is cancelled, not left running.
    expect(fetchSignals(fetchSpy).at(-1)?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait on the record once the deadline has passed', async () => {
    // Attempt 1 finds no file and attempt 2 hangs into the deadline. The
    // missing file stays the load's failure, a bad entry, so the record is
    // asked, with no time left to wait for it.
    const answers: Record<string, Answer> = {
      [MANIFEST_PATH]: json(MANIFEST),
    };
    serve(answers);
    let bundleLists = 0;
    vi.mocked(list).mockImplementation(async (opts) => {
      if (opts?.prefix === BUNDLE_PATH && ++bundleLists === 2) {
        return new Promise<never>(() => {});
      }
      return listing(answers)(opts);
    });
    vi.mocked(readLastGood).mockReturnValue(new Promise(() => {}));
    const onUnavailable = vi.fn();

    const pending = getBundle('lottery', onUnavailable);
    const settled = settledFlag(pending);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(settled()).toBe(true);
    expect(await pending).toBeNull();
    expect(bundleLists).toBe(2);
    expect(readLastGood).toHaveBeenCalledOnce();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: `Take-It bundle ${BUNDLE_PATH} unavailable: take-it bundle missing at ${BUNDLE_PATH}`,
      kind: 'error',
    });
  });
});

// A manifest entry the next run would hit too: the wrong or a damaged file, a
// path with no file, no entry, a manifest that can't be read. It is refused,
// the last good model scores instead (cached here, or at the path recorded in
// Upstash), and the caller hears which version that was.
describe('getBundle: a bad manifest entry', () => {
  const MANIFEST_PATH = 'takeit/latest.json';
  const LOTTERY_PATH = 'takeit/lottery_classifier_v2026-05-16.json';
  const SILENTBOOM_PATH = 'takeit/silentboom_classifier_v2026-05-16.json';
  const RECORDED_PATH = 'takeit/lottery_classifier_v2026-05-09.json';
  const V2_PATH = 'takeit/lottery_classifier_v2.json';
  const KEY = 'takeit:last-good:v1:lottery';
  const TTL_SEC = 30 * 24 * 60 * 60;
  const LOAD_WARNING = 'takeit.bundle.last_good_load_failed';
  const blobUrl = (pathname: string) => `https://blob.example/${pathname}`;

  type Answer = () => Response | Promise<Response>;
  const json =
    (body: unknown): Answer =>
    () =>
      new Response(JSON.stringify(body));
  const model = (alertType: string, version: string, patch = {}): Answer =>
    json({ ...mockBundle(version), alert_type: alertType, ...patch });
  const damaged = (alertType: string, version: string): Answer =>
    model(alertType, version, { xgb_json_schema: '9.99' });
  const manifest = (lottery: unknown): Answer =>
    json({ lottery, silentboom: SILENTBOOM_PATH });

  /** What Blob holds, by pathname. A test edits it between two loads. */
  let store: Record<string, Answer>;

  beforeEach(() => {
    _resetBundleCacheForTests();
    vi.resetAllMocks();
    emptyLastGoodRecord();
    process.env.BLOB_READ_WRITE_TOKEN = 'test-token';
    vi.useFakeTimers();
    store = {
      [MANIFEST_PATH]: manifest(LOTTERY_PATH),
      [LOTTERY_PATH]: model('lottery', 'v2026-05-16'),
      [SILENTBOOM_PATH]: model('silentboom', 'v2026-05-16'),
    };
    vi.mocked(list).mockImplementation(async (opts) => {
      const pathname = opts?.prefix ?? '';
      const url = blobUrl(pathname);
      return {
        blobs:
          store[pathname] == null ? [] : [{ pathname, url, downloadUrl: url }],
        cursor: undefined,
        hasMore: false,
      } as unknown as Awaited<ReturnType<typeof list>>;
    });
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const answer = store[String(url).replace(blobUrl(''), '')];
      if (answer == null)
        throw new Error(`unexpected fetch url ${String(url)}`);
      return answer();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** How many times the file at `path` was downloaded. */
  const downloads = (path: string) =>
    vi.mocked(global.fetch).mock.calls.filter(([url]) => url === blobUrl(path))
      .length;

  /** Make whatever is cached old enough that the manifest is asked again. */
  const expire = () => vi.setSystemTime(Date.now() + 16 * 60 * 1000);

  /** Run getBundle through its backoffs, well inside its deadline. */
  async function load(alertType: 'lottery' | 'silentboom' = 'lottery') {
    const onUnavailable = vi.fn();
    const pending = getBundle(alertType, onUnavailable);
    await vi.advanceTimersByTimeAsync(5_000);
    return { bundle: await pending, onUnavailable };
  }

  const refusal = (path: string, found: string) =>
    `take-it bundle at ${path} is not the model asked for: asked for lottery, found ${found}`;
  const refusedReport = (path: string, found: string) => ({
    reason: `Take-It bundle ${path} unavailable: ${refusal(path, found)}`,
    kind: 'error',
  });
  const SWAPPED = refusedReport(
    SILENTBOOM_PATH,
    'alert_type silentboom, version v2026-05-16',
  );

  it.each([
    {
      label: 'the lottery entry names the silentboom path',
      arrange: () => {
        store[MANIFEST_PATH] = manifest(SILENTBOOM_PATH);
      },
      path: SILENTBOOM_PATH,
      found: 'alert_type silentboom, version v2026-05-16',
    },
    {
      label: 'the file at the lottery path is a silentboom model',
      arrange: () => {
        store[LOTTERY_PATH] = model('silentboom', 'v2026-05-16');
      },
      path: LOTTERY_PATH,
      found: 'alert_type silentboom, version v2026-05-16',
    },
    {
      label: 'the file at …_v2.json says version v1',
      arrange: () => {
        store[MANIFEST_PATH] = manifest(V2_PATH);
        store[V2_PATH] = model('lottery', 'v1');
      },
      path: V2_PATH,
      found: 'alert_type lottery, version v1',
    },
    {
      // The identity check comes first, so this is reported as the wrong
      // model, not thrown as a damaged one.
      label: 'the wrong model is damaged too',
      arrange: () => {
        store[MANIFEST_PATH] = manifest(SILENTBOOM_PATH);
        store[SILENTBOOM_PATH] = damaged('silentboom', 'v2026-05-16');
      },
      path: SILENTBOOM_PATH,
      found: 'alert_type silentboom, version v2026-05-16',
    },
  ])(
    'refuses it when $label: no model, one error report, one Sentry event, one download',
    async ({ arrange, path, found }) => {
      arrange();

      const { bundle, onUnavailable } = await load();

      expect(bundle).toBeNull();
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(
        refusedReport(path, found),
      );
      expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          name: 'BundleIdentityError',
          message: refusal(path, found),
        }),
        { extra: { alertType: 'lottery', targetPath: path } },
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(downloads(path)).toBe(1);
      expect(writeLastGood).not.toHaveBeenCalled();
    },
  );

  it('serves the cached model in place of a refused one, says so on every try, and recovers', async () => {
    const first = await load();
    expect(first.bundle?.alert_type).toBe('lottery');
    expire();
    // Both files carry one version, as the live ones do.
    store[MANIFEST_PATH] = manifest(SILENTBOOM_PATH);

    for (const attempt of [1, 2]) {
      const { bundle, onUnavailable } = await load();
      expect(bundle).toBe(first.bundle);
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
        ...SWAPPED,
        servedVersion: 'v2026-05-16',
      });
      expect(downloads(SILENTBOOM_PATH)).toBe(attempt);
    }
    expect(readLastGood).not.toHaveBeenCalled();

    store[MANIFEST_PATH] = manifest(LOTTERY_PATH);
    const fixed = await load();
    expect(fixed.bundle?.alert_type).toBe('lottery');
    expect(fixed.onUnavailable).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'null', answer: json(null) },
    { label: 'not JSON', answer: () => new Response('<html>') },
    {
      label: 'without an entry for the alert type',
      answer: json({ silentboom: SILENTBOOM_PATH }),
    },
    {
      label: 'refused by Blob',
      answer: () =>
        new Response('nope', { status: 403, statusText: 'Forbidden' }),
    },
  ])(
    'serves the cached model, and says so, when the manifest turns out $label',
    async ({ answer }) => {
      const first = await load();
      expect(first.bundle?.version).toBe('v2026-05-16');
      expire();
      store[MANIFEST_PATH] = answer;

      const { bundle, onUnavailable } = await load();

      expect(bundle).toBe(first.bundle);
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
        reason: expect.any(String),
        kind: 'error',
        servedVersion: 'v2026-05-16',
      });
      expect(readLastGood).not.toHaveBeenCalled();
    },
  );

  it('serves the recorded model when nothing is cached, downloads it once, and records nothing', async () => {
    store[MANIFEST_PATH] = manifest(SILENTBOOM_PATH);
    store[RECORDED_PATH] = model('lottery', 'v2026-05-09');
    vi.mocked(readLastGood).mockResolvedValue(RECORDED_PATH);

    for (let run = 0; run < 2; run++) {
      const { bundle, onUnavailable } = await load();
      expect(bundle?.version).toBe('v2026-05-09');
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
        ...SWAPPED,
        servedVersion: 'v2026-05-09',
      });
    }
    expect(readLastGood).toHaveBeenCalledExactlyOnceWith(KEY);
    expect(downloads(RECORDED_PATH)).toBe(1);
    expect(writeLastGood).not.toHaveBeenCalled();

    // The first run after the correction loads the entry's model.
    store[MANIFEST_PATH] = manifest(LOTTERY_PATH);
    const fixed = await load();
    expect(fixed.bundle?.version).toBe('v2026-05-16');
    expect(fixed.onUnavailable).not.toHaveBeenCalled();
  });

  it('keeps the model another run cached while the recorded one was still downloading', async () => {
    store[MANIFEST_PATH] = manifest(SILENTBOOM_PATH);
    vi.mocked(readLastGood).mockResolvedValue(RECORDED_PATH);
    let finishDownload = () => {};
    const held = new Promise<void>((resolve) => {
      finishDownload = resolve;
    });
    store[RECORDED_PATH] = async () => {
      await held;
      return model('lottery', 'v2026-05-09')();
    };

    // Run A: a bad entry with nothing cached, held on the recorded model.
    const runA = getBundle('lottery', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(downloads(RECORDED_PATH)).toBe(1);

    // Run B: the entry is repaired, and it caches the entry's model.
    store[MANIFEST_PATH] = manifest(LOTTERY_PATH);
    expect((await load()).bundle?.version).toBe('v2026-05-16');

    finishDownload();
    expect((await runA)?.version).toBe('v2026-05-09');

    // The next run gets no answer from Blob, so the cached model serves.
    expire();
    vi.mocked(list).mockRejectedValue(new BlobServiceNotAvailable());
    expect((await load()).bundle?.version).toBe('v2026-05-16');
  });

  it.each([
    {
      label: 'a damaged file',
      arrange: () => {
        store[LOTTERY_PATH] = damaged('lottery', 'v2026-05-16');
      },
      reason: /^Take-It bundle .* unavailable: unsupported xgb_json_schema/,
    },
    {
      label: 'a path with no file',
      arrange: () => {
        delete store[LOTTERY_PATH];
      },
      reason: /^Take-It bundle .* unavailable: take-it bundle missing at/,
    },
    {
      label: 'no entry for the alert type',
      arrange: () => {
        store[MANIFEST_PATH] = json({ silentboom: SILENTBOOM_PATH });
      },
      reason: /^Take-It manifest names no lottery bundle$/,
    },
    {
      label: 'an entry that is not a path',
      arrange: () => {
        store[MANIFEST_PATH] = manifest(7);
      },
      reason: /^Take-It manifest names no lottery bundle$/,
    },
    {
      label: 'a manifest that is null',
      arrange: () => {
        store[MANIFEST_PATH] = json(null);
      },
      reason: /^Take-It manifest names no lottery bundle$/,
    },
    {
      label: 'a manifest that is not JSON',
      arrange: () => {
        store[MANIFEST_PATH] = () => new Response('<html>');
      },
      reason: /^Take-It manifest unavailable: .*JSON/,
    },
    {
      label: 'a manifest Blob refuses to serve',
      arrange: () => {
        store[MANIFEST_PATH] = () =>
          new Response('nope', { status: 403, statusText: 'Forbidden' });
      },
      reason: /^Take-It manifest unavailable: .*403 Forbidden$/,
    },
  ])(
    'serves the recorded model for $label, with one Sentry event',
    async ({ arrange, reason }) => {
      store[RECORDED_PATH] = model('lottery', 'v2026-05-09');
      vi.mocked(readLastGood).mockResolvedValue(RECORDED_PATH);
      arrange();

      const { bundle, onUnavailable } = await load();

      expect(bundle?.version).toBe('v2026-05-09');
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
        reason: expect.stringMatching(reason),
        kind: 'error',
        servedVersion: 'v2026-05-09',
      });
      // The retry's info messages aside, one event for the bad entry.
      const warnings = vi
        .mocked(Sentry.captureMessage)
        .mock.calls.filter(
          (call) => (call[1] as { level: string }).level !== 'info',
        );
      expect(
        warnings.length + vi.mocked(Sentry.captureException).mock.calls.length,
      ).toBe(1);
    },
  );

  it('does not download the recorded path when it is the one that just failed', async () => {
    store[MANIFEST_PATH] = manifest(SILENTBOOM_PATH);
    vi.mocked(readLastGood).mockResolvedValue(SILENTBOOM_PATH);

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(SWAPPED);
    expect(downloads(SILENTBOOM_PATH)).toBe(1);
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'is the wrong model',
      recorded: model('silentboom', 'v2026-05-09'),
    },
    { label: 'is damaged', recorded: damaged('lottery', 'v2026-05-09') },
    { label: 'is missing', recorded: undefined },
  ])(
    'gives no model, and warns, when the recorded file $label',
    async ({ recorded }) => {
      store[MANIFEST_PATH] = manifest(SILENTBOOM_PATH);
      if (recorded) store[RECORDED_PATH] = recorded;
      vi.mocked(readLastGood).mockResolvedValue(RECORDED_PATH);

      const { bundle, onUnavailable } = await load();

      expect(bundle).toBeNull();
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(SWAPPED);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(LOAD_WARNING, {
        level: 'warning',
        extra: {
          alertType: 'lottery',
          recordedPath: RECORDED_PATH,
          error: expect.any(String),
        },
      });
    },
  );

  it.each([
    { label: 'a number', value: 42 },
    { label: 'an object', value: { path: RECORDED_PATH } },
  ])('ignores a recorded value that is $label', async ({ value }) => {
    store[MANIFEST_PATH] = manifest(SILENTBOOM_PATH);
    vi.mocked(readLastGood).mockResolvedValue(value);

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(SWAPPED);
    expect(list).toHaveBeenCalledTimes(2); // the manifest and its entry
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('still throws a damaged file when the recorded one cannot serve either', async () => {
    store[LOTTERY_PATH] = damaged('lottery', 'v2026-05-16');
    vi.mocked(readLastGood).mockResolvedValue(RECORDED_PATH);
    const onUnavailable = vi.fn();

    const rejected = expect(
      getBundle('lottery', onUnavailable),
    ).rejects.toMatchObject({ name: 'BundleSchemaError' });
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;

    expect(onUnavailable).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      LOAD_WARNING,
      expect.objectContaining({ level: 'warning' }),
    );
  });

  it('still throws a damaged file when there is no last good model', async () => {
    store[LOTTERY_PATH] = damaged('lottery', 'v2026-05-16');

    await expect(getBundle('lottery', vi.fn())).rejects.toMatchObject({
      name: 'BundleSchemaError',
    });
  });

  it.each([
    {
      label: 'a version that is not a string',
      file: json({ ...mockBundle('v2026-05-16'), version: 5 }),
    },
    {
      label: 'no alert_type',
      file: json({ ...mockBundle('v2026-05-16'), alert_type: undefined }),
    },
    { label: 'null for a body', file: json(null) },
  ])('leaves a file with $label to the structure check', async ({ file }) => {
    store[LOTTERY_PATH] = file;

    await expect(getBundle('lottery', vi.fn())).rejects.toMatchObject({
      name: 'BundleSchemaError',
    });
  });

  it('records the path of a model the manifest names, on a download and on a same-path refresh only', async () => {
    await load();
    expect(writeLastGood).toHaveBeenCalledExactlyOnceWith(
      KEY,
      LOTTERY_PATH,
      TTL_SEC,
    );

    await load(); // a fresh cache hit
    expect(writeLastGood).toHaveBeenCalledOnce();

    expire();
    await load(); // the same path: no download
    expect(downloads(LOTTERY_PATH)).toBe(1);
    expect(writeLastGood).toHaveBeenCalledTimes(2);
    expect(writeLastGood).toHaveBeenLastCalledWith(KEY, LOTTERY_PATH, TTL_SEC);

    await load('silentboom');
    expect(writeLastGood).toHaveBeenLastCalledWith(
      'takeit:last-good:v1:silentboom',
      SILENTBOOM_PATH,
      TTL_SEC,
    );
  });

  it('does not wait for the record write', async () => {
    vi.mocked(writeLastGood).mockReturnValue(new Promise(() => {}));

    // A download, then a same-path refresh: neither waits.
    for (let run = 0; run < 2; run++) {
      const pending = getBundle('lottery');
      const settled = settledFlag(pending);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled()).toBe(true);
      expire();
    }
    expect(writeLastGood).toHaveBeenCalledTimes(2);
  });

  it('does not read the record when Blob gives no answer and nothing is cached', async () => {
    vi.mocked(list).mockRejectedValue(new BlobServiceNotAvailable());
    vi.mocked(readLastGood).mockResolvedValue(RECORDED_PATH);

    const { bundle, onUnavailable } = await load();

    expect(bundle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      reason: expect.stringContaining('Take-It manifest unavailable'),
      kind: 'transient',
    });
    expect(readLastGood).not.toHaveBeenCalled();
  });

  it('loads the silentboom model from the silentboom entry', async () => {
    const { bundle, onUnavailable } = await load('silentboom');

    expect(bundle?.alert_type).toBe('silentboom');
    expect(onUnavailable).not.toHaveBeenCalled();
  });
});

describe('the rest of @vercel/blob under a partial mock', () => {
  it('stays blocked: only list() is replaced, the writers are not real', async () => {
    const attempts = trackDbAttempts();
    await expect(put('p', 'x', { access: 'public' })).rejects.toThrow(
      STORE_BLOCK_MESSAGE,
    );
    expect(attempts.made).toEqual(['blob.put']);
    attempts.discard();
  });
});
