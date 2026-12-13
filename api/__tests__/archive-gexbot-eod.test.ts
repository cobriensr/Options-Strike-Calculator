// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cronHealthEvent,
  isCronHealthCall,
  mockRequest,
  mockResponse,
} from './helpers';

const { mockCapture, mockException, mockReport, mockWarn, mockInfo, eod, zip } =
  vi.hoisted(() => ({
    mockCapture: vi.fn(),
    mockException: vi.fn(),
    mockReport: vi.fn(),
    mockWarn: vi.fn(),
    mockInfo: vi.fn(),
    eod: {
      fetchEodTickers: vi.fn(),
      latestEligibleReportDate: vi.fn(),
      requestEodReport: vi.fn(),
      storeEodReport: vi.fn(),
      indexExistingObject: vi.fn(),
      listStoredTickers: vi.fn(),
      listTickersStoredOnOrBefore: vi.fn(),
    },
    zip: { validateEodZip: vi.fn() },
  }));

vi.mock('../_lib/logger.js', () => ({
  default: { info: mockInfo, warn: mockWarn, error: vi.fn() },
}));

// cronGuard reports a failed secret check through this module; its own
// test covers what it reports.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: mockException,
    captureMessage: mockCapture,
  },
  metrics: { uwRateLimit: vi.fn() },
}));
vi.mock('../_lib/axiom.js', () => ({ reportCronRun: mockReport }));
vi.mock('../_lib/gexbot-eod.js', () => eod);
vi.mock('../_lib/gexbot-eod-zip.js', async () => {
  class EodZipError extends Error {
    reason: string;
    constructor(reason: string, message: string) {
      super(message);
      this.reason = reason;
    }
  }
  return { ...zip, EodZipError };
});

import { AXIOM_TOP_LEVEL_KEYS } from '../_lib/axiom-fields.js';
import { EodZipError } from '../_lib/gexbot-eod-zip.js';
import handler, { config } from '../cron/archive-gexbot-eod.js';

const AUTH = { authorization: 'Bearer test-secret' };
const EXPECTED = '2026-10-28';
const NOW = new Date('2026-10-29T02:00:00.000Z');

interface OkOpts {
  servedDate?: string;
  body?: Uint8Array;
  readBody?: () => Promise<Uint8Array>;
}

function ok(opts: OkOpts = {}) {
  const body = opts.body ?? new Uint8Array([1, 2, 3]);
  return {
    kind: 'ok' as const,
    servedDate: opts.servedDate ?? EXPECTED,
    contentLength: body.length,
    readBody: opts.readBody ?? vi.fn(async () => body),
    discard: vi.fn(async () => undefined),
  };
}

async function run() {
  const res = mockResponse();
  const p = handler(mockRequest({ method: 'GET', headers: AUTH }), res);
  await vi.runAllTimersAsync();
  await p;
  return res;
}

type Json = Record<string, any>;

const FAILED_FP = ['gexbot-eod', 'capture-failed'];

function failureCaptures() {
  return mockCapture.mock.calls.filter(
    ([, o]) =>
      JSON.stringify((o as { fingerprint?: string[] }).fingerprint) ===
      JSON.stringify(FAILED_FP),
  );
}

function setTickers(tickers: string[], rejected: string[] = []) {
  eod.fetchEodTickers.mockResolvedValue({ tickers, rejected });
}

describe('archive-gexbot-eod', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    process.env = { ...originalEnv };
    process.env.CRON_SECRET = 'test-secret';
    process.env.GEXBOT_API_KEY = 'key';
    eod.latestEligibleReportDate.mockReturnValue(EXPECTED);
    eod.listStoredTickers.mockResolvedValue(new Set());
    // No ticker has a stored report on or before the expected date, so a 404
    // is a new listing. A test about a ticker we used to capture overrides it.
    eod.listTickersStoredOnOrBefore.mockResolvedValue(new Set());
    eod.indexExistingObject.mockResolvedValue('absent');
    eod.storeEodReport.mockImplementation(async (a: { body: Uint8Array }) => ({
      key: 'k',
      sha256: 's',
      bytes: a.body.length,
    }));
    zip.validateEodZip.mockReturnValue({ entryCount: 15, entryNames: [] });
    setTickers(['A', 'B']);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  it('exports an 800 s maxDuration', () => {
    expect(config.maxDuration).toBe(800);
  });

  it('401s without the CRON_SECRET bearer', async () => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', headers: {} }), res);
    expect(res._status).toBe(401);
    expect(eod.requestEodReport).not.toHaveBeenCalled();
  });

  it('stores two tickers on the happy path', async () => {
    eod.requestEodReport.mockImplementation(async () => ok());
    const res = await run();
    const json = res._json as Json;
    expect(res._status).toBe(200);
    expect(json.status).toBe('success');
    expect(json.storedCount).toBe(2);
    expect(json.bytes).toBe(6);
    expect(json.expectedDate).toBe(EXPECTED);
    expect(eod.storeEodReport).toHaveBeenCalledWith(
      expect.objectContaining({ ticker: 'A', date: EXPECTED, entryCount: 15 }),
    );
    expect(mockCapture).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('makes no request when every ticker already has a row', async () => {
    eod.listStoredTickers.mockResolvedValue(new Set(['A', 'B']));
    const res = await run();
    expect(eod.requestEodReport).not.toHaveBeenCalled();
    expect(eod.indexExistingObject).not.toHaveBeenCalled();
    expect((res._json as Json).status).toBe('success');
  });

  it('indexes an object already in R2 without downloading', async () => {
    eod.indexExistingObject.mockResolvedValue('indexed');
    const res = await run();
    const json = res._json as Json;
    expect(json.indexedFromR2).toBe(2);
    expect(json.rows).toBe(2);
    expect(eod.requestEodReport).not.toHaveBeenCalled();
  });

  it('fails a ticker whose R2 object lacks metadata and continues', async () => {
    eod.indexExistingObject.mockImplementation(async (t: string) => {
      if (t === 'A') throw new Error('object_without_metadata');
      return 'absent';
    });
    eod.requestEodReport.mockImplementation(async () => ok());
    const res = await run();
    const json = res._json as Json;
    expect(json.status).toBe('partial');
    expect(json.failed).toEqual([
      { ticker: 'A', reason: 'object_without_metadata' },
    ]);
    expect(json.storedCount).toBe(1);
    expect(failureCaptures()).toHaveLength(1);
  });

  it('discards an older served date that already has a row', async () => {
    setTickers(['A']);
    eod.listStoredTickers.mockImplementation(async (d: string) =>
      d === '2026-10-27' ? new Set(['A']) : new Set(),
    );
    const r = ok({ servedDate: '2026-10-27' });
    eod.requestEodReport.mockResolvedValue(r);
    const res = await run();
    const json = res._json as Json;
    expect(r.discard).toHaveBeenCalledTimes(1);
    expect(json.notYetPublished).toBe(1);
    expect(json.status).toBe('partial');
    expect(json.storedCount).toBe(0);
    expect(eod.storeEodReport).not.toHaveBeenCalled();
  });

  it('keeps stored and skipped out of the shared Axiom columns', async () => {
    await run();
    const meta = mockReport.mock.calls[0]?.[1] as Json;
    expect(meta).toHaveProperty('storedCount');
    expect(meta).toHaveProperty('skippedCount');
    expect(meta).not.toHaveProperty('stored');
    expect(meta).not.toHaveProperty('skipped');
  });

  it('counts a served date equal to expected with a row as skipped', async () => {
    setTickers(['A']);
    // A concurrent run indexes the row after the ticker list was filtered.
    const r = ok();
    eod.requestEodReport.mockResolvedValue(r);
    const live = new Set<string>();
    eod.listStoredTickers.mockResolvedValue(live);
    eod.indexExistingObject.mockImplementation(async () => {
      live.add('A');
      return 'absent';
    });
    const res = await run();
    const json = res._json as Json;
    expect(r.discard).toHaveBeenCalledTimes(1);
    expect(json.skippedCount).toBe(1);
    expect(eod.storeEodReport).not.toHaveBeenCalled();
  });

  it('indexes a catch-up report already in R2 without reading the body', async () => {
    setTickers(['A']);
    const r = ok({ servedDate: '2026-10-27' });
    eod.requestEodReport.mockResolvedValue(r);
    eod.indexExistingObject.mockImplementation(async (_t: string, d: string) =>
      d === '2026-10-27' ? 'indexed' : 'absent',
    );
    const res = await run();
    const json = res._json as Json;
    expect(eod.indexExistingObject).toHaveBeenCalledWith('A', '2026-10-27');
    expect(r.discard).toHaveBeenCalledTimes(1);
    expect(r.readBody).not.toHaveBeenCalled();
    expect(eod.storeEodReport).not.toHaveBeenCalled();
    expect(json.caughtUp).toBe(1);
    expect(json.indexedFromR2).toBe(1);
    expect(json.storedCount).toBe(0);
    expect(json.status).toBe('partial');
  });

  it('fails a catch-up ticker whose R2 object lacks metadata and discards the body', async () => {
    setTickers(['A']);
    const r = ok({ servedDate: '2026-10-27' });
    eod.requestEodReport.mockResolvedValue(r);
    eod.indexExistingObject.mockImplementation(
      async (_t: string, d: string) => {
        if (d === '2026-10-27') throw new Error('object_without_metadata');
        return 'absent';
      },
    );
    const res = await run();
    const json = res._json as Json;
    expect(json.failed).toEqual([
      { ticker: 'A', reason: 'object_without_metadata' },
    ]);
    expect(json.caughtUp).toBe(0);
    expect(r.discard).toHaveBeenCalledTimes(1);
    expect(r.readBody).not.toHaveBeenCalled();
    expect(json.status).toBe('error');
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('stores an older served date with no row under that date (catch-up)', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockResolvedValue(ok({ servedDate: '2026-10-27' }));
    const res = await run();
    const json = res._json as Json;
    expect(json.storedCount).toBe(1);
    expect(json.caughtUp).toBe(1);
    expect(json.indexedFromR2).toBe(0);
    expect(json.status).toBe('partial');
    expect(eod.listStoredTickers).toHaveBeenCalledWith('2026-10-27');
    expect(eod.storeEodReport).toHaveBeenCalledWith(
      expect.objectContaining({ ticker: 'A', date: '2026-10-27' }),
    );
  });

  it('stops on 429, leaving later tickers in leftover', async () => {
    setTickers(['A', 'B', 'C', 'D']);
    // concurrency 3 would start A,B,C together; make B the quota hit and
    // check D never starts and C is not requested after the flag is set.
    eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
      t === 'B' ? { kind: 'quota' } : ok(),
    );
    const res = await run();
    const json = res._json as Json;
    expect(json.stopReason).toBe('quota');
    expect(json.status).toBe('partial');
    expect(json.leftover).toContain('B');
    expect(json.leftover).toContain('D');
    // By design (Ruling 15): leftover-only runs rely on the audit cron.
    expect(failureCaptures()).toHaveLength(0);
    expect(eod.requestEodReport).not.toHaveBeenCalledWith(
      'key',
      'D',
      expect.anything(),
    );
  });

  it('records http_503 as failed', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockResolvedValue({ kind: 'http_error', status: 503 });
    const res = await run();
    const json = res._json as Json;
    expect(json.failed).toEqual([{ ticker: 'A', reason: 'http_503' }]);
    expect(json.status).toBe('error');
    // The cron's one capture-failed error, plus the wrapper's cron_health
    // event for the returned error.
    const calls = mockCapture.mock.calls;
    expect(calls.filter((c) => !isCronHealthCall(c))).toHaveLength(1);
    expect(calls.filter(isCronHealthCall)).toEqual([
      [
        'Cron archive-gexbot-eod returned status error',
        cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
      ],
    ]);
    expect(mockCapture).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        level: 'error',
        fingerprint: ['gexbot-eod', 'capture-failed'],
        extra: expect.objectContaining({ expectedDate: EXPECTED }),
      }),
    );
  });

  it('records a bad_response reason as failed', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockResolvedValue({
      kind: 'bad_response',
      reason: 'bad_disposition',
    });
    const res = await run();
    expect((res._json as Json).failed).toEqual([
      { ticker: 'A', reason: 'bad_disposition' },
    ]);
    expect(failureCaptures()).toHaveLength(1);
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('fails a truncated body and reports partial', async () => {
    eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
      t === 'A'
        ? ok({
            readBody: async () => {
              throw new Error('truncated: got 1 of 3 bytes');
            },
          })
        : ok(),
    );
    const res = await run();
    const json = res._json as Json;
    expect(json.status).toBe('partial');
    expect(json.failed).toEqual([{ ticker: 'A', reason: 'truncated' }]);
    expect(json.storedCount).toBe(1);
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });

  it('stores nothing when the validator throws bad_crc', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockResolvedValue(ok());
    zip.validateEodZip.mockImplementation(() => {
      throw new EodZipError('bad_crc', 'crc mismatch');
    });
    const res = await run();
    expect((res._json as Json).failed).toEqual([
      { ticker: 'A', reason: 'zip_bad_crc' },
    ]);
    expect(failureCaptures()).toHaveLength(1);
    expect(eod.storeEodReport).not.toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('fails a ticker when the R2 verify fails', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockResolvedValue(ok());
    eod.storeEodReport.mockRejectedValue(
      new Error('r2_verify_failed: etag mismatch'),
    );
    const res = await run();
    expect((res._json as Json).failed).toEqual([
      { ticker: 'A', reason: 'r2_verify_failed' },
    ]);
    expect(failureCaptures()).toHaveLength(1);
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('truncates unknown error messages to 120 chars', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockRejectedValue(new Error('x'.repeat(300)));
    const res = await run();
    const reason = (res._json as Json).failed[0].reason as string;
    expect(reason).toBe(`error: ${'x'.repeat(120)}`);
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('appends the undici cause code to a generic error reason', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockRejectedValue(
      new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
    );
    const res = await run();
    expect((res._json as Json).failed[0].reason).toBe(
      'error: fetch failed (ECONNRESET)',
    );
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('ignores a non-string cause code', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockRejectedValue(
      new TypeError('fetch failed', { cause: { code: 42 } }),
    );
    const res = await run();
    expect((res._json as Json).failed[0].reason).toBe('error: fetch failed');
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('books a thrown non-Error as its string, as a retryable failure', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockRejectedValue('boom');
    const res = await run();
    const json = res._json as Json;
    // A string is not an abort and not object_without_metadata, so it retries
    // (3 attempts) and the last reason is the one booked.
    expect(eod.requestEodReport).toHaveBeenCalledTimes(3);
    expect(json.failed).toEqual([{ ticker: 'A', reason: 'error: boom' }]);
    expect(json.status).toBe('error');
    expect(failureCaptures()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('reports error (not success) when the row lookup rejects', async () => {
    eod.listStoredTickers.mockRejectedValue(new Error('connection lost'));
    const res = await run();
    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(mockException).toHaveBeenCalledTimes(1);
    expect(mockReport).toHaveBeenCalledWith(
      'archive-gexbot-eod',
      expect.objectContaining({ status: 'error', message: 'connection lost' }),
    );
    expect(eod.requestEodReport).not.toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod threw Error',
      cronHealthEvent('archive-gexbot-eod', 'cron-exception'),
    );
  });

  it('reports error when the ticker list fetch rejects', async () => {
    eod.fetchEodTickers.mockRejectedValue(
      new Error('gexbot_tickers_failed: implausible list (0 tickers)'),
    );
    const res = await run();
    expect(res._status).toBe(500);
    expect(mockException).toHaveBeenCalledTimes(1);
    expect(mockReport).toHaveBeenCalledWith(
      'archive-gexbot-eod',
      expect.objectContaining({ status: 'error' }),
    );
    expect(eod.listStoredTickers).not.toHaveBeenCalled();
    expect(eod.requestEodReport).not.toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod threw Error',
      cronHealthEvent('archive-gexbot-eod', 'cron-exception'),
    );
  });

  it('fails only that ticker when a lazy served-date lookup rejects', async () => {
    setTickers(['A', 'B']);
    eod.listStoredTickers.mockImplementation(async (d: string) => {
      if (d === '2026-10-27') throw new Error('blip');
      return new Set();
    });
    eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
      ok({ servedDate: t === 'A' ? '2026-10-27' : EXPECTED }),
    );
    const res = await run();
    const json = res._json as Json;
    expect(json.storedCount).toBe(1);
    expect(json.failed).toEqual([{ ticker: 'A', reason: 'error: blip' }]);
    expect(failureCaptures()).toHaveLength(1);
  });

  it('reports error when GEXBOT_API_KEY is missing', async () => {
    delete process.env.GEXBOT_API_KEY;
    const res = await run();
    expect(res._status).toBe(500);
    expect(eod.requestEodReport).not.toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod threw Error',
      cronHealthEvent('archive-gexbot-eod', 'cron-exception'),
    );
  });

  it('stores an entryCount of 14 and lists it as a warning', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockResolvedValue(ok());
    zip.validateEodZip.mockReturnValue({ entryCount: 14, entryNames: [] });
    const res = await run();
    const json = res._json as Json;
    expect(json.storedCount).toBe(1);
    expect(json.entryCountWarnings).toEqual([{ ticker: 'A', entryCount: 14 }]);
    expect(json.status).toBe('success');
    expect(mockWarn).toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['gexbot-eod', 'entry-count'],
        extra: {
          expectedDate: EXPECTED,
          entryCountWarnings: [{ ticker: 'A', entryCount: 14 }],
        },
      }),
    );
  });

  it('warns about rejected tickers', async () => {
    setTickers(['A'], ['bad ticker']);
    eod.requestEodReport.mockResolvedValue(ok());
    const res = await run();
    expect((res._json as Json).rejectedTickers).toEqual(['bad ticker']);
    expect(mockWarn).toHaveBeenCalled();
  });

  it('starts nothing new after 600 s (budget)', async () => {
    setTickers(['A', 'B', 'C', 'D']);
    eod.requestEodReport.mockImplementation(async () => {
      // A, B and C start at 0 and finish at 650 s, past the 600 s cutoff, so
      // D (still queued) must not start.
      await new Promise((r) => setTimeout(r, 650_000));
      return ok();
    });
    const res = await run();
    const json = res._json as Json;
    expect(json.stopReason).toBe('budget');
    expect(json.storedCount).toBe(3);
    expect(json.leftover).toEqual(['D']);
    expect(json.status).toBe('partial');
    expect(eod.requestEodReport).toHaveBeenCalledTimes(3);
    // By design (Ruling 15): leftover-only runs rely on the audit cron.
    expect(failureCaptures()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts in-flight downloads at 740 s into leftover, not failed', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockImplementation(
      (_k: string, _t: string, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const res = await run();
    const json = res._json as Json;
    expect(json.leftover).toEqual(['A']);
    expect(failureCaptures()).toHaveLength(0);
    expect(json.failed).toEqual([]);
    expect(json.status).toBe('partial');
    expect(mockCapture).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not request a ticker whose index lookup outlives a 429', async () => {
    setTickers(['A', 'B', 'C']);
    let releaseC: () => void = () => undefined;
    eod.indexExistingObject.mockImplementation((t: string) =>
      t === 'C'
        ? new Promise<'absent'>((resolve) => {
            releaseC = () => resolve('absent');
          })
        : Promise.resolve('absent' as const),
    );
    eod.requestEodReport.mockImplementation(async (_k: string, t: string) => {
      if (t === 'B') {
        setTimeout(() => releaseC(), 10);
        return { kind: 'quota' as const };
      }
      return ok();
    });
    const res = await run();
    const json = res._json as Json;
    expect(eod.requestEodReport).not.toHaveBeenCalledWith(
      'key',
      'C',
      expect.anything(),
    );
    expect(json.leftover).toContain('C');
    expect(json.stopReason).toBe('quota');
  });

  it('puts a ticker in leftover when its index lookup outlives the 600 s cutoff', async () => {
    setTickers(['A']);
    // The lookup starts inside the budget (stop is still false) and ends past
    // the cutoff, so the re-check books the budget stop itself.
    eod.indexExistingObject.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 650_000));
      return 'absent' as const;
    });
    const res = await run();
    const json = res._json as Json;
    expect(json.stopReason).toBe('budget');
    expect(json.leftover).toEqual(['A']);
    expect(json.failed).toEqual([]);
    expect(json.status).toBe('partial');
    expect(eod.requestEodReport).not.toHaveBeenCalled();
    expect(failureCaptures()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends a post-abort store failure to failed, not leftover', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockResolvedValue(
      ok({
        readBody: async () => {
          await new Promise((r) => setTimeout(r, 745_000));
          return new Uint8Array([1]);
        },
      }),
    );
    eod.storeEodReport.mockRejectedValue(
      new Error('r2_verify_failed: etag mismatch'),
    );
    const res = await run();
    const json = res._json as Json;
    expect(json.failed).toEqual([{ ticker: 'A', reason: 'r2_verify_failed' }]);
    expect(json.leftover).toEqual([]);
    expect(failureCaptures()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('logs every failed ticker with its error', async () => {
    setTickers(['A']);
    eod.requestEodReport.mockResolvedValue({ kind: 'http_error', status: 503 });
    await run();
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ ticker: 'A', reason: 'http_503' }),
      'gexbot-eod ticker failed',
    );
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  it('caps the Sentry failure list at 100 and reports the full count', async () => {
    const many = Array.from({ length: 120 }, (_, i) => `T${i}`);
    setTickers(many);
    // 400 is not retried; a retried 5xx would run past the 600 s cutoff.
    eod.requestEodReport.mockResolvedValue({ kind: 'http_error', status: 400 });
    await run();
    const [, opts] = failureCaptures()[0] as [
      string,
      { extra: { failed: unknown[]; failedCount: number } },
    ];
    expect(opts.extra.failed).toHaveLength(100);
    expect(opts.extra.failedCount).toBe(120);
    expect(mockCapture).toHaveBeenCalledWith(
      'Cron archive-gexbot-eod returned status error',
      cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
    );
  });

  describe('automatic retries', () => {
    const http = (status: number) => ({ kind: 'http_error' as const, status });

    it('retries http_503 after 15 s and stores on the 2nd attempt', async () => {
      setTickers(['A']);
      const times: number[] = [];
      eod.requestEodReport
        .mockImplementationOnce(async () => {
          times.push(Date.now());
          return http(503);
        })
        .mockImplementation(async () => {
          times.push(Date.now());
          return ok();
        });
      const res = await run();
      const json = res._json as Json;
      expect(json.storedCount).toBe(1);
      expect(json.failed).toEqual([]);
      expect(json.retried).toBe(1);
      expect(json.recoveredByRetry).toBe(1);
      expect(json.status).toBe('success');
      expect(times).toHaveLength(2);
      expect((times[1] ?? 0) - (times[0] ?? 0)).toBe(15_000);
      expect(mockWarn).toHaveBeenCalledWith(
        { ticker: 'A', attempt: 2, reason: 'http_503' },
        'gexbot-eod retry',
      );
      expect(failureCaptures()).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('waits 45 s before the 3rd attempt and fails with the LAST reason', async () => {
      setTickers(['A']);
      const times: number[] = [];
      const statuses = [500, 502, 503];
      eod.requestEodReport.mockImplementation(async () => {
        times.push(Date.now());
        return http(statuses[times.length - 1] ?? 500);
      });
      const res = await run();
      const json = res._json as Json;
      expect(eod.requestEodReport).toHaveBeenCalledTimes(3);
      expect(json.failed).toEqual([{ ticker: 'A', reason: 'http_503' }]);
      expect(json.retried).toBe(1);
      expect(json.recoveredByRetry).toBe(0);
      expect(json.status).toBe('error');
      expect((times[1] ?? 0) - (times[0] ?? 0)).toBe(15_000);
      expect((times[2] ?? 0) - (times[1] ?? 0)).toBe(45_000);
      expect(failureCaptures()).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockCapture).toHaveBeenCalledWith(
        'Cron archive-gexbot-eod returned status error',
        cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
      );
    });

    // The title formats the first two values, so `calls` comes before `make`.
    it.each([
      ['http 408', 3, () => http(408)],
      [
        'bad_response',
        3,
        () => ({ kind: 'bad_response', reason: 'no_length' }),
      ],
      ['http 404', 1, () => http(404)],
      ['http 400', 1, () => http(400)],
    ])('%s: makes %i attempts', async (_name, calls, make) => {
      setTickers(['A']);
      // A ticker we used to capture: its 404 is a failure, not a new listing.
      eod.listTickersStoredOnOrBefore.mockResolvedValue(new Set(['A']));
      eod.requestEodReport.mockImplementation(async () => make());
      const res = await run();
      expect(eod.requestEodReport).toHaveBeenCalledTimes(calls);
      expect((res._json as Json).failed).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockCapture).toHaveBeenCalledWith(
        'Cron archive-gexbot-eod returned status error',
        cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
      );
    });

    it('retries a thrown network error', async () => {
      setTickers(['A']);
      eod.requestEodReport
        .mockRejectedValueOnce(
          new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
        )
        .mockImplementation(async () => ok());
      const json = (await run())._json as Json;
      expect(json.storedCount).toBe(1);
      expect(json.recoveredByRetry).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('retries a truncated body, a zip error and a store failure', async () => {
      setTickers(['A', 'B', 'C']);
      const seen = new Set<string>();
      const firstTime = (t: string) => !seen.has(t) && !!seen.add(t);
      eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
        t === 'A'
          ? ok({
              readBody: async () => {
                if (firstTime('A')) throw new Error('truncated: got 1 of 3');
                return new Uint8Array([1]);
              },
            })
          : ok(),
      );
      zip.validateEodZip.mockImplementation((_b: Uint8Array, t: string) => {
        if (t === 'B' && firstTime('B')) throw new EodZipError('bad_crc', 'x');
        return { entryCount: 15, entryNames: [] };
      });
      eod.storeEodReport.mockImplementation(
        async (a: { ticker: string; body: Uint8Array }) => {
          if (a.ticker === 'C' && firstTime('C')) {
            throw new Error('r2_verify_failed: etag mismatch');
          }
          return { key: 'k', sha256: 's', bytes: a.body.length };
        },
      );
      const json = (await run())._json as Json;
      expect(json.storedCount).toBe(3);
      expect(json.failed).toEqual([]);
      expect(json.retried).toBe(3);
      expect(json.recoveredByRetry).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not retry a 429: the ticker goes to leftover', async () => {
      setTickers(['A']);
      eod.requestEodReport.mockResolvedValue({ kind: 'quota' });
      const json = (await run())._json as Json;
      expect(eod.requestEodReport).toHaveBeenCalledTimes(1);
      expect(json.leftover).toEqual(['A']);
      expect(json.failed).toEqual([]);
      expect(json.stopReason).toBe('quota');
      expect(json.leftoverAfterFailure).toEqual([]);
      expect(json.retried).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not retry object_without_metadata', async () => {
      setTickers(['A']);
      eod.indexExistingObject.mockRejectedValue(
        new Error('object_without_metadata'),
      );
      const json = (await run())._json as Json;
      expect(eod.indexExistingObject).toHaveBeenCalledTimes(1);
      expect(json.failed).toEqual([
        { ticker: 'A', reason: 'object_without_metadata' },
      ]);
      expect(json.retried).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockCapture).toHaveBeenCalledWith(
        'Cron archive-gexbot-eod returned status error',
        cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
      );
    });

    it('puts a ticker in leftover when the retry wait would cross 600 s', async () => {
      setTickers(['A']);
      eod.requestEodReport.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 590_000));
        return http(503);
      });
      const json = (await run())._json as Json;
      // 590 s + the 15 s wait = 605 s, past the cutoff.
      expect(eod.requestEodReport).toHaveBeenCalledTimes(1);
      expect(json.leftover).toEqual(['A']);
      expect(json.leftoverAfterFailure).toEqual([
        { ticker: 'A', reason: 'http_503' },
      ]);
      expect(json.failed).toEqual([]);
      expect(json.stopReason).toBe('budget');
      expect(json.retried).toBe(0);
      expect(json.status).toBe('partial');
      expect(failureCaptures()).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('sends a failing ticker to leftover when a 429 elsewhere set the stop flag', async () => {
      setTickers(['A', 'B']);
      eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
        t === 'A' ? http(503) : { kind: 'quota' as const },
      );
      const json = (await run())._json as Json;
      expect([...json.leftover].sort()).toEqual(['A', 'B']);
      expect(json.failed).toEqual([]);
      expect(json.stopReason).toBe('quota');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ends a retry wait at once on abort, into leftover, clearing the timer', async () => {
      setTickers(['A']);
      const controllers: AbortController[] = [];
      const Real = AbortController;
      vi.stubGlobal(
        'AbortController',
        class extends Real {
          constructor() {
            super();
            controllers.push(this);
          }
        },
      );
      try {
        eod.requestEodReport.mockImplementation(
          async (_k: string, _t: string, signal: AbortSignal) => {
            const ctrl = controllers.find((c) => c.signal === signal);
            setTimeout(() => ctrl?.abort(), 5_000);
            return http(503);
          },
        );
        const t0 = Date.now();
        const json = (await run())._json as Json;
        // The abort fired 5 s in; the 15 s wait ended at once.
        expect(Date.now() - t0).toBeLessThan(15_000);
        expect(eod.requestEodReport).toHaveBeenCalledTimes(1);
        expect(json.leftover).toEqual(['A']);
        expect(json.leftoverAfterFailure).toEqual([
          { ticker: 'A', reason: 'http_503' },
        ]);
        expect(json.failed).toEqual([]);
        expect(json.retried).toBe(0);
        expect(json.stopReason).toBe('budget');
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('does not start a retry wait when the abort lands just before it', async () => {
      setTickers(['A']);
      const controllers: AbortController[] = [];
      const Real = AbortController;
      vi.stubGlobal(
        'AbortController',
        class extends Real {
          constructor() {
            super();
            controllers.push(this);
          }
        },
      );
      // The only code between the retry's abort check and its sleep is the
      // budget check, which reads the clock: abort from there.
      const realNow = Date.now.bind(Date);
      let armed = false;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
        if (armed) {
          armed = false;
          for (const c of controllers) c.abort();
        }
        return realNow();
      });
      try {
        eod.requestEodReport.mockImplementation(async () => {
          armed = true;
          return http(503);
        });
        const json = (await run())._json as Json;
        // Without the entry guard the wait would run its full 15 s on a
        // listener that never fires, and book a retry.
        expect(eod.requestEodReport).toHaveBeenCalledTimes(1);
        expect(json.retried).toBe(0);
        expect(mockWarn).not.toHaveBeenCalledWith(
          expect.anything(),
          'gexbot-eod retry',
        );
        expect(json.leftover).toEqual(['A']);
        expect(json.leftoverAfterFailure).toEqual([
          { ticker: 'A', reason: 'http_503' },
        ]);
        expect(json.failed).toEqual([]);
        expect(json.stopReason).toBe('budget');
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        nowSpy.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    it('stops on 3 consecutive notYetPublished and leaves the rest in leftover', async () => {
      setTickers(['A', 'B', 'C', 'D', 'E']);
      eod.listStoredTickers.mockImplementation(async (d: string) =>
        d === '2026-10-27' ? new Set(['A', 'B', 'C', 'D', 'E']) : new Set(),
      );
      eod.requestEodReport.mockImplementation(async () =>
        ok({ servedDate: '2026-10-27' }),
      );
      const json = (await run())._json as Json;
      expect(json.stopReason).toBe('not_published');
      expect(json.notYetPublished).toBe(3);
      expect(eod.requestEodReport).toHaveBeenCalledTimes(3);
      expect(json.leftover).toEqual(['D', 'E']);
      expect(json.status).toBe('partial');
      expect(failureCaptures()).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not stop after 2 notYetPublished followed by a stored report', async () => {
      setTickers(['A', 'B', 'C', 'D', 'E']);
      eod.listStoredTickers.mockImplementation(async (d: string) =>
        d === '2026-10-27' ? new Set(['A', 'B']) : new Set(),
      );
      eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
        ok({ servedDate: t === 'A' || t === 'B' ? '2026-10-27' : EXPECTED }),
      );
      const json = (await run())._json as Json;
      expect(json.stopReason).toBeNull();
      expect(json.notYetPublished).toBe(2);
      expect(json.storedCount).toBe(3);
      expect(json.leftover).toEqual([]);
      expect(eod.requestEodReport).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not let 3 stale head tickers starve the fresh ones (todo of 20)', async () => {
      const many = Array.from({ length: 20 }, (_, i) => `T${i}`);
      setTickers(many);
      const stale = new Set(['T0', 'T1', 'T2']);
      eod.listStoredTickers.mockImplementation(async (d: string) =>
        d === '2026-10-27' ? stale : new Set(),
      );
      eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
        ok({ servedDate: stale.has(t) ? '2026-10-27' : EXPECTED }),
      );
      const json = (await run())._json as Json;
      // Threshold is max(3, ceil(20 / 4)) = 5, so 3 stale in a row is fine.
      expect(json.stopReason).toBeNull();
      expect(json.notYetPublished).toBe(3);
      expect(json.storedCount).toBe(17);
      expect(json.leftover).toEqual([]);
      expect(eod.requestEodReport).toHaveBeenCalledTimes(20);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stops after 15 consecutive stale results when 60 tickers are left', async () => {
      const many = Array.from({ length: 60 }, (_, i) => `T${i}`);
      setTickers(many);
      eod.listStoredTickers.mockImplementation(async (d: string) =>
        d === '2026-10-27' ? new Set(many) : new Set(),
      );
      eod.requestEodReport.mockImplementation(async () =>
        ok({ servedDate: '2026-10-27' }),
      );
      const json = (await run())._json as Json;
      const requests = eod.requestEodReport.mock.calls.length;
      expect(json.stopReason).toBe('not_published');
      // The 15th completion stops the run; at most 2 other workers are in
      // flight at that moment.
      expect(json.notYetPublished).toBeGreaterThanOrEqual(15);
      expect(json.notYetPublished).toBeLessThanOrEqual(17);
      expect(requests).toBe(json.notYetPublished);
      expect(json.leftover).toHaveLength(60 - requests);
      expect(json.leftover).toContain('T59');
      expect(json.status).toBe('partial');
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      ['with a row', true],
      ['without a row', false],
    ])(
      'fails a newer served date %s as superseded without reading the body',
      async (_n, hasRow) => {
        setTickers(['A']);
        eod.listStoredTickers.mockImplementation(async (d: string) =>
          d === '2026-10-29' && hasRow ? new Set(['A']) : new Set(),
        );
        const r = ok({ servedDate: '2026-10-29' });
        eod.requestEodReport.mockResolvedValue(r);
        const res = await run();
        const json = res._json as Json;
        expect(json.failed).toEqual([{ ticker: 'A', reason: 'superseded' }]);
        expect(r.discard).toHaveBeenCalledTimes(1);
        expect(r.readBody).not.toHaveBeenCalled();
        expect(eod.storeEodReport).not.toHaveBeenCalled();
        // Not retried: the expected report is gone, retrying cannot help.
        expect(eod.requestEodReport).toHaveBeenCalledTimes(1);
        expect(json.status).toBe('error');
        expect(failureCaptures()).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(mockCapture).toHaveBeenCalledWith(
          'Cron archive-gexbot-eod returned status error',
          cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
        );
      },
    );

    it('lists a leftover ticker that had failed in leftoverAfterFailure', async () => {
      setTickers(['A', 'B']);
      eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
        t === 'A' ? http(503) : { kind: 'quota' as const },
      );
      const json = (await run())._json as Json;
      // B hit the 429 with no earlier failure; A failed, then the stop flag
      // sent it to leftover.
      expect([...json.leftover].sort()).toEqual(['A', 'B']);
      expect(json.leftoverAfterFailure).toEqual([
        { ticker: 'A', reason: 'http_503' },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // Spec Amendment 2: a 404 for a ticker with no stored report on or before
  // the expected date is a new listing, not a failure.
  describe('a listed ticker with no report yet', () => {
    const http = (status: number) => ({ kind: 'http_error' as const, status });
    const after = <T>(ms: number, value: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    const STALE = '2026-10-27';

    function noReportLogs() {
      return mockInfo.mock.calls.filter(
        ([o]) => (o as { noReport?: string[] } | undefined)?.noReport != null,
      );
    }

    it('books a never-stored 404 as noReport: success, no alert, no retry', async () => {
      setTickers(['ANT']);
      eod.requestEodReport.mockResolvedValue(http(404));
      const res = await run();
      const json = res._json as Json;
      expect(res._status).toBe(200);
      expect(json.status).toBe('success');
      expect(json.noReport).toEqual(['ANT']);
      expect(json.failed).toEqual([]);
      expect(json.leftover).toEqual([]);
      expect(json.notYetPublished).toBe(0);
      expect(json.stopReason).toBeNull();
      expect(json.retried).toBe(0);
      expect(eod.requestEodReport).toHaveBeenCalledTimes(1);
      expect(eod.listTickersStoredOnOrBefore).toHaveBeenCalledTimes(1);
      expect(eod.listTickersStoredOnOrBefore).toHaveBeenCalledWith(EXPECTED);
      expect(mockCapture).not.toHaveBeenCalled();
      expect(mockException).not.toHaveBeenCalled();
      expect(mockReport).toHaveBeenCalledWith(
        'archive-gexbot-eod',
        expect.objectContaining({ status: 'success' }),
      );
      expect(vi.getTimerCount()).toBe(0);
    });

    it('books a never-stored ticker that fails with a 5xx and then 404s as noReport', async () => {
      setTickers(['ANT']);
      eod.requestEodReport
        .mockResolvedValueOnce(http(503))
        .mockResolvedValue(http(404));
      const res = await run();
      const json = res._json as Json;
      expect(json.status).toBe('success');
      expect(json.noReport).toEqual(['ANT']);
      expect(json.failed).toEqual([]);
      expect(json.leftover).toEqual([]);
      expect(json.leftoverAfterFailure).toEqual([]);
      expect(json.retried).toBe(1);
      expect(json.recoveredByRetry).toBe(0);
      // Two report requests, the 503 and then the 404. The stored-before
      // helper is queried once in the run. Its promise is shared, so one call
      // doesn't show which of the two responses made it.
      expect(eod.requestEodReport).toHaveBeenCalledTimes(2);
      expect(eod.listTickersStoredOnOrBefore).toHaveBeenCalledTimes(1);
      expect(mockCapture).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('logs the noReport tickers once, at info level', async () => {
      setTickers(['ANT', 'NEW']);
      eod.requestEodReport.mockResolvedValue(http(404));
      await run();
      const logs = noReportLogs();
      expect(logs).toHaveLength(1);
      const [fields] = logs[0] as [{ expected: string; noReport: string[] }];
      expect(fields.expected).toBe(EXPECTED);
      expect([...fields.noReport].sort()).toEqual(['ANT', 'NEW']);
    });

    it('logs nothing about noReport when no ticker has none', async () => {
      eod.requestEodReport.mockImplementation(async () => ok());
      await run();
      expect(noReportLogs()).toHaveLength(0);
    });

    it('keeps noReport out of the Axiom top-level columns', () => {
      expect(AXIOM_TOP_LEVEL_KEYS.has('noReport')).toBe(false);
    });

    it('ends success when a stored ticker and a noReport ticker share a run', async () => {
      setTickers(['SPX', 'ANT']);
      eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
        t === 'ANT' ? http(404) : ok(),
      );
      const res = await run();
      const json = res._json as Json;
      expect(json.status).toBe('success');
      expect(json.storedCount).toBe(1);
      expect(json.rows).toBe(1);
      expect(json.noReport).toEqual(['ANT']);
      expect(json.failed).toEqual([]);
      expect(mockCapture).not.toHaveBeenCalled();
    });

    it('keeps a 404 for a ticker stored before as failed (http_404)', async () => {
      setTickers(['ROKU']);
      eod.listTickersStoredOnOrBefore.mockResolvedValue(new Set(['ROKU']));
      eod.requestEodReport.mockResolvedValue(http(404));
      const res = await run();
      const json = res._json as Json;
      expect(json.failed).toEqual([{ ticker: 'ROKU', reason: 'http_404' }]);
      expect(json.noReport).toEqual([]);
      expect(json.status).toBe('error');
      expect(eod.requestEodReport).toHaveBeenCalledTimes(1);
      expect(failureCaptures()).toHaveLength(1);
      expect(eod.listTickersStoredOnOrBefore).toHaveBeenCalledWith(EXPECTED);
      expect(mockCapture).toHaveBeenCalledWith(
        'Cron archive-gexbot-eod returned status error',
        cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
      );
    });

    it('splits one run: the stored-before 404 fails, the never-stored one is noReport', async () => {
      setTickers(['ROKU', 'ANT']);
      eod.listTickersStoredOnOrBefore.mockResolvedValue(new Set(['ROKU']));
      eod.requestEodReport.mockResolvedValue(http(404));
      const json = (await run())._json as Json;
      expect(json.failed).toEqual([{ ticker: 'ROKU', reason: 'http_404' }]);
      expect(json.noReport).toEqual(['ANT']);
      expect(json.status).toBe('error');
      expect(failureCaptures()).toHaveLength(1);
      expect(eod.listTickersStoredOnOrBefore).toHaveBeenCalledTimes(1);
      expect(mockCapture).toHaveBeenCalledWith(
        'Cron archive-gexbot-eod returned status error',
        cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
      );
    });

    it.each([400, 403, 410])(
      'keeps a %i for a never-stored ticker as failed and asks no stored-before query',
      async (status) => {
        setTickers(['ANT']);
        eod.requestEodReport.mockResolvedValue(http(status));
        const json = (await run())._json as Json;
        expect(json.failed).toEqual([
          { ticker: 'ANT', reason: `http_${status}` },
        ]);
        expect(json.noReport).toEqual([]);
        expect(json.status).toBe('error');
        expect(eod.listTickersStoredOnOrBefore).not.toHaveBeenCalled();
        expect(failureCaptures()).toHaveLength(1);
        expect(mockCapture).toHaveBeenCalledWith(
          'Cron archive-gexbot-eod returned status error',
          cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
        );
      },
    );

    it('ends error, not partial, when 59 tickers fail and one is noReport', async () => {
      const real = Array.from({ length: 59 }, (_, i) => `T${i}`);
      setTickers([...real, 'ANT']);
      // 400 is not retried, so the run stays inside the budget.
      eod.requestEodReport.mockImplementation(async (_k: string, t: string) =>
        t === 'ANT' ? http(404) : http(400),
      );
      const res = await run();
      const json = res._json as Json;
      expect(json.status).toBe('error');
      expect(json.failed).toHaveLength(59);
      expect(json.noReport).toEqual(['ANT']);
      expect(failureCaptures()).toHaveLength(1);
      expect(mockReport).toHaveBeenCalledWith(
        'archive-gexbot-eod',
        expect.objectContaining({ status: 'error' }),
      );
      expect(mockCapture).toHaveBeenCalledWith(
        'Cron archive-gexbot-eod returned status error',
        cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
      );
    });

    it('makes no stored-before query when no ticker answers 404', async () => {
      setTickers(['A', 'B', 'C']);
      eod.listStoredTickers.mockImplementation(async (d: string) =>
        d === STALE ? new Set(['C']) : new Set(),
      );
      eod.requestEodReport.mockImplementation(async (_k: string, t: string) => {
        if (t === 'B') return http(400);
        return ok({ servedDate: t === 'C' ? STALE : EXPECTED });
      });
      await run();
      expect(eod.listTickersStoredOnOrBefore).not.toHaveBeenCalled();
    });

    it('shares one stored-before query between concurrent 404s', async () => {
      setTickers(['A', 'B', 'C']);
      // Slow enough that all three are waiting on it together.
      eod.listTickersStoredOnOrBefore.mockImplementation(() =>
        after(10, new Set<string>()),
      );
      eod.requestEodReport.mockResolvedValue(http(404));
      const json = (await run())._json as Json;
      expect(eod.listTickersStoredOnOrBefore).toHaveBeenCalledTimes(1);
      expect([...json.noReport].sort()).toEqual(['A', 'B', 'C']);
      expect(json.status).toBe('success');
    });

    it('fails a ticker whose stored-before query rejects, with the error reason', async () => {
      setTickers(['ANT']);
      eod.requestEodReport.mockResolvedValue(http(404));
      eod.listTickersStoredOnOrBefore.mockRejectedValue(
        new Error('connection lost'),
      );
      const res = await run();
      const json = res._json as Json;
      expect(json.failed).toEqual([
        { ticker: 'ANT', reason: 'error: connection lost' },
      ]);
      expect(json.noReport).toEqual([]);
      expect(json.status).toBe('error');
      expect(failureCaptures()).toHaveLength(1);
      // Retried like any DB error; each attempt asks again because the
      // rejected promise is dropped.
      expect(eod.requestEodReport).toHaveBeenCalledTimes(3);
      expect(eod.listTickersStoredOnOrBefore).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockCapture).toHaveBeenCalledWith(
        'Cron archive-gexbot-eod returned status error',
        cronHealthEvent('archive-gexbot-eod', 'cron-status-error'),
      );
    });

    it('drops a rejected stored-before query so the retry asks again', async () => {
      setTickers(['A', 'B']);
      eod.listTickersStoredOnOrBefore
        .mockRejectedValueOnce(new Error('blip'))
        .mockResolvedValue(new Set());
      eod.requestEodReport.mockResolvedValue(http(404));
      const json = (await run())._json as Json;
      expect([...json.noReport].sort()).toEqual(['A', 'B']);
      expect(json.failed).toEqual([]);
      expect(json.status).toBe('success');
      expect(eod.listTickersStoredOnOrBefore).toHaveBeenCalledTimes(2);
      expect(mockCapture).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    describe('the notYetPublished streak', () => {
      /** Each ticker's request ends at its own time, so completion order is fixed. */
      function answer(
        plan: Record<string, [number, 'stale' | 'fresh' | '404']>,
      ) {
        eod.listStoredTickers.mockImplementation(async (d: string) =>
          d === STALE
            ? new Set(
                Object.entries(plan)
                  .filter(([, [, kind]]) => kind === 'stale')
                  .map(([t]) => t),
              )
            : new Set(),
        );
        eod.requestEodReport.mockImplementation(
          async (_k: string, t: string) => {
            const [ms, kind] = plan[t] ?? [0, 'fresh'];
            await after(ms, null);
            if (kind === '404') return http(404);
            return ok({ servedDate: kind === 'stale' ? STALE : EXPECTED });
          },
        );
      }

      it('does not reset it: not_published, noReport, not_published, not_published stops the run', async () => {
        setTickers(['A', 'B', 'C', 'D']);
        answer({
          A: [10, 'stale'],
          B: [20, '404'],
          C: [30, 'stale'],
          D: [50, 'stale'],
        });
        const json = (await run())._json as Json;
        expect(json.notYetPublished).toBe(3);
        expect(json.noReport).toEqual(['B']);
        expect(json.stopReason).toBe('not_published');
        expect(json.status).toBe('partial');
      });

      it('does not advance it: not_published, not_published, noReport does not stop the run', async () => {
        setTickers(['A', 'B', 'C', 'D']);
        answer({
          A: [10, 'stale'],
          B: [20, 'stale'],
          C: [30, '404'],
          D: [40, 'fresh'],
        });
        const json = (await run())._json as Json;
        expect(json.notYetPublished).toBe(2);
        expect(json.noReport).toEqual(['C']);
        expect(json.storedCount).toBe(1);
        expect(json.stopReason).toBeNull();
        expect(json.leftover).toEqual([]);
        expect(json.status).toBe('partial');
      });
    });
  });
});
