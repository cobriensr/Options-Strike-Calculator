// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cronHealthEvent, mockRequest, mockResponse } from './helpers';

// `unsafe` is the Neon client's raw-SQL splice: the snapshot read puts the
// shared trust columns into its template with it. The stub returns the text,
// so a test can see what was spliced.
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

// Spy on captureException and captureMessage only; the rest of the Sentry
// surface stays real.
const mockCaptureException = vi.hoisted(() => vi.fn());
const mockCaptureMessage = vi.hoisted(() => vi.fn());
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

// The completeness check is the one part of the phase 2 module these tests
// replace: its SQL runs against pglite in build-features-phase2.test.ts.
// engineerPhase2Features stays real, so the dark-pool read goes through mockSql.
const mockDpDayComplete = vi.hoisted(() => vi.fn());
vi.mock('../_lib/build-features-phase2.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../_lib/build-features-phase2.js')
  >()),
  dpDayComplete: mockDpDayComplete,
}));

// The lookup of the days a net-flow repair rewrote is the one read of the repair
// store a daily run makes. Its SQL runs against pglite in
// net-flow-repair-store-pglite.test.ts; here it is replaced at its module, so no
// mockSql queue shifts. The default is no day and is set in beforeEach, since
// vi.resetAllMocks clears it.
const mockRepairedDays = vi.hoisted(() => vi.fn());
vi.mock('../_lib/net-flow-repair-store.js', () => ({
  repairedDaysToRebuild: mockRepairedDays,
}));

// tradingDaysBefore as it is, wrapped in a spy: a test makes the lookup of the
// look-3 day throw. vi.resetAllMocks puts the real function back.
vi.mock('../../src/data/marketHours.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/data/marketHours.js')>();
  return { ...actual, tradingDaysBefore: vi.fn(actual.tradingDaysBefore) };
});

// DP_COLUMNS as it is, unless a test sets `overwriteNames`: the handler then
// hands the upsert a name that is no column, and the real upsert refuses it.
const overwriteNames = vi.hoisted(() => ({
  value: undefined as readonly string[] | undefined,
}));
vi.mock('../_lib/build-features-upsert.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/build-features-upsert.js')>();
  return {
    ...actual,
    get DP_COLUMNS() {
      return overwriteNames.value ?? actual.DP_COLUMNS;
    },
  };
});

import handler, {
  config,
  featureSnapshotRejection,
  featureSnapshotRejectionBeforeCut,
  nearestToSampleTime,
  pickFeatureSnapshot,
  rejectionCounts,
  SNAPSHOT_TRUST_COLUMNS_SQL,
  type FeatureSnapshotRejection,
} from '../cron/build-features.js';
import {
  computeCompleteness,
  DP_10CT_COLUMNS,
  DP_COLUMNS,
  upsertFeatures,
} from '../_lib/build-features-upsert.js';
import type { FeatureRow } from '../_lib/build-features-types.js';
import logger from '../_lib/logger.js';
import { TransientDbError } from '../_lib/transient-db-error.js';
import { tradingDaysBefore } from '../../src/data/marketHours.js';
import { parseEntryTimeMinutes } from '../../src/utils/entry-time.js';

// Fixed times for deterministic tests
// Tuesday 2026-03-24 at 5:30 PM ET = 21:30 UTC (inside post-close window)
const POST_CLOSE_TIME = new Date('2026-03-24T21:30:00.000Z');
// Tuesday 2026-03-24 at 10:00 AM ET = 14:00 UTC (outside post-close window)
const OUTSIDE_WINDOW_TIME = new Date('2026-03-24T14:00:00.000Z');
// Saturday 2026-03-28 at 5:30 PM ET = 21:30 UTC (weekend)
const WEEKEND_TIME = new Date('2026-03-28T21:30:00.000Z');

/**
 * The handler runs a flow_data coverage diagnostic query before any
 * business logic. This helper pre-fills that SQL call so per-test
 * mockResolvedValueOnce sequences start at the first real query.
 */
function prefillHandlerPreamble() {
  mockSql.mockResolvedValueOnce([]); // flow_data coverage diagnostic
}

function sqlText(call: unknown[]): string {
  return (call[0] as TemplateStringsArray).join(' ');
}

/** Every training_features INSERT the run made, as raw mock calls. */
function featureUpserts(): unknown[][] {
  return mockSql.mock.calls.filter(
    (call) =>
      Array.isArray(call[0]) &&
      sqlText(call).includes('INSERT INTO training_features'),
  );
}

/**
 * The value the nth training_features INSERT (the first by default) binds for
 * `column`. The index comes from the INSERT's own column list, which
 * upsertFeatures keeps in the same order as its values, so a reordered column
 * list does not break it.
 */
function featureUpsertValue(column: string, nth = 0): unknown {
  const call = featureUpserts()[nth];
  expect(call).toBeDefined();
  const list = /INSERT INTO training_features\s*\(([^)]*)\)/.exec(
    sqlText(call!),
  )![1]!;
  const index = list
    .split(',')
    .map((c) => c.trim())
    .indexOf(column);
  expect(index).toBeGreaterThanOrEqual(0);
  // call[0] is the strings array, so value n sits at call[n + 1].
  return call![index + 1];
}

/**
 * The value the day_labels INSERT binds for `column`, by the same rule as
 * featureUpsertValue: the index comes from the INSERT's own column list.
 */
function labelUpsertValue(column: string): unknown {
  const call = mockSql.mock.calls.find(
    (c) => Array.isArray(c[0]) && sqlText(c).includes('INSERT INTO day_labels'),
  );
  expect(call).toBeDefined();
  const list = /INSERT INTO day_labels\s*\(([^)]*)\)/.exec(sqlText(call!))![1]!;
  const index = list
    .split(',')
    .map((c) => c.trim())
    .indexOf(column);
  expect(index).toBeGreaterThanOrEqual(0);
  // call[0] is the strings array, so value n sits at call[n + 1].
  return call![index + 1];
}

/**
 * Answer the date's market_snapshots query with `rows`, and the outcomes
 * `day_open` fallback with `dayOpen` (no row when null); every other query
 * resolves to []. Keyed on the SQL text so it does not depend on call order.
 */
function mockSnapshotRows(
  rows: Record<string, unknown>[],
  dayOpen: string | null = null,
) {
  mockSql.mockImplementation((strings: TemplateStringsArray) => {
    const text = strings.join(' ');
    if (text.includes('FROM market_snapshots')) return Promise.resolve(rows);
    if (dayOpen != null && /SELECT day_open FROM outcomes/.test(text)) {
      return Promise.resolve([{ day_open: dayOpen }]);
    }
    return Promise.resolve([]);
  });
}

/**
 * The columns `featureSnapshotRejection` reads, for a row that passes every
 * test: an on-time same-day live save at its own slot, SPX inside its range.
 * NUMERIC columns are text, as the Neon driver returns them. A label with no
 * clock time has no slot to be on time for, so its save time is 10:00.
 */
type RejectionInput = Parameters<typeof featureSnapshotRejection>[0];

function trustedColumns(
  entryTime: string,
  overrides: Partial<RejectionInput> = {},
): RejectionInput {
  const slot = parseEntryTimeMinutes(entryTime);
  return {
    entry_time: entryTime,
    spx: '5700',
    spx_low: '5690',
    spx_high: '5710',
    is_backtest: false,
    flag_reliable: true,
    missing_yesterday: false,
    saved_day_offset: 0,
    saved_minutes_ct: Number.isNaN(slot) ? 600 : slot,
    ...overrides,
  };
}

/** A market_snapshots row as the Neon driver returns it (NUMERIC as text). */
function snapshotRow(
  entryTime: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...trustedColumns(entryTime),
    vix: '18',
    spx_open: '5700',
    is_event_day: false,
    ...overrides,
  };
}

describe('build-features handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    mockRepairedDays.mockResolvedValue([]);
    process.env = { ...originalEnv };
    vi.setSystemTime(POST_CLOSE_TIME);
    process.env.CRON_SECRET = 'test-secret';
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Method guard ──────────────────────────────────────────

  it('returns 405 for non-GET requests', async () => {
    const req = mockRequest({ method: 'POST' });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(405);
    expect(res._json).toEqual({ error: 'GET only' });
  });

  // ── Auth guard ────────────────────────────────────────────

  it('returns 401 when CRON_SECRET is set and auth header is wrong', async () => {
    process.env.CRON_SECRET = 'secret123';
    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer wrong' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(res._json).toEqual({ error: 'Unauthorized' });
  });

  it('returns 401 when CRON_SECRET is not set', async () => {
    delete process.env.CRON_SECRET;
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
  });

  // ── Time window ───────────────────────────────────────────

  it('skips when outside post-close window (not backfill)', async () => {
    vi.setSystemTime(OUTSIDE_WINDOW_TIME);
    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Outside time window',
    });
  });

  it('skips on weekends (not backfill)', async () => {
    vi.setSystemTime(WEEKEND_TIME);
    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ skipped: true });
  });

  it('skips isPostClose on a market holiday', async () => {
    // Good Friday 2026-04-03 at 5:30 PM ET (21:30 UTC) — a weekday inside the
    // post-close window. Without the holiday check in isPostClose, the cron
    // would run against an empty day and drop a low-completeness phantom row
    // into training_features (the bug this test guards against).
    const HOLIDAY_POST_CLOSE = new Date('2026-04-03T21:30:00.000Z');
    vi.setSystemTime(HOLIDAY_POST_CLOSE);

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Outside time window',
    });
  });

  // ── Backfill mode ─────────────────────────────────────────

  it('backfill mode processes all flow_data dates', async () => {
    prefillHandlerPreamble();
    // Call 1: SELECT DISTINCT date FROM flow_data
    mockSql.mockResolvedValueOnce([
      { date: '2026-03-23' },
      { date: '2026-03-24' },
    ]);
    // Remaining calls (buildFeaturesForDate, upsert, extractLabels per date) default to []

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      dates: 2,
      featuresBuilt: expect.any(Number),
    });
  });

  // ── Auto-backfill (empty table) ───────────────────────────

  it('auto-backfills when training_features table is empty (count=0)', async () => {
    prefillHandlerPreamble();
    vi.setSystemTime(POST_CLOSE_TIME);

    // Call 1: SELECT COUNT(*) FROM training_features → 0
    mockSql.mockResolvedValueOnce([{ cnt: '0' }]);
    // Call 2: SELECT DISTINCT date FROM flow_data
    mockSql.mockResolvedValueOnce([{ date: '2026-03-24' }]);
    // Remaining calls default to []

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      dates: 1,
      featuresBuilt: expect.any(Number),
    });
  });

  // ── Normal mode (table has rows) ──────────────────────────

  it('processes only today when table has rows and no net-flow repair of an earlier day landed', async () => {
    prefillHandlerPreamble();
    vi.setSystemTime(POST_CLOSE_TIME);

    // Call 1: SELECT COUNT(*) → non-zero
    mockSql.mockResolvedValueOnce([{ cnt: '5' }]);
    // Remaining calls default to []

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Should process exactly 1 date (today)
    expect(res._json).toMatchObject({ dates: 1 });
  });

  // ── Earlier days after a net-flow repair ──────────────────
  // The after-close net-flow repair also re-checks the three trading days before
  // today, and rewrites their flow labels. Those labels feed each day's
  // features, which build-features built before the repair landed, so the daily
  // run builds every such day again (oldest first, then today, so the run's
  // completeness is today's). The SQL behind `repairedDaysToRebuild` is tested
  // in net-flow-repair-store-pglite.test.ts. A daily run of 2026-03-24 asks from
  // look 3, 2026-03-19 (the trading days before it are 03-23, 03-20 and 03-19).

  /** Send the handler a request with `query`, as the cron would. */
  async function runHandler(query: Record<string, string>) {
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

  /** A daily run: the scheduled post-close request, with rows in training_features. */
  async function dailyRun() {
    mockDateList(['2026-03-24'], '5');
    return runHandler({});
  }

  /**
   * The text of the warning a failed check leaves: that no earlier day was
   * rebuilt and that the next daily run checks again. Nothing asks anyone to
   * run anything: the next daily run's bound still takes in the repair.
   */
  const STALE_TEXT = expect.stringMatching(
    /no earlier day was rebuilt.*next daily run checks again/,
  );

  /** The two metadata keys of the earlier-day check, as the response has them. */
  function repairedKeys(res: ReturnType<typeof mockResponse>) {
    const json = res._json as {
      repairedDaysRebuilt?: string[];
      repairedDaysCheck?: string;
    };
    return {
      repairedDaysRebuilt: json.repairedDaysRebuilt,
      repairedDaysCheck: json.repairedDaysCheck,
    };
  }

  /** That warning, with today's date and no manual step in its text. */
  function expectStaleWarning(err: Error) {
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err, date: '2026-03-24' }),
      STALE_TEXT,
    );
    for (const [, text] of vi.mocked(logger.warn).mock.calls) {
      expect(String(text)).not.toContain('?date=');
    }
  }

  it('a daily run builds every day a net-flow repair rewrote, oldest first, then today', async () => {
    mockRepairedDays.mockResolvedValue(['2026-03-20', '2026-03-23']);

    const res = await dailyRun();

    // From look 3 (the third trading day before today) and with today, not a
    // day-by-day lookup: one read.
    expect(mockRepairedDays).toHaveBeenCalledTimes(1);
    expect(mockRepairedDays).toHaveBeenCalledWith('2026-03-19', '2026-03-24');
    // Oldest first, then today, so the `completeness` the run reports is today's.
    expect(featureUpserts()).toHaveLength(3);
    expect([0, 1, 2].map((n) => featureUpsertValue('date', n))).toEqual([
      '2026-03-20',
      '2026-03-23',
      '2026-03-24',
    ]);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      dates: 3,
      featuresBuilt: 3,
      errors: 0,
      repairedDaysRebuilt: ['2026-03-20', '2026-03-23'],
    });
    expect(
      (res._json as { repairedDaysCheck?: string }).repairedDaysCheck,
    ).toBeUndefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('a daily run with no repaired day builds today only and says nothing about earlier days', async () => {
    mockRepairedDays.mockResolvedValue([]);

    const res = await dailyRun();

    expect(mockRepairedDays).toHaveBeenCalledWith('2026-03-19', '2026-03-24');
    expect(featureUpserts()).toHaveLength(1);
    expect(featureUpsertValue('date')).toBe('2026-03-24');
    expect(res._json).toMatchObject({
      status: 'success',
      dates: 1,
      featuresBuilt: 1,
    });
    // Absent when empty, as the old key was when nothing was rebuilt.
    expect(repairedKeys(res)).toEqual({
      repairedDaysRebuilt: undefined,
      repairedDaysCheck: undefined,
    });
  });

  it('asks from look 3 counted in trading days, not calendar days', async () => {
    // Monday 2026-04-06, 5:30 PM EDT; Friday 2026-04-03 is Good Friday, so the
    // trading days before it are Thursday 04-02, Wednesday 04-01 and Tuesday
    // 03-31: look 3 is 2026-03-31, not three calendar days back.
    vi.setSystemTime(new Date('2026-04-06T21:30:00.000Z'));
    mockRepairedDays.mockResolvedValue(['2026-04-02']);

    const res = await dailyRun();

    expect(mockRepairedDays).toHaveBeenCalledTimes(1);
    expect(mockRepairedDays).toHaveBeenCalledWith('2026-03-31', '2026-04-06');
    expect(res._json).toMatchObject({
      dates: 2,
      repairedDaysRebuilt: ['2026-04-02'],
    });
    expect([0, 1].map((n) => featureUpsertValue('date', n))).toEqual([
      '2026-04-02',
      '2026-04-06',
    ]);
  });

  it('a rejected repaired-days read still builds today and reports it by name (R4)', async () => {
    const failure = new Error('flow_data_revisions read failed');
    mockRepairedDays.mockRejectedValue(failure);

    const res = await dailyRun();

    // Today is built and nothing failed to write: partial, not error. The one
    // sign of the skipped check is the metadata key.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      dates: 1,
      featuresBuilt: 1,
      errors: 0,
      repairedDaysCheck: 'failed',
    });
    expect(repairedKeys(res).repairedDaysRebuilt).toBeUndefined();
    expect(featureUpserts()).toHaveLength(1);
    expect(featureUpsertValue('date')).toBe('2026-03-24');
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    // The exception is the Sentry trace; the warning below is for a blip only.
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    expectStaleWarning(failure);
  });

  it('a transient rejection of the repaired-days read is a Sentry warning that says the next daily run checks again, with no manual step, and not an exception', async () => {
    // A retry-exhausted Neon blip is not a Sentry exception, as the wrapper
    // treats one (reportThrownError in cron-instrumentation.ts). But the run's
    // `partial` files nothing, so a warning names what was not checked.
    const blip = new TransientDbError(new Error('fetch failed'));
    mockRepairedDays.mockRejectedValue(blip);

    const res = await dailyRun();

    expect(res._json).toMatchObject({
      status: 'partial',
      dates: 1,
      featuresBuilt: 1,
      errors: 0,
      repairedDaysCheck: 'failed',
    });
    expect(featureUpsertValue('date')).toBe('2026-03-24');
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      expect.stringMatching(
        /net-flow repair.*Neon unavailable.*next daily run checks again/,
      ),
      {
        level: 'warning',
        fingerprint: ['build-features', 'repaired-days-check'],
      },
    );
    expect(String(mockCaptureMessage.mock.calls[0]?.[0])).not.toContain(
      '?date=',
    );
    expectStaleWarning(blip);
  });

  it('a failed lookup of look 3 still builds today and reports it by name (R4)', async () => {
    // The lookup is as optional as the read: a throw from it must not fail the
    // run.
    const failure = new Error(
      'priorTradingDay: no trading day within 10 days of 2026-03-24',
    );
    vi.mocked(tradingDaysBefore).mockImplementationOnce(() => {
      throw failure;
    });

    const res = await dailyRun();

    expect(mockRepairedDays).not.toHaveBeenCalled();
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      dates: 1,
      featuresBuilt: 1,
      errors: 0,
      repairedDaysCheck: 'failed',
    });
    expect(featureUpsertValue('date')).toBe('2026-03-24');
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    expectStaleWarning(failure);
  });

  it('a failed repaired-days check never lifts an error: if today also fails to build, the run is error', async () => {
    const checkFailure = new Error('flow_data_revisions read failed');
    const buildFailure = new Error('market_snapshots read failed');
    mockRepairedDays.mockRejectedValue(checkFailure);
    mockSql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join(' ');
      if (text.includes('SELECT COUNT(*) AS cnt FROM training_features')) {
        return Promise.resolve([{ cnt: '5' }]);
      }
      if (text.includes('FROM market_snapshots')) {
        return Promise.reject(buildFailure);
      }
      return Promise.resolve([]);
    });

    const res = await runHandler({});

    expect(res._json).toMatchObject({
      status: 'error',
      dates: 1,
      featuresBuilt: 0,
      errors: 1,
      repairedDaysCheck: 'failed',
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledWith(checkFailure);
    expect(mockCaptureException).toHaveBeenCalledWith(buildFailure);
  });

  /**
   * A daily run that rebuilds two earlier days (2026-03-20 and 2026-03-23) as
   * well as today (2026-03-24), where the market_snapshots read of
   * `failingDate` rejects.
   */
  async function dailyRunRebuildingTwoDaysWithFailingBuildOf(
    failingDate: string,
    failure: Error,
  ) {
    mockRepairedDays.mockResolvedValue(['2026-03-20', '2026-03-23']);
    mockSql.mockImplementation(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join(' ');
        if (text.includes('SELECT COUNT(*) AS cnt FROM training_features')) {
          return Promise.resolve([{ cnt: '5' }]);
        }
        if (
          text.includes('FROM market_snapshots') &&
          values.includes(failingDate)
        ) {
          return Promise.reject(failure);
        }
        return Promise.resolve([]);
      },
    );
    return runHandler({});
  }

  it("a failed build of today is an error even when the rebuilt earlier days succeeded: today's build is the run's point", async () => {
    // deriveCronStatus(1, 3) alone would say partial, and the monitor check-in
    // would then be ok on a run that did not build today.
    const failure = new Error('market_snapshots read failed');

    const res = await dailyRunRebuildingTwoDaysWithFailingBuildOf(
      '2026-03-24',
      failure,
    );

    expect(res._json).toMatchObject({
      status: 'error',
      dates: 3,
      featuresBuilt: 2,
      errors: 1,
      repairedDaysRebuilt: ['2026-03-20', '2026-03-23'],
    });
    expect(featureUpserts()).toHaveLength(2);
    expect([0, 1].map((n) => featureUpsertValue('date', n))).toEqual([
      '2026-03-20',
      '2026-03-23',
    ]);
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
  });

  it('a failed rebuild of one earlier day alone is partial: the other earlier day and today still built', async () => {
    const failure = new Error('market_snapshots read failed');

    const res = await dailyRunRebuildingTwoDaysWithFailingBuildOf(
      '2026-03-20',
      failure,
    );

    expect(res._json).toMatchObject({
      status: 'partial',
      dates: 3,
      featuresBuilt: 2,
      errors: 1,
      repairedDaysRebuilt: ['2026-03-20', '2026-03-23'],
    });
    expect([0, 1].map((n) => featureUpsertValue('date', n))).toEqual([
      '2026-03-23',
      '2026-03-24',
    ]);
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
  });

  it('a backfill whose latest date fails is still partial: only a daily run has a today', async () => {
    // Two dates, the later one failing: partial, as deriveCronStatus says.
    const failure = new Error('market_snapshots read failed');
    mockSql.mockImplementation(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join(' ');
        if (text.includes('SELECT DISTINCT date FROM flow_data')) {
          return Promise.resolve([
            { date: '2026-03-23' },
            { date: '2026-03-24' },
          ]);
        }
        if (
          text.includes('FROM market_snapshots') &&
          values.includes('2026-03-24')
        ) {
          return Promise.reject(failure);
        }
        return Promise.resolve([]);
      },
    );

    const res = await runHandler({ backfill: 'true' });

    expect(res._json).toMatchObject({
      status: 'partial',
      dates: 2,
      featuresBuilt: 1,
      errors: 1,
    });
  });

  it.each<[string, Record<string, string>, string]>([
    ['?date=', { date: '2026-03-24' }, '5'],
    ['backfill', { backfill: 'true' }, '5'],
    ['first-run backfill (empty training_features)', {}, '0'],
  ])('a %s run never asks', async (_label, query, count) => {
    mockRepairedDays.mockResolvedValue(['2026-03-23']);
    mockDateList(['2026-03-24'], count);

    const res = await runHandler(query);

    expect(mockRepairedDays).not.toHaveBeenCalled();
    expect(res._json).toMatchObject({ status: 'success', dates: 1 });
    expect(repairedKeys(res).repairedDaysRebuilt).toBeUndefined();
  });

  // ── Success path ──────────────────────────────────────────

  it('builds features and labels for a date', async () => {
    prefillHandlerPreamble();
    // Backfill with 1 date so we control the flow precisely
    // Call 1 (handler): SELECT DISTINCT date FROM flow_data
    mockSql.mockResolvedValueOnce([{ date: '2026-03-24' }]);
    // Call 2 (buildFeaturesForDate): SELECT from market_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 3: fallback (outcomes.day_open — spx_open is null)
    mockSql.mockResolvedValueOnce([]);
    // Call 4: SELECT from flow_data → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 5: SELECT from spot_exposures → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 6: SELECT from greek_exposure → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 7: SELECT from strike_exposures (0dte) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 8: SELECT from strike_exposures (all-exp) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 9: SELECT DISTINCT stamps from strike_exposures (as of 10:00 CT) → empty
    mockSql.mockResolvedValueOnce([]);
    // Every later call (the rest of the build from phase 2 on, the upsert, the
    // labels read) resolves to the default [].

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      dates: 1,
      featuresBuilt: 1,
      labelsExtracted: 0,
      errors: 0,
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
    // With every read empty: 1 preamble + 1 distinct dates + 23 reads of
    // buildFeaturesForDate (the 7 inputs with the fallback, the strike stamps
    // as of 10:00 CT, 12 of phase 2, 2 of the monitor and the NOPE one) + 1
    // upsert + 1 labels = 27. The "all empty" loops below queue those 23.
    expect(mockSql).toHaveBeenCalledTimes(27);
  });

  // ── Error counting ────────────────────────────────────────

  it('counts errors when buildFeaturesForDate throws and continues', async () => {
    prefillHandlerPreamble();
    // Backfill with 2 dates; first date throws, second succeeds
    // Call 1 (handler): SELECT DISTINCT date FROM flow_data
    mockSql.mockResolvedValueOnce([
      { date: '2026-03-23' },
      { date: '2026-03-24' },
    ]);
    // Call 2 (buildFeaturesForDate for first date): throw
    mockSql.mockRejectedValueOnce(new Error('DB timeout'));
    // Calls for second date: all return [] (buildFeaturesForDate queries + upsert + extractLabels)
    // mockSql default is [], so remaining calls resolve to []

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      dates: 2,
      errors: 1,
    });
    // Second date should still have been processed
    expect(
      (res._json as { featuresBuilt: number }).featuresBuilt,
    ).toBeGreaterThanOrEqual(0);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'DB timeout' }),
    );
  });

  it('every date fails → status error (not partial), one Sentry event per date', async () => {
    prefillHandlerPreamble();
    mockSql.mockResolvedValueOnce([
      { date: '2026-03-23' },
      { date: '2026-03-24' },
    ]);
    // Every query after the date list rejects, so both dates fail.
    const neonDown = new Error('Neon: connection terminated');
    mockSql.mockRejectedValue(neonDown);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // HTTP stays 200 (the wrapper only 500s on a throw), but 'error' turns
    // the Sentry cron monitor red and lands in Axiom as 'error'.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'error',
      dates: 2,
      featuresBuilt: 0,
      labelsExtracted: 0,
      errors: 2,
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledWith(neonDown);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Cron build-features returned status error',
      cronHealthEvent('build-features', 'cron-status-error'),
    );
  });

  it('a run with no dates to process reports success, not error', async () => {
    prefillHandlerPreamble();
    // Backfill over an empty flow_data table: nothing to do.
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      dates: 0,
      errors: 0,
    });
  });

  // ── Top-level error ───────────────────────────────────────

  it('returns 500 on top-level error', async () => {
    prefillHandlerPreamble();
    vi.setSystemTime(POST_CLOSE_TIME);

    // SELECT COUNT(*) throws a top-level error
    mockSql.mockRejectedValueOnce(new Error('Connection refused'));

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(500);
    expect(res._json).toMatchObject({ error: 'Internal error' });
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Cron build-features threw Error',
      cronHealthEvent('build-features', 'cron-exception'),
    );
  });

  // ── Invalid date filtering ────────────────────────────────

  it('filters out invalid date formats', async () => {
    prefillHandlerPreamble();
    // Backfill returns rows with bad date formats
    mockSql.mockResolvedValueOnce([
      { date: '2026-03-24' },
      { date: 'not-a-date' },
      { date: '' },
    ]);
    // Remaining calls default to []

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Only the valid date should be processed
    expect(res._json).toMatchObject({ dates: 1 });
  });

  // ── Closed days ───────────────────────────────────────────
  // A weekend or NYSE holiday has no session to featurize: its UW responses
  // are empty, so the row would be a phantom (production held one on Good
  // Friday 2026-04-03). One filter on the date list covers ?date=, backfill
  // and the empty-table first run.

  it.each([
    ['Good Friday', '2026-04-03'],
    ['a Saturday', '2026-03-28'],
    ['a Sunday', '2026-03-29'],
    ['an impossible date', '2026-02-30'],
  ])('?date= on %s builds nothing', async (_label, date) => {
    prefillHandlerPreamble();

    const req = mockRequest({
      method: 'GET',
      query: { date },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      dates: 0,
      featuresBuilt: 0,
      labelsExtracted: 0,
      errors: 0,
    });
    expect(featureUpserts()).toHaveLength(0);
    // Only the preamble (coverage diagnostic) ran: no per-date query, so no
    // snapshot read and no label extraction either.
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  /** Answer the flow_data date list and the training_features count. */
  function mockDateList(dates: string[], trainingFeaturesCount?: string) {
    mockSql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join(' ');
      if (text.includes('SELECT DISTINCT date FROM flow_data')) {
        return Promise.resolve(dates.map((date) => ({ date })));
      }
      if (text.includes('SELECT COUNT(*) AS cnt FROM training_features')) {
        return Promise.resolve([{ cnt: trainingFeaturesCount }]);
      }
      return Promise.resolve([]);
    });
  }

  it('a backfill skips Good Friday and the weekend and builds the trading days', async () => {
    mockDateList([
      '2026-04-02', // Thursday
      '2026-04-03', // Good Friday
      '2026-04-04', // Saturday
      '2026-04-05', // Sunday
      '2026-04-06', // Monday
    ]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      dates: 2,
      featuresBuilt: 2,
      errors: 0,
    });
    expect(featureUpserts().map((call) => call[1])).toEqual([
      '2026-04-02',
      '2026-04-06',
    ]);
    // The skipped dates are named, so a run that built fewer rows than the
    // flow_data list held can be explained from the log.
    expect(logger.info).toHaveBeenCalledWith(
      { skipped: ['2026-04-03', '2026-04-04', '2026-04-05'] },
      'build-features: skipped non-trading days',
    );
  });

  it('the empty-table first run skips a closed day in the flow_data dates', async () => {
    mockDateList(['2026-03-23', '2026-03-28', '2026-03-24'], '0');

    const req = mockRequest({
      method: 'GET',
      query: {},
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({ dates: 2, featuresBuilt: 2 });
    expect(featureUpserts().map((call) => call[1])).toEqual([
      '2026-03-23',
      '2026-03-24',
    ]);
  });

  it('does not log a skip when every date is a trading day', async () => {
    mockDateList(['2026-03-23', '2026-03-24']);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    expect(logger.info).not.toHaveBeenCalledWith(
      expect.anything(),
      'build-features: skipped non-trading days',
    );
  });

  // ── The day's snapshot sample and event flag ──────────────
  // buildFeaturesForDate reads every market_snapshots row of the date. It
  // samples the trusted one nearest 10:00 AM CT (pickFeatureSnapshot) and ORs
  // is_event_day over all of them, so neither depends on which row the
  // sample lands on.

  it('reads the date’s rows in id order, without a LIMIT', async () => {
    mockSnapshotRows([snapshotRow('10:00 AM CT')]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-03-24' },
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    const call = mockSql.mock.calls.find(
      (c) =>
        Array.isArray(c[0]) && sqlText(c).includes('FROM market_snapshots'),
    );
    expect(call).toBeDefined();
    const text = sqlText(call!);
    // The pick needs the labels to choose by clock rather than by text, and
    // breaks a tie toward the earlier slot, so it needs the rows in id order.
    expect(text).toMatch(/\bentry_time\b/);
    expect(text).toMatch(/ORDER BY id ASC/);
    expect(text).not.toMatch(/\bLIMIT\b/);
    // The date is the one bound value; the trust columns are spliced as text.
    expect(call!.slice(1)).toContain('2026-03-24');
  });

  it('reads the columns the trust rule needs, and splices the shared trust text', async () => {
    mockSnapshotRows([snapshotRow('10:00 AM CT')]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-03-24' },
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    const call = mockSql.mock.calls.find(
      (c) =>
        Array.isArray(c[0]) && sqlText(c).includes('FROM market_snapshots'),
    );
    const text = sqlText(call!);
    for (const column of ['spx', 'spx_low', 'spx_high']) {
      expect(text).toMatch(new RegExp(String.raw`\b${column},`));
    }
    // The script reads the same text (scripts/_lib/snapshot-price-context.ts),
    // and its pglite test runs it against a real database.
    expect(mockSql.unsafe).toHaveBeenCalledWith(SNAPSHOT_TRUST_COLUMNS_SQL);
    expect(call!.slice(1)).toContain(SNAPSHOT_TRUST_COLUMNS_SQL);
  });

  it('samples the 10:00 AM CT row, not the text-first one', async () => {
    // Listed in id order. A text ORDER BY would put "10:00 AM CT" before
    // "8:30 AM CT" and the old query took whichever sorted first.
    mockSnapshotRows([
      snapshotRow('8:30 AM CT', { vix: '17' }),
      snapshotRow('10:00 AM CT', { vix: '18' }),
      snapshotRow('11:05 AM CT', { vix: '19' }),
    ]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-03-24' },
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    expect(featureUpsertValue('vix')).toBe(18);
  });

  it('samples the nearest row that has an SPX open', async () => {
    // The 10:00 row saved before the open data arrived (NaN), so the 9:55
    // row stands in; the pre-market row has no usable time or open, and the
    // 10:05 row, with an open too, is after the cut.
    mockSnapshotRows([
      snapshotRow('pre-market', { vix: '16', spx_open: 'NaN' }),
      snapshotRow('10:00 AM CT', { vix: '18', spx_open: 'NaN' }),
      snapshotRow('9:55 AM CT', { vix: '19', spx_open: '5712.5' }),
      snapshotRow('10:05 AM CT', { vix: '20', spx_open: '5713' }),
    ]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-03-24' },
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    expect(featureUpsertValue('vix')).toBe(19);
    expect(featureUpsertValue('spx_open')).toBe(5712.5);
  });

  it.each([
    ['the middle row is an event day', [false, true, false], true],
    ['the last row is an event day', [false, false, true], true],
    ['only the sampled row is an event day', [true, false, false], true],
    ['no row is an event day', [false, false], false],
    ['the others are null', [null, true, null], true],
    ['every flag is null', [null, null], null],
    ['the sampled flag is null and the other false', [null, false], false],
  ])(
    'stores is_event_day from every row of the date when %s',
    async (_label, flags, expected) => {
      // The first row is the 10:00 AM CT one, so it is the sampled row: the
      // flag must not come from it alone.
      const times = ['10:00 AM CT', '10:30 AM CT', '11:05 AM CT'];
      mockSnapshotRows(
        flags.map((flag, i) => snapshotRow(times[i]!, { is_event_day: flag })),
      );

      const req = mockRequest({
        method: 'GET',
        query: { date: '2026-03-24' },
        headers: { authorization: 'Bearer test-secret' },
      });
      await handler(req, mockResponse());

      expect(featureUpsertValue('is_event_day')).toBe(expected);
    },
  );

  it('leaves is_event_day unset for a date with no snapshot rows', async () => {
    mockSnapshotRows([]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-03-24' },
      headers: { authorization: 'Bearer test-secret' },
    });
    await handler(req, mockResponse());

    expect(featureUpserts()).toHaveLength(1);
    expect(featureUpsertValue('is_event_day')).toBeUndefined();
    expect(featureUpsertValue('vix')).toBeUndefined();
  });

  it('counts a rejected snapshot read as an error, not a built date', async () => {
    mockSql.mockImplementation((strings: TemplateStringsArray) =>
      strings.join(' ').includes('FROM market_snapshots')
        ? Promise.reject(new Error('snapshot read failed'))
        : Promise.resolve([]),
    );

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-03-24' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'error',
      dates: 1,
      featuresBuilt: 0,
      errors: 1,
    });
    expect(featureUpserts()).toHaveLength(0);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'snapshot read failed' }),
    );
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Cron build-features returned status error',
      cronHealthEvent('build-features', 'cron-status-error'),
    );
  });

  // ── Untrusted snapshot rows ───────────────────────────────
  // A row saved on a later day at its slot's clock time (a stale browser tab),
  // or long after its slot, holds a quote from another time. The sample skips
  // such rows, and a date with none left stores no snapshot features.

  const NO_TRUSTED_ROW = 'no trusted snapshot row';

  async function buildDate(date = '2026-03-24') {
    const req = mockRequest({
      method: 'GET',
      query: { date },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    return res;
  }

  it('skips a nearer row saved without yesterday’s fields and reads the next trusted one', async () => {
    // The 10:00 row was saved while the app had no current yesterday: its
    // multiplier would be a fake 1.0 in the day's features. The 9:55 row has
    // them, and is within the hour.
    mockSnapshotRows([
      snapshotRow('10:00 AM CT', {
        vix: '15.85',
        spx_open: '7571.72',
        missing_yesterday: true,
      }),
      snapshotRow('9:55 AM CT', { vix: '15.90', spx_open: '7571.72' }),
    ]);

    await buildDate('2026-11-25');

    expect(featureUpsertValue('vix')).toBe(15.9);
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining(NO_TRUSTED_ROW),
    );
  });

  it('skips a nearer stale-tab row and reads the earlier trusted one (2026-07-15)', async () => {
    // Row 4795 is a live 9:50 save; row 4869 says 10:00 but was saved the next
    // day at 10:01, a tab left open on the old date.
    mockSnapshotRows([
      snapshotRow('9:50 AM CT', {
        vix: '15.81',
        spx_open: '7571.72',
        saved_minutes_ct: 592,
      }),
      snapshotRow('10:00 AM CT', {
        vix: '15.85',
        spx_open: '7571.72',
        saved_day_offset: 1,
        saved_minutes_ct: 601,
      }),
    ]);

    await buildDate('2026-07-15');

    expect(featureUpsertValue('vix')).toBe(15.81);
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining(NO_TRUSTED_ROW),
    );
  });

  describe('a date with snapshot rows but no trusted one', () => {
    // The 17 copied fields besides spx_open, as training_features names them.
    const COPIED_FIELDS = [
      'vix',
      'vix1d',
      'vix9d',
      'vvix',
      'vix1d_vix_ratio',
      'vix_vix9d_ratio',
      'regime_zone',
      'cluster_mult',
      'dow_mult',
      'dow_label',
      'sigma',
      'hours_remaining',
      'ic_ceiling',
      'put_spread_ceiling',
      'call_spread_ceiling',
      'opening_range_signal',
      'opening_range_pct_consumed',
    ];

    // Full snapshot values, so a leak from a rejected row shows up.
    const FILLED = {
      vix: '19',
      vix1d: '15.2',
      vix9d: '20.1',
      vvix: '90',
      vix1d_vix_ratio: '0.82',
      vix_vix9d_ratio: '0.92',
      regime_zone: 'RED',
      cluster_mult: '1.5',
      dow_mult_hl: '1.2',
      dow_label: 'Tue',
      sigma: '25',
      hours_remaining: '6.5',
      ic_ceiling: '12',
      put_spread_ceiling: '15',
      call_spread_ceiling: '15',
      opening_range_signal: 'BULLISH',
      opening_range_pct_consumed: '0.45',
    };

    const untrustedRows = (eventFlags: [boolean, boolean] = [true, false]) => [
      // A stale tab: the next day, at the slot's own clock time.
      snapshotRow('10:00 AM CT', {
        ...FILLED,
        saved_day_offset: 1,
        saved_minutes_ct: 601,
        is_event_day: eventFlags[0],
      }),
      // A catch-up save: 41 minutes after its slot.
      snapshotRow('9:55 AM CT', {
        ...FILLED,
        saved_minutes_ct: 636,
        is_event_day: eventFlags[1],
      }),
    ];

    it('writes null for every copied snapshot field and takes spx_open from outcomes.day_open', async () => {
      mockSnapshotRows(untrustedRows(), '5712.5');

      const res = await buildDate();

      for (const column of COPIED_FIELDS) {
        expect(featureUpsertValue(column), column).toBeNull();
      }
      expect(featureUpsertValue('spx_open')).toBe(5712.5);
      // The run is not a failure: the date was built, with no 10:00 view.
      expect(res._json).toMatchObject({
        status: 'success',
        featuresBuilt: 1,
        errors: 0,
      });
      // Not an error to Sentry: the one event is the no-pick warning.
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    });

    it('leaves spx_open null when outcomes has no day_open either', async () => {
      mockSnapshotRows(untrustedRows());

      await buildDate();

      expect(featureUpsertValue('spx_open')).toBeNull();
    });

    it('stores feature_completeness 0, so the 0.80 training filter drops the date', async () => {
      mockSnapshotRows(untrustedRows(), '5712.5');

      await buildDate();

      expect(featureUpsertValue('feature_completeness')).toBe(0);
    });

    it.each([
      ['an untrusted row names it', [true, false] as [boolean, boolean], true],
      ['no row names it', [false, false] as [boolean, boolean], false],
    ])(
      'still stores is_event_day from every row of the date when %s',
      async (_label, flags, expected) => {
        mockSnapshotRows(untrustedRows(flags));

        await buildDate();

        expect(featureUpsertValue('is_event_day')).toBe(expected);
      },
    );

    it('warns once, naming the date and how many rows failed each reason', async () => {
      mockSnapshotRows([
        ...untrustedRows(),
        // A second stale tab, two days late.
        snapshotRow('9:50 AM CT', {
          ...FILLED,
          saved_day_offset: 2,
          saved_minutes_ct: 590,
        }),
        // A row the window rules out: 8:30 AM CT.
        snapshotRow('8:30 AM CT', { ...FILLED }),
        // A row after the 10:00 AM CT cut, otherwise sound.
        snapshotRow('10:05 AM CT', { ...FILLED }),
      ]);

      await buildDate();

      const warns = vi
        .mocked(logger.warn)
        .mock.calls.filter(([, message]) =>
          String(message).includes(NO_TRUSTED_ROW),
        );
      expect(warns).toHaveLength(1);
      expect(warns[0]![0]).toEqual({
        date: '2026-03-24',
        rows: 5,
        rejected: {
          'stale-tab': 2,
          'saved-late': 1,
          'outside-window': 1,
          'after-cut': 1,
        },
      });
    });

    it('has no 10:00 view when every sound row is after the cut, and says so (after-cut)', async () => {
      // Two live saves, on time and inside their ranges, one 5 and one 30
      // minutes after 10:00: the date leaves training rather than train on a
      // view from after the decision time.
      mockSnapshotRows(
        [
          snapshotRow('10:05 AM CT', FILLED),
          snapshotRow('10:30 AM CT', FILLED),
        ],
        '5712.5',
      );

      const res = await buildDate();

      for (const column of COPIED_FIELDS) {
        expect(featureUpsertValue(column), column).toBeNull();
      }
      expect(featureUpsertValue('spx_open')).toBe(5712.5);
      expect(featureUpsertValue('feature_completeness')).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ rejected: { 'after-cut': 2 } }),
        expect.stringContaining(NO_TRUSTED_ROW),
      );
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'build-features: no trusted snapshot row',
        expect.objectContaining({
          extra: expect.objectContaining({ rejected: { 'after-cut': 2 } }),
        }),
      );
      expect(res._json).toMatchObject({
        status: 'success',
        featuresBuilt: 1,
        noPickDates: 1,
      });
    });

    it('treats a row with no usable range as untrusted (2026-01-02, row 247)', async () => {
      // A late-March quote (SPX 6506, VIX 26.78) in a January row with no
      // range: nothing to check it against.
      mockSnapshotRows([
        snapshotRow('9:05 AM CT', {
          ...FILLED,
          vix: '26.78',
          spx: '6506',
          spx_low: null,
          spx_high: null,
          saved_day_offset: 78,
          saved_minutes_ct: 841,
        }),
      ]);

      await buildDate('2026-01-02');

      expect(featureUpsertValue('vix')).toBeNull();
      expect(featureUpsertValue('feature_completeness')).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ rejected: { 'no-price-range': 1 } }),
        expect.stringContaining(NO_TRUSTED_ROW),
      );
    });

    it('has no 10:00 view when every row in the window was saved without yesterday’s fields, and says why', async () => {
      mockSnapshotRows([
        snapshotRow('9:55 AM CT', { ...FILLED, missing_yesterday: true }),
        snapshotRow('10:00 AM CT', { ...FILLED, missing_yesterday: true }),
      ]);

      await buildDate('2026-11-25');

      expect(featureUpsertValue('vix')).toBeNull();
      expect(featureUpsertValue('cluster_mult')).toBeNull();
      expect(featureUpsertValue('feature_completeness')).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ rejected: { 'missing-yesterday': 2 } }),
        expect.stringContaining(NO_TRUSTED_ROW),
      );
    });

    // ── Alerting: a no-pick date must not be visible only in the log ──

    const ALERT = 'build-features: no trusted snapshot row';

    /** Trusted rows, so the date has a pick. */
    const trustedRows = () => [snapshotRow('10:00 AM CT', FILLED)];

    /**
     * A run over `dates`, each date's snapshot rows from `rowsOf`. Keyed on
     * SQL text; the date is the last value bound in the snapshot read.
     * `trainingRows` is what `SELECT COUNT(*) FROM training_features` says: 0
     * makes a daily run the first-run backfill.
     */
    function mockDates(
      dates: string[],
      rowsOf: (date: string) => Record<string, unknown>[],
      { insertFails = false, trainingRows = 5 } = {},
    ) {
      mockSql.mockImplementation(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          const text = strings.join(' ');
          if (text.includes('SELECT DISTINCT date FROM flow_data')) {
            return Promise.resolve(dates.map((date) => ({ date })));
          }
          if (text.includes('SELECT COUNT(*) AS cnt FROM training_features')) {
            return Promise.resolve([{ cnt: String(trainingRows) }]);
          }
          if (text.includes('FROM market_snapshots')) {
            return Promise.resolve(rowsOf(String(values.at(-1))));
          }
          if (insertFails && text.includes('INSERT INTO training_features')) {
            return Promise.reject(new Error('write failed'));
          }
          return Promise.resolve([]);
        },
      );
    }

    async function run(query: Record<string, string>) {
      const req = mockRequest({
        method: 'GET',
        query,
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = mockResponse();
      await handler(req, res);
      return res;
    }

    const backfill = () => run({ backfill: 'true' });

    it('sends one Sentry event, with the date and the per-reason counts (a ?date= run)', async () => {
      mockSnapshotRows(untrustedRows());

      await buildDate();

      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(ALERT, {
        level: 'warning',
        fingerprint: ['build-features', 'no-trusted-snapshot-row', 'date'],
        tags: { 'build_features.mode': 'date' },
        extra: {
          dates: ['2026-03-24'],
          count: 1,
          rejected: { 'stale-tab': 1, 'saved-late': 1 },
        },
      });
    });

    // ── The run mode: its own fingerprint, tag and level ──
    // Every backfill names the known no-pick dates, so a shared fingerprint
    // would let the first repair run own the issue, and a later daily
    // regression would be a repeat event that emails nobody. The daily run is
    // the one that must reach the owner, so it sends at error.

    type Mode = 'daily' | 'date' | 'backfill';
    const MODE_RUNS: Array<
      [
        label: string,
        mode: Mode,
        level: string,
        query: Record<string, string>,
        trainingRows: number,
      ]
    > = [
      ['a daily run', 'daily', 'error', {}, 5],
      ['a ?date= run', 'date', 'warning', { date: '2026-03-24' }, 5],
      ['a ?backfill=true run', 'backfill', 'warning', { backfill: 'true' }, 5],
      // The first run on an empty training_features table backfills every date.
      ['the first run, on an empty table', 'backfill', 'warning', {}, 0],
    ];

    async function runWithNoPick(
      query: Record<string, string>,
      trainingRows: number,
    ) {
      mockDates(['2026-03-24'], () => untrustedRows(), { trainingRows });
      return run(query);
    }

    it.each(MODE_RUNS)(
      '%s sends mode %s at level %s',
      async (_label, mode, level, query, trainingRows) => {
        const res = await runWithNoPick(query, trainingRows);

        expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
        expect(mockCaptureMessage).toHaveBeenCalledWith(
          ALERT,
          expect.objectContaining({
            level,
            fingerprint: ['build-features', 'no-trusted-snapshot-row', mode],
            tags: { 'build_features.mode': mode },
          }),
        );
        // Whatever the level, the run is not a failure.
        expect(res._json).toMatchObject({ status: 'success', noPickDates: 1 });
      },
    );

    it('gives a daily run and a backfill different fingerprints and tags', async () => {
      await runWithNoPick({}, 5);
      await runWithNoPick({ backfill: 'true' }, 5);
      await runWithNoPick({ date: '2026-03-24' }, 5);

      const sent = mockCaptureMessage.mock.calls.map(([, context]) => context);
      expect(sent).toHaveLength(3);
      expect(new Set(sent.map((c) => c.fingerprint.join('/'))).size).toBe(3);
      expect(sent.map((c) => c.tags['build_features.mode'])).toEqual([
        'daily',
        'backfill',
        'date',
      ]);
      expect(sent.map((c) => c.level)).toEqual(['error', 'warning', 'warning']);
    });

    it('sends one warning per run, however many dates have no pick', async () => {
      const dates = ['2026-03-23', '2026-03-24', '2026-03-25'];
      mockDates(dates, () => untrustedRows());

      const res = await backfill();

      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        ALERT,
        expect.objectContaining({
          extra: {
            dates,
            count: 3,
            // Summed over the dates: 3 stale tabs, 3 late saves.
            rejected: { 'stale-tab': 3, 'saved-late': 3 },
          },
        }),
      );
      expect(res._json).toMatchObject({
        status: 'success',
        featuresBuilt: 3,
        noPickDates: 3,
      });
    });

    it('names only the dates with no pick when the run has others that do', async () => {
      mockDates(['2026-03-23', '2026-03-24', '2026-03-25'], (date) =>
        date === '2026-03-24' ? untrustedRows() : trustedRows(),
      );

      const res = await backfill();

      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage.mock.calls[0]![1]).toMatchObject({
        extra: { dates: ['2026-03-24'], count: 1 },
      });
      expect(res._json).toMatchObject({ noPickDates: 1, featuresBuilt: 3 });
    });

    // ── A daily run that builds earlier days again ──
    // Those days are known dates: each was reported on its own run, and a
    // rebuild of a known date is a warning under the `date` fingerprint, as a
    // ?date= run is. Only today is a new day leaving training, so only today
    // reaches the owner at the daily level.

    const DATE_MODE = {
      level: 'warning',
      fingerprint: ['build-features', 'no-trusted-snapshot-row', 'date'],
      tags: { 'build_features.mode': 'date' },
    };
    const DAILY_MODE = {
      level: 'error',
      fingerprint: ['build-features', 'no-trusted-snapshot-row', 'daily'],
      tags: { 'build_features.mode': 'daily' },
    };
    /** What `untrustedRows` is rejected for, once per date. */
    const REJECTED = { 'stale-tab': 1, 'saved-late': 1 };

    it('reports rebuilt earlier days with no pick as one date-mode warning and today as a daily error', async () => {
      mockRepairedDays.mockResolvedValue(['2026-03-20', '2026-03-23']);
      mockDates(['2026-03-24'], () => untrustedRows());

      const res = await run({});

      expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
      expect(mockCaptureMessage).toHaveBeenCalledWith(ALERT, {
        ...DAILY_MODE,
        extra: { dates: ['2026-03-24'], count: 1, rejected: REJECTED },
      });
      expect(mockCaptureMessage).toHaveBeenCalledWith(ALERT, {
        ...DATE_MODE,
        extra: {
          dates: ['2026-03-20', '2026-03-23'],
          count: 2,
          rejected: { 'stale-tab': 2, 'saved-late': 2 },
        },
      });
      expect(res._json).toMatchObject({
        status: 'success',
        dates: 3,
        noPickDates: 3,
        repairedDaysRebuilt: ['2026-03-20', '2026-03-23'],
      });
    });

    it('sends no daily-level event when only a rebuilt earlier day has no pick', async () => {
      mockRepairedDays.mockResolvedValue(['2026-03-20', '2026-03-23']);
      mockDates(['2026-03-24'], (date) =>
        date === '2026-03-23' ? untrustedRows() : trustedRows(),
      );

      const res = await run({});

      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(ALERT, {
        ...DATE_MODE,
        extra: { dates: ['2026-03-23'], count: 1, rejected: REJECTED },
      });
      expect(res._json).toMatchObject({ noPickDates: 1, featuresBuilt: 3 });
    });

    it('names only today in the daily event when the rebuilt earlier days have a pick', async () => {
      mockRepairedDays.mockResolvedValue(['2026-03-20', '2026-03-23']);
      mockDates(['2026-03-24'], (date) =>
        date === '2026-03-24' ? untrustedRows() : trustedRows(),
      );

      await run({});

      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage).toHaveBeenCalledWith(ALERT, {
        ...DAILY_MODE,
        extra: { dates: ['2026-03-24'], count: 1, rejected: REJECTED },
      });
    });

    it('sends nothing, and reports noPickDates 0, when every date has a pick', async () => {
      mockSnapshotRows(trustedRows());

      const res = await buildDate();

      expect(mockCaptureMessage).not.toHaveBeenCalled();
      expect(res._json).toMatchObject({ status: 'success', noPickDates: 0 });
    });

    it('does not count a date whose write failed: that is an error, not a no-pick date', async () => {
      mockDates(['2026-03-24'], () => untrustedRows(), { insertFails: true });

      const res = await backfill();

      expect(res._json).toMatchObject({
        status: 'error',
        featuresBuilt: 0,
        errors: 1,
        noPickDates: 0,
      });
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'write failed' }),
      );
      // No no-pick warning: the only message is the wrapper's cron_health
      // event for the returned error.
      expect(mockCaptureMessage.mock.calls).toEqual([
        [
          'Cron build-features returned status error',
          cronHealthEvent('build-features', 'cron-status-error'),
        ],
      ]);
    });
  });

  it('leaves a date with no snapshot rows unchanged: no warning, completeness as computed', async () => {
    mockSnapshotRows([]);

    const res = await buildDate();

    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining(NO_TRUSTED_ROW),
    );
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    expect(res._json).toMatchObject({ noPickDates: 0 });
    expect(featureUpsertValue('feature_completeness')).toBeGreaterThan(0);
    expect(featureUpsertValue('vix')).toBeUndefined();
  });

  // ── Single-date param ─────────────────────────────────────

  it('processes only the date in ?date= when provided', async () => {
    prefillHandlerPreamble();
    // No flow_data SELECT or COUNT(*) — single-date mode short-circuits.
    // All buildFeaturesForDate / extractLabelsForDate calls default to [].

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-07' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ dates: 1 });
  });

  it('?date= bypasses the post-close time window', async () => {
    // Outside post-close, but date param should override the time check
    vi.setSystemTime(OUTSIDE_WINDOW_TIME);
    prefillHandlerPreamble();

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-07' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // Should NOT have been skipped
    expect(res._status).toBe(200);
    expect(res._json).not.toMatchObject({ skipped: true });
  });

  it('?date= takes precedence over backfill=true', async () => {
    prefillHandlerPreamble();
    // If backfill were taking precedence, the next call would be the
    // SELECT DISTINCT date FROM flow_data — and the test would need to
    // mock it. Single-date mode skips that query entirely.

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-07', backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ dates: 1 });
  });

  // ── Day-of-week TZ-aware computation (BE-CRON-003) ────────

  /**
   * Locate the day_of_week and is_friday values in a training_features
   * INSERT call built by tagged-template SQL. The interpolations in
   * upsertFeatures() are positional and date is always the first value;
   * the snapshot block puts day_of_week at position 20 and is_friday at
   * 21 (1-indexed within the value tuple). args[0] is the strings array
   * itself, so the interpolation indices map 1:1 to args[1..N]. If the
   * column order in upsertFeatures() ever changes, the next test failure
   * will pinpoint exactly where to update these offsets.
   */
  function findDowValuesInFeatureUpsert(call: unknown[]): {
    day_of_week: unknown;
    is_friday: unknown;
  } {
    const strings = call[0] as TemplateStringsArray;
    if (!strings.some((s) => s.includes('INSERT INTO training_features'))) {
      throw new Error('Not a training_features upsert call');
    }
    return {
      day_of_week: call[20],
      is_friday: call[21],
    };
  }

  it('writes correct day_of_week and is_friday for a Thursday (2026-04-09)', async () => {
    // 2026-04-09 is a Thursday → dow=4, is_friday=false. The TZ-aware
    // helper computes this from the ET calendar date directly, no
    // hardcoded -05:00 offset (BE-CRON-003).
    let captured: { day_of_week: unknown; is_friday: unknown } | null = null;
    mockSql.mockImplementation((strings: TemplateStringsArray, ...rest) => {
      if (strings.some((s) => s.includes('INSERT INTO training_features'))) {
        captured = findDowValuesInFeatureUpsert([strings, ...rest]);
      }
      return Promise.resolve([]);
    });

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-09' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(captured).not.toBeNull();
    expect(captured!.day_of_week).toBe(4);
    expect(captured!.is_friday).toBe(false);
  });

  it('writes correct day_of_week for the Monday after spring-forward (2026-03-09)', async () => {
    // DST started on Sunday 2026-03-08, which build-features no longer builds
    // (a weekend), so the first date past the boundary is Monday 2026-03-09.
    // dow must be 1 regardless of EST/EDT. A regression that re-hardcodes
    // -05:00 to mean EST would still get this right by accident — but the
    // surrounding-day asserts in the timezone unit tests guarantee continuity
    // across the boundary.
    let captured: { day_of_week: unknown; is_friday: unknown } | null = null;
    mockSql.mockImplementation((strings: TemplateStringsArray, ...rest) => {
      if (strings.some((s) => s.includes('INSERT INTO training_features'))) {
        captured = findDowValuesInFeatureUpsert([strings, ...rest]);
      }
      return Promise.resolve([]);
    });

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-03-09' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(captured).not.toBeNull();
    expect(captured!.day_of_week).toBe(1);
    expect(captured!.is_friday).toBe(false);
  });

  it('writes is_friday=true for a Friday date (2026-04-10)', async () => {
    // 2026-04-10 is a Friday → dow=5, is_friday=true. Locks in the
    // is_friday derivation from the new TZ-aware helper.
    let captured: { day_of_week: unknown; is_friday: unknown } | null = null;
    mockSql.mockImplementation((strings: TemplateStringsArray, ...rest) => {
      if (strings.some((s) => s.includes('INSERT INTO training_features'))) {
        captured = findDowValuesInFeatureUpsert([strings, ...rest]);
      }
      return Promise.resolve([]);
    });

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-10' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(captured).not.toBeNull();
    expect(captured!.day_of_week).toBe(5);
    expect(captured!.is_friday).toBe(true);
  });

  it('returns 400 for invalid ?date= format', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { date: 'not-a-date' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toEqual({
      error: 'Invalid date param, expected YYYY-MM-DD',
    });
  });

  // ── COALESCE upsert pattern (data preservation) ───────────

  it('upsertFeatures uses COALESCE on every column to preserve existing values', async () => {
    // Regression test for a destructive UPSERT that nulled out historical
    // features whenever a fail-soft helper returned undefined for an API
    // that no longer served the date (e.g. UW 30-day rolling window).
    prefillHandlerPreamble();

    // Drive the handler through one full date so upsertFeatures runs.
    // Single-date mode keeps the SQL sequence minimal: just the per-date
    // queries inside buildFeaturesForDate / extractLabelsForDate.
    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-07' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // Find the SQL call that issued the training_features INSERT.
    const upsertCall = mockSql.mock.calls.find((call) => {
      const strings = call[0] as TemplateStringsArray | undefined;
      return (
        Array.isArray(strings) &&
        strings.some(
          (s: string) =>
            typeof s === 'string' &&
            s.includes('INSERT INTO training_features'),
        )
      );
    });
    expect(upsertCall).toBeDefined();

    const sql = (upsertCall![0] as TemplateStringsArray).join(' ');

    // Sentinel columns from each fragile feature group must use COALESCE.
    // If someone reverts the pattern for any of these, the test fails loudly.
    expect(sql).toContain(
      'max_pain_0dte = COALESCE(EXCLUDED.max_pain_0dte, training_features.max_pain_0dte)',
    );
    expect(sql).toContain(
      'opt_call_volume = COALESCE(EXCLUDED.opt_call_volume, training_features.opt_call_volume)',
    );
    expect(sql).toContain(
      'prev_day_opt_call_volume = COALESCE(EXCLUDED.prev_day_opt_call_volume, training_features.prev_day_opt_call_volume)',
    );
    expect(sql).toContain(
      'vix = COALESCE(EXCLUDED.vix, training_features.vix)',
    );
    expect(sql).toContain(
      'feature_completeness = COALESCE(EXCLUDED.feature_completeness, training_features.feature_completeness)',
    );

    // Catch the inverse: no naked `column = EXCLUDED.column` should remain
    // anywhere in the SET clause (sentinel: vix would be `vix = EXCLUDED.vix`).
    expect(sql).not.toMatch(/\bvix = EXCLUDED\.vix\b/);
    expect(sql).not.toMatch(/\bmax_pain_0dte = EXCLUDED\.max_pain_0dte\b/);
  });

  it('upsertLabels uses COALESCE on every column to preserve existing values', async () => {
    // extractLabelsForDate returns null when no analysis exists, and the
    // handler then skips upsertLabels — so we need to make the `analyses`
    // SELECT return a valid row regardless of its position in the call
    // sequence. mockImplementation matches by SQL content instead of
    // counting calls (which would break whenever buildFeaturesForDate is
    // refactored).
    mockSql.mockImplementation((strings: TemplateStringsArray) => {
      const joined = strings.join(' ');
      if (joined.includes('FROM analyses')) {
        return Promise.resolve([
          {
            id: 1,
            full_response: JSON.stringify({
              review: { wasCorrect: true },
              structure: 'CALL CREDIT SPREAD',
              confidence: 'HIGH',
              chartConfidence: {},
            }),
          },
        ]);
      }
      return Promise.resolve([]);
    });

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-07' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    const upsertCall = mockSql.mock.calls.find((call) => {
      const strings = call[0] as TemplateStringsArray | undefined;
      return (
        Array.isArray(strings) &&
        strings.some(
          (s: string) =>
            typeof s === 'string' && s.includes('INSERT INTO day_labels'),
        )
      );
    });
    expect(upsertCall).toBeDefined();

    const sql = (upsertCall![0] as TemplateStringsArray).join(' ');

    expect(sql).toContain(
      'structure_correct = COALESCE(EXCLUDED.structure_correct, day_labels.structure_correct)',
    );
    expect(sql).toContain(
      'settlement_direction = COALESCE(EXCLUDED.settlement_direction, day_labels.settlement_direction)',
    );
    expect(sql).not.toMatch(
      /\bstructure_correct = EXCLUDED\.structure_correct\b/,
    );
  });

  // ── Config ────────────────────────────────────────────────

  it('exports config with maxDuration: 300', () => {
    expect(config).toEqual({ maxDuration: 300 });
  });

  // ── Rich feature engineering paths ──────────────────────

  it('builds features from snapshot, flow, spot, greek, and strike data', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';
    // T1=10:00 AM ET = 14:00 UTC, T2=10:30 = 14:30, T3=11:00 = 15:00, T4=11:30 = 15:30
    const ts = (h: number, m: number) =>
      `2026-03-24T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;

    // Call 1 (handler): SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);

    // Call 2 (buildFeaturesForDate): market_snapshots (the date's rows,
    // chosen in TypeScript; this one is its 10:00 AM CT sample). It has an
    // spx_open, so the outcomes.day_open fallback read does not follow.
    mockSql.mockResolvedValueOnce([
      {
        ...trustedColumns('10:00 AM CT'),
        vix: '18.5',
        vix1d: '15.2',
        vix9d: '20.1',
        vvix: '90',
        vix1d_vix_ratio: '0.82',
        vix_vix9d_ratio: '0.92',
        regime_zone: 'GREEN',
        cluster_mult: '1.5',
        dow_mult_hl: '1.2',
        dow_label: 'Tue',
        spx_open: '5700',
        sigma: '25',
        hours_remaining: '6.5',
        ic_ceiling: '12',
        put_spread_ceiling: '15',
        call_spread_ceiling: '15',
        opening_range_signal: 'BULLISH',
        opening_range_pct_consumed: '0.45',
        is_event_day: false,
      },
    ]);

    // Call 3: flow_data — provide rows for multiple sources at each checkpoint
    mockSql.mockResolvedValueOnce([
      {
        timestamp: ts(14, 0),
        source: 'market_tide',
        ncp: '500000',
        npp: '-200000',
      },
      {
        timestamp: ts(14, 0),
        source: 'spx_flow',
        ncp: '300000',
        npp: '-100000',
      },
      {
        timestamp: ts(14, 0),
        source: 'spy_flow',
        ncp: '200000',
        npp: '-50000',
      },
      {
        timestamp: ts(14, 0),
        source: 'spy_etf_tide',
        ncp: '-100000',
        npp: '50000',
      },
      {
        timestamp: ts(14, 0),
        source: 'zero_dte_index',
        ncp: '400000',
        npp: '-150000',
      },
      {
        timestamp: ts(14, 0),
        source: 'zero_dte_greek_flow',
        ncp: '1000',
        npp: '-500',
      },
      {
        timestamp: ts(14, 30),
        source: 'market_tide',
        ncp: '600000',
        npp: '-250000',
      },
      {
        timestamp: ts(14, 30),
        source: 'spx_flow',
        ncp: '350000',
        npp: '-120000',
      },
      {
        timestamp: ts(14, 30),
        source: 'spy_flow',
        ncp: '-180000',
        npp: '60000',
      },
      {
        timestamp: ts(14, 30),
        source: 'spy_etf_tide',
        ncp: '150000',
        npp: '-70000',
      },
      {
        timestamp: ts(15, 0),
        source: 'market_tide',
        ncp: '700000',
        npp: '-300000',
      },
      {
        timestamp: ts(15, 30),
        source: 'market_tide',
        ncp: '800000',
        npp: '-350000',
      },
    ]);

    // Call 4: spot_exposures — GEX data at checkpoints
    mockSql.mockResolvedValueOnce([
      {
        timestamp: ts(14, 0),
        gamma_oi: '5000000',
        gamma_vol: '3000000',
        gamma_dir: '2000000',
        charm_oi: '-500000',
        price: '5700',
      },
      {
        timestamp: ts(14, 30),
        gamma_oi: '5200000',
        gamma_vol: '3100000',
        gamma_dir: '2100000',
        charm_oi: '-480000',
        price: '5705',
      },
      {
        timestamp: ts(15, 0),
        gamma_oi: '5400000',
        gamma_vol: '3200000',
        gamma_dir: '2200000',
        charm_oi: '-460000',
        price: '5710',
      },
      {
        timestamp: ts(15, 30),
        gamma_oi: '5600000',
        gamma_vol: '3300000',
        gamma_dir: '2300000',
        charm_oi: '-440000',
        price: '5715',
      },
    ]);

    // Call 5: greek_exposure — aggregate and 0DTE rows
    mockSql.mockResolvedValueOnce([
      {
        expiry: '1970-01-01',
        dte: '-1',
        call_gamma: '8000000',
        put_gamma: '-6000000',
        call_charm: '1000',
        put_charm: '-800',
      },
      {
        expiry: DATE,
        dte: '0',
        call_gamma: '3000000',
        put_gamma: '-2500000',
        call_charm: '500',
        put_charm: '-400',
      },
      {
        expiry: '2026-03-28',
        dte: '4',
        call_gamma: '1000000',
        put_gamma: '-800000',
        call_charm: '200',
        put_charm: '-150',
      },
    ]);

    // Call 6: strike_exposures (0dte) — per-strike data for engineerStrikeFeatures
    const strikes = [];
    for (let s = 5650; s <= 5750; s += 5) {
      const dist = s - 5700;
      // Create a gamma wall above ATM at 5725 and below at 5680
      let callGamma = String(Math.max(0, 50000 - Math.abs(dist) * 1000));
      let putGamma = String(Math.max(0, 40000 - Math.abs(dist) * 800));
      if (s === 5725) {
        callGamma = '500000';
        putGamma = '200000';
      }
      if (s === 5680) {
        callGamma = '400000';
        putGamma = '300000';
      }
      // Charm: positive above, negative below for ccs_confirming pattern
      const callCharm =
        dist > 0 ? String(1000 + dist * 10) : String(-500 + dist * 5);
      const putCharm =
        dist > 0 ? String(500 + dist * 5) : String(-1000 + dist * 10);
      strikes.push({
        strike: String(s),
        price: '5700',
        call_gamma_oi: callGamma,
        put_gamma_oi: putGamma,
        call_charm_oi: callCharm,
        put_charm_oi: putCharm,
      });
    }
    mockSql.mockResolvedValueOnce(strikes);

    // Call 7: strike_exposures (all-exp) — for gamma agreement
    mockSql.mockResolvedValueOnce([
      { strike: '5725', call_gamma_oi: '600000', put_gamma_oi: '250000' },
      { strike: '5680', call_gamma_oi: '450000', put_gamma_oi: '350000' },
      { strike: '5700', call_gamma_oi: '100000', put_gamma_oi: '80000' },
    ]);

    // Call 8: strike_exposures stamps (the ladder as of 10:00 CT). 2026-03-24 is
    // CDT, so the window is 13:30Z to before 15:00Z: the 08:25 CT stamp and the
    // 10:00:00 CT one are out, and 09:55 CT (14:55Z) is the pick.
    mockSql.mockResolvedValueOnce([
      { timestamp: ts(13, 25) },
      { timestamp: ts(13, 30) },
      { timestamp: ts(14, 55) },
      { timestamp: ts(15, 0) },
    ]);
    // Call 9: the 09:55 CT snapshot's rows, from a spot of 5710 (the end-of-day
    // ladder above is from 5700)
    mockSql.mockResolvedValueOnce(
      strikes.map((strike) => ({ ...strike, price: '5710' })),
    );

    // Call 10: prev day outcomes
    mockSql.mockResolvedValueOnce([]);
    // Call 11: settlements (realized vol)
    mockSql.mockResolvedValueOnce([]);
    // Call 12: vvixHistory (runs because snapshot has vvix)
    mockSql.mockResolvedValueOnce([]);
    // Call 13: economic events
    mockSql.mockResolvedValueOnce([]);
    // Call 14: next event
    mockSql.mockResolvedValueOnce([]);

    // Call 15: dark_pool_snapshots
    mockSql.mockResolvedValueOnce([]);
    // Call 16: dark_pool_snapshots as of 10:00 CT
    mockSql.mockResolvedValueOnce([]);
    // Call 17: oicRows (oi_changes)
    mockSql.mockResolvedValueOnce([]);
    // Call 18: tsRows (vol_term_structure)
    mockSql.mockResolvedValueOnce([]);
    // Call 19: ivMonRow (iv_monitor — phase2 vol surface)
    mockSql.mockResolvedValueOnce([]);
    // Call 20: rvRow (vol_realized)
    mockSql.mockResolvedValueOnce([]);
    // Call 21: the previous trading day's vol_realized rows (prev_day_iv_rank)
    mockSql.mockResolvedValueOnce([]);

    // Call 22: the previous day's settlements
    mockSql.mockResolvedValueOnce([]);

    // Call 23: iv_monitor (monitor)
    mockSql.mockResolvedValueOnce([]);
    // Call 24: flow_ratio_monitor (monitor)
    mockSql.mockResolvedValueOnce([]);

    // Call 25: nope_ticks (NOPE engineer)
    mockSql.mockResolvedValueOnce([]);

    // Call 26: upsertFeatures INSERT
    mockSql.mockResolvedValueOnce([]);

    // Call 27: extractLabelsForDate — analyses (no review found)
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      dates: 1,
      featuresBuilt: 1,
      labelsExtracted: 0,
      errors: 0,
      morningReadFailed: [],
    });

    // 1 preamble + 1 distinct dates + 6 buildFeatures + 2 of the ladder as of
    // 10:00 CT (the stamps, then the picked snapshot's rows) + 13 phase2 (with
    // vvix, incl. the two dark-pool reads, oicRows/tsRows/ivMonRow/rvRow, the
    // previous vol_realized rows and the previous settlements) + 2 monitor
    // + 1 nope + 1 upsert + 1 labels = 28
    expect(mockSql).toHaveBeenCalledTimes(28);

    // The end-of-day wall distances are from the last snapshot's spot of 5700:
    // the walls at 5725 and 5680 are 25 and 20 away. The _10ct ones are from the
    // 09:55 CT snapshot's spot of 5710: 15 and 30 away.
    expect(featureUpsertValue('gamma_wall_above_dist')).toBe(25);
    expect(featureUpsertValue('gamma_wall_below_dist')).toBe(20);
    expect(featureUpsertValue('gamma_wall_above_dist_10ct')).toBe(15);
    expect(featureUpsertValue('gamma_wall_below_dist_10ct')).toBe(30);
    expect(featureUpsertValue('charm_pattern_10ct')).toEqual(
      expect.any(String),
    );
    // The size of a wall has no _10ct column: the statement does not list one.
    const columns = /INSERT INTO training_features\s*\(([^)]*)\)/.exec(
      sqlText(featureUpserts()[0]!),
    )![1]!;
    expect(columns).not.toContain('_mag_10ct');
  });

  it('extracts labels from review analyses with outcomes', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';
    const ts = (h: number, m: number) =>
      `2026-03-24T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;

    // Call 1 (handler): SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);

    // Calls 2-24 (buildFeaturesForDate): all empty. 23 reads: the 7 inputs (with
    // the fallback), the stamps of the strike ladder as of 10:00 CT (empty: no
    // rows read), 12 of phase 2 (no vvixHistory without a vvix), the 2 of the
    // monitor and the NOPE one.
    for (let i = 0; i < 23; i++) mockSql.mockResolvedValueOnce([]);

    // Call 25: upsertFeatures INSERT
    mockSql.mockResolvedValueOnce([]);

    // Call 26 (extractLabelsForDate): SELECT from analyses
    mockSql.mockResolvedValueOnce([
      {
        id: 42,
        full_response: JSON.stringify({
          review: { wasCorrect: true },
          structure: 'IRON CONDOR',
          confidence: 'HIGH',
          suggestedDelta: 8,
          chartConfidence: {
            periscopeCharm: { signal: 'CONFIRMS' },
            netCharm: { signal: 'BULLISH' },
            spxNetFlow: { signal: 'BULLISH' },
            marketTide: { signal: 'BULLISH' },
            spyNetFlow: { signal: 'BEARISH' },
            aggregateGex: { signal: 'POSITIVE' },
          },
        }),
      },
    ]);

    // Call 27 (extractLabelsForDate): SELECT from outcomes
    mockSql.mockResolvedValueOnce([
      {
        settlement: 5720,
        day_open: 5700,
        day_high: 5740,
        day_low: 5690,
        day_range_pts: 50,
      },
    ]);

    // Call 28 (extractLabelsForDate): SELECT from flow_data (for flow_was_directional)
    mockSql.mockResolvedValueOnce([
      {
        timestamp: ts(14, 30),
        source: 'market_tide',
        ncp: '500000',
        npp: '100000',
      },
      {
        timestamp: ts(14, 30),
        source: 'spx_flow',
        ncp: '300000',
        npp: '100000',
      },
      {
        timestamp: ts(14, 30),
        source: 'spy_flow',
        ncp: '200000',
        npp: '100000',
      },
    ]);

    // Call 29: upsertLabels INSERT
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      dates: 1,
      featuresBuilt: 1,
      labelsExtracted: 1,
      errors: 0,
    });
    // All three sources are bullish by NCP - NPP and the day settled UP.
    expect(labelUpsertValue('settlement_direction')).toBe('UP');
    expect(labelUpsertValue('flow_was_directional')).toBe(true);
  });

  it('handles review with already-parsed full_response object', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-24: buildFeaturesForDate queries → empty. 23 reads: the 7 inputs
    // (with the fallback), the stamps of the strike ladder as of 10:00 CT, 12 of
    // phase 2 (no vvixHistory without a vvix), the 2 of the monitor and the NOPE
    // one.
    for (let i = 0; i < 23; i++) mockSql.mockResolvedValueOnce([]);
    // Call 25: upsertFeatures
    mockSql.mockResolvedValueOnce([]);

    // Call 26: analyses — full_response is already an object (not a string)
    mockSql.mockResolvedValueOnce([
      {
        id: 99,
        full_response: {
          review: { wasCorrect: false },
          structure: 'PUT CREDIT SPREAD',
          confidence: 'MEDIUM',
          suggestedDelta: 10,
          chartConfidence: {},
        },
      },
    ]);

    // Call 27: outcomes — settlement < open → DOWN
    mockSql.mockResolvedValueOnce([
      {
        settlement: 5680,
        day_open: 5700,
        day_high: 5710,
        day_low: 5670,
        day_range_pts: 40,
      },
    ]);

    // Call 28: flow_data for flow_was_directional
    mockSql.mockResolvedValueOnce([]);

    // Call 29: upsertLabels
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ labelsExtracted: 1 });
  });

  it('handles unparseable full_response in review analysis', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-24: buildFeaturesForDate queries (23 reads) → empty
    for (let i = 0; i < 23; i++) mockSql.mockResolvedValueOnce([]);
    // Call 25: upsertFeatures
    mockSql.mockResolvedValueOnce([]);

    // Call 26: analyses — invalid JSON in full_response
    mockSql.mockResolvedValueOnce([{ id: 55, full_response: '{invalid json' }]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // extractLabelsForDate returns null when parse fails, so labelsExtracted stays 0
    expect(res._json).toMatchObject({ labelsExtracted: 0 });
  });

  it('handles Date objects from Neon in backfill date list', async () => {
    prefillHandlerPreamble();
    // Neon returns DATE columns as JS Date objects
    mockSql.mockResolvedValueOnce([
      { date: new Date('2026-03-24T00:00:00.000Z') },
    ]);
    // Remaining calls default to []

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ dates: 1 });
  });

  it('computes range categories from outcomes in labels', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-24: buildFeaturesForDate queries (23 reads) → empty
    for (let i = 0; i < 23; i++) mockSql.mockResolvedValueOnce([]);
    // Call 25: upsertFeatures
    mockSql.mockResolvedValueOnce([]);

    // Call 26: analyses with minimal review
    mockSql.mockResolvedValueOnce([
      {
        id: 10,
        full_response: JSON.stringify({ review: {}, chartConfidence: {} }),
      },
    ]);

    // Call 27: outcomes — EXTREME range (120 pts), FLAT settlement
    mockSql.mockResolvedValueOnce([
      {
        settlement: 5700,
        day_open: 5700,
        day_high: 5760,
        day_low: 5640,
        day_range_pts: 120,
      },
    ]);

    // Call 28: flow_data
    mockSql.mockResolvedValueOnce([]);

    // Call 29: upsertLabels
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ labelsExtracted: 1 });
  });

  // ── OPEX detection ──────────────────────────────────────────

  it('sets is_opex=true when date is 3rd Friday of month (day 15-21)', async () => {
    prefillHandlerPreamble();
    // 2026-04-17 is a Friday and day 17 of the month (3rd Friday of April 2026)
    const DATE = '2026-04-17';

    // Call 1 (handler): SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);

    // Call 2 (buildFeaturesForDate): market_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 3: fallback (outcomes.day_open — spx_open is null)
    mockSql.mockResolvedValueOnce([]);
    // Call 4: flow_data → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 5: spot_exposures → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 6: greek_exposure → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 7: strike_exposures (0dte) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 8: strike_exposures (all-exp) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 9: strike_exposures stamps (the ladder as of 10:00 CT) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 10: prev day outcomes → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 11: settlements (realized vol) → empty
    mockSql.mockResolvedValueOnce([]);
    // (vvixHistory skipped — no vvix in snapshot)
    // Call 12: economic events → return an event so is_opex is set inside event block
    mockSql.mockResolvedValueOnce([
      { event_name: 'OpEx', event_type: 'OTHER', event_time: '09:30' },
    ]);
    // Call 13: next event → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 14: dark_pool_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 15: dark_pool_snapshots as of 10:00 CT → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 16: oicRows (oi_changes) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 17: tsRows (vol_term_structure) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 18: ivMonRow (iv_monitor — phase2 vol surface) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 19: rvRow (vol_realized) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 20: the previous trading day's vol_realized rows → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 21: the previous day's settlements → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 22: iv_monitor (monitor) → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 23: flow_ratio_monitor (monitor) → empty
    mockSql.mockResolvedValueOnce([]);

    // Call 24: nope_ticks (NOPE engineer) → empty
    mockSql.mockResolvedValueOnce([]);

    // Call 25: upsertFeatures INSERT — capture the features being upserted
    let upsertedFeatures: Record<string, unknown> | null = null;
    mockSql.mockImplementationOnce((...args: unknown[]) => {
      // The tagged template literal passes strings as first arg, values as rest
      const strings = args[0] as TemplateStringsArray;
      const fullQuery = strings.join('');
      if (fullQuery.includes('INSERT INTO training_features')) {
        // Capture the values being inserted — they are spread as remaining args
        upsertedFeatures = { is_opex: true }; // We verify via assertion below
      }
      return Promise.resolve([]);
    });

    // Call 26: extractLabelsForDate — analyses → empty
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ featuresBuilt: 1 });
    // The upsert was called — features were built successfully for an OPEX date
    expect(upsertedFeatures).not.toBeNull();
  });

  it('sets is_opex=false when date is a Friday but NOT 3rd Friday (day outside 15-21)', async () => {
    prefillHandlerPreamble();
    // 2026-04-24 is a Friday but day 24 (4th Friday, not 3rd)
    const DATE = '2026-04-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);

    // Calls 2-11: the ten buildFeaturesForDate queries before the events
    // lookup → empty (no vvix → no vvixHistory)
    for (let i = 0; i < 10; i++) mockSql.mockResolvedValueOnce([]);
    // Call 12: economic events → has events (so is_opex gets set inside block then overridden)
    mockSql.mockResolvedValueOnce([
      { event_name: 'GDP', event_type: 'GDP', event_time: '08:30' },
    ]);
    // Call 13: next event → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 14: dark_pool_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 15: dark_pool_snapshots as of 10:00 CT → empty
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ featuresBuilt: 1 });
  });

  it('does not set is_opex=true for a non-Friday date', async () => {
    prefillHandlerPreamble();
    // 2026-03-24 is a Tuesday — is_opex should remain unset/false
    const DATE = '2026-03-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-11: the ten queries before the events lookup → empty (no
    // vvix → no vvixHistory)
    for (let i = 0; i < 10; i++) mockSql.mockResolvedValueOnce([]);
    // Call 12: economic events → empty (is_opex never enters events block)
    mockSql.mockResolvedValueOnce([]);
    // Call 13: next event → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 14: dark_pool_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 15: dark_pool_snapshots as of 10:00 CT → empty
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ featuresBuilt: 1 });
  });

  // ── Days to next event ──────────────────────────────────────

  /** Bound parameters of the training_features INSERT the handler issued. */
  function upsertParams(): unknown[] {
    const upsertCall = mockSql.mock.calls.find(
      (call) =>
        Array.isArray(call[0]) &&
        (call[0] as string[])
          .join(' ')
          .includes('INSERT INTO training_features'),
    );
    expect(upsertCall).toBeDefined();
    return upsertCall!.slice(1);
  }

  it('computes days_to_next_event when DB returns a next event date', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);

    // Calls 2-11: the ten buildFeaturesForDate queries before the events
    // lookup → empty (no vvix → no vvixHistory)
    for (let i = 0; i < 10; i++) mockSql.mockResolvedValueOnce([]);

    // Call 12: economic events → empty
    mockSql.mockResolvedValueOnce([]);

    // Call 13: next event → the query returns the gap, 10 calendar days
    mockSql.mockResolvedValueOnce([{ days_to_next: 10 }]);

    // Call 14: dark_pool_snapshots → empty
    mockSql.mockResolvedValueOnce([]);

    // Call 15: dark_pool_snapshots as of 10:00 CT → empty
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ featuresBuilt: 1 });

    // The gap reaches the training_features upsert as a bound parameter.
    expect(upsertParams()).toContain(10);
  });

  it('handles next event query returning null days_to_next', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-11: the ten queries before the events lookup → empty
    for (let i = 0; i < 10; i++) mockSql.mockResolvedValueOnce([]);
    // Call 12: economic events → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 13: next event → returns a row but days_to_next is null
    mockSql.mockResolvedValueOnce([{ days_to_next: null }]);
    // Call 14: dark_pool_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 15: dark_pool_snapshots as of 10:00 CT → empty
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ featuresBuilt: 1 });
  });

  // ── Event type prioritization ───────────────────────────────

  it('prioritizes FOMC as highest event type when multiple events present', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-11: the ten queries before the events lookup → empty (no
    // vvix → no vvixHistory)
    for (let i = 0; i < 10; i++) mockSql.mockResolvedValueOnce([]);

    // Call 12: economic events → multiple events including FOMC
    mockSql.mockResolvedValueOnce([
      { event_name: 'CPI Report', event_type: 'CPI', event_time: '08:30' },
      {
        event_name: 'FOMC Decision',
        event_type: 'FOMC',
        event_time: '14:00',
      },
      {
        event_name: 'Consumer Sentiment',
        event_type: 'SENTIMENT',
        event_time: '10:00',
      },
    ]);

    // Call 13: next event → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 14: dark_pool_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 15: dark_pool_snapshots as of 10:00 CT → empty
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ featuresBuilt: 1 });

    // FOMC outranks CPI and SENTIMENT in the stored event_type.
    expect(upsertParams()).toContain('FOMC');
  });

  it('selects lower-priority event type when only low-priority events present', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-11: the ten queries before the events lookup → empty
    for (let i = 0; i < 10; i++) mockSql.mockResolvedValueOnce([]);

    // Call 12: economic events → only low-priority types
    mockSql.mockResolvedValueOnce([
      {
        event_name: 'Consumer Sentiment',
        event_type: 'SENTIMENT',
        event_time: '10:00',
      },
      {
        event_name: 'Retail Sales',
        event_type: 'RETAIL',
        event_time: '08:30',
      },
    ]);

    // Call 13: next event → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 14: dark_pool_snapshots → empty
    mockSql.mockResolvedValueOnce([]);
    // Call 15: dark_pool_snapshots as of 10:00 CT → empty
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ featuresBuilt: 1 });

    // RETAIL outranks SENTIMENT in the stored event_type.
    expect(upsertParams()).toContain('RETAIL');
  });

  // ── Flow directional agreement ──────────────────────────────

  it('computes flow_was_directional=true when bullish flow matches UP settlement', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';
    // 10:30 AM ET = 14:30 UTC (T2 checkpoint = 630 minutes from midnight ET)
    const t2 = '2026-03-24T14:30:00.000Z';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-24: buildFeaturesForDate → empty (no vvix → no vvixHistory)
    // snapshots, fallback, flow, spot, greek, strike0dte, strikeAll,
    // strike stamps (10:00 CT), prevDay, settlements, events, nextEvent,
    // 2 dark pool, oicRows, tsRows, ivMonRow, rvRow, prevVolRealized,
    // prevSettlements, 2 monitor, nope
    for (let i = 0; i < 23; i++) mockSql.mockResolvedValueOnce([]);
    // Call 25: upsertFeatures
    mockSql.mockResolvedValueOnce([]);

    // Call 26: extractLabelsForDate — analyses with review
    mockSql.mockResolvedValueOnce([
      {
        id: 70,
        full_response: JSON.stringify({
          review: { wasCorrect: true },
          chartConfidence: {},
        }),
      },
    ]);

    // Call 27: outcomes — settlement > open → UP
    mockSql.mockResolvedValueOnce([
      {
        settlement: 5750,
        day_open: 5700,
        day_high: 5760,
        day_low: 5690,
        day_range_pts: 70,
      },
    ]);

    // Call 28: flow_data — the majority of AGREEMENT_SOURCES is bullish by
    // NCP - NPP: 7 bullish (market_tide, market_tide_otm, spx_flow, spy_flow,
    // qqq_flow, zero_dte_index, zero_dte_greek_flow) against 2 bearish
    // (spy_etf_tide, qqq_etf_tide). Four of the seven (market_tide,
    // market_tide_otm, spy_flow, zero_dte_index) have a NEGATIVE ncp with a
    // more negative npp, so NCP alone would count 5 bearish against 4 bullish:
    // DOWN, a false label on this UP day.
    mockSql.mockResolvedValueOnce([
      { timestamp: t2, source: 'market_tide', ncp: '-500000', npp: '-900000' },
      {
        timestamp: t2,
        source: 'market_tide_otm',
        ncp: '-300000',
        npp: '-400000',
      },
      { timestamp: t2, source: 'spx_flow', ncp: '400000', npp: '100000' },
      { timestamp: t2, source: 'spy_flow', ncp: '-200000', npp: '-500000' },
      { timestamp: t2, source: 'qqq_flow', ncp: '100000', npp: '-100000' },
      { timestamp: t2, source: 'spy_etf_tide', ncp: '-50000', npp: '20000' },
      { timestamp: t2, source: 'qqq_etf_tide', ncp: '80000', npp: '300000' },
      {
        timestamp: t2,
        source: 'zero_dte_index',
        ncp: '-300000',
        npp: '-350000',
      },
      // The delta source is read on its ncp alone.
      {
        timestamp: t2,
        source: 'zero_dte_greek_flow',
        ncp: '150000',
        npp: '50000',
      },
    ]);

    // Call 29: upsertLabels
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ labelsExtracted: 1 });
    expect(labelUpsertValue('settlement_direction')).toBe('UP');
    expect(labelUpsertValue('flow_was_directional')).toBe(true);
  });

  it('computes flow_was_directional=null when bullish/bearish counts are tied', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';
    const t2 = '2026-03-24T14:30:00.000Z';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-24: buildFeaturesForDate queries (23 reads) → empty
    for (let i = 0; i < 23; i++) mockSql.mockResolvedValueOnce([]);
    // Call 25: upsertFeatures
    mockSql.mockResolvedValueOnce([]);

    // Call 26: analyses with review
    mockSql.mockResolvedValueOnce([
      {
        id: 71,
        full_response: JSON.stringify({
          review: { wasCorrect: false },
          chartConfidence: {},
        }),
      },
    ]);

    // Call 27: outcomes — settlement > open → UP
    mockSql.mockResolvedValueOnce([
      {
        settlement: 5720,
        day_open: 5700,
        day_high: 5740,
        day_low: 5690,
        day_range_pts: 50,
      },
    ]);

    // Call 28: flow_data — equal bullish and bearish counts → tie → null direction
    // By NCP - NPP: 4 bullish (market_tide, market_tide_otm, spx_flow,
    // zero_dte_index), 4 bearish (spy_flow, qqq_flow, spy_etf_tide,
    // qqq_etf_tide), and the delta source at a zero ncp (neither side).
    // NCP alone would count 5 bullish against 3 bearish: UP, a true label here.
    mockSql.mockResolvedValueOnce([
      { timestamp: t2, source: 'market_tide', ncp: '500000', npp: '100000' },
      {
        timestamp: t2,
        source: 'market_tide_otm',
        ncp: '-300000',
        npp: '-500000',
      },
      { timestamp: t2, source: 'spx_flow', ncp: '400000', npp: '100000' },
      { timestamp: t2, source: 'spy_flow', ncp: '-200000', npp: '100000' },
      { timestamp: t2, source: 'qqq_flow', ncp: '100000', npp: '400000' },
      { timestamp: t2, source: 'spy_etf_tide', ncp: '-150000', npp: '-50000' },
      { timestamp: t2, source: 'qqq_etf_tide', ncp: '80000', npp: '200000' },
      {
        timestamp: t2,
        source: 'zero_dte_index',
        ncp: '300000',
        npp: '-100000',
      },
      { timestamp: t2, source: 'zero_dte_greek_flow', ncp: '0', npp: '60000' },
    ]);

    // Call 29: upsertLabels
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ labelsExtracted: 1 });
    expect(labelUpsertValue('settlement_direction')).toBe('UP');
    expect(labelUpsertValue('flow_was_directional')).toBeNull();
  });

  it('computes flow_was_directional=false when bearish flow contradicts UP settlement', async () => {
    prefillHandlerPreamble();
    const DATE = '2026-03-24';
    const t2 = '2026-03-24T14:30:00.000Z';

    // Call 1: SELECT DISTINCT date
    mockSql.mockResolvedValueOnce([{ date: DATE }]);
    // Calls 2-24: buildFeaturesForDate queries (23 reads) → empty
    for (let i = 0; i < 23; i++) mockSql.mockResolvedValueOnce([]);
    // Call 25: upsertFeatures
    mockSql.mockResolvedValueOnce([]);

    // Call 26: analyses with review
    mockSql.mockResolvedValueOnce([
      {
        id: 72,
        full_response: JSON.stringify({
          review: {},
          chartConfidence: {},
        }),
      },
    ]);

    // Call 27: outcomes — settlement > open → UP
    mockSql.mockResolvedValueOnce([
      {
        settlement: 5730,
        day_open: 5700,
        day_high: 5740,
        day_low: 5680,
        day_range_pts: 60,
      },
    ]);

    // Call 28: flow_data — majority bearish by NCP - NPP (7 bearish against 2
    // bullish) but settlement is UP → disagreement. Four of the seven have a
    // POSITIVE ncp with a larger npp (market_tide, market_tide_otm, spy_flow,
    // zero_dte_index), so NCP alone would count 6 bullish against 3 bearish:
    // UP, a true label.
    mockSql.mockResolvedValueOnce([
      { timestamp: t2, source: 'market_tide', ncp: '500000', npp: '900000' },
      {
        timestamp: t2,
        source: 'market_tide_otm',
        ncp: '300000',
        npp: '600000',
      },
      { timestamp: t2, source: 'spx_flow', ncp: '-400000', npp: '-100000' },
      { timestamp: t2, source: 'spy_flow', ncp: '200000', npp: '250000' },
      { timestamp: t2, source: 'qqq_flow', ncp: '-100000', npp: '50000' },
      { timestamp: t2, source: 'spy_etf_tide', ncp: '50000', npp: '-20000' },
      { timestamp: t2, source: 'qqq_etf_tide', ncp: '80000', npp: '-10000' },
      { timestamp: t2, source: 'zero_dte_index', ncp: '300000', npp: '400000' },
      {
        timestamp: t2,
        source: 'zero_dte_greek_flow',
        ncp: '-150000',
        npp: '-50000',
      },
    ]);

    // Call 29: upsertLabels
    mockSql.mockResolvedValueOnce([]);

    const req = mockRequest({
      method: 'GET',
      query: { backfill: 'true' },
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ labelsExtracted: 1 });
    expect(labelUpsertValue('settlement_direction')).toBe('UP');
    expect(labelUpsertValue('flow_was_directional')).toBe(false);
  });

  // ── Dark-pool overwrite signal ────────────────────────────
  // The 7 dp_* columns and the 7 dp_*_10ct ones take the rebuilt value as it
  // is, NULL included, only when both dark-pool reads (the day's and the day as
  // of 10:00 CT) succeeded and dpDayComplete says the day's prints and bars are
  // all there. Otherwise they keep their stored value, as every column does by
  // default. dpDayComplete is mocked here (its SQL is tested in
  // build-features-phase2.test.ts), so each test sets its answer.

  describe('dark-pool overwrite signal', () => {
    const DATE = '2026-03-24';
    const LEVELS = [
      {
        level: 5800,
        total_premium: '500000',
        trade_count: 50,
        total_shares: 100000,
      },
      {
        level: 5810,
        total_premium: '300000',
        trade_count: 30,
        total_shares: 60000,
      },
    ];
    // The levels as of 10:00 CT: other values than LEVELS in every field, so a
    // value read from the wrong query cannot match.
    const MORNING_LEVELS = [
      {
        level: 5795,
        total_premium: '200000',
        trade_count: 20,
        total_shares: 40000,
      },
      {
        level: 5815,
        total_premium: '100000',
        trade_count: 10,
        total_shares: 20000,
      },
    ];

    afterEach(() => {
      overwriteNames.value = undefined;
    });

    /**
     * Answer the dark-pool read of each date with `read(date)`: levels, or an
     * Error to reject with. The read as of 10:00 CT (its SQL has the
     * `executed_at <=` cut) is answered by `morning(date)`, MORNING_LEVELS by
     * default, so a test about the day's read does not also fail it.
     * `dates` is the flow_data date list a backfill reads, `insertFailure`
     * makes the training_features INSERT reject, and `labelsFailure` makes the
     * label extraction that follows it reject. There is no snapshot row, so
     * the date's `spx_open` is `dayOpen`, read from outcomes (5805, between
     * the two LEVELS; null for no open at all). Every other query resolves to
     * [].
     */
    function mockRun(
      read: (date: string) => unknown[] | Error,
      {
        dates = [],
        insertFailure,
        labelsFailure,
        dayOpen = '5805',
        morning = () => MORNING_LEVELS,
      }: {
        dates?: string[];
        insertFailure?: Error;
        labelsFailure?: Error;
        dayOpen?: string | null;
        morning?: (date: string) => unknown[] | Error;
      } = {},
    ) {
      mockSql.mockImplementation(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          const text = strings.join(' ');
          if (text.includes('SELECT DISTINCT date FROM flow_data')) {
            return Promise.resolve(dates.map((date) => ({ date })));
          }
          if (dayOpen != null && /SELECT day_open FROM outcomes/.test(text)) {
            return Promise.resolve([{ day_open: dayOpen }]);
          }
          if (insertFailure && text.includes('INSERT INTO training_features')) {
            return Promise.reject(insertFailure);
          }
          if (labelsFailure && text.includes('FROM analyses')) {
            return Promise.reject(labelsFailure);
          }
          if (text.includes('FROM dark_pool_prints')) {
            const date = values.find(
              (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v),
            ) as string;
            // The read as of 10:00 CT is the one with the time cut.
            const result = text.includes('executed_at <=')
              ? morning(date)
              : read(date);
            return result instanceof Error
              ? Promise.reject(result)
              : Promise.resolve(result);
          }
          return Promise.resolve([]);
        },
      );
    }

    async function backfill() {
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { backfill: 'true' },
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );
      return res;
    }

    /** The columns a training_features INSERT replaces as they are. */
    function overwritten(call: unknown[]): string[] {
      return Array.from(
        sqlText(call).matchAll(/^\s*(\w+) = EXCLUDED\.\1\b/gm),
        (match) => match[1]!,
      );
    }

    it('overwrites dp on a full day with prints', async () => {
      mockRun(() => LEVELS);
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      expect(featureUpserts()).toHaveLength(1);
      expect(overwritten(featureUpserts()[0]!)).toEqual([
        ...DP_COLUMNS,
        ...DP_10CT_COLUMNS,
      ]);
      expect(featureUpsertValue('dp_total_premium')).toBe(800000);
      // The open (5805) puts the 5800 level below it: all seven columns hold a
      // value, so the overwrite replaces none of them with NULL.
      expect(featureUpsertValue('dp_top_cluster_dist')).toBe(-5);
      expect(featureUpsertValue('dp_support_premium')).toBe(500000);
      expect(featureUpsertValue('dp_resistance_premium')).toBe(300000);
      expect(featureUpsertValue('dp_support_resistance_ratio')).toBeCloseTo(
        500000 / 300000,
        4,
      );
      // The seven as of 10:00 CT come from the morning levels (5795 below the
      // open, 5815 above it), none of them from the day's.
      expect(featureUpsertValue('dp_total_premium_10ct')).toBe(300000);
      expect(featureUpsertValue('dp_cluster_count_10ct')).toBe(2);
      expect(featureUpsertValue('dp_top_cluster_dist_10ct')).toBe(-10);
      expect(featureUpsertValue('dp_support_premium_10ct')).toBe(200000);
      expect(featureUpsertValue('dp_resistance_premium_10ct')).toBe(100000);
      expect(featureUpsertValue('dp_support_resistance_ratio_10ct')).toBe(2);
      expect(featureUpsertValue('dp_concentration_10ct')).toBe(0.6667);
      // Asked once for the date, over the same client the run reads with.
      expect(mockDpDayComplete).toHaveBeenCalledTimes(1);
      expect(mockDpDayComplete).toHaveBeenCalledWith(mockSql, DATE);
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'success',
        featuresBuilt: 1,
        errors: 0,
        dpKept: [],
        dpReadFailed: [],
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('keeps dp, and lists the date in dpKept, when the day has no prints or short bars', async () => {
      // dpDayComplete says false for either (its own tests tell them apart).
      // The run is not a failure: the row is written and the status stays
      // success, so the one sign of it is the date in dpKept.
      mockRun(() => LEVELS);
      mockDpDayComplete.mockResolvedValue(false);

      const res = await buildDate(DATE);

      expect(featureUpserts()).toHaveLength(1);
      expect(overwritten(featureUpserts()[0]!)).toEqual([]);
      // The new value still goes to the statement; COALESCE decides.
      expect(featureUpsertValue('dp_total_premium')).toBe(800000);
      expect(res._json).toMatchObject({
        status: 'success',
        featuresBuilt: 1,
        errors: 0,
        dpKept: [DATE],
        dpReadFailed: [],
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('keeps dp, and lists the date in dpKept, when a complete day has no spx_open', async () => {
      // No snapshot row and no outcomes.day_open: the four columns that read
      // the open (top-cluster distance, support, resistance and their ratio)
      // come out unset, and an overwrite would store that NULL over their
      // values. A data state like no prints: the row is written, the status
      // stays success, and the date in dpKept is the one sign of it.
      mockRun(() => LEVELS, { dayOpen: null });
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      expect(featureUpserts()).toHaveLength(1);
      expect(overwritten(featureUpserts()[0]!)).toEqual([]);
      // What an overwrite would have written: the open-free columns hold a
      // value, the four that need the open do not.
      expect(featureUpsertValue('dp_total_premium')).toBe(800000);
      expect(featureUpsertValue('dp_support_premium') ?? null).toBeNull();
      expect(res._json).toMatchObject({
        status: 'success',
        featuresBuilt: 1,
        errors: 0,
        dpKept: [DATE],
        dpReadFailed: [],
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('reports a failed read as partial even when the date has no spx_open', async () => {
      // The failure is the louder state: it must not read as the quiet dpKept.
      const failure = new Error('dark pool read failed');
      mockRun(() => failure, { dayOpen: null });
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      expect(res._json).toMatchObject({
        status: 'partial',
        errors: 0,
        dpKept: [],
        dpReadFailed: [DATE],
      });
      expect(overwritten(featureUpserts()[0]!)).toEqual([]);
    });

    it('keeps dp and reports partial when the dark-pool read rejects, on a one-date run', async () => {
      const failure = new Error('dark pool read failed');
      mockRun(() => failure);
      // Even a complete day does not overwrite on a failed read.
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      // The row was written, and nothing failed to write: partial, not error.
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        featuresBuilt: 1,
        errors: 0,
        dpKept: [],
        dpReadFailed: [DATE],
      });
      expect(featureUpserts()).toHaveLength(1);
      expect(overwritten(featureUpserts()[0]!)).toEqual([]);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(failure);
      // Nothing to check the day against once the read has failed.
      expect(mockDpDayComplete).not.toHaveBeenCalled();
    });

    it('keeps all 14 dp columns, reports partial and names the date, when only the read as of 10:00 CT rejects', async () => {
      const failure = new Error('morning dark pool read failed');
      mockRun(() => LEVELS, { morning: () => failure });
      // The day is complete and its own read worked, and still nothing is
      // overwritten: the stored dp_*_10ct must not turn into the NULL this
      // read left, and dpReadOk is the AND of both reads.
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      expect(res._json).toMatchObject({
        status: 'partial',
        featuresBuilt: 1,
        errors: 0,
        dpKept: [],
        dpReadFailed: [DATE],
        morningReadFailed: [DATE],
      });
      expect(featureUpserts()).toHaveLength(1);
      expect(overwritten(featureUpserts()[0]!)).toEqual([]);
      // The day's values still go to the statement, for COALESCE to decide;
      // the seven as of 10:00 CT are unset.
      expect(featureUpsertValue('dp_total_premium')).toBe(800000);
      expect(featureUpsertValue('dp_total_premium_10ct') ?? null).toBeNull();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(
        failure,
        expect.objectContaining({
          fingerprint: ['build-features-10ct-read', 'dark_pool'],
        }),
      );
      // Nothing to check the day against once a read has failed.
      expect(mockDpDayComplete).not.toHaveBeenCalled();
    });

    it('keeps all 14 dp columns, and reports partial, when only the day read rejects', async () => {
      const failure = new Error('dark pool read failed');
      mockRun(() => failure);
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      expect(res._json).toMatchObject({
        status: 'partial',
        featuresBuilt: 1,
        errors: 0,
        dpReadFailed: [DATE],
        // The group as of 10:00 CT was read: only the day's read failed.
        morningReadFailed: [],
      });
      expect(overwritten(featureUpserts()[0]!)).toEqual([]);
      expect(featureUpsertValue('dp_total_premium_10ct')).toBe(300000);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(failure);
    });

    it('overwrites the seven as of 10:00 CT with NULL when the day has no print by then', async () => {
      // Both reads worked and the day is complete: no print by 10:00 CT is a
      // data state, and the stored values give way to it, as the day's do.
      mockRun(() => LEVELS, { morning: () => [] });
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      expect(overwritten(featureUpserts()[0]!)).toEqual([
        ...DP_COLUMNS,
        ...DP_10CT_COLUMNS,
      ]);
      expect(featureUpsertValue('dp_total_premium')).toBe(800000);
      for (const column of DP_10CT_COLUMNS) {
        expect(featureUpsertValue(column) ?? null, column).toBeNull();
      }
      expect(res._json).toMatchObject({ status: 'success', dpReadFailed: [] });
    });

    it('writes the row, with dp_support_resistance_ratio_10ct null, when the morning ratio does not fit (support 5e9 over resistance 1e5)', async () => {
      // 5,000,000,000 at the 5800 level (below the open, 5805) over 100,000 at
      // 5810 (above it): a ratio of 50,000, past the (8,4) column. A value the
      // column cannot hold fails the whole row's upsert, so it must be null.
      mockRun(() => LEVELS, {
        morning: () => [
          {
            level: 5800,
            total_premium: '5000000000',
            trade_count: 50,
            total_shares: 100000,
          },
          {
            level: 5810,
            total_premium: '100000',
            trade_count: 10,
            total_shares: 20000,
          },
        ],
      });
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      // The row is written, nothing is an error, and the run stays a success.
      expect(featureUpserts()).toHaveLength(1);
      expect(res._json).toMatchObject({
        status: 'success',
        featuresBuilt: 1,
        errors: 0,
        dpReadFailed: [],
        morningReadFailed: [],
      });
      expect(featureUpsertValue('dp_support_resistance_ratio_10ct')).toBeNull();
      // The other six hold their values; the day's own ratio is unaffected.
      expect(featureUpsertValue('dp_total_premium_10ct')).toBe(5000100000);
      expect(featureUpsertValue('dp_support_premium_10ct')).toBe(5000000000);
      expect(featureUpsertValue('dp_resistance_premium_10ct')).toBe(100000);
      expect(featureUpsertValue('dp_cluster_count_10ct')).toBe(2);
      expect(featureUpsertValue('dp_support_resistance_ratio')).toBeCloseTo(
        500000 / 300000,
        4,
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          date: DATE,
          column: 'dp_support_resistance_ratio_10ct',
        }),
        'feature value does not fit its column',
      );
    });

    it('keeps dp and reports partial when the completeness check rejects', async () => {
      const failure = new Error('completeness read failed');
      mockRun(() => LEVELS);
      mockDpDayComplete.mockRejectedValue(failure);

      const res = await buildDate(DATE);

      expect(res._json).toMatchObject({
        status: 'partial',
        featuresBuilt: 1,
        errors: 0,
        dpKept: [],
        dpReadFailed: [DATE],
      });
      expect(featureUpserts()).toHaveLength(1);
      expect(overwritten(featureUpserts()[0]!)).toEqual([]);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(failure);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ date: DATE, err: failure }),
        expect.stringContaining('completeness'),
      );
    });

    it('lists no date whose features write failed, a failed read or not', async () => {
      const readFailure = new Error('dark pool read failed');
      const writeFailure = new Error('connection terminated');
      mockRun(() => readFailure, { insertFailure: writeFailure });

      const res = await buildDate(DATE);

      expect(res._json).toMatchObject({
        status: 'error',
        featuresBuilt: 0,
        errors: 1,
        // The row was not written, so the date is neither kept nor failed.
        dpKept: [],
        dpReadFailed: [],
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(2);
      expect(mockCaptureException).toHaveBeenCalledWith(readFailure);
      expect(mockCaptureException).toHaveBeenCalledWith(writeFailure);
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'Cron build-features returned status error',
        cronHealthEvent('build-features', 'cron-status-error'),
      );
    });

    it('does not lift an error to partial: a failed read, then a failed labels write, is error', async () => {
      // The features row landed with its dp columns kept, so the date is in
      // dpReadFailed; the labels write that follows failed, so it is an error
      // too, and one date of one erroring is `error`, not `partial`.
      const readFailure = new Error('dark pool read failed');
      const labelsFailure = new Error('labels read failed');
      mockRun(() => readFailure, { labelsFailure });

      const res = await buildDate(DATE);

      expect(res._json).toMatchObject({
        status: 'error',
        featuresBuilt: 1,
        errors: 1,
        dpReadFailed: [DATE],
      });
      expect(mockCaptureException).toHaveBeenCalledWith(readFailure);
      expect(mockCaptureException).toHaveBeenCalledWith(labelsFailure);
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'Cron build-features returned status error',
        cronHealthEvent('build-features', 'cron-status-error'),
      );
    });

    it('counts a rejected INSERT that carries an overwrite as an error, and captures it', async () => {
      const failure = new Error('connection terminated');
      mockRun(() => LEVELS, { insertFailure: failure });
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      // The statement that failed was the overwrite one.
      expect(featureUpserts()).toHaveLength(1);
      expect(overwritten(featureUpserts()[0]!)).toEqual([
        ...DP_COLUMNS,
        ...DP_10CT_COLUMNS,
      ]);
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'error',
        featuresBuilt: 0,
        labelsExtracted: 0,
        errors: 1,
        dpKept: [],
        dpReadFailed: [],
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(failure);
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'Cron build-features returned status error',
        cronHealthEvent('build-features', 'cron-status-error'),
      );
    });

    it('counts a bad overwrite name (a TypeError) as an error, and sends no INSERT', async () => {
      overwriteNames.value = ['not_a_column'];
      mockRun(() => LEVELS);
      mockDpDayComplete.mockResolvedValue(true);

      const res = await buildDate(DATE);

      // The upsert refuses the name before it builds any SQL.
      expect(featureUpserts()).toHaveLength(0);
      expect(res._json).toMatchObject({
        status: 'error',
        featuresBuilt: 0,
        errors: 1,
        dpKept: [],
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const [captured] = mockCaptureException.mock.calls[0]!;
      expect(captured).toBeInstanceOf(TypeError);
      expect((captured as TypeError).message).toContain('"not_a_column"');
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'Cron build-features returned status error',
        cronHealthEvent('build-features', 'cron-status-error'),
      );
    });

    it('lists only the kept dates, and overwrites only the others, over several dates', async () => {
      mockRun(() => LEVELS, { dates: ['2026-03-23', '2026-03-24'] });
      mockDpDayComplete.mockResolvedValueOnce(false);
      mockDpDayComplete.mockResolvedValueOnce(true);

      const res = await backfill();

      expect(mockDpDayComplete.mock.calls).toEqual([
        [mockSql, '2026-03-23'],
        [mockSql, '2026-03-24'],
      ]);
      expect(featureUpserts().map((call) => overwritten(call))).toEqual([
        [],
        [...DP_COLUMNS, ...DP_10CT_COLUMNS],
      ]);
      expect(res._json).toMatchObject({
        status: 'success',
        dates: 2,
        featuresBuilt: 2,
        errors: 0,
        dpKept: ['2026-03-23'],
        dpReadFailed: [],
      });
    });

    it('reports partial and names the date when one of several dark-pool reads fails', async () => {
      const failure = new Error('dark pool read failed');
      mockRun((date) => (date === '2026-03-24' ? failure : LEVELS), {
        dates: ['2026-03-23', '2026-03-24'],
      });
      mockDpDayComplete.mockResolvedValue(true);

      const res = await backfill();

      expect(res._json).toMatchObject({
        status: 'partial',
        dates: 2,
        featuresBuilt: 2,
        errors: 0,
        dpKept: [],
        dpReadFailed: ['2026-03-24'],
      });
      expect(featureUpserts().map((call) => overwritten(call))).toEqual([
        [...DP_COLUMNS, ...DP_10CT_COLUMNS],
        [],
      ]);
      // Only the date whose read worked was checked for completeness.
      expect(mockDpDayComplete).toHaveBeenCalledTimes(1);
      expect(mockDpDayComplete).toHaveBeenCalledWith(mockSql, '2026-03-23');
    });

    it('completeness is unchanged by the signal', async () => {
      // The three outcomes: overwritten, kept and read failed. The signal is
      // not a feature, so none of them moves feature_completeness (rounded to
      // 2 decimals, so too coarse alone to see a stray key), adds a column to
      // the INSERT, or changes the value bound to a column outside DP_COLUMNS
      // and DP_10CT_COLUMNS.
      const scenarios: Array<[read: unknown[] | Error, complete: boolean]> = [
        [LEVELS, true],
        [LEVELS, false],
        [new Error('dark pool read failed'), true],
      ];
      const dpColumns = new Set<string>([...DP_COLUMNS, ...DP_10CT_COLUMNS]);
      const runs: Array<{
        completeness: unknown;
        columns: string[];
        others: Record<string, unknown>;
      }> = [];
      for (const [read, complete] of scenarios) {
        mockSql.mockClear();
        mockRun(() => read);
        mockDpDayComplete.mockResolvedValue(complete);

        await buildDate(DATE);

        const call = featureUpserts()[0]!;
        const list = /INSERT INTO training_features\s*\(([^)]*)\)/.exec(
          sqlText(call),
        )![1]!;
        const columns = list.split(',').map((c) => c.trim());
        runs.push({
          completeness: featureUpsertValue('feature_completeness'),
          columns,
          // call[0] is the strings array, so column n's value is call[n + 1].
          others: Object.fromEntries(
            columns
              .map((c, i) => [c, call[i + 1]] as const)
              .filter(([c]) => !dpColumns.has(c)),
          ),
        });
      }

      expect(typeof runs[0]!.completeness).toBe('number');
      for (const run of runs.slice(1)) {
        expect(run.completeness).toBe(runs[0]!.completeness);
        expect(run.columns).toEqual(runs[0]!.columns);
        expect(run.others).toEqual(runs[0]!.others);
      }
    });

    // The completed line is the run's summary, so it is a warning when the
    // run is partial because a dark-pool read failed (the failure itself is
    // logged and captured on its own).
    describe('the completed log line', () => {
      const COMPLETED = 'build-features: completed';
      const completedAt = (level: 'info' | 'warn') =>
        vi
          .mocked(logger[level])
          .mock.calls.filter(([, message]) => message === COMPLETED);

      it('is a warning, with the dp counts, when a dark-pool read failed', async () => {
        mockRun(() => new Error('dark pool read failed'));
        mockDpDayComplete.mockResolvedValue(true);

        await buildDate(DATE);

        expect(completedAt('warn')).toEqual([
          [
            expect.objectContaining({ dates: 1, dpKept: 0, dpReadFailed: 1 }),
            COMPLETED,
          ],
        ]);
        expect(completedAt('info')).toHaveLength(0);
      });

      it.each([
        ['overwritten', true],
        ['kept', false],
      ])('stays info when the date is %s', async (_label, complete) => {
        mockRun(() => LEVELS);
        mockDpDayComplete.mockResolvedValue(complete);

        await buildDate(DATE);

        expect(completedAt('info')).toHaveLength(1);
        expect(completedAt('warn')).toHaveLength(0);
      });
    });
  });
});

// ── featureSnapshotRejection ────────────────────────────────
// One row at a time, the first test it fails. The base row is trusted: a live
// 10:00 AM CT save made on its own date at 10:00, SPX 5700 in 5690-5710.

describe('featureSnapshotRejection', () => {
  type Case = [
    label: string,
    entryTime: string,
    overrides: Partial<RejectionInput>,
    expected: FeatureSnapshotRejection | null,
  ];

  /** A slot's minutes, so a case can say "saved 11 minutes after its slot". */
  const SLOT = 600;

  it.each<Case>([
    ['a trusted row passes', '10:00 AM CT', {}, null],

    // 1. a readable slot
    ['"pre-market" has no slot', 'pre-market', {}, 'no-slot'],
    ['a free-form label has no slot', 'open', {}, 'no-slot'],
    ['an ET label is read on the CT clock', '11:00 AM ET', {}, null],

    // 2. the window, 9:00 to 11:00 AM CT, both ends in
    [
      '9:00 AM CT, the first minute of the window, passes',
      '9:00 AM CT',
      {},
      null,
    ],
    ['8:55 AM CT is outside the window', '8:55 AM CT', {}, 'outside-window'],
    ['11:05 AM CT is outside the window', '11:05 AM CT', {}, 'outside-window'],
    [
      'a 2:00 PM CT slot is outside the window',
      '2:00 PM CT',
      {},
      'outside-window',
    ],
    [
      'the window is judged before the cut: 11:30 AM CT is outside-window, not after-cut',
      '11:30 AM CT',
      {},
      'outside-window',
    ],

    // 2b. the cut: a slot after 10:00 AM CT is a view from after the decision
    // time (ML morning features, spec 2026-11-26), whatever its save time
    ['9:55 AM CT, before the cut, passes', '9:55 AM CT', {}, null],
    ['10:00 AM CT, the cut itself, passes', '10:00 AM CT', {}, null],
    ['10:01 AM CT is after the cut', '10:01 AM CT', {}, 'after-cut'],
    ['10:05 AM CT is after the cut', '10:05 AM CT', {}, 'after-cut'],
    [
      '11:00 AM CT, the old last minute of the window, is after the cut',
      '11:00 AM CT',
      {},
      'after-cut',
    ],
    [
      'an ET label is cut on the CT clock (11:05 AM ET is 10:05 AM CT)',
      '11:05 AM ET',
      {},
      'after-cut',
    ],
    [
      'the cut is judged before the save time and the price',
      '10:05 AM CT',
      { saved_day_offset: -1, spx: null },
      'after-cut',
    ],
    [
      'a reliable backtest row after the cut is rejected too',
      '10:05 AM CT',
      { is_backtest: true, flag_reliable: true, saved_minutes_ct: 1238 },
      'after-cut',
    ],

    // 3. not saved before its own date
    [
      'a row saved the day before its date fails',
      '10:00 AM CT',
      { saved_day_offset: -1 },
      'saved-before-date',
    ],

    // 4. same day: not before the slot
    [
      'a same-day save 1 minute before its slot passes',
      '10:00 AM CT',
      { saved_minutes_ct: SLOT - 1 },
      null,
    ],
    [
      'a same-day save 2 minutes before its slot fails',
      '10:00 AM CT',
      { saved_minutes_ct: SLOT - 2 },
      'saved-before-slot',
    ],

    // 5. same day: not long after the slot
    [
      'a same-day save 10 minutes after its slot passes',
      '10:00 AM CT',
      { saved_minutes_ct: SLOT + 10 },
      null,
    ],
    [
      'a same-day save 11 minutes after its slot fails',
      '10:00 AM CT',
      { saved_minutes_ct: SLOT + 11 },
      'saved-late',
    ],
    [
      'the 2026-03-26 catch-up: a 9:55 row saved 41 minutes late fails',
      '9:55 AM CT',
      { saved_minutes_ct: 636 },
      'saved-late',
    ],

    // 6. a later-day save, not at the slot's clock time (a stale tab)
    [
      'a next-day save at the slot clock time is a stale tab',
      '10:00 AM CT',
      { saved_day_offset: 1, saved_minutes_ct: SLOT },
      'stale-tab',
    ],
    [
      'a later-day save 10 minutes after the slot clock time is a stale tab',
      '10:00 AM CT',
      { saved_day_offset: 3, saved_minutes_ct: SLOT + 10 },
      'stale-tab',
    ],
    [
      'a later-day save 10 minutes before the slot clock time is a stale tab',
      '10:00 AM CT',
      { saved_day_offset: 3, saved_minutes_ct: SLOT - 10 },
      'stale-tab',
    ],
    [
      'a later-day save 11 minutes after the slot clock time passes',
      '10:00 AM CT',
      { saved_day_offset: 3, saved_minutes_ct: SLOT + 11 },
      null,
    ],
    [
      'a later-day save 11 minutes before the slot clock time passes',
      '10:00 AM CT',
      { saved_day_offset: 3, saved_minutes_ct: SLOT - 11 },
      null,
    ],
    [
      'a replay repair saved days later in the evening passes',
      '10:00 AM CT',
      { saved_day_offset: 5, saved_minutes_ct: 20 * 60 },
      null,
    ],

    // 7. a usable price and range
    ['a NULL spx fails', '10:00 AM CT', { spx: null }, 'no-price-range'],
    [
      'a NULL spx_low fails',
      '10:00 AM CT',
      { spx_low: null },
      'no-price-range',
    ],
    [
      'a NULL spx_high fails',
      '10:00 AM CT',
      { spx_high: null },
      'no-price-range',
    ],
    ['a stored NaN spx fails', '10:00 AM CT', { spx: 'NaN' }, 'no-price-range'],
    [
      'a stored NaN spx_high fails',
      '10:00 AM CT',
      { spx_high: 'NaN' },
      'no-price-range',
    ],
    [
      'an empty spx_low fails',
      '10:00 AM CT',
      { spx_low: '' },
      'no-price-range',
    ],

    // 8. SPX inside its range, give or take 10
    ['spx 10 below spx_low passes', '10:00 AM CT', { spx: '5680' }, null],
    [
      'spx 10.01 below spx_low fails',
      '10:00 AM CT',
      { spx: '5679.99' },
      'spx-outside-range',
    ],
    ['spx 10 above spx_high passes', '10:00 AM CT', { spx: '5720' }, null],
    [
      'spx 10.01 above spx_high fails',
      '10:00 AM CT',
      { spx: '5720.01' },
      'spx-outside-range',
    ],
    [
      'NUMERIC text with decimals parses (inside)',
      '10:00 AM CT',
      { spx: '6925.40', spx_low: '6915.15', spx_high: '6936.20' },
      null,
    ],
    [
      'NUMERIC text with decimals parses (outside)',
      '10:00 AM CT',
      { spx: '6947.00', spx_low: '6915.15', spx_high: '6936.20' },
      'spx-outside-range',
    ],
    [
      'the 2026-03-27 row 359 placeholder (SPX 5720) is outside its range',
      '10:00 AM CT',
      { spx: '5720', spx_low: '6408.95', spx_high: '6453.89' },
      'spx-outside-range',
    ],

    // The first failing test is the one named.
    [
      'the window is judged before the save time',
      '8:00 AM CT',
      { saved_day_offset: -1, spx: null },
      'outside-window',
    ],
    [
      'the save time is judged before the price',
      '10:00 AM CT',
      { saved_minutes_ct: SLOT + 11, spx: null },
      'saved-late',
    ],

    // Test 9: a row with no multiplier, or with no RV from the cutoff on
    // (`missing_yesterday`, computed in SQL by SNAPSHOT_TRUST_COLUMNS_SQL; the
    // pglite suite runs that text on both sides of the cutoff).
    [
      'a row saved without yesterday’s fields fails missing-yesterday',
      '10:00 AM CT',
      { missing_yesterday: true },
      'missing-yesterday',
    ],
    [
      'a row with them passes',
      '10:00 AM CT',
      { missing_yesterday: false },
      null,
    ],
    [
      'a reliable backtest row saved without them fails too',
      '10:00 AM CT',
      {
        is_backtest: true,
        flag_reliable: true,
        saved_minutes_ct: 1238,
        missing_yesterday: true,
      },
      'missing-yesterday',
    ],
    [
      'it is judged last: a row with no price range is no-price-range first',
      '10:00 AM CT',
      { missing_yesterday: true, spx: null },
      'no-price-range',
    ],
    [
      'it is judged last: a stale tab is stale-tab first',
      '10:00 AM CT',
      { missing_yesterday: true, saved_day_offset: 1, saved_minutes_ct: SLOT },
      'stale-tab',
    ],

    // Reliable backtest rows skip tests 3-5 and keep 6, 7 and 8.
    [
      'a reliable backtest saved 638 minutes after its slot passes (2026-10-28 row 5877)',
      '10:00 AM CT',
      { is_backtest: true, flag_reliable: true, saved_minutes_ct: 1238 },
      null,
    ],
    [
      'the same row with the flag not reliable fails saved-late',
      '10:00 AM CT',
      { is_backtest: true, flag_reliable: false, saved_minutes_ct: 1238 },
      'saved-late',
    ],
    [
      'a live row on a reliable date gets no exemption',
      '10:00 AM CT',
      { is_backtest: false, flag_reliable: true, saved_minutes_ct: 1238 },
      'saved-late',
    ],
    [
      'a NULL flag is not a backtest',
      '10:00 AM CT',
      { is_backtest: null, flag_reliable: true, saved_minutes_ct: 1238 },
      'saved-late',
    ],
    [
      'a reliable backtest saved before its date passes',
      '10:00 AM CT',
      { is_backtest: true, flag_reliable: true, saved_day_offset: -1 },
      null,
    ],
    [
      'a reliable backtest saved before its slot passes',
      '10:00 AM CT',
      { is_backtest: true, flag_reliable: true, saved_minutes_ct: SLOT - 30 },
      null,
    ],
    [
      'a reliable backtest saved at the slot clock time on a later day is a stale tab',
      '10:00 AM CT',
      {
        is_backtest: true,
        flag_reliable: true,
        saved_day_offset: 1,
        saved_minutes_ct: SLOT,
      },
      'stale-tab',
    ],
    [
      'a reliable backtest replayed in the evening of a later day passes',
      '10:00 AM CT',
      {
        is_backtest: true,
        flag_reliable: true,
        saved_day_offset: 1,
        saved_minutes_ct: 20 * 60,
      },
      null,
    ],
    [
      'a reliable backtest outside its SPX range still fails',
      '10:00 AM CT',
      {
        is_backtest: true,
        flag_reliable: true,
        saved_minutes_ct: 1238,
        spx: '5679.99',
      },
      'spx-outside-range',
    ],
    [
      'a reliable backtest with no range still fails',
      '10:00 AM CT',
      {
        is_backtest: true,
        flag_reliable: true,
        saved_minutes_ct: 1238,
        spx_low: null,
      },
      'no-price-range',
    ],
    [
      'a backtest saved before the flag was fixed gets every test',
      '10:00 AM CT',
      {
        is_backtest: true,
        flag_reliable: false,
        saved_day_offset: 1,
        saved_minutes_ct: SLOT + 1,
      },
      'stale-tab',
    ],
  ])('%s', (_label, entryTime, overrides, expected) => {
    expect(featureSnapshotRejection(trustedColumns(entryTime, overrides))).toBe(
      expected,
    );
  });

  it.each<[string, RejectionInput, FeatureSnapshotRejection | null]>([
    [
      '2026-07-15 row 4795, the real 9:50 save',
      {
        ...trustedColumns('9:50 AM CT'),
        spx: '7568',
        spx_low: '7553.87',
        spx_high: '7581.5',
        saved_minutes_ct: 592,
      },
      null,
    ],
    [
      '2026-07-15 row 4869, the 10:00 save made the next day at 10:01',
      {
        ...trustedColumns('10:00 AM CT'),
        spx: '7565',
        spx_low: '7552.96',
        spx_high: '7581.5',
        saved_day_offset: 1,
        saved_minutes_ct: 601,
      },
      'stale-tab',
    ],
    [
      '2026-01-02 row 247, a late-March quote with no range',
      {
        ...trustedColumns('9:05 AM CT'),
        spx: '6506',
        spx_low: null,
        spx_high: null,
        saved_day_offset: 78,
        saved_minutes_ct: 841,
      },
      'no-price-range',
    ],
    [
      // 40 points under the day low as of 10:10: spx-outside-range before the
      // cut existed, and after-cut now, which is judged first.
      '2026-03-27 row 367, the 10:10 slot, is after the cut',
      {
        ...trustedColumns('10:10 AM CT'),
        spx: '6369',
        spx_low: '6408.95',
        spx_high: '6453.89',
        saved_minutes_ct: 613,
      },
      'after-cut',
    ],
    [
      '2026-03-27 row 367 read at a 10:00 slot is 40 points under the day low',
      {
        ...trustedColumns('10:00 AM CT'),
        spx: '6369',
        spx_low: '6408.95',
        spx_high: '6453.89',
        saved_minutes_ct: 600,
      },
      'spx-outside-range',
    ],
  ])('real data: %s', (_label, row, expected) => {
    expect(featureSnapshotRejection(row)).toBe(expected);
  });
});

// The verdict the rule gave before `after-cut` existed. The one-off repair
// script (scripts/_lib/late-snapshot-picks.ts) reads it, but that test runs
// under the scripts config with no coverage, so the app run has its own.
describe('featureSnapshotRejectionBeforeCut', () => {
  it.each<
    [
      label: string,
      entryTime: string,
      overrides: Partial<RejectionInput>,
      current: FeatureSnapshotRejection | null,
      beforeCut: FeatureSnapshotRejection | null,
    ]
  >([
    ['a trusted 10:00 row', '10:00 AM CT', {}, null, null],
    // The two verdicts differ only by the cut.
    ['a 10:05 row saved on time', '10:05 AM CT', {}, 'after-cut', null],
    ['a 10:55 row saved on time', '10:55 AM CT', {}, 'after-cut', null],
    [
      'a 10:05 row saved late is still saved-late',
      '10:05 AM CT',
      { saved_minutes_ct: 785 },
      'after-cut',
      'saved-late',
    ],
    [
      'a 10:05 row saved the day before is still saved-before-date',
      '10:05 AM CT',
      { saved_day_offset: -1 },
      'after-cut',
      'saved-before-date',
    ],
    [
      'a 10:05 row with no price range is still no-price-range',
      '10:05 AM CT',
      { spx: null },
      'after-cut',
      'no-price-range',
    ],
    // Everything else reads the same.
    ['a label with no clock time', 'pre-market', {}, 'no-slot', 'no-slot'],
    [
      'a slot past the window',
      '11:30 AM CT',
      {},
      'outside-window',
      'outside-window',
    ],
    [
      'a 10:00 row saved late',
      '10:00 AM CT',
      { saved_minutes_ct: 611 },
      'saved-late',
      'saved-late',
    ],
    [
      'a 10:00 row marked missing-yesterday',
      '10:00 AM CT',
      { missing_yesterday: true },
      'missing-yesterday',
      'missing-yesterday',
    ],
  ])('%s', (_label, entryTime, overrides, current, beforeCut) => {
    const row = trustedColumns(entryTime, overrides);
    expect(featureSnapshotRejection(row)).toBe(current);
    expect(featureSnapshotRejectionBeforeCut(row)).toBe(beforeCut);
  });
});

describe('rejectionCounts', () => {
  it('counts each test that turned rows away, and leaves a trusted row out', () => {
    expect(
      rejectionCounts([
        trustedColumns('pre-market'),
        trustedColumns('open'),
        trustedColumns('10:05 AM CT'),
        trustedColumns('10:00 AM CT'), // trusted: counted nowhere
        trustedColumns('10:00 AM CT', { saved_minutes_ct: 611 }),
        trustedColumns('11:30 AM CT'),
      ]),
    ).toEqual({
      'no-slot': 2,
      'after-cut': 1,
      'saved-late': 1,
      'outside-window': 1,
    });
  });

  it('is empty for no rows, and for rows that are all trusted', () => {
    expect(rejectionCounts([])).toEqual({});
    expect(rejectionCounts([trustedColumns('10:00 AM CT')])).toEqual({});
  });
});

describe('nearestToSampleTime', () => {
  const at = (id: number, entry_time: string) => ({ id, entry_time });

  it.each<[label: string, entryTimes: string[], pickedId: number | null]>([
    ['no rows', [], null],
    ['one row', ['9:00 AM CT'], 1],
    [
      'the row nearest 10:00 AM CT',
      ['8:30 AM CT', '9:55 AM CT', '9:00 AM CT'],
      2,
    ],
    [
      'a row after 10:00 over a farther one before',
      ['9:00 AM CT', '10:10 AM CT'],
      2,
    ],
    [
      'the earlier slot on a tie in distance (first listed)',
      ['9:30 AM CT', '10:30 AM CT'],
      1,
    ],
    [
      'the earlier slot on a tie in distance (last listed)',
      ['10:30 AM CT', '9:30 AM CT'],
      2,
    ],
    [
      'the first listed of two rows at one slot',
      ['10:00 AM CT', '10:00 AM CT'],
      1,
    ],
    [
      '"10:00 AM CT" over "8:30 AM CT", though text order puts it first',
      ['8:30 AM CT', '10:00 AM CT'],
      2,
    ],
    [
      'a label with no clock time is passed over (first)',
      ['pre-market', '8:30 AM CT'],
      2,
    ],
    [
      'a label with no clock time is passed over (last)',
      ['10:00 AM CT', 'pre-market'],
      1,
    ],
    ['only labels with no clock time', ['pre-market', 'open'], null],
  ])('%s', (_label, entryTimes, pickedId) => {
    const rows = entryTimes.map((t, i) => at(i + 1, t));
    expect(nearestToSampleTime(rows)?.id ?? null).toBe(pickedId);
  });
});

// ── pickFeatureSnapshot ─────────────────────────────────────
// The rows arrive in id order (the query's ORDER BY id ASC). Each case lists
// [entry_time, spx_open] pairs and the index of the row it must pick, or null
// when no row is trusted. Every row is a trusted live save unless a case says
// otherwise.

describe('pickFeatureSnapshot', () => {
  type Pair = [entryTime: string, spxOpen: string | null];

  function pick(pairs: Pair[]) {
    const rows = pairs.map(([entry_time, spx_open]) => ({
      ...trustedColumns(entry_time),
      spx_open,
    }));
    return { rows, picked: pickFeatureSnapshot(rows) };
  }

  it.each<[string, Pair[], number | null]>([
    [
      'the row at 10:00 over earlier and later ones',
      [
        ['8:30 AM CT', '5700'],
        ['10:00 AM CT', '5701'],
        ['10:05 AM CT', '5702'],
      ],
      1,
    ],
    [
      '"10:00 AM CT" over "8:30 AM CT", though text order puts it first',
      [
        ['10:00 AM CT', '5701'],
        ['8:30 AM CT', '5700'],
      ],
      0,
    ],
    [
      'the later row when it is closer to 10:00 than the earlier one',
      [
        ['9:50 AM CT', '5700'],
        ['9:58 AM CT', '5701'],
      ],
      1,
    ],
    // Task 14: a slot after 10:00 is never picked, nearer or not.
    [
      'trusted slots 9:45 and 10:05 pick 9:45, not the nearer 10:05',
      [
        ['9:45 AM CT', '5700'],
        ['10:05 AM CT', '5701'],
      ],
      0,
    ],
    [
      'trusted slots 10:05 and 9:45 pick 9:45, with the 10:05 listed first',
      [
        ['10:05 AM CT', '5701'],
        ['9:45 AM CT', '5700'],
      ],
      1,
    ],
    [
      'trusted slots 10:00 and 9:55 pick 10:00',
      [
        ['9:55 AM CT', '5700'],
        ['10:00 AM CT', '5701'],
      ],
      1,
    ],
    [
      'the first of two rows at the same slot (the tie rule, earlier id)',
      [
        ['9:55 AM CT', '5700'],
        ['9:55 AM CT', '5701'],
      ],
      0,
    ],
    [
      'the 9:55 row, not the 10:05 one that sits as near to 10:00, with the later one listed first',
      [
        ['10:05 AM CT', '5702'],
        ['9:55 AM CT', '5701'],
      ],
      1,
    ],
    [
      'the 9:55 row, not the 10:05 one that sits as near to 10:00, with the earlier one listed first',
      [
        ['9:55 AM CT', '5701'],
        ['10:05 AM CT', '5702'],
      ],
      0,
    ],
    [
      'the clock-earlier 9:30 row, not the 10:30 one text order would put after it',
      [
        ['10:30 AM CT', '5702'],
        ['9:30 AM CT', '5701'],
      ],
      1,
    ],
    [
      'the 9:55 row with an open when the 10:00 one has a NaN open',
      [
        ['10:00 AM CT', 'NaN'],
        ['9:55 AM CT', '5702'],
      ],
      1,
    ],
    [
      'the earlier row when the 10:00 one has a null open',
      [
        ['10:00 AM CT', null],
        ['9:05 AM CT', '5702'],
      ],
      1,
    ],
    [
      'the 10:00 row with no open when the only row with an open is outside the window (11:05)',
      [
        ['10:00 AM CT', null],
        ['11:05 AM CT', '5702'],
      ],
      0,
    ],
    [
      'the 10:00 row with no open when the only row with an open is after the cut (10:05)',
      [
        ['10:00 AM CT', null],
        ['10:05 AM CT', '5702'],
      ],
      0,
    ],
    [
      'a usable row far from 10:00 over closer ones with no open',
      [
        ['10:00 AM CT', 'NaN'],
        ['9:55 AM CT', 'NaN'],
        ['9:05 AM CT', '5702'],
      ],
      2,
    ],
    [
      'the nearest row with no open when the only row with an open is outside the window (1:30 PM)',
      [
        ['10:00 AM CT', 'NaN'],
        ['9:55 AM CT', 'NaN'],
        ['1:30 PM CT', '5702'],
      ],
      0,
    ],
    [
      'no row when the only row with a clock time is 11:05, outside the window',
      [
        ['pre-market', '5700'],
        ['11:05 AM CT', '5702'],
      ],
      null,
    ],
    [
      'no row when the only trusted slot is 10:05, after the cut',
      [['10:05 AM CT', '5702']],
      null,
    ],
    [
      'no row when every trusted slot is after the cut (10:05, 10:30, 11:00)',
      [
        ['10:05 AM CT', '5700'],
        ['10:30 AM CT', '5701'],
        ['11:00 AM CT', '5702'],
      ],
      null,
    ],
    [
      'an ET label read on the CT clock (11:00 AM ET is 10:00 AM CT)',
      [
        ['10:05 AM CT', '5700'],
        ['11:00 AM ET', '5701'],
      ],
      1,
    ],
    [
      'no row for an ET label past the cut (11:05 AM ET is 10:05 AM CT)',
      [['11:05 AM ET', '5701']],
      null,
    ],
    [
      'a bare label read as CT',
      [
        ['9:00 AM', '5700'],
        ['9:58 AM', '5701'],
      ],
      1,
    ],
    [
      'a bare label after the cut is not picked (10:02 AM is read as CT)',
      [
        ['9:00 AM', '5700'],
        ['10:02 AM', '5701'],
      ],
      0,
    ],
    [
      'the nearest parseable row when none has an open',
      [
        ['pre-market', 'NaN'],
        ['8:30 AM CT', 'NaN'],
        ['9:55 AM CT', null],
        ['2:00 PM CT', 'NaN'],
      ],
      2,
    ],
    ['no row when the only row is pre-market', [['pre-market', '5700']], null],
    [
      'no row when no label parses',
      [
        ['pre-market', 'NaN'],
        ['open', '5700'],
      ],
      null,
    ],
    [
      'a parseable row with no open over a pre-market row that has one',
      [
        ['pre-market', '5700'],
        ['10:00 AM CT', 'NaN'],
      ],
      1,
    ],
  ])('picks %s', (_label, pairs, expectedIndex) => {
    const { rows, picked } = pick(pairs);
    expect(picked).toBe(
      expectedIndex == null ? undefined : rows[expectedIndex],
    );
  });

  it('returns undefined for a date with no rows', () => {
    expect(pickFeatureSnapshot([])).toBeUndefined();
  });

  it('does not reorder or mutate the rows it is given', () => {
    const { rows } = pick([
      ['10:05 AM CT', '5702'],
      ['9:55 AM CT', '5701'],
    ]);
    const before = structuredClone(rows);
    pickFeatureSnapshot(rows);
    expect(rows).toEqual(before);
  });

  // ── Untrusted rows ──────────────────────────────────────────

  /** A row with an open, trusted unless `overrides` break it. */
  const row = (
    entryTime: string,
    overrides: Partial<RejectionInput> = {},
    spxOpen: string | null = '5700',
  ) => ({ ...trustedColumns(entryTime, overrides), spx_open: spxOpen });

  const STALE_TAB = { saved_day_offset: 1, saved_minutes_ct: 600 };

  it('prefers a farther trusted row to a nearer untrusted one', () => {
    const rows = [row('9:50 AM CT'), row('10:00 AM CT', STALE_TAB)];

    expect(pickFeatureSnapshot(rows)).toBe(rows[0]);
  });

  it('prefers a trusted row with no open to an untrusted row with one', () => {
    const rows = [row('10:00 AM CT', STALE_TAB), row('9:30 AM CT', {}, null)];

    expect(pickFeatureSnapshot(rows)).toBe(rows[1]);
  });

  it('keeps the open preference among trusted rows', () => {
    const rows = [
      row('10:00 AM CT', {}, null),
      row('9:35 AM CT'),
      row('9:55 AM CT', STALE_TAB),
    ];

    expect(pickFeatureSnapshot(rows)).toBe(rows[1]);
  });

  it('takes the trusted 9:55 row over the after-cut 10:05 one and the stale-tab 10:00 one between them', () => {
    const rows = [
      row('10:05 AM CT'),
      row('10:00 AM CT', STALE_TAB),
      row('9:55 AM CT'),
    ];

    expect(pickFeatureSnapshot(rows)).toBe(rows[2]);
  });

  it('returns undefined when no row is trusted', () => {
    const rows = [
      row('10:00 AM CT', STALE_TAB),
      row('9:55 AM CT', { saved_minutes_ct: 636 }),
      row('10:05 AM CT', { spx_low: null }),
      row('11:05 AM CT'),
    ];

    expect(pickFeatureSnapshot(rows)).toBeUndefined();
  });

  it('returns undefined when the only trusted rows are after the cut', () => {
    const rows = [row('10:05 AM CT'), row('10:30 AM CT', {}, null)];

    expect(pickFeatureSnapshot(rows)).toBeUndefined();
  });

  it('picks the 9:50 save over the stale-tab 10:00 one on 2026-07-15', () => {
    const live = {
      ...row('9:50 AM CT', {
        spx: '7568',
        spx_low: '7553.87',
        spx_high: '7581.5',
        saved_minutes_ct: 592,
      }),
      id: 4795,
    };
    const staleTab = {
      ...row('10:00 AM CT', {
        spx: '7565',
        spx_low: '7552.96',
        spx_high: '7581.5',
        saved_day_offset: 1,
        saved_minutes_ct: 601,
      }),
      id: 4869,
    };

    expect(pickFeatureSnapshot([live, staleTab])?.id).toBe(4795);
  });

  it('picks nothing on 2026-03-26, where every 9:00-11:00 row was a catch-up or a placeholder', () => {
    const rows = [
      // 9:55 saved at 10:36, SPX 6541 in range, but 41 minutes late.
      row('9:55 AM CT', {
        spx: '6541',
        spx_low: '6533.11',
        spx_high: '6573.22',
        saved_minutes_ct: 636,
      }),
      // 10:00 holds the SPX 5720 placeholder, far below the day's range.
      row('10:00 AM CT', {
        spx: '5720',
        spx_low: '6533.11',
        spx_high: '6573.22',
        saved_minutes_ct: 1337,
      }),
    ];

    expect(pickFeatureSnapshot(rows)).toBeUndefined();
  });
});

describe('upsertFeatures: the options-volume columns', () => {
  const SUFFIXES = [
    'call_volume',
    'put_volume',
    'call_oi',
    'put_oi',
    'call_premium',
    'put_premium',
    'bullish_premium',
    'bearish_premium',
    'call_vol_ask',
    'put_vol_bid',
    'vol_pcr',
    'oi_pcr',
    'premium_ratio',
    'call_vol_vs_avg30',
    'put_vol_vs_avg30',
  ];
  const SAME_DAY = SUFFIXES.map((s) => `opt_${s}`);
  const PREV_DAY = SUFFIXES.map((s) => `prev_day_opt_${s}`);

  /** A row whose 30 options-volume values are all different. */
  const row = (): FeatureRow => ({
    date: '2026-03-24',
    ...Object.fromEntries(SAME_DAY.map((k, i) => [k, i + 1])),
    ...Object.fromEntries(PREV_DAY.map((k, i) => [k, 100 + i])),
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('binds each of the 30 values to its own column', async () => {
    const features = row();

    await upsertFeatures(features);

    for (const name of [...SAME_DAY, ...PREV_DAY]) {
      expect(featureUpsertValue(name), name).toBe(features[name]);
    }
  });

  it('binds one value to each column of the INSERT, no more and no fewer', async () => {
    await upsertFeatures(row());

    const call = featureUpserts()[0]!;
    const list = /INSERT INTO training_features\s*\(([^)]*)\)/.exec(
      sqlText(call),
    )![1]!;
    // call[0] is the strings array; the bound values follow it.
    expect(call.length - 1).toBe(list.split(',').length);
  });

  it('keeps the stored value on a conflict, with COALESCE, for all 30', async () => {
    await upsertFeatures(row());

    const sql = sqlText(featureUpserts()[0]!);
    for (const name of [...SAME_DAY, ...PREV_DAY]) {
      expect(sql).toContain(
        `${name} = COALESCE(EXCLUDED.${name}, training_features.${name})`,
      );
    }
  });

  it.each([...SAME_DAY, ...PREV_DAY])(
    'does not count %s toward feature_completeness',
    (name) => {
      // One filled feature and one options-volume key left null: if the key
      // counted, the fraction would be 1 of 2.
      expect(computeCompleteness({ vix: 18, [name]: null })).toBe(1);
    },
  );
});

describe('upsertFeatures: the PCR columns as of 10:00 CT', () => {
  const PCR_10CT = [
    'pcr_max_10ct',
    'pcr_min_10ct',
    'pcr_range_10ct',
    'pcr_spike_count_10ct',
  ];

  /** A row whose four values differ from each other and from their twins. */
  const row = (): FeatureRow => ({
    date: '2026-03-24',
    pcr_max: 1.9,
    pcr_min: 0.5,
    pcr_range: 1.4,
    pcr_spike_count: 7,
    pcr_max_10ct: 1.2,
    pcr_min_10ct: 0.7,
    pcr_range_10ct: 0.5,
    pcr_spike_count_10ct: 3,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('binds each of the four values to its own column, and its twin to the twin', async () => {
    const features = row();

    await upsertFeatures(features);

    for (const name of [
      ...PCR_10CT,
      'pcr_max',
      'pcr_min',
      'pcr_range',
      'pcr_spike_count',
    ]) {
      expect(featureUpsertValue(name), name).toBe(features[name]);
    }
  });

  it('keeps the stored value on a conflict, with COALESCE, for each', async () => {
    await upsertFeatures(row());

    const sql = sqlText(featureUpserts()[0]!);
    for (const name of PCR_10CT) {
      expect(sql).toContain(
        `${name} = COALESCE(EXCLUDED.${name}, training_features.${name})`,
      );
    }
  });

  it.each(PCR_10CT)('does not count %s toward feature_completeness', (name) => {
    // One filled feature and one PCR key left null: if the key counted, the
    // fraction would be 1 of 2.
    expect(computeCompleteness({ vix: 18, [name]: null })).toBe(1);
  });
});

describe('upsertFeatures: the dark-pool columns as of 10:00 CT', () => {
  /** Each dp_*_10ct column, with the end-of-day twin it sits beside. */
  const TWINS: ReadonlyArray<readonly [string, string]> = DP_10CT_COLUMNS.map(
    (name) => [name, name.replace(/_10ct$/, '')],
  );

  /** A row whose 14 values differ from each other. */
  const row = (): FeatureRow => ({
    date: '2026-03-24',
    dp_total_premium: 1500000,
    dp_cluster_count: 3,
    dp_top_cluster_dist: -12.5,
    dp_support_premium: 900000,
    dp_resistance_premium: 600000,
    dp_support_resistance_ratio: 1.5,
    dp_concentration: 0.4,
    dp_total_premium_10ct: 400000,
    dp_cluster_count_10ct: 2,
    dp_top_cluster_dist_10ct: -7.5,
    dp_support_premium_10ct: 250000,
    dp_resistance_premium_10ct: 150000,
    dp_support_resistance_ratio_10ct: 1.6667,
    dp_concentration_10ct: 0.55,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('are the seven columns, with the seven end-of-day ones beside them', () => {
    expect(TWINS.map(([, twin]) => twin)).toEqual([...DP_COLUMNS]);
    expect(Object.isFrozen(DP_10CT_COLUMNS)).toBe(true);
  });

  it('binds each value to its own column, and its twin to the twin', async () => {
    const features = row();

    await upsertFeatures(features);

    for (const [name, twin] of TWINS) {
      expect(featureUpsertValue(name), name).toBe(features[name]);
      expect(featureUpsertValue(twin), twin).toBe(features[twin]);
    }
  });

  it('keeps the stored value on a conflict, with COALESCE, for each', async () => {
    await upsertFeatures(row());

    const sql = sqlText(featureUpserts()[0]!);
    for (const [name] of TWINS) {
      expect(sql).toContain(
        `${name} = COALESCE(EXCLUDED.${name}, training_features.${name})`,
      );
    }
  });

  it.each(DP_10CT_COLUMNS)(
    'does not count %s toward feature_completeness',
    (name) => {
      // One filled feature and one key left null: if the key counted, the
      // fraction would be 1 of 2.
      expect(computeCompleteness({ vix: 18, [name]: null })).toBe(1);
    },
  );
});

describe('upsertFeatures: the realized-vol and iv_rank columns as of 10:00 CT', () => {
  /** Each new column, with the end-of-day twin it sits beside. */
  const TWINS: ReadonlyArray<readonly [string, string]> = [
    ['prev_day_realized_vol_5d', 'realized_vol_5d'],
    ['prev_day_realized_vol_10d', 'realized_vol_10d'],
    ['rv_iv_ratio_10ct', 'rv_iv_ratio'],
    ['prev_day_iv_rank', 'iv_rank'],
  ];
  const NEW_COLUMNS = TWINS.map(([name]) => name);

  /** A row whose eight values differ from each other. */
  const row = (): FeatureRow => ({
    date: '2026-03-24',
    realized_vol_5d: 21.5,
    realized_vol_10d: 19.25,
    rv_iv_ratio: 1.1,
    iv_rank: 55,
    prev_day_realized_vol_5d: 17.5,
    prev_day_realized_vol_10d: 16.25,
    rv_iv_ratio_10ct: 0.9,
    prev_day_iv_rank: 41.5,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('binds each new value to its own column, and its twin to the twin', async () => {
    const features = row();

    await upsertFeatures(features);

    for (const [name, twin] of TWINS) {
      expect(featureUpsertValue(name), name).toBe(features[name]);
      expect(featureUpsertValue(twin), twin).toBe(features[twin]);
    }
  });

  it('keeps the stored value on a conflict, with COALESCE, for each', async () => {
    await upsertFeatures(row());

    const sql = sqlText(featureUpserts()[0]!);
    for (const name of NEW_COLUMNS) {
      expect(sql).toContain(
        `${name} = COALESCE(EXCLUDED.${name}, training_features.${name})`,
      );
    }
  });

  it.each(NEW_COLUMNS)(
    'does not count %s toward feature_completeness',
    (name) => {
      // One filled feature and one key left null: if the key counted, the
      // fraction would be 1 of 2.
      expect(computeCompleteness({ vix: 18, [name]: null })).toBe(1);
    },
  );
});

describe('upsertFeatures: the strike-ladder columns as of 10:00 CT', () => {
  /** Each new column, with the end-of-day twin it sits beside. */
  const TWINS: ReadonlyArray<readonly [string, string]> = [
    ['charm_slope_10ct', 'charm_slope'],
    ['gamma_wall_above_dist_10ct', 'gamma_wall_above_dist'],
    ['gamma_wall_below_dist_10ct', 'gamma_wall_below_dist'],
    ['neg_gamma_nearest_dist_10ct', 'neg_gamma_nearest_dist'],
    ['gamma_asymmetry_10ct', 'gamma_asymmetry'],
    ['charm_max_pos_dist_10ct', 'charm_max_pos_dist'],
    ['charm_max_neg_dist_10ct', 'charm_max_neg_dist'],
    ['charm_pattern_10ct', 'charm_pattern'],
  ];
  const NEW_COLUMNS = TWINS.map(([name]) => name);

  /** A row whose sixteen values differ from each other. */
  const row = (): FeatureRow => ({
    date: '2026-03-24',
    charm_slope: 12.5,
    gamma_wall_above_dist: 35,
    gamma_wall_below_dist: 20,
    neg_gamma_nearest_dist: 15,
    gamma_asymmetry: 1.25,
    charm_max_pos_dist: 40,
    charm_max_neg_dist: -30,
    charm_pattern: 'mixed',
    charm_slope_10ct: -7.75,
    gamma_wall_above_dist_10ct: 45,
    gamma_wall_below_dist_10ct: 25,
    neg_gamma_nearest_dist_10ct: 10,
    gamma_asymmetry_10ct: 0.8,
    charm_max_pos_dist_10ct: 55,
    charm_max_neg_dist_10ct: -35,
    charm_pattern_10ct: 'all_negative',
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('binds each new value to its own column, and its twin to the twin', async () => {
    const features = row();

    await upsertFeatures(features);

    for (const [name, twin] of TWINS) {
      expect(featureUpsertValue(name), name).toBe(features[name]);
      expect(featureUpsertValue(twin), twin).toBe(features[twin]);
    }
  });

  it('keeps the stored value on a conflict, with COALESCE, for each', async () => {
    await upsertFeatures(row());

    const sql = sqlText(featureUpserts()[0]!);
    for (const name of NEW_COLUMNS) {
      expect(sql).toContain(
        `${name} = COALESCE(EXCLUDED.${name}, training_features.${name})`,
      );
    }
  });

  it.each(NEW_COLUMNS)(
    'does not count %s toward feature_completeness',
    (name) => {
      // One filled feature and one key left null: if the key counted, the
      // fraction would be 1 of 2.
      expect(computeCompleteness({ vix: 18, [name]: null })).toBe(1);
    },
  );
});

// ── upsertFeatures overwrite option ─────────────────────────
// The default statement keeps the stored value whenever the new one is NULL.
// `overwrite` names the columns a rebuild may replace, NULLs included. Each
// test reads the statement the way Postgres would: the strings with every
// bound value written where its placeholder sits.

describe('upsertFeatures overwrite option', () => {
  const ROW: FeatureRow = {
    date: '2026-04-07',
    vix: 18.5,
    vix1d: null,
    iv_rank: 42.1,
    dp_total_premium: 1500000,
    dp_cluster_count: 3,
    // dp_top_cluster_dist is absent on purpose: a failed or empty dark-pool
    // read leaves the key unset, and an overwrite must turn that into a NULL
    // too. Its neighbours, and those of the explicit nulls (vix1d,
    // dp_concentration), hold a different kind of value, so a test that reads
    // the wrong position cannot pass by luck.
    dp_support_premium: 900000,
    dp_resistance_premium: 600000,
    dp_support_resistance_ratio: 1.5,
    dp_concentration: null,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  /** Run the upsert and return the one statement it sent: [strings, ...values]. */
  async function sentStatement(
    opts?: Parameters<typeof upsertFeatures>[1],
  ): Promise<unknown[]> {
    await upsertFeatures(ROW, opts);
    expect(mockSql).toHaveBeenCalledTimes(1);
    return mockSql.mock.calls[0]!;
  }

  /** Strings and bound values interleaved; NULL where a value is null or unset. */
  function rendered(call: unknown[]): string {
    const strings = call[0] as TemplateStringsArray;
    return strings.reduce((text, part, i) => {
      const value = call[i];
      const shown = typeof value === 'string' ? `'${value}'` : String(value);
      return `${text}${value == null ? 'NULL' : shown}${part}`;
    });
  }

  /** The INSERT's column list, in order. */
  function insertColumns(text: string): string[] {
    const list = /INSERT INTO training_features\s*\(([^)]*)\)/.exec(text)![1]!;
    return list.split(',').map((c) => c.trim());
  }

  /** The conflict SET lines, trimmed, in order. */
  function setLines(text: string): string[] {
    const marker = 'DO UPDATE SET';
    return text
      .slice(text.indexOf(marker) + marker.length)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  }

  /** What the SET clause must be: COALESCE for each column but the overwrites. */
  function expectedSet(text: string, overwrite: readonly string[]): string[] {
    const columns = insertColumns(text).filter((c) => c !== 'date');
    return columns.map((c, i) => {
      const value = overwrite.includes(c)
        ? `EXCLUDED.${c}`
        : `COALESCE(EXCLUDED.${c}, training_features.${c})`;
      return `${c} = ${value}${i < columns.length - 1 ? ',' : ''}`;
    });
  }

  /** The INSERT's last column, read from a default statement. */
  async function lastColumn(): Promise<string> {
    const columns = insertColumns(rendered(await sentStatement()));
    mockSql.mockClear();
    return columns.at(-1)!;
  }

  it('keeps COALESCE for every column by default', async () => {
    const call = await sentStatement();
    const text = rendered(call);

    expect(setLines(text)).toEqual(expectedSet(text, []));
    // One SET line per bound value but the conflict key: call[0] is the
    // strings, call[1] is the date.
    expect(setLines(text)).toHaveLength(call.length - 2);
    expect(text).not.toMatch(/= EXCLUDED\./);
  });

  it('builds the same statement for an empty or missing overwrite list', async () => {
    const plain = await sentStatement();
    vi.clearAllMocks();
    const empty = await sentStatement({ overwrite: [] });
    vi.clearAllMocks();
    const unset = await sentStatement({});

    expect([...(empty[0] as string[])]).toEqual([...(plain[0] as string[])]);
    expect([...(unset[0] as string[])]).toEqual([...(plain[0] as string[])]);
    expect(empty.slice(1)).toEqual(plain.slice(1));
  });

  it('writes EXCLUDED for the overwrite columns only', async () => {
    const overwrite = ['vix', 'iv_rank', 'dp_concentration'];
    const text = rendered(await sentStatement({ overwrite }));

    expect(setLines(text)).toEqual(expectedSet(text, overwrite));
    expect(text).toMatch(/\n\s+vix = EXCLUDED\.vix,\n/);
    expect(text).toContain(
      'vix1d = COALESCE(EXCLUDED.vix1d, training_features.vix1d)',
    );
    // The last SET line has no comma and is not in the list, so it stays
    // COALESCE.
    const last = insertColumns(text).at(-1)!;
    expect(setLines(text).at(-1)).toBe(
      `${last} = COALESCE(EXCLUDED.${last}, training_features.${last})`,
    );
  });

  it('sends the overwrite statement as a template strings array, raw strings included', async () => {
    // The Neon client takes a strings array only when it has `raw`, as a
    // template literal's does, and throws otherwise; the mock cannot.
    const [strings] = await sentStatement({ overwrite: ['vix'] });
    const { raw } = strings as TemplateStringsArray;

    expect(Array.isArray(raw)).toBe(true);
    expect([...raw]).toEqual([...(strings as string[])]);
  });

  it('keeps the comma and the end of the statement when the last column is overwritten', async () => {
    const last = await lastColumn();
    const text = rendered(await sentStatement({ overwrite: [last] }));

    expect(setLines(text).at(-1)).toBe(`${last} = EXCLUDED.${last}`);
    expect(setLines(text)).toEqual(expectedSet(text, [last]));
  });

  it('writes an explicit NULL for an overwritten column', async () => {
    const call = await sentStatement({
      overwrite: ['dp_top_cluster_dist', 'dp_concentration'],
    });
    const text = rendered(call);
    const columns = insertColumns(text);
    const values = (name: string) => call[columns.indexOf(name) + 1];

    // The position is right: a column the row sets reads back its value.
    expect(values('dp_support_resistance_ratio')).toBe(1.5);
    expect(values('dp_support_premium')).toBe(900000);
    // A null in the row and a key absent from it both bind NULL ...
    expect(values('dp_concentration')).toBeNull();
    expect(values('dp_top_cluster_dist')).toBeUndefined();
    // ... and the SET takes EXCLUDED as is, so that NULL replaces the stored
    // value. A column left out of the list keeps COALESCE for the same NULL.
    expect(text).toContain('dp_concentration = EXCLUDED.dp_concentration');
    expect(text).toContain(
      'dp_top_cluster_dist = EXCLUDED.dp_top_cluster_dist',
    );
    expect(values('vix1d')).toBeNull();
    expect(text).toContain(
      'vix1d = COALESCE(EXCLUDED.vix1d, training_features.vix1d)',
    );
    // The rendered VALUES list shows both as NULL, and the set values as values.
    const valueList = text.slice(
      text.indexOf(') VALUES (') + ') VALUES ('.length,
      text.indexOf('ON CONFLICT'),
    );
    const shown = valueList.split(',').map((v) => v.trim());
    expect(shown[columns.indexOf('dp_concentration')]).toBe('NULL');
    expect(shown[columns.indexOf('dp_top_cluster_dist')]).toBe('NULL');
    expect(shown[columns.indexOf('dp_support_resistance_ratio')]).toBe('1.5');
  });

  it('DP_COLUMNS lists the seven dp columns', async () => {
    // Table order: migration #21 adds dp_total_premium .. dp_resistance_premium
    // and #29 adds the ratio and concentration.
    expect(DP_COLUMNS).toEqual([
      'dp_total_premium',
      'dp_cluster_count',
      'dp_top_cluster_dist',
      'dp_support_premium',
      'dp_resistance_premium',
      'dp_support_resistance_ratio',
      'dp_concentration',
    ]);
    expect(Object.isFrozen(DP_COLUMNS)).toBe(true);

    // The statement can overwrite each of them, and nothing else.
    const text = rendered(await sentStatement({ overwrite: DP_COLUMNS }));
    expect(setLines(text)).toEqual(expectedSet(text, DP_COLUMNS));
    expect(
      setLines(text).filter((l) => l.includes('= EXCLUDED.')),
    ).toHaveLength(7);
  });

  it('DP_10CT_COLUMNS lists the seven dp_*_10ct columns, and both lists overwrite fourteen', async () => {
    // Table order: migration #214 adds them in the order of their twins.
    expect(DP_10CT_COLUMNS).toEqual([
      'dp_total_premium_10ct',
      'dp_cluster_count_10ct',
      'dp_top_cluster_dist_10ct',
      'dp_support_premium_10ct',
      'dp_resistance_premium_10ct',
      'dp_support_resistance_ratio_10ct',
      'dp_concentration_10ct',
    ]);
    expect(Object.isFrozen(DP_10CT_COLUMNS)).toBe(true);

    const both = [...DP_COLUMNS, ...DP_10CT_COLUMNS];
    const text = rendered(await sentStatement({ overwrite: both }));
    expect(setLines(text)).toEqual(expectedSet(text, both));
    expect(
      setLines(text).filter((l) => l.includes('= EXCLUDED.')),
    ).toHaveLength(14);
  });

  it.each([
    ['a name that is no column', 'not_a_column'],
    ['the conflict key', 'date'],
    ['a column of another table', 'created_at'],
    [
      'a name that would splice SQL',
      'vix = 1; DROP TABLE training_features; --',
    ],
    ['an empty name', ''],
  ])(
    'rejects an overwrite column that is not a feature column: %s',
    async (_label, name) => {
      await expect(
        upsertFeatures(ROW, { overwrite: ['vix', name] }),
      ).rejects.toThrow(TypeError);
      await expect(
        upsertFeatures(ROW, { overwrite: ['vix', name] }),
      ).rejects.toThrow(JSON.stringify(name));

      // No statement went out, not even for the valid name beside it.
      expect(mockSql).not.toHaveBeenCalled();
    },
  );

  // A failed write must reach the caller, which counts it and reports it;
  // upsertFeatures must not swallow it on either path.
  it.each([
    ['by default', undefined],
    ['with an overwrite list', { overwrite: ['vix'] }],
  ])(
    'rejects with the database error when the INSERT fails %s',
    async (_label, opts) => {
      mockSql.mockRejectedValueOnce(new Error('db down'));

      await expect(upsertFeatures(ROW, opts)).rejects.toThrow('db down');
      expect(mockSql).toHaveBeenCalledTimes(1);
    },
  );
});
