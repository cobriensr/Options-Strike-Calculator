// @vitest-environment node

/**
 * How the build-features cron reports a failed read of a 10:00 CT feature
 * group. The group's engineer function returns `morningReadOk: false` when its
 * read rejects: the date's row is still written with its other features, and
 * the run is `partial`, never `success`. The engineers' own handling of the
 * reject (nothing set, a Sentry event) is tested with each of them.
 *
 * Each group added to the build gets its own case below: the monitor's
 * flow_ratio_monitor read, the previous day's settlements read (the realized
 * vol of the previous day) and the previous day's vol_realized read. The day's
 * own settlements read is not one of them: its reject fails the date, as it
 * always did, because its columns count toward feature_completeness.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

const mockSql = Object.assign(vi.fn().mockResolvedValue([]), {
  unsafe: vi.fn((text: string) => text),
});

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Spy on captureException only; the rest of the Sentry surface stays real.
const mockCaptureException = vi.hoisted(() => vi.fn());
vi.mock('../_lib/sentry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/sentry.js')>();
  return {
    ...actual,
    Sentry: { ...actual.Sentry, captureException: mockCaptureException },
  };
});

import handler from '../cron/build-features.js';
import logger from '../_lib/logger.js';

// Tuesday 2026-03-24 at 5:30 PM ET, inside the post-close window.
const POST_CLOSE_TIME = new Date('2026-03-24T21:30:00.000Z');
const DATE = '2026-03-24';
const OTHER_DATE = '2026-03-23';

/**
 * Every query resolves to [] (no rows: nothing the date builds from, which is
 * enough to write its row), except:
 *  - `flowDates` is the flow_data date list a backfill reads;
 *  - the flow_ratio_monitor read of each date in `ratioFailures` rejects;
 *  - both settlements reads answer `settlements` (the day's own,
 *    `SELECT settlement`, and the previous day's, `SELECT date, settlement`);
 *  - the day's own settlements read of each date in `endOfDayFailures` rejects;
 *  - the previous day's settlements read of each date in `settlementFailures`
 *    rejects;
 *  - the previous-day vol_realized read of each date in `ivRankFailures`
 *    rejects (the day's own vol_realized read, `date = D`, still works);
 *  - the training_features INSERT rejects with `insertFailure`.
 */
function mockRun({
  flowDates = [],
  ratioFailures = {},
  endOfDayFailures = {},
  settlementFailures = {},
  ivRankFailures = {},
  settlements = [],
  insertFailure,
}: {
  flowDates?: string[];
  ratioFailures?: Record<string, Error>;
  endOfDayFailures?: Record<string, Error>;
  settlementFailures?: Record<string, Error>;
  ivRankFailures?: Record<string, Error>;
  settlements?: unknown[];
  insertFailure?: Error;
} = {}) {
  /** The failure queued for the date this query is bound to, if any. */
  const failureFor = (
    failures: Record<string, Error>,
    values: unknown[],
  ): Error | undefined =>
    values
      .map((v) => (typeof v === 'string' ? failures[v] : undefined))
      .find((err) => err !== undefined);

  mockSql.mockImplementation(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join(' ');
      if (text.includes('SELECT DISTINCT date FROM flow_data')) {
        return Promise.resolve(flowDates.map((date) => ({ date })));
      }
      if (text.includes('FROM flow_ratio_monitor')) {
        const failure = failureFor(ratioFailures, values);
        if (failure) return Promise.reject(failure);
      }
      if (text.includes('SELECT settlement FROM outcomes')) {
        const failure = failureFor(endOfDayFailures, values);
        return failure ? Promise.reject(failure) : Promise.resolve(settlements);
      }
      if (text.includes('SELECT date, settlement FROM outcomes')) {
        const failure = failureFor(settlementFailures, values);
        return failure ? Promise.reject(failure) : Promise.resolve(settlements);
      }
      if (text.includes('FROM vol_realized') && text.includes('WHERE date <')) {
        const failure = failureFor(ivRankFailures, values);
        if (failure) return Promise.reject(failure);
      }
      if (insertFailure && text.includes('INSERT INTO training_features')) {
        return Promise.reject(insertFailure);
      }
      return Promise.resolve([]);
    },
  );
}

async function run(query: Record<string, string>) {
  const res = mockResponse();
  await handler(
    mockRequest({
      method: 'GET',
      query,
      headers: { authorization: 'Bearer test-secret' },
    }),
    res,
  );
  return res;
}

function sqlText(call: unknown[]): string {
  return (call[0] as TemplateStringsArray).join(' ');
}

/** 12 settlements, newest first, dated from DATE back: enough for every vol. */
const SETTLEMENTS = Array.from({ length: 12 }, (_, i) => ({
  date: new Date(Date.UTC(2026, 2, 24 - i)).toISOString().slice(0, 10),
  settlement: String(5800 + (i % 3) * 7),
}));

/** The training_features INSERTs the run made. */
function featureUpserts(): unknown[][] {
  return mockSql.mock.calls.filter(
    (call) =>
      Array.isArray(call[0]) &&
      sqlText(call).includes('INSERT INTO training_features'),
  );
}

/**
 * The value the first training_features INSERT binds for `column`, found by the
 * column's place in the INSERT's own list (call[0] is the strings array, so
 * value n sits at call[n + 1]).
 */
function featureUpsertValue(column: string): unknown {
  const call = featureUpserts()[0]!;
  const list = /INSERT INTO training_features\s*\(([^)]*)\)/.exec(
    sqlText(call),
  )![1]!;
  const index = list
    .split(',')
    .map((c) => c.trim())
    .indexOf(column);
  expect(index).toBeGreaterThanOrEqual(0);
  return call[index + 1];
}

describe('build-features: a failed 10:00 CT read', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    process.env = { ...originalEnv, CRON_SECRET: 'test-secret' };
    vi.setSystemTime(POST_CLOSE_TIME);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  it('is success, with no date listed, when every morning read works', async () => {
    mockRun();

    const res = await run({ date: DATE });

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      featuresBuilt: 1,
      errors: 0,
      morningReadFailed: [],
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('is partial, not success, when the PCR read fails, and still writes the date', async () => {
    const failure = new Error('flow_ratio_monitor read failed');
    mockRun({ ratioFailures: { [DATE]: failure } });

    const res = await run({ date: DATE });

    // The row was written and nothing failed to write: partial, not error.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      featuresBuilt: 1,
      errors: 0,
      morningReadFailed: [DATE],
    });
    expect(featureUpserts()).toHaveLength(1);
    // Sentry has it once, with the group's fingerprint, from the monitor.
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        fingerprint: ['build-features-10ct-read', 'pcr'],
      }),
    );
  });

  it('names only the date whose read failed, over several dates', async () => {
    mockRun({
      flowDates: [OTHER_DATE, DATE],
      ratioFailures: { [DATE]: new Error('flow_ratio_monitor read failed') },
    });

    const res = await run({ backfill: 'true' });

    expect(res._json).toMatchObject({
      status: 'partial',
      dates: 2,
      featuresBuilt: 2,
      errors: 0,
      morningReadFailed: [DATE],
    });
    expect(featureUpserts()).toHaveLength(2);
  });

  it("is partial, not success, when the previous day's settlements read fails, and still writes the date", async () => {
    const failure = new Error('outcomes read failed');
    mockRun({ settlementFailures: { [DATE]: failure } });

    const res = await run({ date: DATE });

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      featuresBuilt: 1,
      errors: 0,
      morningReadFailed: [DATE],
    });
    expect(featureUpserts()).toHaveLength(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        fingerprint: ['build-features-10ct-read', 'realized_vol'],
      }),
    );
  });

  it("leaves feature_completeness as it is when the previous day's settlements read fails", async () => {
    // The day's own realized vol and rv_iv_ratio count toward completeness and
    // come from the other read. Had the failed read taken them down, the
    // stored value would drop (80/100 to 77/97 is under the 0.80 training
    // gate) with the date reported only `partial`.
    mockRun({ settlements: SETTLEMENTS });
    await run({ date: DATE });
    const worked = featureUpsertValue('feature_completeness');
    expect(worked).toEqual(expect.any(Number));
    expect(featureUpsertValue('realized_vol_5d')).toEqual(expect.any(Number));
    expect(featureUpsertValue('realized_vol_10d')).toEqual(expect.any(Number));
    expect(featureUpsertValue('prev_day_realized_vol_5d')).toEqual(
      expect.any(Number),
    );

    mockSql.mockClear();
    mockRun({
      settlements: SETTLEMENTS,
      settlementFailures: { [DATE]: new Error('outcomes read failed') },
    });
    const res = await run({ date: DATE });

    expect(res._json).toMatchObject({
      status: 'partial',
      morningReadFailed: [DATE],
    });
    // Only the previous day's keys are gone.
    expect(featureUpsertValue('prev_day_realized_vol_5d') ?? null).toBeNull();
    expect(featureUpsertValue('prev_day_realized_vol_10d') ?? null).toBeNull();
    expect(featureUpsertValue('rv_iv_ratio_10ct') ?? null).toBeNull();
    expect(featureUpsertValue('realized_vol_5d')).toEqual(expect.any(Number));
    expect(featureUpsertValue('realized_vol_10d')).toEqual(expect.any(Number));
    expect(featureUpsertValue('feature_completeness')).toBe(worked);
  });

  it("fails the date, as before, when the day's own settlements read fails", async () => {
    const failure = new Error('outcomes read failed');
    mockRun({ endOfDayFailures: { [DATE]: failure } });

    const res = await run({ date: DATE });

    // Not a morning read: nothing is written and the run is an error.
    expect(res._json).toMatchObject({
      status: 'error',
      featuresBuilt: 0,
      errors: 1,
      morningReadFailed: [],
    });
    expect(featureUpserts()).toHaveLength(0);
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
  });

  it('is partial, not success, when the previous-day vol_realized read fails, and still writes the date', async () => {
    const failure = new Error('vol_realized read failed');
    mockRun({ ivRankFailures: { [DATE]: failure } });

    const res = await run({ date: DATE });

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      featuresBuilt: 1,
      errors: 0,
      morningReadFailed: [DATE],
    });
    expect(featureUpserts()).toHaveLength(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        fingerprint: ['build-features-10ct-read', 'vol_realized'],
      }),
    );
  });

  it('names only the date whose settlements read failed, over several dates', async () => {
    mockRun({
      flowDates: [OTHER_DATE, DATE],
      settlementFailures: { [OTHER_DATE]: new Error('outcomes read failed') },
    });

    const res = await run({ backfill: 'true' });

    expect(res._json).toMatchObject({
      status: 'partial',
      dates: 2,
      featuresBuilt: 2,
      errors: 0,
      morningReadFailed: [OTHER_DATE],
    });
  });

  it('lists a date once when two groups fail on it, and reports each group to Sentry', async () => {
    mockRun({
      ratioFailures: { [DATE]: new Error('flow_ratio_monitor read failed') },
      settlementFailures: { [DATE]: new Error('outcomes read failed') },
      ivRankFailures: { [DATE]: new Error('vol_realized read failed') },
    });

    const res = await run({ date: DATE });

    expect(res._json).toMatchObject({
      status: 'partial',
      featuresBuilt: 1,
      morningReadFailed: [DATE],
    });
    const groups = mockCaptureException.mock.calls
      .map((call) => (call[1] as { fingerprint: string[] }).fingerprint[1])
      .sort();
    expect(groups).toEqual(['pcr', 'realized_vol', 'vol_realized']);
  });

  it('does not lift an error to partial: a failed read, then a failed write, is error', async () => {
    const insertFailure = new Error('connection terminated');
    mockRun({
      ratioFailures: { [DATE]: new Error('flow_ratio_monitor read failed') },
      insertFailure,
    });

    const res = await run({ date: DATE });

    expect(res._json).toMatchObject({
      status: 'error',
      featuresBuilt: 0,
      errors: 1,
      // The row was not written, so the date is not listed.
      morningReadFailed: [],
    });
    expect(mockCaptureException).toHaveBeenCalledWith(insertFailure);
  });

  it('logs the run summary as a warning, with the count', async () => {
    mockRun({
      ratioFailures: { [DATE]: new Error('flow_ratio_monitor read failed') },
    });

    await run({ date: DATE });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ dates: 1, morningReadFailed: 1 }),
      'build-features: completed',
    );
    expect(logger.info).not.toHaveBeenCalledWith(
      expect.anything(),
      'build-features: completed',
    );
  });
});
