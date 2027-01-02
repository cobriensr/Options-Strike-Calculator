// @vitest-environment node

/**
 * How the build-features cron reports a failed read of a 10:00 CT feature
 * group. The group's engineer function returns `morningReadOk: false` when its
 * read rejects: the date's row is still written with its other features, and
 * the run is `partial`, never `success`. The engineers' own handling of the
 * reject (nothing set, a Sentry event) is tested with each of them.
 *
 * Each group added to the build gets its own case below: the monitor's
 * iv_monitor and flow_ratio_monitor reads, the previous day's settlements read
 * (the realized vol of the previous day), the previous day's vol_realized read
 * and the two strike_exposures reads of the ladder as of 10:00 CT (its stamps,
 * then its rows). The day's own settlements read is not one of them: its reject
 * fails the date, as it always did, because its columns count toward
 * feature_completeness.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse, cronHealthEvent } from './helpers';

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

// Spy on captureException and captureMessage (the wrapper's cron_health
// event) only; the rest of the Sentry surface stays real.
const { mockCaptureException, mockCaptureMessage } = vi.hoisted(() => ({
  mockCaptureException: vi.fn(),
  mockCaptureMessage: vi.fn(),
}));
vi.mock('../_lib/sentry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/sentry.js')>();
  return {
    ...actual,
    Sentry: {
      ...actual.Sentry,
      captureException: mockCaptureException,
      captureMessage: mockCaptureMessage,
    },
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
 *  - the monitor's iv_monitor read of each date in `ivFailures` rejects (the
 *    vol surface's own iv_monitor read still works);
 *  - the flow_ratio_monitor read of each date in `ratioFailures` rejects;
 *  - `reviews` answers the review analysis read the labels start from;
 *  - both settlements reads answer `settlements` (the day's own,
 *    `SELECT settlement`, and the previous day's, `SELECT date, settlement`);
 *  - the day's own settlements read of each date in `endOfDayFailures` rejects;
 *  - the previous day's settlements read of each date in `settlementFailures`
 *    rejects;
 *  - the previous-day vol_realized read of each date in `ivRankFailures`
 *    rejects (the day's own vol_realized read, `date = D`, still works);
 *  - `snapshots` answers the market_snapshots read of every date;
 *  - the end-of-day 0DTE strike read answers `strikeEodRows`, and the stamps
 *    read of the 10:00 CT ladder `strikeStamps`, then its rows read
 *    `strikeRows` (all-expiry strikes stay empty);
 *  - the stamps read of each date in `strikeStampFailures` rejects, and the
 *    rows read of each date in `strikeRowFailures` (end-of-day strikes still
 *    work);
 *  - the training_features INSERT rejects with `insertFailure`.
 */
function mockRun({
  flowDates = [],
  ivFailures = {},
  reviews = [],
  ratioFailures = {},
  endOfDayFailures = {},
  settlementFailures = {},
  ivRankFailures = {},
  strikeStampFailures = {},
  strikeRowFailures = {},
  settlements = [],
  snapshots = [],
  strikeEodRows = [],
  strikeStamps = [],
  strikeRows = [],
  insertFailure,
}: {
  flowDates?: string[];
  ivFailures?: Record<string, Error>;
  reviews?: unknown[];
  ratioFailures?: Record<string, Error>;
  endOfDayFailures?: Record<string, Error>;
  settlementFailures?: Record<string, Error>;
  ivRankFailures?: Record<string, Error>;
  strikeStampFailures?: Record<string, Error>;
  strikeRowFailures?: Record<string, Error>;
  settlements?: unknown[];
  snapshots?: unknown[];
  strikeEodRows?: unknown[];
  strikeStamps?: unknown[];
  strikeRows?: unknown[];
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
      // The monitor's IV read, not the vol surface's (which selects one column).
      if (text.includes('SELECT timestamp, volatility, spx_price')) {
        const failure = failureFor(ivFailures, values);
        if (failure) return Promise.reject(failure);
      }
      if (text.includes('FROM analyses')) return Promise.resolve(reviews);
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
      if (text.includes('FROM market_snapshots')) {
        return Promise.resolve(snapshots);
      }
      // The ladder as of 10:00 CT: its stamps, then the picked snapshot's rows.
      if (text.includes('SELECT DISTINCT timestamp')) {
        const failure = failureFor(strikeStampFailures, values);
        return failure
          ? Promise.reject(failure)
          : Promise.resolve(strikeStamps);
      }
      if (
        text.includes('FROM strike_exposures') &&
        text.includes('AND timestamp =')
      ) {
        const failure = failureFor(strikeRowFailures, values);
        return failure ? Promise.reject(failure) : Promise.resolve(strikeRows);
      }
      // The end-of-day 0DTE strikes: the latest snapshot's own read.
      if (
        text.includes('FROM strike_exposures s, latest l') &&
        !text.includes('1970-01-01')
      ) {
        return Promise.resolve(strikeEodRows);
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

/**
 * A market_snapshots row the date's 10:00 view can be taken from: saved on
 * time, SPX inside its range, with a VIX of 18 (so `rv_iv_ratio_10ct` has a
 * denominator). NUMERIC columns are text, as the Neon driver returns them.
 */
const SNAPSHOT_ROW = {
  entry_time: '10:00 AM CT',
  spx: '5700',
  spx_low: '5690',
  spx_high: '5710',
  is_backtest: false,
  flag_reliable: true,
  missing_yesterday: false,
  saved_day_offset: 0,
  saved_minutes_ct: 600,
  vix: '18',
  spx_open: '5700',
  is_event_day: false,
};

/** 09:55 CT on DATE (CDT): the last stamp before the 10:00 CT cut. */
const STRIKE_STAMP = { timestamp: '2026-03-24T14:55:00.000Z' };

/**
 * 11 strikes from 5780 to 5880 with gamma walls at 5790 and 5830, as the
 * Neon driver returns them (text), every row priced at `spot`. From 5800 the
 * walls are 10 below and 30 above; from 5812, 22 below and 18 above.
 */
function ladderRows(spot: number) {
  const gamma: Record<number, number> = { 5790: 4000, 5830: 5000 };
  return Array.from({ length: 11 }, (_, i) => {
    const strike = 5780 + i * 10;
    return {
      strike: String(strike),
      price: String(spot),
      call_gamma_oi: String(gamma[strike] ?? 0),
      put_gamma_oi: '0',
      call_charm_oi: String(strike - 5800),
      put_charm_oi: '0',
    };
  });
}

/** The eight columns of the ladder as of 10:00 CT. */
const STRIKE_10CT_COLUMNS = [
  'charm_slope_10ct',
  'gamma_wall_above_dist_10ct',
  'gamma_wall_below_dist_10ct',
  'neg_gamma_nearest_dist_10ct',
  'gamma_asymmetry_10ct',
  'charm_max_pos_dist_10ct',
  'charm_max_neg_dist_10ct',
  'charm_pattern_10ct',
];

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

  it('is partial, not error, when the IV read fails, and still writes the date and its labels', async () => {
    const failure = new Error('iv_monitor read failed');
    mockRun({
      ivFailures: { [DATE]: failure },
      reviews: [{ id: 7, full_response: '{"review":{"wasCorrect":true}}' }],
    });

    const res = await run({ date: DATE });

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      featuresBuilt: 1,
      labelsExtracted: 1,
      errors: 0,
      morningReadFailed: [DATE],
    });
    expect(featureUpserts()).toHaveLength(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        fingerprint: ['build-features-10ct-read', 'iv_monitor'],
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
    //
    // The snapshot row gives the date a VIX: without it `rv_iv_ratio_10ct` is
    // unset whether or not the read worked, and its null below would prove
    // nothing.
    mockRun({ settlements: SETTLEMENTS, snapshots: [SNAPSHOT_ROW] });
    await run({ date: DATE });
    const worked = featureUpsertValue('feature_completeness');
    expect(worked).toEqual(expect.any(Number));
    expect(featureUpsertValue('realized_vol_5d')).toEqual(expect.any(Number));
    expect(featureUpsertValue('realized_vol_10d')).toEqual(expect.any(Number));
    expect(featureUpsertValue('prev_day_realized_vol_5d')).toEqual(
      expect.any(Number),
    );
    expect(featureUpsertValue('rv_iv_ratio_10ct')).toEqual(expect.any(Number));

    mockSql.mockClear();
    mockRun({
      settlements: SETTLEMENTS,
      snapshots: [SNAPSHOT_ROW],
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
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Cron build-features returned status error',
      cronHealthEvent('build-features', 'cron-status-error'),
    );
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

  it('is success, and writes the ladder as of 10:00 CT from its own snapshot, when the strike reads work', async () => {
    // The end-of-day ladder is from the last snapshot of the day (a spot of
    // 5800); the 10:00 CT one from the 09:55 CT snapshot (a spot of 5812).
    mockRun({
      strikeEodRows: ladderRows(5800),
      strikeStamps: [STRIKE_STAMP],
      strikeRows: ladderRows(5812),
    });

    const res = await run({ date: DATE });

    expect(res._json).toMatchObject({
      status: 'success',
      featuresBuilt: 1,
      errors: 0,
      morningReadFailed: [],
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(featureUpsertValue('gamma_wall_above_dist')).toBe(30);
    expect(featureUpsertValue('gamma_wall_below_dist')).toBe(10);
    expect(featureUpsertValue('gamma_wall_above_dist_10ct')).toBe(18);
    expect(featureUpsertValue('gamma_wall_below_dist_10ct')).toBe(22);
    expect(featureUpsertValue('charm_slope_10ct')).toBe(55);
    expect(featureUpsertValue('charm_pattern_10ct')).toBe('ccs_confirming');
  });

  it('is partial, not success, when the strike stamps read fails, and still writes the date with its end-of-day ladder', async () => {
    const failure = new Error('strike_exposures stamps read failed');
    mockRun({
      strikeEodRows: ladderRows(5800),
      strikeStamps: [STRIKE_STAMP],
      strikeRows: ladderRows(5812),
      strikeStampFailures: { [DATE]: failure },
    });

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
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        fingerprint: ['build-features-10ct-read', 'strike'],
      }),
    );
    // The end-of-day ladder is set, and none of the eight _10ct columns is:
    // the run above, with the same rows, sets them.
    expect(featureUpsertValue('gamma_wall_above_dist')).toBe(30);
    for (const column of STRIKE_10CT_COLUMNS) {
      expect(featureUpsertValue(column) ?? null, column).toBeNull();
    }
  });

  it('is partial, not success, when the strike snapshot rows read fails, and still writes the date', async () => {
    const failure = new Error('strike_exposures rows read failed');
    mockRun({
      strikeEodRows: ladderRows(5800),
      strikeStamps: [STRIKE_STAMP],
      strikeRows: ladderRows(5812),
      strikeRowFailures: { [DATE]: failure },
    });

    const res = await run({ date: DATE });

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
        fingerprint: ['build-features-10ct-read', 'strike'],
      }),
    );
    expect(featureUpsertValue('gamma_wall_above_dist')).toBe(30);
    for (const column of STRIKE_10CT_COLUMNS) {
      expect(featureUpsertValue(column) ?? null, column).toBeNull();
    }
  });

  it('is partial, not success, when the picked strike snapshot has no rows, and still writes the date', async () => {
    mockRun({
      strikeEodRows: ladderRows(5800),
      strikeStamps: [STRIKE_STAMP],
      strikeRows: [],
    });

    const res = await run({ date: DATE });

    expect(res._json).toMatchObject({
      status: 'partial',
      featuresBuilt: 1,
      errors: 0,
      morningReadFailed: [DATE],
    });
    expect(featureUpserts()).toHaveLength(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining(DATE) }),
      expect.objectContaining({
        fingerprint: ['build-features-10ct-read', 'strike'],
      }),
    );
    expect(featureUpsertValue('gamma_wall_above_dist')).toBe(30);
    for (const column of STRIKE_10CT_COLUMNS) {
      expect(featureUpsertValue(column) ?? null, column).toBeNull();
    }
  });

  it('names only the date whose strike read failed, over several dates', async () => {
    mockRun({
      flowDates: [OTHER_DATE, DATE],
      strikeStamps: [STRIKE_STAMP],
      strikeRows: ladderRows(5812),
      strikeStampFailures: { [OTHER_DATE]: new Error('stamps read failed') },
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

  it('lists a date once when several groups fail on it, and reports each group to Sentry', async () => {
    mockRun({
      ivFailures: { [DATE]: new Error('iv_monitor read failed') },
      ratioFailures: { [DATE]: new Error('flow_ratio_monitor read failed') },
      settlementFailures: { [DATE]: new Error('outcomes read failed') },
      ivRankFailures: { [DATE]: new Error('vol_realized read failed') },
      strikeStampFailures: { [DATE]: new Error('stamps read failed') },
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
    expect(groups).toEqual([
      'iv_monitor',
      'pcr',
      'realized_vol',
      'strike',
      'vol_realized',
    ]);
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
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Cron build-features returned status error',
      cronHealthEvent('build-features', 'cron-status-error'),
    );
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
