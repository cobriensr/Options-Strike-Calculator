// @vitest-environment node

import {
  describe,
  it,
  expect,
  expectTypeOf,
  vi,
  beforeEach,
  afterEach,
} from 'vitest';

// Mock @neondatabase/serverless before importing db module
const mockSql = vi.fn() as ReturnType<typeof vi.fn> & {
  transaction: ReturnType<typeof vi.fn>;
};
mockSql.transaction = vi.fn().mockResolvedValue([]);
vi.mock('@neondatabase/serverless', () => ({
  neon: vi.fn(() => mockSql),
}));
vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import logger from '../_lib/logger.js';
import { MIGRATIONS } from '../_lib/db-migrations.js';
import {
  getDb,
  _resetDb,
  initDb,
  migrateDb,
  assertMigrationsWellFormed,
  saveSnapshot,
  saveAnalysis,
  saveOutcome,
  savePositions,
  getLatestPositions,
  getPreviousRecommendation,
  getFlowData,
  formatFlowDataForClaude,
  getGreekExposure,
  formatGreekExposureForClaude,
  getSpotExposures,
  formatSpotExposuresForClaude,
  getMarketInternalsToday,
  getVixOhlcFromSnapshots,
  saveDarkPoolSnapshot,
  withDbRetry,
  isRetryableDbError,
  TransientDbError,
} from '../_lib/db.js';
import type { GreekExposureRow, SpotExposureRow } from '../_lib/db.js';
import { neon } from '@neondatabase/serverless';

// ── Helper factories (outer scope for SonarLint S7721) ──────

function makeAggRow(
  netGamma: number,
  overrides: Partial<GreekExposureRow> = {},
): GreekExposureRow {
  return {
    expiry: '2026-03-24',
    dte: -1,
    callGamma: Math.max(netGamma, 0),
    putGamma: Math.min(netGamma, 0),
    netGamma,
    callCharm: 500_000,
    putCharm: -300_000,
    netCharm: 200_000,
    callDelta: 1_000_000,
    putDelta: -800_000,
    netDelta: 200_000,
    callVanna: 100_000,
    putVanna: -60_000,
    ...overrides,
  };
}

function makeZeroDteRow(
  overrides: Partial<GreekExposureRow> = {},
): GreekExposureRow {
  return {
    expiry: '2026-03-24',
    dte: 0,
    callGamma: null,
    putGamma: null,
    netGamma: null,
    callCharm: 100_000,
    putCharm: -80_000,
    netCharm: 20_000,
    callDelta: 200_000,
    putDelta: -150_000,
    netDelta: 50_000,
    callVanna: 25_000,
    putVanna: -15_000,
    ...overrides,
  };
}

function makeSpotRow(
  overrides: Partial<SpotExposureRow> = {},
): SpotExposureRow {
  return {
    timestamp: '2026-03-24T14:00:00.000Z',
    price: 5825,
    gammaOi: 100_000_000_000,
    gammaVol: 50_000_000_000,
    gammaDir: 30_000_000_000,
    charmOi: -500_000_000_000,
    charmVol: -100_000_000_000,
    charmDir: -80_000_000_000,
    vannaOi: 300_000_000_000,
    vannaVol: 50_000_000_000,
    vannaDir: 40_000_000_000,
    ...overrides,
  };
}

/** The UTC clock times 'HH:MM' from `from` to `to` inclusive, one a minute. */
function clockMinutes(from: string, to: string): string[] {
  const times: string[] = [];
  const end = Date.parse(`2000-01-01T${to}:00Z`);
  for (let t = Date.parse(`2000-01-01T${from}:00Z`); t <= end; t += 60_000) {
    times.push(new Date(t).toISOString().slice(11, 16));
  }
  return times;
}

/**
 * One row at each UTC clock time of `day`. The price is 5000 plus the minutes
 * since 00:00 UTC (14:20 is 5860), so a printed line names the row it came from.
 */
function spotRowsAt(day: string, times: string[]): SpotExposureRow[] {
  return times.map((time) => {
    const [hours, minutes] = time.split(':').map(Number);
    return makeSpotRow({
      timestamp: `${day}T${time}:00.000Z`,
      price: 5000 + hours! * 60 + minutes!,
    });
  });
}

/**
 * The lines under "Recent History (5-min intervals):", each cut before its
 * first figure after the price, so a row reads "<time> ET — SPX: <price>" and
 * a step with no row reads "<time> ET — no data".
 */
function historyLabels(text: string): string[] {
  const lines = text.split('\n');
  const at = lines.indexOf('  Recent History (5-min intervals):');
  expect(at).toBeGreaterThanOrEqual(0);
  return lines.slice(at + 1).map((line) => line.trim().split(' | ')[0]!);
}

// The Rule 16 regime label reads the figure printed beside it (repo-wide call
// 6, owner 2026-12-07), so each row is a raw net gamma, the text it prints as,
// and the tier of that text with the prompt's operators (POSITIVE is "> 50,000"
// of the printed 50,000, MILDLY NEGATIVE is "-50,000 to 0"). A raw value just
// inside a threshold takes the tier of its printed figure: 50,030 prints
// "+50.0K", which is not above 50,000. The two blocks print the same text for
// the same number (the Greek block in raw units, the spot-GEX block in
// screenshot scale), so one table drives both. The DEEPLY NEGATIVE edge is the
// prompt's "below -150,000", so a printed "-150.0K" is MODERATELY NEGATIVE and
// only "-150.1K" and beyond is DEEPLY NEGATIVE.
const REGIME_EDGES: ReadonlyArray<readonly [number, string, string]> = [
  [100_000, '+100.0K', 'POSITIVE'],
  [50_060, '+50.1K', 'POSITIVE'],
  [50_030, '+50.0K', 'MILDLY POSITIVE'],
  [50_000, '+50.0K', 'MILDLY POSITIVE'],
  [49_960, '+50.0K', 'MILDLY POSITIVE'],
  [25_000, '+25.0K', 'MILDLY POSITIVE'],
  [1, '+1', 'MILDLY POSITIVE'],
  [0.6, '+1', 'MILDLY POSITIVE'],
  [0.4, '0', 'MILDLY NEGATIVE'],
  [0, '0', 'MILDLY NEGATIVE'],
  [-0.4, '0', 'MILDLY NEGATIVE'],
  [-0.6, '-1', 'MILDLY NEGATIVE'],
  [-25_000, '-25.0K', 'MILDLY NEGATIVE'],
  [-49_940, '-49.9K', 'MILDLY NEGATIVE'],
  [-49_960, '-50.0K', 'MODERATELY NEGATIVE'],
  [-50_000, '-50.0K', 'MODERATELY NEGATIVE'],
  [-50_040, '-50.0K', 'MODERATELY NEGATIVE'],
  [-100_000, '-100.0K', 'MODERATELY NEGATIVE'],
  [-149_940, '-149.9K', 'MODERATELY NEGATIVE'],
  [-149_960, '-150.0K', 'MODERATELY NEGATIVE'],
  [-150_000, '-150.0K', 'MODERATELY NEGATIVE'],
  [-150_040, '-150.0K', 'MODERATELY NEGATIVE'],
  [-150_060, '-150.1K', 'DEEPLY NEGATIVE'],
  [-200_000, '-200.0K', 'DEEPLY NEGATIVE'],
];

describe('db.ts', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, DATABASE_URL: 'postgres://test' };
    vi.restoreAllMocks();
    mockSql.mockReset();
    mockSql.transaction = vi.fn().mockResolvedValue([]);
    vi.mocked(neon).mockReturnValue(mockSql as never);
    _resetDb();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // ============================================================
  // getDb
  // ============================================================
  describe('getDb', () => {
    it('returns a sql tagged template function', () => {
      const sql = getDb();
      expect(neon).toHaveBeenCalledWith('postgres://test');
      expect(sql).toBe(mockSql);
    });

    it('throws when DATABASE_URL is not set', () => {
      delete process.env.DATABASE_URL;
      expect(() => getDb()).toThrow('DATABASE_URL not configured');
    });

    function failureOf(run: () => unknown): Error {
      try {
        run();
      } catch (err) {
        return err as Error;
      }
      throw new Error('getDb was expected to throw and did not');
    }

    // `new URL` drops a tab, CR and LF inside a string without a word, so the
    // driver builds a client from such a URL. On 1.2.2 it rebuilds the URL from
    // the parsed pieces before it sends it, so no CR, LF or NUL reaches a header
    // (probed against the installed package); a driver that sent the raw string
    // would have Node reject the header value with an error that holds the whole
    // string. getDb refuses such a URL first, as defense in depth. The driver is
    // mocked here, so these tests pin getDb's own check.
    describe('a URL with a NUL, CR or LF inside', () => {
      const REFUSED = 'DATABASE_URL is not a URL the database driver accepts';
      const WITH_SECRET = 'postgres://owner:s3cret@ep-plan.neon.tech/neondb';

      // restoreAllMocks does not clear the call history of a vi.fn(), and these
      // tests assert on how often neon() was called.
      beforeEach(() => {
        vi.mocked(neon).mockClear();
      });

      it.each([
        ['a line feed', 'postgres://owner:s3\ncret@ep-plan.neon.tech/neondb'],
        [
          'a carriage return',
          'postgres://owner:s3\rcret@ep-plan.neon.tech/neondb',
        ],
        ['a NUL', 'postgres://owner:s3\0cret@ep-plan.neon.tech/neondb'],
      ])(
        'throws the fixed message, with no cause and without calling neon(), for %s',
        (_label, url) => {
          process.env.DATABASE_URL = url;

          const failure = failureOf(() => getDb());

          expect(failure.message).toBe(REFUSED);
          expect('cause' in failure).toBe(false);
          for (const part of ['owner', 's3', 'cret', 'ep-plan']) {
            expect(failure.message).not.toContain(part);
          }
          expect(neon).not.toHaveBeenCalled();
        },
      );

      it('caches nothing: the next call, with the URL fixed, builds a client', () => {
        process.env.DATABASE_URL = 'postgres://owner:s3\ncret@ep-plan/neondb';
        expect(() => getDb()).toThrow(REFUSED);

        process.env.DATABASE_URL = WITH_SECRET;

        expect(getDb()).toBe(mockSql);
        expect(neon).toHaveBeenCalledTimes(1);
      });

      // `echo "$URL" | vercel env add` leaves a newline after the value, and a
      // refusal here would take production down: it passes, as it always did.
      // Only getDb's own check is under test: the driver is mocked, so what the
      // real driver does with a URL that has whitespace at its start is not
      // asked here. db-real-driver.test.ts asks it: the driver refuses a space
      // before the scheme and leaks the URL, and refuses two leading whitespace
      // characters without naming the URL.
      it.each([
        ['one trailing line feed', `${WITH_SECRET}\n`],
        ['a trailing CR LF', `${WITH_SECRET}\r\n`],
        [
          'spaces and tabs at the end, and a trailing line feed',
          `${WITH_SECRET}\t \n`,
        ],
      ])('passes %s to neon() unchanged', (_label, url) => {
        process.env.DATABASE_URL = url;

        expect(getDb()).toBe(mockSql);
        expect(neon).toHaveBeenCalledWith(url);
      });

      it('trims only a tab, LF, CR and space at the ends: a NUL at the end is refused', () => {
        process.env.DATABASE_URL = `${WITH_SECRET}\0`;

        expect(() => getDb()).toThrow(REFUSED);
        expect(neon).not.toHaveBeenCalled();
      });
    });

    describe('a URL the driver’s first query cannot parse', () => {
      // Since 1.2.x (installed 1.2.2) `neon()` takes any string and parses
      // nothing. The first query does, and its error's message ends with the
      // whole URL: user and password included. getDb runs the same two `new URL` parses first, so a URL that
      // fails them never reaches an error (the CLI prints what getDb throws, and
      // in api/ it reaches Sentry). The driver is mocked here, so these tests pin
      // what getDb does with such a URL; db-real-driver.test.ts runs the real
      // driver over the same kinds of URL.
      const URL_WITH_SECRET = String.raw`postgres://owner:s3\cret@ep-plan.neon.tech/neondb`;
      const VALID = 'postgresql://owner:pw@ep-plan.neon.tech/neondb';

      // restoreAllMocks does not clear the call history of a vi.fn().
      beforeEach(() => {
        vi.mocked(neon).mockClear();
      });

      it.each([
        ['a backslash in the password', URL_WITH_SECRET],
        [
          'a port that is not a number',
          'postgres://owner:s3cret@ep-plan:x/neondb',
        ],
        [
          'no scheme: a path that reads like a socket address',
          '/owner:s3cret@ep-plan.neon.tech/neondb',
        ],
        ['a space before the scheme', ` ${VALID}`],
      ])(
        'throws the fixed message with no part of the URL, no cause, and builds no client, for %s',
        (_label, url) => {
          process.env.DATABASE_URL = url;

          const failure = failureOf(() => getDb());

          expect(failure.message).toBe(
            'DATABASE_URL is not a URL the database driver accepts',
          );
          expect('cause' in failure).toBe(false);
          for (const part of ['owner', 's3', 'cret', 'ep-plan', 'neondb']) {
            expect(failure.message).not.toContain(part);
          }
          expect(neon).not.toHaveBeenCalled();
        },
      );

      it('caches nothing: the next call, with a URL that parses, builds a client', () => {
        process.env.DATABASE_URL = URL_WITH_SECRET;
        expect(() => getDb()).toThrow(
          'DATABASE_URL is not a URL the database driver accepts',
        );

        process.env.DATABASE_URL = VALID;

        expect(getDb()).toBe(mockSql);
        expect(neon).toHaveBeenCalledTimes(1);
      });

      it('leaves a URL the driver accepts alone: it is passed through unchanged', () => {
        const url = `${VALID}?sslmode=require`;
        process.env.DATABASE_URL = url;

        expect(getDb()).toBe(mockSql);
        expect(neon).toHaveBeenCalledExactlyOnceWith(url);
      });
    });
  });

  // ============================================================
  // initDb
  // ============================================================
  describe('initDb', () => {
    it('runs CREATE TABLE and CREATE INDEX statements', async () => {
      mockSql.mockResolvedValue([]);

      await initDb();

      // 3 CREATE TABLEs + 6 CREATE INDEXes = 9 calls (positions moved to migration #1)
      expect(mockSql).toHaveBeenCalledTimes(9);
    });
  });

  // ============================================================
  // saveSnapshot
  // ============================================================
  describe('saveSnapshot', () => {
    it('inserts and returns the new id', async () => {
      mockSql.mockResolvedValueOnce([{ id: 42 }]);

      const id = await saveSnapshot({
        date: '2026-03-10',
        entryTime: '09:35',
        spx: 5500,
        vix: 18,
        vix1d: 15,
        vix9d: 17,
      });

      expect(id).toBe(42);
      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('upserts and returns id on conflict', async () => {
      mockSql.mockResolvedValueOnce([{ id: 7 }]);

      const id = await saveSnapshot({
        date: '2026-03-10',
        entryTime: '09:35',
      });

      expect(id).toBe(7);
      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('returns null when upsert returns empty', async () => {
      mockSql.mockResolvedValueOnce([]);

      const id = await saveSnapshot({
        date: '2026-03-10',
        entryTime: '09:35',
      });

      expect(id).toBeNull();
    });

    it('computes vix1d/vix ratio when both values present', async () => {
      mockSql.mockResolvedValueOnce([{ id: 1 }]);

      await saveSnapshot({
        date: '2026-03-10',
        entryTime: '09:35',
        vix: 20,
        vix1d: 16,
        vix9d: 18,
      });

      // The tagged template is called with template strings + values.
      // We verify it was called (ratio computation is inline in the SQL values).
      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('sets ratio to null when vix is 0', async () => {
      mockSql.mockResolvedValueOnce([{ id: 1 }]);

      await saveSnapshot({
        date: '2026-03-10',
        entryTime: '09:35',
        vix: 0,
        vix1d: 16,
      });

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('sets ratio to null when vix9d is 0', async () => {
      mockSql.mockResolvedValueOnce([{ id: 1 }]);

      await saveSnapshot({
        date: '2026-03-10',
        entryTime: '09:35',
        vix: 20,
        vix9d: 0,
      });

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('stringifies strikes as JSON', async () => {
      mockSql.mockResolvedValueOnce([{ id: 1 }]);

      await saveSnapshot({
        date: '2026-03-10',
        entryTime: '09:35',
        strikes: { '5': { put: 5400, call: 5600 } },
      });

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('passes null for missing optional fields', async () => {
      mockSql.mockResolvedValueOnce([{ id: 1 }]);

      const id = await saveSnapshot({
        date: '2026-03-10',
        entryTime: '09:35',
      });

      expect(id).toBe(1);
    });
  });

  // ============================================================
  // saveAnalysis
  // ============================================================
  describe('saveAnalysis', () => {
    it('inserts an analysis with all fields', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveAnalysis(
        {
          selectedDate: '2026-03-10',
          entryTime: '09:35',
          spx: 5500,
          vix: 18,
          vix1d: 15,
        },
        {
          mode: 'entry',
          structure: 'IRON CONDOR',
          confidence: 'HIGH',
          suggestedDelta: 5,
          hedge: { recommendation: 'Buy 1 VIX call' },
        },
        42,
      );

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('defaults date to current ET date when selectedDate missing', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveAnalysis(
        { entryTime: '09:35' },
        {
          structure: 'PUT CREDIT SPREAD',
          confidence: 'MODERATE',
          suggestedDelta: 8,
        },
      );

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('defaults entryTime to "unknown" when missing', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveAnalysis(
        { selectedDate: '2026-03-10' },
        {
          structure: 'PUT CREDIT SPREAD',
          confidence: 'MODERATE',
          suggestedDelta: 8,
        },
      );

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('defaults mode to "entry" when not in analysis', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveAnalysis(
        { selectedDate: '2026-03-10', entryTime: '09:35' },
        {
          structure: 'IRON CONDOR',
          confidence: 'HIGH',
          suggestedDelta: 5,
        },
      );

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('handles null hedge', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveAnalysis(
        { selectedDate: '2026-03-10', entryTime: '09:35' },
        {
          structure: 'IRON CONDOR',
          confidence: 'HIGH',
          suggestedDelta: 5,
          hedge: null,
        },
      );

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('passes null for snapshotId when not provided', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveAnalysis(
        { selectedDate: '2026-03-10', entryTime: '09:35' },
        {
          structure: 'IRON CONDOR',
          confidence: 'HIGH',
          suggestedDelta: 5,
        },
      );

      expect(mockSql).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // saveOutcome
  // ============================================================
  describe('saveOutcome', () => {
    it('inserts outcome with computed range fields', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveOutcome({
        date: '2026-03-10',
        settlement: 5510,
        dayOpen: 5500,
        dayHigh: 5530,
        dayLow: 5480,
        vixClose: 17.5,
        vix1dClose: 14.8,
      });

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('computes rangePct as null when dayOpen is 0', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveOutcome({
        date: '2026-03-10',
        settlement: 0,
        dayOpen: 0,
        dayHigh: 10,
        dayLow: 0,
      });

      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('handles missing optional vix fields', async () => {
      mockSql.mockResolvedValueOnce([]);

      await saveOutcome({
        date: '2026-03-10',
        settlement: 5510,
        dayOpen: 5500,
        dayHigh: 5530,
        dayLow: 5480,
      });

      expect(mockSql).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // migrateDb
  // ============================================================
  describe('migrateDb', () => {
    it('runs pending migrations and returns applied list', async () => {
      // CREATE TABLE schema_migrations, SELECT applied, then migration #1 (CREATE TABLE + 2 INDEXes + INSERT)
      mockSql.mockResolvedValue([]);

      const applied = await migrateDb();

      expect(applied.length).toBeGreaterThan(0);
      expect(applied[0]).toContain('#1');
      expect(applied[0]).toContain('positions');
    });

    it('skips already-applied migrations', async () => {
      // CREATE TABLE schema_migrations
      mockSql.mockResolvedValueOnce([]);
      // SELECT returns all migrations as already applied
      mockSql.mockResolvedValueOnce([
        { id: 1 },
        { id: 2 },
        { id: 3 },
        { id: 4 },
        { id: 5 },
        { id: 6 },
        { id: 7 },
        { id: 8 },
        { id: 9 },
        { id: 10 },
        { id: 11 },
        { id: 12 },
        { id: 13 },
        { id: 14 },
        { id: 15 },
        { id: 16 },
        { id: 17 },
        { id: 18 },
        { id: 19 },
        { id: 20 },
        { id: 21 },
        { id: 22 },
        { id: 23 },
        { id: 24 },
        { id: 25 },
        { id: 26 },
        { id: 27 },
        { id: 28 },
        { id: 29 },
        { id: 30 },
        { id: 31 },
        { id: 32 },
        { id: 33 },
        { id: 34 },
        { id: 35 },
        { id: 36 },
        { id: 37 },
        { id: 38 },
        { id: 39 },
        { id: 40 },
        { id: 41 },
        { id: 42 },
        { id: 43 },
        { id: 44 },
        { id: 45 },
        { id: 46 },
        { id: 47 },
        { id: 48 },
        { id: 49 },
        { id: 50 },
        { id: 51 },
        { id: 52 },
        { id: 53 },
        { id: 54 },
        { id: 55 },
        { id: 56 },
        { id: 57 },
        { id: 58 },
        { id: 59 },
        { id: 60 },
        { id: 61 },
        { id: 62 },
        { id: 63 },
        { id: 64 },
        { id: 65 },
        { id: 66 },
        { id: 67 },
        { id: 68 },
        { id: 69 },
        { id: 70 },
        { id: 71 },
        { id: 72 },
        { id: 73 },
        { id: 74 },
        { id: 75 },
        { id: 76 },
        { id: 77 },
        { id: 78 },
        { id: 79 },
        { id: 80 },
        { id: 81 },
        { id: 82 },
        { id: 83 },
        { id: 84 },
        { id: 85 },
        { id: 86 },
        { id: 87 },
        { id: 88 },
        { id: 89 },
        { id: 90 },
        { id: 91 },
        { id: 92 },
        { id: 93 },
        { id: 94 },
        { id: 95 },
        { id: 96 },
        { id: 97 },
        { id: 98 },
        { id: 99 },
        { id: 100 },
        { id: 101 },
        { id: 102 },
        { id: 103 },
        { id: 104 },
        { id: 105 },
        { id: 106 },
        { id: 107 },
        { id: 108 },
        { id: 109 },
        { id: 110 },
        { id: 111 },
        { id: 112 },
        { id: 113 },
        { id: 114 },
        { id: 115 },
        { id: 116 },
        { id: 117 },
        { id: 118 },
        { id: 119 },
        { id: 120 },
        { id: 121 },
        { id: 122 },
        { id: 123 },
        { id: 124 },
        { id: 125 },
        { id: 126 },
        { id: 127 },
        { id: 128 },
        { id: 129 },
        { id: 130 },
        { id: 131 },
        { id: 132 },
        { id: 133 },
        { id: 134 },
        { id: 135 },
        { id: 136 },
        { id: 137 },
        { id: 138 },
        { id: 139 },
        { id: 140 },
        { id: 141 },
        { id: 142 },
        { id: 143 },
        { id: 144 },
        { id: 145 },
        { id: 146 },
        { id: 147 },
        { id: 148 },
        { id: 149 },
        { id: 150 },
        { id: 151 },
        { id: 152 },
        { id: 153 },
        { id: 154 },
        { id: 155 },
        { id: 156 },
        { id: 157 },
        { id: 158 },
        { id: 159 },
        { id: 160 },
        { id: 161 },
        { id: 162 },
        { id: 163 },
        { id: 164 },
        { id: 165 },
        { id: 166 },
        { id: 167 },
        { id: 168 },
        { id: 169 },
        { id: 170 },
        { id: 171 },
        { id: 172 },
        { id: 173 },
        { id: 174 },
        { id: 175 },
        { id: 176 },
        { id: 177 },
        { id: 178 },
        { id: 179 },
        { id: 180 },
        { id: 181 },
        { id: 182 },
        { id: 183 },
        { id: 184 },
        { id: 185 },
        { id: 186 },
        { id: 187 },
        { id: 188 },
        { id: 189 },
        { id: 190 },
        { id: 191 },
        { id: 192 },
        { id: 193 },
        { id: 194 },
        { id: 195 },
        { id: 196 },
        { id: 197 },
        { id: 198 },
        { id: 199 },
        { id: 200 },
        { id: 201 },
        { id: 202 },
        { id: 203 },
        { id: 204 },
        { id: 205 },
        { id: 206 },
        { id: 207 },
        { id: 208 },
        { id: 209 },
        { id: 210 },
        { id: 211 },
        { id: 212 },
        { id: 213 },
        { id: 214 },
        { id: 215 },
        { id: 216 },
        { id: 217 },
        { id: 218 },
        { id: 219 },
        { id: 220 },
      ]);

      const applied = await migrateDb();

      expect(applied).toEqual([]);
    });

    it('applies migrations #2 and #3 when migration #1 is already done', async () => {
      // CREATE TABLE schema_migrations
      mockSql.mockResolvedValueOnce([]);
      // SELECT returns migration #1 as already applied
      mockSql.mockResolvedValueOnce([{ id: 1 }]);
      // Migration #2: CREATE EXTENSION + CREATE TABLE lessons + 3 indexes + CREATE TABLE lesson_reports + INSERT = 6+1
      // Migration #3: DROP INDEX + ALTER TABLE + CREATE INDEX + INSERT = 3+1 (atomic via statements/transaction per BE-CRON-010)
      mockSql.mockResolvedValue([]);

      const applied = await migrateDb();

      expect(applied).toEqual([
        '#2: Create lessons and lesson_reports tables with pgvector',
        '#3: Reduce lessons embedding from vector(3072) to vector(2000) for HNSW compatibility',
        '#4: Create flow_data table for UW API time series',
        '#5: Create greek_exposure table for MM Greek exposure by expiry',
        '#6: Add dte to greek_exposure unique constraint',
        '#7: Create spot_exposures table for intraday GEX panel data',
        '#8: Create strike_exposures table for per-strike Greek profile',
        '#9: Create training_features table for daily ML feature vectors',
        '#10: Create day_labels table for ML labels extracted from reviews',
        '#11: Create economic_events table and add Phase 2 features to training_features',
        '#12: Create es_bars table for ES futures 1-minute OHLCV bars from sidecar',
        '#13: Create es_overnight_summaries table for pre-computed overnight ES metrics',
        '#14: Add pre_market_data JSONB column to market_snapshots',
        '#15: Add composite index on analyses (date, created_at DESC) for getPreviousRecommendation',
        '#16: Add composite index on flow_data (date, source, timestamp) for time-windowed queries',
        '#17: Add NOT NULL constraint to all created_at columns',
        '#18: Add JSONB type constraints on legs, full_response, and report',
        '#19: Create predictions table for ML model outputs',
        '#20: Create dark_pool_snapshots table for persisted cluster data',
        '#21: Add dark pool feature columns to training_features',
        '#22: Add max pain columns to training_features',
        '#23: Create oi_per_strike table for daily open interest by strike',
        '#24: Add options volume/premium feature columns to training_features',
        '#25: Create iv_monitor, flow_ratio_monitor, and market_alerts tables',
        '#26: Add IV monitor and flow ratio monitor feature columns to training_features',
        '#27: Create dark_pool_levels table for cron-refreshed dark pool clusters',
        '#28: Add unique constraint on dark_pool_levels(date, spx_approx) for UPSERT',
        '#29: Add dark pool support/resistance ratio and concentration to training_features',
        '#30: Create oi_changes table for daily OI change data',
        '#31: Add OI change feature columns to training_features',
        '#32: Create vol_term_structure and vol_realized tables',
        '#33: Add vol surface feature columns to training_features',
        '#34: Create ml_findings table for dynamic ML calibration',
        '#35: Create ml_plot_analyses table for Claude vision plot analysis',
        '#36: Add prompt_hash column to analyses for prompt version tracking',
        '#37: Add analysis_embedding vector(2000) column for historical analysis retrieval',
        '#38: Add HNSW index on analysis_embedding for cosine similarity search',
        '#39: Add composite index on iv_monitor(date, timestamp DESC) for time-windowed IV queries',
        '#40: Add composite index on flow_data(date, source, timestamp DESC) for ordered flow queries',
        '#41: Add composite index on flow_ratio_monitor(date, timestamp DESC) for time-windowed ratio queries',
        '#42: Create futures_bars table and migrate es_bars data',
        '#43: Create futures_options_trades table for tick-level ES option trades',
        '#44: Create futures_options_daily table for EOD statistics with exchange Greeks',
        '#45: Create futures_snapshots table for computed intraday futures context',
        '#46: Create alert_config table with default alert thresholds',
        '#47: Create gex_strike_0dte table for per-minute 0DTE gamma exposure by strike',
        '#48: Add OTM delta flow columns to flow_data for zero_dte_greek_flow source',
        '#49: Create volume_per_strike_0dte table for per-minute 0DTE raw call/put volume by strike',
        '#50: Dedupe existing futures_options_trades rows and add UNIQUE index for Databento resend idempotency (SIDE-003)',
        '#51: Create gex_target_features table — three-layer (Layer 2 inputs + Layer 3 scoring outputs) per snapshot × strike × mode for the GexTarget rebuild',
        '#52: Create spx_candles_1m table for pre-baked 1-minute SPX candles (GexTarget rebuild: Phase 3 populates from UW SPY→SPX conversion)',
        '#53: Create greek_exposure_strike table for per-strike 0DTE greek exposure (raw UW + computed net values for ML pipeline)',
        '#54: Add spx_schwab_price column to spx_candles_1m for Schwab-verified SPX close anchor',
        '#55: Add prev_gex_dollars_10m and prev_gex_dollars_15m columns to gex_target_features for 5-minute sparkline resolution',
        '#56: Create trace_predictions table for manual TRACE Delta Pressure EOD pin predictions',
        '#57: Add gamma_regime column to trace_predictions for GEX environment context',
        '#58: Drop derived scoring columns from gex_target_features — scoring now happens browser-side from raw features so these columns are dead weight subject to formula-rot',
        '#59: Create flow_alerts table for UW 0-1 DTE SPXW repeated-hit flow ingestion',
        '#60: Create nope_ticks table for UW SPY NOPE per-minute time series (ML feature source)',
        '#61: Add NOPE-derived columns to training_features (4 checkpoint values + 3 AM aggregates)',
        '#62: Create whale_alerts table for UW ≥$1M premium SPXW flow persistence (0-7 DTE, all rules)',
        '#63: Create market_internals table for live $TICK/$ADD/$VOLD/$TRIN 1-minute OHLC bars',
        '#64: Widen market_internals OHLC columns to unqualified NUMERIC — $VOLD values exceed NUMERIC(10,4)',
        '#65: Create pyramid_chains + pyramid_legs tables for droppable MNQ pyramid trade tracker experiment',
        '#66: Add LuxAlgo OB volume-profile metrics to pyramid_legs. Captures POC price + node distribution for ML concentration features.',
        '#67: Extend pyramid_legs exit_reason enum with FVG/VWAP trail variants and add RTH/ETH structure bias columns for session-aware ML features.',
        '#68: Drop pyramid_chains + pyramid_legs tables (pyramid trade tracker experiment retired)',
        '#69: Drop trace_predictions table and purge trace plot analyses (TRACE PIN experiment retired)',
        '#70: Create theta_option_eod table for Theta Data nightly EOD option chains (SPXW/VIX/VIXW/NDXP)',
        '#71: Create futures_top_of_book table for Databento MBP-1 quote events (ES L1 book, Phase 2a)',
        '#72: Create futures_trade_ticks table for Databento TBBO trade events with aggressor side (ES L1, Phase 2a)',
        '#73: Create day_embeddings table with pgvector for historical analog retrieval',
        '#74: Create day_features table with 60-dim numeric vector for engineered path-shape analogs (Phase C)',
        '#75: Create current_day_snapshot for materialized live-day archive context (path 2)',
        '#76: Add OHLC + asymmetric excursion columns to day_embeddings for analog range forecast',
        '#77: Add vix_bucket column to day_embeddings for regime-stratified analog retrieval',
        '#78: Create push_subscriptions table for Web Push VAPID endpoints (FuturesGammaPlaybook regime alerts)',
        '#79: Create regime_events table for server-detected FuturesGammaPlaybook alerts (history + delivery audit)',
        '#80: Create regime_monitor_state singleton row for cross-run alert state (prev AlertState + cooldowns)',
        '#81: Create institutional_blocks table for SPXW mfsl/cbmo/slft floor blocks (institutional regime indicator — 180-300 DTE ceiling program + 0-7 DTE opening-ATM blocks)',
        '#82: Create zero_gamma_levels table for per-minute derived zero-gamma level (spot price where dealer net gamma = 0) — regime-flip signal computed from existing spot_gex by-strike data',
        '#83: Create strike_iv_snapshots table for per-strike OTM IV time series (SPX/SPY/QQQ, ±3% of spot) — Phase 1 of the Strike IV Anomaly Detector',
        '#84: Create iv_anomalies table for Strike IV Anomaly Detector (Phase 2) — flags + JSONB context_snapshot at detection time, plus resolution_outcome populated EOD by the Phase 4 resolve cron',
        '#85: Add vol_oi_ratio column to iv_anomalies for the primary volume/OI gate (2026-04-24 rescope) — strike must have cumulative intraday volume ≥ 5× start-of-day OI to fire. Surfaced prominently in the UI.',
        '#86: Add side_skew + side_dominant columns to iv_anomalies for the secondary side-dominance gate (2026-04-24) — proxy for tape-side volume dominance derived from iv_bid/iv_mid/iv_ask spread until real UW per-strike side-split volume is wired (deferred spec tape-side-volume-exit-signal-2026-04-24).',
        '#87: Create strike_trade_volume table for tape-side volume exit-signal detection (2026-04-25). Replaces the firing-rate-surge proxy in useIVAnomalies with real bid-side vs ask-side per-minute volume from UW /api/stock/{ticker}/flow-per-strike-intraday. Note: that endpoint aggregates across expiries — table is keyed on (ticker, strike, side, ts), no expiry column.',
        '#88: Create trace_live_analyses table for the periodic TRACE chart analyses (charm + gamma + delta) — JSONB full response + vector(2000) embedding for retrieval of analogous past ticks. Keyed on captured_at (single-owner, ticks are unique per timestamp). See spec: docs/superpowers/specs/trace-live-2026-04-25 (pending).',
        "#89: Add image_urls column to trace_live_analyses for Vercel Blob storage of the gamma/charm/delta heatmap PNGs. Shape: { gamma?: string, charm?: string, delta?: string } — all keys optional because Blob upload is best-effort (failure is logged but doesn't block the analysis save). Frontend renders <img src={url}> for historical browsing.",
        "#90: Add actual_close + actual_path columns to trace_live_analyses for outcomes-join analysis. actual_close is the SPX cash settlement on the trading day of capture; actual_path is a JSONB array of {ts, price} entries from capture-time → close (5-min spacing) enabling realized-vs-predicted analysis, calibration curves, and historical-analog outcome lookups. Populated by fetch-outcomes' post-settlement update step.",
        "#91: Add novelty_score column to trace_live_analyses for drift detection. Stored as NUMERIC(8,6) — cosine distance to the k-th nearest historical embedding (default k=20). Computed pre-insert in saveTraceLiveAnalysis. High score = current setup is far from any historical pattern → model's calibration may not apply, surface as UI flag. NULL when fewer than k historical rows exist (early days / insufficient data).",
        '#92: Create vega_flow_etf table for SPY/QQQ minute-bar greek flow (dir/total/OTM variants of vega + delta) from UW /api/stock/{ticker}/greek-flow. Phase 1 of the Dir Vega Spike Monitor — backing data for spike detection and forward-return EDA. Keyed (ticker, timestamp) for idempotent ingest.',
        '#93: Create vega_spike_events table for the Dir Vega Spike Monitor (Phase 3). One row per qualifying spike — bars where |dir_vega_flow| passes all four gates (FLOOR + 2x prior intraday max + 6x robust z-score + 30+ bars elapsed). Forward-return columns nullable until Phase 5 enrichment cron populates them. Unique (ticker, timestamp) so monitor cron is idempotent on retry.',
        '#94: Create etf_candles_1m table for raw SPY/QQQ 1-minute OHLC candles. Phase 5 of the Dir Vega Spike Monitor — backing data for the enrich-vega-spike-returns cron that computes 5/15/30-min forward returns on each spike event. Distinct from fetch-spx-candles-1m which fetches SPY but stores SPX-derived (×ratio) prices, not raw. Unique (ticker, timestamp) for idempotent ingest.',
        '#95: Add real-tape bid/ask volume columns to iv_anomalies (2026-04-28). Replaces the IV-spread-position proxy in side_skew/side_dominant with cumulative-since-open volume splits from strike_trade_volume. The proxy was systematically inverted on penny-priced ETF options (Schwab `mark` snaps to `ask`, pinning iv_mid at iv_ask). Old rows keep proxy-derived side_skew/side_dominant; new rows additionally populate bid_pct/ask_pct/mid_pct/total_vol_at_detect from the real tape and recompute side_skew/side_dominant from those. See spec: docs/superpowers/specs/iv-anomaly-real-tape-bidask-2026-04-28.md.',
        "#96: Add fwd_return_eod column to vega_spike_events for end-of-day forward-return measurement on each spike. Lets the dashboard compare hold-to-close P&L against the existing 5/15/30-min returns. Populated by the same enrich-vega-spike-returns cron using the last 1-min candle of the spike's ET trading day in etf_candles_1m. NULL until the cron picks up the row; nullable forever for spikes whose anchor candle is missing.",
        '#97: Create gamma_squeeze_events table for the velocity-based gamma squeeze detector (2026-04-28). Sibling of the IV anomaly detector — different signal (vol/OI velocity instead of side concentration), different table, different alert path. Catches the TSLA 375C / NVDA 212.5C archetype: balanced-tape near-ATM 0DTE calls that win via dealer hedging reflexivity rather than informed flow. Velocity = vol/OI added in last 15 min; acceleration = velocity vs prior 15 min; proximity = spot vs strike on the OTM side; trend = 5-min spot direction. NDG sign joined from strike_exposures (SPX/SPY/QQQ only). See spec: docs/superpowers/specs/gamma-squeeze-velocity-detector-2026-04-28.md.',
        '#98: Add unique indexes + dedupe to 5 high-volume tables for cron idempotency (2026-04-28 backend audit Phase 3). Vercel function retries and `?force=1` re-runs were INSERTing without ON CONFLICT, producing duplicate rows that corrupt downstream detectors. Each table is deduped on the natural key (keeping MIN(id) per group) before the unique index is created — duplicates would otherwise block CREATE UNIQUE INDEX. Tables: strike_iv_snapshots, gamma_squeeze_events, iv_anomalies (key: ticker, strike, side, expiry, ts); strike_trade_volume (key: ticker, strike, side, ts); zero_gamma_levels (key: ticker, ts). Pairs with ON CONFLICT DO NOTHING clauses on the 5 cron handler INSERTs. See spec: docs/superpowers/specs/backend-audit-fixes-2026-04-28.md.',
        '#99: Create whale_anomalies table for the Whale Anomalies component (replaces Strike IV Anomalies). Surfaces option-flow prints matching the hand-derived whale-detection checklist (per-ticker p95 premium, ≥85% one-sided, ≥5 trades, ≤14 DTE, ≤5% moneyness, no simultaneous paired leg). Populated by detect-whales cron during market hours and by a one-shot historical backfill from the EOD parquet archive. See spec: docs/superpowers/specs/whale-anomalies-2026-04-29.md.',
        '#100: Drop iv_anomalies table — Strike IV Anomaly Detector retired in favor of Whale Anomalies (see docs/superpowers/specs/whale-anomalies-2026-04-29.md, Phase 7). The fetch-strike-iv cron stopped writing to this table in the same release; no consumer reads from it anymore. strike_iv_snapshots is kept (used by gamma-squeeze detector and analyze-context).',
        '#101: Rename whale_anomalies.pct_to_target → pct_close_vs_strike. The column stores (last_close - strike) / strike (signed by Type) which is "% close vs strike" rather than "% from spot to target". Code-reviewer flagged the misleading name; renaming keeps semantics intact and makes the dashboard label match what the value actually is.',
        '#102: Create trace_live_calibration table for stratified residual statistics derived from trace_live_analyses.actual_close. Computed daily by the resolve-trace-residuals cron after fetch-outcomes populates actual_close. Keyed (regime, ttc_bucket) where ttc_bucket = "0-15min" | "15-60min" | "60-180min" | ">180min". Stores mean/median residual + sample count + p25/p75 for the predictedCloseRange band. Applied at inference time in trace-live-analyze to bias-correct the model output.',
        "#103: Create periscope_analyses table for the manual Periscope chat feature — user uploads 1-3 chart screenshots, Claude produces a structured read (open setup) or debrief (post-hoc scoring), and the response + vector(2000) embedding are persisted for retrieval and calibration. Mirrors trace_live_analyses shape with periscope extras: mode (read|debrief), optional parent_id (debriefs link to their open read), structured trigger/cone fields parsed from a JSON block at the end of Claude's response, and user-editable calibration_quality + regime_tag for curating gold examples. See spec: docs/superpowers/specs/periscope-chat-2026-04-30.md.",
        '#104: Add precision-stack overlay columns to gamma_squeeze_events: hhi_neighborhood (Herfindahl of cross-strike premium concentration within ±0.5% of spot at fire time, lower = diffuse), iv_morning_vol_corr (Pearson correlation of per-minute Δ implied_vol and Δ cumulative volume restricted to ≤11:00 CT, higher = real demand), and precision_stack_pass (boolean — true when both filters fall in the discriminating quantile vs the universe-day, computed by an after-close cron). Columns nullable so historical events stay queryable; backfill happens via scripts/backfill-precision-stack.py and live cron stamping (Phase 2). Lifts precision from 17.5% (V≥5× alone) to 48.8% (full stack at top 20%) on the 12-day in-sample backtest. See spec: docs/superpowers/specs/precision-stack-overlay-2026-04-30.md.',
        '#105: Drop precision_stack_pass from gamma_squeeze_events. Migration #104 added the column with the intent that an after-close cron would stamp it from per-day percentiles, but that cron was never built and the live ingest path in fetch-strike-iv.ts never writes it. The read endpoint /api/gamma-squeezes already computes the pass flag at request time from (hhi_neighborhood, iv_morning_vol_corr) using same-day percentiles across the queried result set, so the column has no readers and no live writers — pure dead weight. Drop instead of leaving stale NULLs across the table. The two numeric columns (hhi_neighborhood, iv_morning_vol_corr) stay because the cron does write them at fire time and the read endpoint reads them.',
        "#106: Backfill periscope_analyses.trading_date from the prose heading. Rows captured before the chart_date extraction landed got stamped with the capture-day date instead of the actual trading date the chart was for — back-reads of yesterday tagged with today, etc. Every periscope read prose starts with a `# YYYY-MM-DD ...` heading Claude writes from the chart label, so we parse that and overwrite trading_date for any row whose stored date disagrees with the prose. Idempotent: only rows where the parsed date differs are touched, so fresh DBs and re-runs are no-ops. Skips rows whose prose lacks the heading (defensive — a malformed Claude response shouldn't crash the migration).",
        '#107: Drop gamma_squeeze_events table — replaced by lottery_finder_fires in the Lottery Finder migration. The velocity-based gamma squeeze detector underperformed in the 15-day backtest and is being replaced by the cheap-call-PM RE-LOAD selection rule discovered against the options-flow archive (see docs/superpowers/specs/lottery-finder-2026-05-02.md). CASCADE removes the indexes (idx_gamma_squeeze_*, uniq_gamma_squeeze_events_key) automatically. Idempotent — re-runs on a fresh DB are no-ops via IF EXISTS.',
        '#108: Create ws_flow_alerts table + ws_flow_alerts_enriched view for the new uw-stream Railway daemon (see docs/superpowers/specs/uw-websocket-daemon-2026-05-02.md). Distinct from the cron-fed flow_alerts table (#59) — the daemon writes the global UW WS flow-alerts firehose (every ticker, every DTE) while the cron is scoped to SPXW 0-1 DTE Index. The two coexist during the soak window; cutover happens via a later migration once parity is verified. Schema design choices: only raw payload fields are stored as columns; derived signals (dte_at_alert, moneyness, minute_of_day, ask_side_ratio, etc.) are computed at read time via the ws_flow_alerts_enriched VIEW so the math stays re-runnable against historic rows. The OCC option_chain symbol is preserved verbatim alongside parsed strike/expiry/option_type so UWs /option-contract/{symbol}/* REST endpoints still work. ws_alert_id (the per-alert UUID UW emits in the WS payloads `id` field) is the natural dedupe key — using (option_chain, created_at) like the cron-fed table does would collapse distinct rules firing on the same contract within the same millisecond.',
        "#109: Create ws_option_trades table for the uw-stream daemon to write the UW WebSocket `option_trades:<TICKER>` per-tick stream. This is the input feed for the Lottery Finder cron's v4 trigger detector — each row is one OPRA print with side classification, IV, delta, OI, and underlying price at the moment of execution. Distinct from ws_flow_alerts (#108): that table holds UW-aggregated burst alerts; this one is raw per-trade ticks. Per-ticker filtering keeps daily volume to ~1-3M rows/day (vs 6-10M for the global firehose) — sufficient since the Lottery Finder universe is ~50 tickers. See docs/superpowers/specs/lottery-finder-2026-05-02.md, Phase 1.4. Schema notes: ws_trade_id is the natural dedupe key (UW emits a UUID per print on the option_trades channel). raw_payload is kept as JSONB for forward-compat — we do NOT store the full payload as extracted columns because per-trade volume makes JSONB storage cheaper than wide rows (~500 bytes payload vs ~12 typed columns). A retention cron (TODO, separate spec) will DELETE rows older than 7 days to bound table size.",
        '#110: Create lottery_finder_fires table — the output of the new Lottery Finder detector (Phase 1.2 of docs/superpowers/specs/lottery-finder-2026-05-02.md). Each row is one v4 trigger fire enriched with derived discriminators (RE-LOAD tag, cheap-call-PM flag), a macro context snapshot at fire time (display-only — see Appendix A of the spec for why macro is not used as a selection gate), and realized-exit outcomes under three policies. The natural dedupe key is (option_chain_id, trigger_time_ct) — the detector cooldown guarantees ≥5 min between fires on the same chain so this composite is collision-free. Outcome columns are NULL until the enrich cron backfills them post-EoD. flow_quad/tod/mode are denormalised at write time for fast UI filter chips.',
        '#111: Create ws_gex_strike_expiry table for the uw-stream daemon to write the UW WebSocket `gex_strike_expiry:<TICKER>` channel — per-strike, per-expiry GEX (gamma / charm / vanna by OI, vol, ask-vol, bid-vol) updated as fast as UW recomputes them. This is the data source for the new Strike Battle Map panel (Phase 1 of docs/superpowers/specs/strike-battle-map-2026-05-03.md): the panel renders the top OTM 0DTE strikes for SPY + QQQ with customer dir delta flow above the line and dealer net gamma below — so magnets (pin candidates) and amplifiers (cascade risk) are visible in one view. Schema notes: values are stored as NUMERIC because UW emits them as JSON strings in scientific-ish notation that Decimal/Number.parseFloat handle safely; raw_payload is kept as JSONB for forward-compat against channel schema additions. The natural dedupe key is (ticker, expiry, strike, ts_minute) — UW restates aggregated GEX intraday (same root cause as the vega_flow_etf restatement we hit on 2026-05-01) so this table is UPSERTed on every WS push with last-write-wins per minute. Two indexes: ticker+expiry+ts (panel queries) and ticker+strike+ts (strike-history scrub).',
        '#112: Rename spx_candles_1m → index_candles_1m and add symbol column to support multi-index OHLC ingestion (initially SPX, with NDX added in a follow-up so the dark pool read endpoint can do contemporaneous QQQ→NDX mapping via the same candle-ratio query used for SPY→SPX). Existing rows are backfilled to symbol="SPX" via the column DEFAULT. A compatibility view named spx_candles_1m (filtered to symbol="SPX") preserves the old name so unmigrated readers continue working unchanged while we migrate them in bounded batches; the view is dropped in a later migration once all 22 references have been rewritten to query index_candles_1m directly. The old (date, timestamp) unique constraint is replaced by (symbol, date, timestamp) so SPX and NDX rows can coexist; the constraint\'s auto-index serves the dark pool read query pattern (symbol-leftmost) without needing a separate named index. A partial unique index spx_candles_1m_compat_uniq on (date, timestamp) WHERE symbol=\'SPX\' is added so the existing fetch-spx-candles-1m cron\'s INSERT ... ON CONFLICT (date, timestamp) keeps resolving against an exact-match unique target — Postgres rejects ON CONFLICT against a partial column subset of a multi-column unique constraint. The partial index is dropped together with the compat view in a later migration once the cron is rewritten to insert into index_candles_1m directly with symbol-aware ON CONFLICT.',
        '#113: Add ndx_schwab_price column to index_candles_1m for the NDX-row Schwab-verified close anchor (mirrors the existing spx_schwab_price column which only ever holds values for SPX rows). Parallel column instead of renaming spx_schwab_price → schwab_close so the existing readers in api/_lib/db-claude-tools.ts (4 SELECTs, the analyze-tool docstring, and the result mapper) continue working unchanged. NDX rows leave spx_schwab_price NULL and SPX rows leave ndx_schwab_price NULL — wasteful per-row but additive and safe; a future cleanup migration can collapse to a single schwab_close column once the reader migration completes.',
        "#114: Drop the spx_candles_1m compatibility view and the spx_candles_1m_compat_uniq partial unique index that migration #112 installed as bridge shims for unmigrated readers and the pre-Phase-1b cron INSERT. Phases 1d-i through 1d-vi migrated all 7+ production readers (db-claude-tools, spx-candles, analyze-context, anomaly-context, postgres-day-summary, vix-divergence, journal/status) and all backfill scripts to read from index_candles_1m directly with explicit WHERE symbol = 'SPX'. Phase 1b rewired the cron INSERT to use the new (symbol, date, timestamp) constraint directly, retiring the partial-index workaround. Phase 1c added NDX flow to the same cron. After this migration, index_candles_1m is the single source of truth for index OHLC and no compat shims remain.",
        '#115: Drop push_subscriptions and regime_events tables. The Futures Gamma Playbook feature these tables backed (Web Push VAPID subscriptions in #49, server-detected regime alerts in #50) was removed from the app along with the monitor-regime-events cron, the /api/push/* endpoints, and the SW push handlers. No remaining reader writes to or reads from either table.',
        '#116: Create dark_pool_prints table for the uw-stream daemon to write every off_lit_trades WS payload from SPY and QQQ as a raw print. Replaces the cron-fed dark_pool_levels (pre-aggregated, SPY-only, static SPX×10 mapping baked into storage) with a row-per-print shape that supports multi-symbol coverage (SPX/NDX synthesized at read time via candle ratio in index_candles_1m) and ML feature engineering. Schema captures every field UW emits in the off_lit_trades payload — including slowly-varying symbol metadata (sector, marketcap, avg30_volume, next_earnings_date, issue_type) — per the user-decided full-fidelity capture preference. Idempotency via UNIQUE (symbol, executed_at, price, size) so daemon reconnect/replay does not duplicate prints. Lookup index on (symbol, date, executed_at DESC) serves the read endpoint that aggregates prints to per-level rollups for the dark pool panel. Daemon ingest filters: SPY+QQQ only, session hours 08:30–15:00 CT, drops extended_hours_trade and contingent_trade rows at the handler boundary (per memory feedback_extended_hours.md and feedback_contingent_trade_filter.md). See docs/superpowers/specs/uw-websocket-daemon-2026-05-02.md sub-design for full schema rationale.',
        '#117: Drop whale_anomalies table. The Whale Anomalies component (#94) and its detect-whales/resolve-whales crons were removed from the app. The whale_alerts table (migration #59) is preserved because the separate Whale Positioning feature still reads from it via /api/options-flow/whale-positioning and the fetch-whale-alerts cron.',
        '#118: Drop whale_alerts table. The Whale Positioning sub-section inside Market Flow and the /api/options-flow/whale-positioning endpoint were removed along with the fetch-whale-alerts cron. No remaining reader writes to or reads from this table. flow_alerts is kept — uw-deltas.ts (Whale Flow Positioning signal) still queries it on every analyze-context build.',
        '#119: Drop institutional_blocks table. The SPXW Institutional Program component was removed from the app along with the /api/institutional-program endpoints, the fetch-spxw-blocks cron, and the orphaned anomaly-context.ts (last query against this table). No remaining reader writes to or reads from it.',
        '#120: Drop dark_pool_levels table — Phase 7 cutover of the dark-pool cron-to-WS migration. The fetch-darkpool cron (deleted in commit d1a14162) wrote to this table; the dark-pool-query helper has been simplified to read exclusively from dark_pool_prints (the uw-stream daemon target). All 4 production consumers (darkpool-levels.ts, system-status.ts, build-features-phase2.ts, uw-deltas.ts) now go through the helper. Historical data was preserved via the backfill-dark-pool-prints.mjs script which pulled SPY+QQQ off-lit prints from UW REST into dark_pool_prints. See docs/superpowers/specs/uw-cron-to-websocket-migration-2026-05-02.md.',
        '#121: Create ws_net_flow_per_ticker table for the uw-stream daemon to write the UW WebSocket `net_flow:<TICKER>` per-tick stream. Input feed for the Lottery Net Flow per-fire panel (Phase 1 of docs/superpowers/specs/lottery-net-flow-2026-05-03.md). Each row is a per-tick DELTA (NOT cumulative — confirmed via UW reference notebook): `net_call_prem` is the increment over the prior emission for that ticker, NOT the running total. Cumulative chart values are computed at read time via SUM(...) OVER (PARTITION BY ticker, date ORDER BY ts). Storage shape mirrors ws_option_trades / ws_flow_alerts: typed columns for the emitted fields plus raw_payload JSONB for forward-compat. Natural dedupe key (ticker, ts) — UW emits at most one tick per ticker per millisecond on this channel.',
        "#122: Create net_flow_per_ticker_history table for the REST-backfill EDA pipeline (Task 1.1 of docs/superpowers/specs/lottery-net-flow-eda-2026-05-03.md). Stores per-minute UW REST `/stock/{ticker}/net-prem-ticks` history for ~50 lottery tickers × 90 days — the input feed for the Lottery Net Flow EDA (Phase 2). Kept separate from ws_net_flow_per_ticker (#121) to keep WS-live (per-tick deltas) and REST-backfill data clean; the `source` column ('rest' / 'ws') allows a future union. Schema captures the full per-minute delta payload including the bonus bid/ask side-split volume fields UW returns at the ticker level (call_volume_ask_side, call_volume_bid_side, put_volume_ask_side, put_volume_bid_side). Natural dedupe key (ticker, ts, source) — REST backfill may be re-run for a given (ticker, date, source) pair without duplicating rows.",
        "#123: Add (symbol, timestamp DESC) index on index_candles_1m. The existing unique key is (symbol, date, timestamp) — queries that JOIN by (symbol, timestamp) without filtering on date (e.g. dark-pool level synthesis in api/_lib/dark-pool-query.ts) degenerate to ~140 buffer pages per row. Dark pool levels query timed out at 12s on 12k prints for SPY 2026-05-01; with this index it's 296ms. Mirrors the idx_etf_candles_1m_ticker_ts shape on etf_candles_1m.",
        '#124: Add realized_flow_inversion_pct to lottery_finder_fires. The new exit policy validated in `ml/experiments/lottery-net-flow-eda/exit_simulation.py` against per-minute NBBO mid prices on the 15-day parquet window — exit when matched-side ticker net flow slope flips negative for >=3 consecutive minutes after the post-trigger flow peak. EDA showed +9.8pp mean uplift after costs and 5x lottery rate (6.7% vs 1.3% under trail-30/10) with edge concentrated on momentum-news days x call fires x AM/MID. Column is nullable; populated by exit_simulation.py with WRITE_DB=1 after each parquet refresh, same backfill-only pattern as the existing realized_* columns.',
        '#125: Create greek_flow_per_ticker_history table for the Dir-Delta inversion-exit EDA (docs/superpowers/specs/lottery-dir-delta-eda-2026-05-04.md). Stores per-minute UW REST /stock/{ticker}/greek-flow history for ~50 lottery tickers x 90 days — the input feed for testing whether delta-weighted directional flow produces a stronger inversion-exit signal than the all-strikes NCP we currently use. Schema mirrors the response shape: dir_delta_flow + dir_vega_flow + OTM variants + totals + transaction/volume counters. Natural dedupe key (ticker, ts, source).',
        '#126: Add tiered scoring to lottery_finder_fires + create lottery_ticker_stats. Phase 1 of docs/superpowers/plans/lottery-tiered-scoring-ui.md. The score is the sum of weights for ticker × mode × entry-price × TOD × option-type, computed deterministically on insert (api/_lib/lottery-score-weights.ts). Tier (≥18 / 12-17 / <12) is derived from score in the read path. lottery_ticker_stats holds Wilson-CI-bounded high-peak rates per ticker (seeded from ml/data/lottery_ticker_stats.json on the 21-day window) so the UI can show ✓/⚠️ reliability indicators next to ticker names. The (date DESC, score DESC NULLS LAST) index supports `?sort=score` ORDER BYs.',
        '#127: Create option_intraday_nbbo + option_intraday_nbbo_fetches cache tables for the flow-inversion automation pipeline (Phase 2 of docs/superpowers/specs/lottery-flow-inversion-automation-2026-05-05.md). option_intraday_nbbo caches per-minute UW REST `/option-contract/{id}/intraday` rows so the post-close enrich-lottery-outcomes cron can re-run the realized_flow_inversion_pct computation without re-pulling UW. The endpoint does not expose nbbo_bid/nbbo_ask directly — we store the side-split premium + volume fields and derive a synthetic mid in code as (premium_ask_side/volume_ask_side + premium_bid_side/volume_bid_side)/2 with (high+low)/2 and close_price fallbacks. PK (option_chain, ts) auto-creates the index used by both the read path (chain ASC + ts ASC for the post-trigger walk) and the upsert path (ON CONFLICT). option_intraday_nbbo_fetches is a small tracking table keyed (option_chain, date) so empty-result fetches are not retried on every cron run — status=ok|empty|error + rows_fetched short-circuits the fetcher when we have already attempted the (chain, date) pair.',
        '#128: Drop trace_live_analyses + trace_live_calibration tables. The TRACE Live feature (created in #88, extended in #89/90/91, with stratified residual calibration in #102) was removed from the app along with all api/trace-live-* endpoints, the resolve-trace-residuals cron, the capture daemon, and the populateTraceLiveOutcomes step in fetch-outcomes. CASCADE drops the HNSW + captured_at + actual_close indexes installed in #88/90 automatically. Idempotent — IF EXISTS makes re-runs on a fresh DB no-ops.',
        '#129: Add expiry column to vega_flow_etf for per-expiry (0DTE) and all-expiries (NULL) co-storage. Replaces the (ticker, timestamp) unique constraint with (ticker, timestamp, expiry) using NULLS NOT DISTINCT (Postgres 15+) so all-DTE rows (expiry IS NULL — existing behavior) coexist with per-expiry rows (expiry = date) under one constraint. Adds (ticker, date, expiry) index for the panel scope filter. Backs the Greek Flow panel scope toggle — see docs/superpowers/specs/greek-flow-0dte-toggle-2026-05-06.md.',
        '#130: Drop and rebuild periscope_analyses for the 3-mode lifecycle (pre_trade / intraday / debrief). User-approved CASCADE rebuild — no FK consumers exist beyond the self-reference via parent_id (verified Phase 0 audit). Adds the structured trading playbook columns (bias, trade_types_recommended, trade_types_avoided, key_levels, expected_dealer_behavior, confidence, confidence_basis, parse_ok), the read-time anchor columns (read_time, spot_at_read_time, spot_source) so DB-looked-up SPX spot replaces the chart red-dotted-line spot, and an ON DELETE SET NULL on the parent_id self-reference (was missing in v1 — orphaned a debrief on parent delete). Indexes: (mode, calibration_quality) for retrieval pre-filter, (parent_id) for chain traversal, partial (calibration_quality DESC, created_at DESC) for the gold library pull, and the HNSW on analysis_embedding carried forward. See spec: docs/superpowers/specs/periscope-chat-overhaul-2026-05-05.md.',
        '#131: Add futures_plan TEXT column to periscope_analyses for directional futures execution string (LONG/SHORT/WAIT framing tied to MM positioning).',
        '#132: Add realized_* columns to periscope_analyses for retrospective outcome scoring (entry vs end-of-session price action). Populated post-hoc by ml/src/compute_realized_outcomes.py — null = pending.',
        '#133: Create periscope_lessons table for the curate-periscope-lessons cron. Stores trader-supplied lessons extracted from the "What to add to the model" section of mode=debrief periscope_analyses rows. Status lifecycle: proposed -> active (manual SQL promotion in MVP) -> archived. Active rows inject as a "## Recent lessons learned" sub-section into the cached references block on every periscope-chat call. HNSW on embedding gates dedup (cosine >= 0.8 -> merge into existing row, else insert new proposed). See spec: docs/superpowers/specs/periscope-curate-lessons-2026-05-06.md.',
        '#134: Create silent_boom_alerts table for the detect-silent-boom cron. Surfaces a step-change anomaly pattern: chains that trade silently for 15-20 min then exhibit a single 5-min ask-side block much larger than their own trailing-window baseline. Distinct from lottery_finder_fires (sustained-burst detector) — the silent-boom signature is a temporal discontinuity, not a cumulative shape. Empirical basis: scripts/silent_boom_audit.py, n=13,958 fires across 19 days, peak ceiling +26% / 71.7% win rate, but ~0% mean realized at fixed horizons → discretionary signal, surfaced for manual review. Includes realized_*_pct + peak_ceiling_pct enrichment columns (populated by scripts/enrich_silent_boom_outcomes.py from parquet, mirrors the lottery_finder_fires enrichment pattern). Spec: docs/superpowers/specs/silent-boom-detector-2026-05-08.md.',
        '#135: Add score + score_tier columns to silent_boom_alerts. Score is an integer composite of 7 feature buckets (DTE, baseline_volume, spike_ratio, entry_price, TOD, ask_pct, option_type) calibrated against the historical 14,100-fire sample — see docs/tmp/silent-boom-feature-audit-2026-05-08.md and api/_lib/silent-boom-score.ts. Tier is the 3-level conviction badge (tier1/tier2/tier3) the dashboard renders; tier1 historically lands ~5% of fires with ~56% peak >= 50% rate vs ~8% for tier3. Spec: docs/superpowers/specs/silent-boom-scoring-2026-05-08.md.',
        '#136: Add mkt_tide_diff column to silent_boom_alerts. Snapshot of the Market Tide NCP - NPP at the spike-bucket time (sourced from flow_data WHERE source = market_tide, latest tick at or before bucket_ct within 30min). Display-only macro context surfaced as the Tide ⬆/⬇ badge on each row — same pattern as lottery_finder_fires.macro.mkt_tide_diff. Not a selection signal. Populated forward by the detect-silent-boom cron and backfill_silent_boom_from_parquet.py; existing rows are UPDATEd in a one-shot via the migration helper script (out-of-band).',
        '#137: Add zero_dte_diff + spx_spot_gamma_oi columns to silent_boom_alerts. zero_dte_diff snapshots flow_data WHERE source = zero_dte_greek_flow (NCP - NPP) at the spike-bucket time; spx_spot_gamma_oi snapshots spot_exposures WHERE ticker = SPX (gamma_oi sign). Display-only regime context surfaced as the Day Banner regime strip on the dashboard — mirrors lottery_finder_fires.macro.zero_dte_diff and macro.spx_spot_gamma_oi. Not selection signals. Populated forward by detect-silent-boom and backfill_silent_boom_from_parquet.py; existing rows UPDATEd in one-shot via helper script.',
        '#138: Create cone_levels table for the daily 0DTE straddle breakeven cone (Phase 1 of docs/superpowers/specs/periscope-html-ingestion-2026-05-07.md). Replaces user-input manual cone bounds with auto-computed values from the SPX 0DTE option chain at 9:31 ET. Cone bounds derive from the ATM call+put marks: cone_upper = atm_strike + call_premium, cone_lower = atm_strike - put_premium. asymmetry_pts = (atm_strike - cone_lower) - (cone_upper - atm_strike); positive = downside-skewed (puts richer than calls). Read by the check-cone-breach cron + future ConeStatusPill UI panel. Date PK enforces one cone per session.',
        '#139: Create cone_breach_events table for first-breach-per-direction-per-day events (Phase 1 of docs/superpowers/specs/periscope-html-ingestion-2026-05-07.md). Written by the check-cone-breach cron every minute during RTH; UNIQUE (date, direction) gives natural idempotency so the cron writes one upper + one lower row per session even though it runs ~390 times. Backs the cone-status pill (INSIDE / BREACHED_UP / BREACHED_DOWN) and the planned push-notification on first breach. Per UW: SPX exceeding the 0DTE straddle breakeven tends to extend (vol expansion), not fade — this table is the trigger surface for the chase-the-breakout futures bias.',
        '#140: Create periscope_snapshots table for the periscope-scraper Railway service (Phase 2 of docs/superpowers/specs/periscope-html-ingestion-2026-05-07.md). Stores per-strike MM-attributed dealer-flow values from UW Periscope HTML — Gamma / Charm / Vanna / Positions — captured every 10 min during RTH. Each snapshot covers the full chain (typically 150+ strikes) for the user-configured 0DTE expiry. UNIQUE (captured_at, expiry, panel, strike) gives natural idempotency on retry. Composite index supports the read-time queries the derived-signal layer (Phase 3) will run: prior-slice lookups for sign flips, time-series scans for charm-zero migration, and ±100pt windowed aggregations for charm tally. Schema accommodates Vanna which is mandatory on vol-shock days even though 0DTE Vanna is small — multi-DTE vanna is the dominant dealer-flow driver during VIX moves.',
        '#141: Add timeframe column to periscope_snapshots to record the UW slot label (e.g. "09:10 - 09:20") each row was actually captured from. Greek-cycling within a single tick takes 5–10s, and UW publishes a new 10-min slot mid-cycle every 10 min — without a per-row timeframe, the three panels at one captured_at could silently come from different slots. Storing the parsed label per row makes drift visible to the formatter and the panel, and lets the scraper realign timeframe back to the gamma anchor on subsequent Greek captures. Nullable so existing rows stay valid; the scraper writes a real value for every new row.',
        '#142: Extend periscope_analyses for the auto-playbook lifecycle (scraper-triggered Claude reads at 10-min cadence — Phase 1 of docs/superpowers/specs/periscope-auto-playbook-2026-05-10.md). Adds auto_generated flag distinguishing rows written by the cron path from manual entries; slot_captured_at to anchor each row to the exact periscope_snapshots tick it analyzed; status (in_progress / complete / failed / truncated) so the panel can render mid-flight states distinctly and surface max_tokens truncation rather than silently storing null payloads; failure_reason for status=failed forensics; panel_payload JSONB holding the structured tool_use output the frontend renders directly (SPOT, CONE, LONG/SHORT TRIGGER, REGIME, RECOMMENDED, AVOID, FUTURES PLAN, gamma floor/ceiling, charm zero, narrative). Unique (trading_date, slot_captured_at, auto_generated) lets the auto path and a manual rerun coexist for the same slot — Postgres NULL-distinct semantics on slot_captured_at keep historical rows (slot_captured_at IS NULL) valid without colliding. Partial index on (trading_date DESC, slot_captured_at DESC) WHERE status = complete supports the panel "latest playbook for today" query without scanning in-progress / failed / truncated rows. All columns nullable or default-backfilled so existing manual rows stay valid; the auto-playbook code path populates them on every new row.',
        '#143: Create periscope_grades for EOD deterministic scoring of every auto-generated playbook (Phase 1 of docs/superpowers/specs/periscope-calibration-grading-2026-05-11.md). One row per (periscope_analysis_id, grader_version) — bumping the version when the rubric changes preserves historical grades for compare. Stores per-dimension binary grades (regime_correct, bias_correct, cone_held, gamma_floor_held, gamma_ceiling_held, charm_drift_correct, long_fired, short_fired, ic_blown_at_eod) alongside the raw observations (regime_observed, bias_observed_return, fire timestamps) that produced them — keeping the inputs lets a future re-grade run against archived state without re-fetching candles. trade_sims JSONB holds an array of {asset, side, entry, exit, exit_reason, pnl_pct, duration_min} entries (one per fired trigger × asset in {SPX, ES, NQ}); JSONB instead of normalized columns because the per-slot count varies 0–6 and the access pattern is whole-row reads. recommended/avoid_structures_correct hold {structure_name: bool|null} maps so we can compute per-structure accuracy without enumerating columns. graded_at + grader_version let the CLI surface "this was scored on rubric v1 at 15:30 CT". CASCADE on the FK so deleting a parent analysis (rare — only for test cleanup) drops the grade with it.',
        '#144: Create interval_ba_alerts for SPXW per-contract 5-min Interval B/A ask-side alert events (Phase 2 of docs/superpowers/specs/interval-ba-ask-alert-2026-05-12.md). Written by the uw-stream SPXWIntervalBAHandler when a 0DTE SPXW contract crosses the configured ask-side premium ratio (default 70%) AND clears the floor (default $250K) within its current 5-min wall-clock bucket. Schema captures bucket boundaries, the ratio + premium aggregates at fire time, the dominant ask-side print that drove the ratio (premium / size / executed_at / is_sweep / is_floor) so the user can jump straight to the per-trade tape, and the SPX underlying price snapshot for chart context. UNIQUE (option_chain, bucket_start) is the natural dedupe key — the handler already enforces "one alert per contract per bucket" in memory, but the constraint guarantees idempotency across daemon restarts. Two indexes: (fired_at DESC) for the polled REST read endpoint /api/interval-ba-alerts?since=ISO, and a partial (acknowledged, fired_at DESC) WHERE acknowledged = FALSE for the chime-repeat loop in useIntervalBAAlerts (mirrors the market_alerts pattern from #25). Phase 2 only creates the table; the handler ships with interval_ba_enabled=False until the env var is flipped post-migration.',
        '#145: Create push_subscriptions table for Web Push VAPID fan-out of SPXW Interval B/A alerts (v2 of docs/superpowers/specs/interval-ba-ask-alert-2026-05-12.md, see docs/superpowers/specs/interval-ba-push-v2-2026-05-12.md). Stores one row per device-subscription that the owner has granted Notification permission on. endpoint is UNIQUE so the same browser re-subscribing UPSERTs cleanly (browser may rotate the endpoint on profile reset, generating a new row — orphan rows are cleaned up post-410 in api/_lib/push.ts). NOT keyed by user_id — single-owner app; multiple rows = multiple devices for the same owner. Fan-out by api/push/notify reads all rows and posts the payload to each endpoint using the web-push SDK. Distinct from the prior push_subscriptions table (#78, dropped in #115) which carried a user_id column and FuturesGammaPlaybook-specific shape — that table has been gone for weeks so there is no name collision risk on a fresh DB. created_at DESC index supports the "show me my devices" admin query; the UNIQUE constraint on endpoint serves the UPSERT path without needing a separate named index.',
        '#146: Add multi_leg_share NUMERIC column to silent_boom_alerts (spec: docs/superpowers/specs/silent-boom-ask-100-demote-2026-05-12.md). Stores the fraction of spike-bucket size whose UW trade_code is one of mlat/mlet/mlft/mfto/masl/mesl/mfsl/mlct — the OPRA-standard multi-leg sale condition codes. The detector now rejects buckets whose multi_leg_share ≥ 0.50 outright so spread-leg-dominated prints never enter the table; surviving rows carry the share for tooltip display + analytical drill-down. Empirical basis: scripts/analyze_silent_boom_multileg.py 2026-05-12, showing multi-leg fires win > 100% at 3× lower rate than single-leg fires in every ask% band (95-99% control: 3.8% vs 11.7%). Nullable because rows written before this migration have no attribution available (ws_option_trades retention is 7d); the backfill script populates where parquet data is available, otherwise leaves NULL.',
        "#147: Add confluence_tickers column to interval_ba_alerts (Phase 1 of docs/superpowers/specs/interval-ba-confluence-2026-05-13.md). Records which other tickers (SPY, QQQ) fired same-direction within a 90-second window of each alert — populated by the uw-stream handler at fire time (Phase 4). TEXT[] so multiple co-firing tickers can coexist in one row. GIN index supports WHERE confluence_tickers @> ARRAY['SPY'] array-containment queries from the feed endpoint filter (= ANY() would seq-scan; @> uses the GIN entries). Column defaults to NULL on existing rows; backfill deferred to Phase 7.",
        '#148: Add composite (date, timestamp DESC) index on gex_strike_0dte to fix the SPX path of /api/gex-strike-expiry. Sentry showed the endpoint at p50=15s / p95=25s / max=32s — every SPX poll from useGexStrikeExpirySpx was hitting the client 8s timeout and surfacing "SPX vol reinforcement: signal timed out" in the GEX Landscape. The query in db-gex-strike-expiry.ts (getLatestGexPerStrikeWithDeltas + effective_at MAX(timestamp)) filters WHERE date = $1 AND timestamp BETWEEN x AND y; the only existing indexes from migration #47 are single-column idx_date and idx_ts DESC, neither of which lets the planner satisfy both predicates without a wide range scan. The UNIQUE (date, timestamp, strike) composite from #47 is technically usable but the planner prefers a narrower covering index. This index matches the exact filter shape (date eq + timestamp range, ordered DESC for the MAX) and should drop the SQL from ~22s to <500ms.',
        '#149: Add mkt_tide_otm_diff NUMERIC column to silent_boom_alerts (Phase 1 of docs/superpowers/specs/silent-boom-otm-tide-and-trail-2026-05-13.md). Snapshot of the OTM-restricted Market Tide NCP - NPP at the spike-bucket time (sourced from flow_data WHERE source = market_tide_otm, latest tick at or before bucket_ct within 30min). Distinct from #136 mkt_tide_diff which captures the all-in variant; the OTM variant filters out dealer hedging noise and is the recommended directional signal per Periscope calibration. Populated forward by the detect-silent-boom cron and backfilled by scripts/backfill_otm_tide_on_alerts.py against the same flow_data table. Nullable because rows written before this migration have no snapshot — backfill recovers every historical date since flow_data source=market_tide_otm has continuous history back to 2026-02-09. Mirrors lottery_finder_fires.mkt_tide_otm_diff which already exists from #122. No index needed: queries filter on (date, bucket_ct) and only group by this column for analytics.',
        '#150: Add realized_trail30_10_pct NUMERIC column to silent_boom_alerts (Phase 2 of docs/superpowers/specs/silent-boom-otm-tide-and-trail-2026-05-13.md). Stores the peak-trail exit return: activate trailing stop at +30% from entry, then exit at 10pp giveback from running peak; if peak never crosses +30%, hold to last tick (EoD). Computed by ml/src/lottery_exit_policies.py:realized_trail_act30_trail10 against the per-fire post-bucket tick stream from the EOD parquet — the same function lottery_finder_fires.realized_trail30_10_pct already uses (#110). Empirical basis from this session: tier1 silent boom fires averaged peak +297% / EoD -40.8% (hold-to-close was wrong); the bounded estimate model puts trail-30/10 at +147% for tier1, validated up/flat/down regimes. Populated by scripts/enrich_silent_boom_outcomes.py during the nightly enrichment pass (with a --backfill-mode flag that gates on realized_trail30_10_pct IS NULL instead of enriched_at IS NULL so a one-time historical run can fill rows enriched before this migration without resetting enriched_at). Lineage: extends the #146 multi_leg_share enrichment pattern — adds one outcome column alongside the existing peak/r30/r60/r120/eod set written by update_outcomes(). Nullable because rows enriched before this migration have no trail value computed; backfill recovers every historical fire since parquet retention covers the full silent_boom_alerts history. No index needed: read paths group by tier/date and aggregate this column for analytics.',
        "#151: Add direction_gated BOOLEAN column to silent_boom_alerts and lottery_finder_fires (spec: docs/superpowers/specs/silent-boom-direction-gate-and-trail-ui-2026-05-14.md). TRUE when a fire is counter-trend per Market Tide at fire time and the detector demoted it: silent_boom gates on the all-in mkt_tide_diff at T=±100M (puts with diff > +100M or calls with diff < -100M); lottery gates on the OTM mkt_tide_otm_diff at T=±150M. Thresholds chosen empirically from the 15K silent_boom + 96K lottery historical sample — counter-trend lottery fires showed +6.71% avg EOD vs trend-aligned -18.04% (24.75pp spread); silent_boom counter-trend tier1 fires showed -50.55% EOD vs -11.37% trend-aligned. Silent boom also overwrites score_tier to 'tier3' on gated rows; lottery preserves score and lets the feed endpoint override the displayed tier (lottery has no stored score_tier — it's computed from score at read time). NOT NULL with DEFAULT FALSE so existing rows automatically read as ungated until the one-shot backfill flips the historical counter-trend rows.",
        '#152: Add underlying_price_at_spike NUMERIC column to silent_boom_alerts. Snapshot of the volume-weighted underlying spot during the spike bucket (computed from ws_option_trades.underlying_price weighted by trade size). Enables the Aggressive Premium filter chip (docs/superpowers/specs/aggressive-premium-chip-2026-05-15.md) to compute OTM-ness per fire (calls: strike > spot; puts: strike < spot) — closing the gap with the trader-mirrored UW filter that requires "OTM only". Populated forward by the detect-silent-boom cron (added to the bucket aggregation SQL); legacy rows backfilled by scripts/backfill_silent_boom_underlying_price.py from the Eod-Full-Tape archive where the spike-bucket prints are still on disk. Nullable because pre-migration rows have no snapshot until backfill lands; filter queries gate on IS NOT NULL.',
        '#153: Add range_pos_at_trigger NUMERIC column to lottery_finder_fires (spec: docs/superpowers/specs/lottery-silentboom-eda-impl-2026-05-16.md Finding 1 — "Range Kill"). Stores (spot_at_first − session_low) / (session_high − session_low) computed from 1-min stock OHLC up to trigger_time_ct. Range ∈ [0, 1] where 0 = at session low, 1 = at session high. The 2026-05-15 cross-section EDA found bottom-10% (range_pos < 0.10) is a near-zero edge bucket (2.4% win50, 0.07× baseline lift) — used as a hard kill filter + −3 score penalty. The top-10% bucket has 1.30× win50 / 1.75× win100 lift. Populated forward by the detect-lottery-fires cron via the UW /stock/{ticker}/ohlc/1m endpoint; historical rows backfilled by scripts/backfill-range-pos.mjs. Nullable because pre-migration rows have no snapshot until backfill lands; the score-bonus function treats null as "no penalty" so older fires retain their original score.',
        '#154: Add round_trip_net_pct + round_trip_score_deduct columns to lottery_finder_fires AND silent_boom_alerts (spec: docs/superpowers/specs/round-trip-score-deduct-production-2026-05-16.md). round_trip_net_pct stores post_fire_net_pct_of_volume from a 60-min look-forward window on the alert contract: (ask_size − bid_size) / total_size using per-print tag classification (NOT the cumulative *_vol fields — see memory feedback_uw_fulltape_vols_cumulative.md). Negative values indicate post-fire bid-side flow dominated (likely round-trip / position closed). Phase 1 EDA on 641,638 enriched alerts × 92 days fulltape showed AUC 0.59 cohort-uniform, with signal concentrated in 0-7 DTE (collapses to ~random above). round_trip_score_deduct is the stepped-bracket penalty: < −0.50 → −3, [−0.50, −0.30) → −2, [−0.30, −0.10) → −1, else 0. NOT NULL DEFAULT 0 so existing rows read as un-penalized. Populated by api/cron/evaluate-round-trip.ts 60-75 min after fire (Phase 2B), DTE ≤ 7 only. Backfill via scripts/backfill_round_trip_score.py from the existing alert_features.parquet (Phase 2A). Partial index on negative deducts is small (~30% of rows) and supports the "Hide round-tripped" filter chip queries.',
        '#155: Add takeit_prob + takeit_top_features + takeit_model_version columns to lottery_finder_fires AND silent_boom_alerts (spec: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md). takeit_prob is the calibrated P(peak_ceiling_pct ≥ 20) from the XGBoost classifier (range [0,1], computed in TS at detect time via api/_lib/takeit-score.ts walking the XGBoost JSON tree dump fetched from Vercel Blob). takeit_top_features is the SHAP top-3 green + top-3 red flags ({"positive": [...], "negative": [...]}) populated ~2 min post-fire by api/cron/takeit-fill-shap.ts calling the sidecar /takeit/explain endpoint. takeit_model_version is the bundle version string (e.g. "v2026-05-23"); enables idempotent backfill and version-aware filtering. Partial index on (date DESC, takeit_prob DESC) WHERE takeit_prob IS NOT NULL supports the future "sort feed by prob" queries. Phase 2 OOF AUC: lottery 0.6991 (+8.5pp over heuristic), silentboom 0.7667 (+4.2pp). Backfill via scripts/backfill_takeit.py.',
        '#156: Create gexbot_snapshots + gexbot_api_capture + gexbot_archive_audit tables for GEXBot Orderflow-tier trial capture (spec: docs/superpowers/specs/gexbot-trial-capture-2026-05-16.md). gexbot_snapshots stores extracted orderflow scalar columns (40 NUMERIC + raw_response JSONB) for hot-path SQL queries against /{ticker}/orderflow/orderflow polled once per minute across 16 Index+ETF tickers. gexbot_api_capture is the generic raw-JSONB store for the other 10 tier-eligible endpoints (8 state per-strike categories {gamma,delta,vanna,charm}_{zero,one} + 2 classic maxchange categories gex_zero/gex_full) — pre-extraction strategy: store everything, derive columns later via SQL views once value-add patterns emerge. gexbot_archive_audit records every successful Parquet → Vercel Blob export (one row per (table, archive_date) with UNIQUE constraint supporting ON CONFLICT DO UPDATE for idempotent re-runs), gating the cleanup-gexbot cron which only deletes confirmed-archived rows. Trial-month volume: ~176 calls/min × 8h × 22 trading days; archive + cleanup keep live DB bounded at ~3.5 GB (today + yesterday).',
        '#157: Add takeit_features JSONB column to lottery_finder_fires AND silent_boom_alerts (spec: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md Phase 3d follow-up). Persists the full feature vector — including derived features (session_phase, is_itm_at_fire, otm_distance_pct, aggressive_premium_flag, dealer_gamma_sign, burst_storm_distinct_count, n_same_dir_fires_last_30min, prior_session_win_rate_same_ticker, minute_of_day_ct, day_of_week) AND one-hot encoded categoricals (option_type_*, ticker_bucket_*, mode_*, flow_quad_*, tod_*, score_tier_*) — exactly as scoreLottery/scoreSilentBoom produced it at detect time. The SHAP fill cron reads this back and ships it to the sidecar /takeit/explain endpoint as-is, eliminating the prior bug where takeit-fill-shap was sending raw SQL row dicts (missing all derived/one-hot features), which would have produced near-empty SHAP matrices on first invocation. Nullable because rows pre-migration have no captured features; the SHAP fill cron filters on `takeit_features IS NOT NULL` so older rows just stay unflagged.',
        '#158: Add cum_ncp_at_fire + cum_npp_at_fire NUMERIC columns to lottery_finder_fires AND silent_boom_alerts (spec: docs/superpowers/specs/lottery-silentboom-feed-perf-2026-05-17.md). Snapshot of the ticker cumulative net call/put premium at the detect-time fire — replaces the per-row LATERAL JOIN that commits 26b13630 + 426c1e91 added to all 7 feed sort branches and which caused ~30s page loads on Lottery Finder + Silent Boom feeds. Populated forward by the detect crons via api/_lib/ticker-flow-snapshot.ts (same UNION over ws_net_flow_per_ticker + net_flow_per_ticker_history as the LATERAL, but bounded by ctSessionBounds(date).min instead of the 4-6h-wider UTC midnight). Historical rows backfilled by scripts/backfill-ticker-flow-at-fire.mjs. Nullable because pre-migration rows + rows for tickers outside the WS net-flow universe (~50 tickers) have no snapshot — the feed JS already handles null tickerCumNcpAtFire / tickerCumNppAtFire identically to the LATERAL returning null. No index needed: these columns are SELECTed for display, never filtered or sorted.',
        '#159: Add combined_score INTEGER GENERATED ALWAYS column to lottery_finder_fires AND silent_boom_alerts (spec: docs/superpowers/specs/lottery-silentboom-feed-perf-2026-05-17.md). Restores indexed sort path for the lottery score-sort feed branch after commit 4fc7ec99 (Phase 2C round-trip-deduct) changed ORDER BY from the indexed `f.score DESC` to a computed `GREATEST(0, COALESCE(score, 0) + round_trip_score_deduct)` expression that the planner cannot serve from the migration #126 (date, score DESC) index. Generated column auto-populates for all existing rows during ALTER TABLE (no backfill required); evaluate-round-trip cron UPDATEs to round_trip_score_deduct 60-75min post-fire trigger automatic re-computation by Postgres so the new sort index stays consistent. GREATEST(0, ...) preserves the floor-at-zero semantic the feed JS applied today. Partial nullability handled by COALESCE on score. The (date DESC, combined_score DESC NULLS LAST) index serves the new lottery score-sort ORDER BY directly with index-streamed LIMIT termination. Silent-boom does not currently expose score as a sort option, but the column + index are added symmetrically for future use.',
        '#160: Add multileg classification columns (inferred_structure TEXT, is_isolated_leg BOOLEAN, match_confidence REAL, pattern_group_id TEXT) to lottery_finder_fires AND silent_boom_alerts. Populated by the detect crons via the sidecar POST /takeit/multileg-classify endpoint that runs the polars matcher in ml/src/multileg_assembler.py against a window of UW Full Tape trades around the alert. inferred_structure is one of the matcher v1 labels: "vertical" (2 strikes, same expiry, same option_type, opposite directions), "strangle" (OTM call + OTM put, same expiry, same direction), "risk_reversal" (OTM put + OTM call, same expiry, opposite directions), "butterfly" (3 equidistant strikes, body 2x wings), or "isolated_leg" (no pattern matched within the window). Adding patterns in v2 = adding entries to multileg_patterns.PATTERNS — no schema change required. is_isolated_leg = match_confidence < 0.5; match_confidence is in [0, 1]; pattern_group_id is a stable hash shared by all trades the matcher attributed to the same structure (isolated legs each get their own group id). All four columns are NULLABLE — pre-migration rows are unclassified and the matcher is best-effort (a classify call may fail without blocking alert insertion). No index in v1; takeit feature pipeline reads via the alert row PK.',
        '#161: Create tracker_contracts table for the Contract Tracker feature (spec: docs/superpowers/specs/contract-tracker-2026-05-17.md). Tracks manually entered options contracts to expiry with periodic price refresh and threshold-based in-app alerts. occ_symbol is the natural unique key (OCC format, e.g. "NVDA  260522P00225000"). up_thresholds/down_thresholds are per-contract overrides (NULL = use app defaults [50,100,200] / [-30,-50]). spot_alerts is a JSONB array of {op, level} objects for underlying-price alerts. status lifecycle: active → closed (manual) or expired (auto-archived at expiry by the cron). Two indexes: status (panel tab queries filter active/closed/expired) and ticker (group-by-ticker toggle).',
        '#162: Create tracker_contract_ticks table for the Contract Tracker feature (spec: docs/superpowers/specs/contract-tracker-2026-05-17.md). Stores per-poll price snapshots written by the api/cron/refresh-tracker-contracts.ts cron every 5 min during market hours. FK ON DELETE CASCADE so ticks are purged with their parent contract. source defaults to "uw" (Unusual Whales). The (contract_id, fetched_at DESC) composite index serves the "latest tick for contract" pattern used by the active panel row renderer.',
        '#163: Create tracker_alerts table for the Contract Tracker feature (spec: docs/superpowers/specs/contract-tracker-2026-05-17.md). Each row is one threshold-breach event fired by the refresh cron. alert_type is one of: up_pct, down_pct, spot_level, dte_7. threshold stores the numeric trigger value (pct for up/down_pct, spot price for spot_level, 7 for dte_7) — NOT NULL intentionally so the UNIQUE (contract_id, alert_type, threshold) dedup index covers every alert type including DTE-7 (stored as threshold=7). INSERT ... ON CONFLICT DO NOTHING ensures each threshold fires at most once per contract over its lifetime. acknowledged is flipped via POST /api/tracker/alerts/:id/ack and polled by useTrackerAlerts every 30 s.',
        '#164: Add wave2_status TEXT + wave2_detected_at TIMESTAMPTZ columns to lottery_finder_fires AND silent_boom_alerts for Phase 4 wave-2 confirmation tracking (spec: docs/superpowers/specs/meta-detectors-2026-05-16.md Phase 4). The wave2-confirmation cron scans each fire for a second qualifying same-ticker + same-option_type event in the same table within 60 min of trigger time and writes one of three labels: "confirmed" (a wave-2 event landed within 0-30 min), "lagging" (30-60 min), or "fizzled" (60 min elapsed with no follow-up). wave2_detected_at carries the second event\'s timestamp on confirmed/lagging and stays NULL on fizzled. Status is left loose (no CHECK constraint) for forward-compat with v2 labels like "cross_type_confirmed". The partial indexes are the cron hot path — without them every tick scans the full table; with them only NULL-status rows are touched (which is exactly the candidate set). lottery uses trigger_time_ct, silent_boom uses bucket_ct. Both tables get the same two columns + one partial index symmetrically. Status transitions are one-way (NULL → confirmed/lagging/fizzled) and the cron never reverses a verdict — the IS NULL guard on the read makes the whole job idempotent.',
        '#165: Create panel_prefs table for per-identity panel visibility preferences (spec: docs/superpowers/specs/panel-prefs-2026-05-17.md). One row per identity — `\'owner\'` literal sentinel for the cookie session, or sha256(guest_key) hex for guests so a leaked panel_prefs row reveals no live credential. hidden_panels is a JSONB deny-list of `sec-*` panel IDs; storing "hidden" (not "visible") means new panels you ship later auto-appear for existing users instead of being invisible until each one re-toggles. updated_at supports a future "last touched" diagnostic but is not currently read on the hot path. No additional index — identity is the PK and the only read pattern is `WHERE identity = $1`.',
        '#166: Add panel_order + group_order JSONB columns to panel_prefs for two-level user-controlled layout (spec: docs/superpowers/specs/panel-reordering-2026-05-17.md). Both columns are sparse arrays — stored ids are the user-customized prefix, anything missing falls back to registry / PANEL_GROUP_ORDER. NOT NULL DEFAULT \'[]\' so the GET path can read them unconditionally; existing rows pick up the empty default (= "use registry order"). One combined ALTER statement keeps the migration atomic and matches the column-add idiom used by #66 and #95.',
        '#167: Promote fire_count_score_adjustment from a read-time TS computation to a stored DB column on lottery_finder_fires, then redefine combined_score (the STORED generated column used by the score-sort ORDER BY index) to include it. Closes the displayed-vs-sort divergence documented in commit 254c94ed: previously the score-sort branch would order by combined_score = score + round_trip_score_deduct (excluding the fire_count adjustment), so a 1-fire row with rawScore=20 (combined_score=20, displayed=17) could rank above an 8-fire row with rawScore=18 (combined_score=18, displayed=19). After this migration the displayed score and the sort key are the same expression. Empirical basis: docs/tmp/burst-profitability-findings-2026-05-17.md. The trigger maintains the new column on every INSERT — bucket-boundary detection keeps the work bounded to O(1) on non-crossing inserts (set just the new row) and O(N-per-chain-day) on the 4 rare boundary crossings (1→2, 3→4, 7→8, 15→16). After-INSERT-only trigger does not recurse via its own UPDATE.',
        "#168: Add gamma_at_trigger NUMERIC column to lottery_finder_fires AND silent_boom_alerts. Stored greek snapshot at fire-detection time, populated by the detect crons via raw_payload->>'gamma' extraction from ws_option_trades. Empirical basis: docs/tmp/gamma-deep-dive-findings-2026-05-17.md — high gamma carries +4.8pp (LF) to +10.7pp (SB) winrate lift on the trail30/10 exit, but the lift is ticker-conditional (SPY and USO REVERSE the signal; -7pp and -16pp drag respectively). The lift is also exit-conditional (hold-EoD reverses because high gamma = theta-burn at 0DTE). Combined_score is dropped and recreated to include the gamma bonus as a row-local CASE expression: +1 when ticker NOT IN ('SPY','USO') AND gamma_at_trigger >= 0.025, else 0. Unlike fire_count_score_adjustment (#167), gamma_at_trigger is row-local so it lives directly in the GENERATED expression — no trigger needed. silent_boom_alerts gets the column for UI/analysis only (no combined_score on that table). Older rows remain NULL; only new fires inserted after this migration carry a populated value.",
        '#169: Add pre_trade_count INTEGER column to silent_boom_alerts. Stores the count of non-canceled trades on the same option_chain_id from session open (08:30 CT) to bucket_ct at fire-detection time. Empirical basis: docs/superpowers/specs/silent-boom-h1-h3-features-2026-05-17.md — within every elapsed-time bucket on the 93-day peak dataset (n=63,846), the 501+ pre-trade-count cohort outperforms the dead-silent baseline by +15-25pp on peak ≥50%. Lift is independent of TOD (which already controls for elapsed time). Score bonus +4 fires when pre_trade_count >= 501. Older rows stay NULL until backfilled.',
        '#170: Add adj_cofire BOOLEAN column to silent_boom_alerts. TRUE when another SB fire exists at the same (ticker, option_type, bucket_ct) on the adjacent strike (±$1 default, ±$5 for SPX/NDX/RUT cash-index roots). Empirical basis: docs/superpowers/specs/silent-boom-h1-h3-features-2026-05-17.md — on the 93-day, 63,846-alert peak dataset only 1,911 alerts (3.0%) cofire, but those alerts hit 22.0% peak ≥50% vs 16.0% non-cofire (+5.8pp lift). Score bonus +2 fires when adj_cofire=TRUE. Detector populates via intra-cron lookup (build a Set<key> of all this-cron fires, check strike±step membership). Older rows stay NULL until backfilled.',
        "#171: Add first_min_share NUMERIC(5,4) + spread_in_bucket NUMERIC columns to silent_boom_alerts. first_min_share = SUM(size in first 60s of bucket) / SUM(size in bucket) — captures the H2 cadence finding from docs/tmp/sb-93d-pass-b-peak-output.txt: distributed-cadence spikes (<25% in min1) outperform single-block spikes (>75%) by 9.6pp on peak ≥50%. spread_in_bucket = size-weighted relative NBBO spread within the bucket — captures the H5 finding: in-bucket spread Q3 (>0.1122) hits 21.7% peak ≥50% vs Q0 (<0.0181) at 7.9% — a 13.8pp gap. Both populated by detect-silent-boom cron (NBBO comes from raw_payload->>'nbbo_*' since the uw-stream daemon doesn't promote those fields to typed columns). Score weights: distributed +1, single-block -3, Q3 +2, Q0 -3. Older rows stay NULL until backfilled via scripts/backfill_silent_boom_cadence_spread.py.",
        '#172: Create periscope_lottery_fires table for the dual-panel Periscope-event-driven lottery alerts (call lottery / put lottery). Triggers on periscope_snapshots gamma (call lottery) and charm (put lottery) events that meet the v3 in-sample-validated filter chain documented in docs/superpowers/specs/periscope-lottery-alerts-2026-05-19.md. Idempotent UNIQUE (fire_type, fire_time, event_strike) so the 5-min cron can re-scan the same 10-min Periscope slice without duplicating rows. Outcome columns (peak_px, realized_r) filled by enrich-periscope-lottery-outcomes cron at 20:10 UTC daily.',
        '#173: Create opening_flow_signals table for per-date / per-ticker historical snapshots of the V4 Opening Flow Signal panel (spec: docs/superpowers/specs/opening-flow-signal-historical-persistence-2026-05-19.md). The endpoint re-computes from ws_option_trades when called for today, but raw trades are pruned at T+2 by cleanup-ws-option-trades (RETENTION_DAYS = 2), so historical reads beyond yesterday come back empty. The capture-opening-flow-signal cron writes one row per (date, ticker) at 08:50 CT daily so future-day reads survive the trade-table sweep. slice1/slice2/signal stored as JSONB to absorb shape growth without column proliferation. stop_pct + exit_minutes_from_entry are frozen per-row so a historical replay uses the rule constants that were in effect that morning (V4 → V5 etc.).',
        '#174: Add composite index on ws_option_trades (ticker, expiry, strike, option_type, executed_at DESC) to speed up the enrich-periscope-lottery-outcomes per-fire peak/EOD lookups. The existing ws_option_trades_ticker_executed_idx is too broad — a single SPXW lookup scans the whole day. Without this composite, the cron hits the 10s per-attempt timeout in withDbRetry on every fire, producing 1300+ Sentry events/day. Same index also accelerates intraday lottery-finder chainExtras / reignitedRows queries.',
        '#175: Add inversion-quality columns to lottery_ticker_stats. Wilson 95% LCB on P(realized_flow_inversion_pct >= 50) per ticker, computed on rolling 21d and 90d windows (sample-size floor N>=10 per window; NULL otherwise). inversion_blend = 0.6 * 21d + 0.4 * 90d, fallback to whichever window has N>=10 if only one qualifies. inversion_quintile maps blend across the ticker universe to 1..5. Populated nightly by scripts/enrich_lottery_outcomes.py.',
        '#176: Add spot_at_trigger NUMERIC(12,4) to lottery_finder_fires for per-fire underlying spot. Captured by detect-lottery-fires cron from the trigger-tick underlyingPrice (matches triggerTimeCt). Used by the LotteryRow reload-delta badge to compute Δ underlying between successive fires on the same chain today. NULL on pre-existing rows; no backfill.',
        '#177: Create lottery_finder_fires_with_outcome view for the rescore project (spec: docs/superpowers/specs/lottery-rescore-2026-05-22.md). Exposes outcome_pct = COALESCE(realized_flow_inversion_pct, realized_eod_pct) so the ~23% of fires where flow never inverted (alert direction stayed correct all day, so no exit signal fired) contribute their held-to-EOD return to model training instead of being excluded entirely. Also surfaces is_aligned (call AND ncp>npp OR put AND npp>ncp) so Phase 1 training queries can gate on alignment without repeating the CASE expression. View materializes on read — no separate storage, no extra cron. CREATE OR REPLACE is idempotent.',
        '#178: Add cluster_bonus SMALLINT column to lottery_finder_fires. Populated at insert time by detect-lottery-fires cron: counts distinct other tickers that scored tier1 within ±5 min of this fire in the same cron batch, then maps to a tiered bonus (isolated=0, pair=+1, 3-4=+2, 5+=+1). Empirical basis: docs/tmp/v22-co-fire-analysis-2026-05-22.md — 30-day study shows 2-4-ticker cluster fires outperform isolated fires by +22pp mean outcome (79% vs 57% win-rate at cluster_size 3-4). The bonus is stored separately from score so audits can attribute the score delta. Older rows stay 0 (DEFAULT 0); backfill available via one-shot Python script. Part of V2.2 Phase C.4.',
        '#179: Create ws_gamma_setup_fires table for the Gamma-Node Composite Detector (spec: docs/superpowers/specs/gamma-node-composite-detector-2026-05-21.md). Tracks live fires of E1 long-call breakthrough, E5 long-put failed-reversal, and PCS Monday rejection setups against SPX +γ floor/ceiling strikes from periscope_snapshots. Each row captures the trigger context (spot, node, gex, bar OHLCR), the day-level filter status (pre-day filter, anti-filter calendar flags), and a confidence_tier label derived per-DOW (MAXIMUM/HIGH/MEDIUM). Outcome columns (ret_15m/30m/60m/eod) are NULL at insert time and backfilled by backfill-gamma-setup-outcomes cron at 15:30 CT. Optional trade_* columns hold manual journal entries comparing realized P&L to the expected forward edge. UNIQUE(fired_at, signal_type, node_strike) keeps the detection cron idempotent across cron-tick boundaries — re-running at the same minute on the same setup is a no-op. Indexes on fired_at and signal_type support both the active-day endpoint and the outcome-backfill cron.',
        '#180: Add GexBot context columns to silent_boom_alerts so detect-silent-boom can stash the top GexBot scalars at fire time. Univariate probe (docs/superpowers/specs/silent-boom-gexbot-probe-findings-2026-05-26.md) found tentative signal (r=0.15-0.20, p<0.01) on `one_cvroflow`, `net_put_dex`, `one_dexoflow`, `one_gexoflow` predicting hit-30 over 4 trading days / n=270. Capturing them now lets the nightly takeit-retrain pick them up via build_training_set.py once enough data has accumulated. NULL when ticker is outside the 16-ticker GexBot universe or when the snapshot window missed. `gex_captured_at` carries staleness for downstream gating.',
        '#181: Add GexBot context columns to lottery_finder_fires so detect-lottery-fires can stash the top GexBot scalars at fire time. Mirrors migration #180 on silent_boom_alerts — same 8 columns, same fail-open semantics, same null-when-out-of-universe behavior. Distinct from the pre-existing `gex_strike_*` columns (added by migration #110 for periscope strike exposure) — those are per-strike snapshots, these are aggregate dealer-position scalars from the GexBot orderflow endpoint. The nightly takeit-retrain picks them up via LOTTERY_SQL once enough data accumulates.',
        '#182: Add takeit_health_daily table tracking daily TAKE-IT operational + ML drift metrics per feed. Phase 2 audit-takeit-health cron writes operational rows (null_rate_pct, prob_p50, etc.); Phase 3 ml/src/takeit_drift_monitor.py writes ml_-prefixed rows (rolling AUC, per-segment AUC, etc.). UNIQUE (date, feed, metric_name) so re-runs of the same day overwrite cleanly.',
        '#183: Add uw_url TEXT column to tracker_contracts so rows created by pasting an UnusualWhales contract URL persist that URL as the canonical click-through target. The Add form already parses UW URLs to fill ticker/expiry/strike/side but discards the URL itself; this column makes the paste round-trip. Nullable — legacy rows and rows created via the structured form (no URL) stay NULL, and the UI renders the contract cell as plain text when uw_url is NULL rather than synthesizing a URL (UW URL shape is not stable enough). See docs/superpowers/specs/2026-05-28-contract-tracker-enhancements-design.md.',
        '#184: Add partial backlog indexes on lottery_finder_fires and silent_boom_alerts for the takeit-fill-shap cron. That cron selects the most-recent unfilled rows via `WHERE takeit_prob IS NOT NULL AND takeit_features IS NOT NULL AND takeit_top_features IS NULL ORDER BY id DESC LIMIT 100`. With no matching index it did an Index Scan Backward over the id PK with a heap Filter — when caught up (backlog ~5 of 670k rows) it scanned the entire table every tick (~7.8s, 670k Rows Removed by Filter), right at the 10s per-attempt withDbRetry timeout. All 3 attempts then timed out during any Neon slow moment, producing the recurring "db attempt timeout" Sentry storm (SENTRY-EMERALD-DESERT-7J) and burning Neon I/O on every run. A partial index keyed (id DESC) over exactly the unfilled-backlog predicate contains only the few outstanding rows, so the query is a tiny index scan that returns instantly when caught up. Same remedy as migration #174 (ws_option_trades composite for enrich-periscope-lottery-outcomes). Applied to prod directly via CREATE INDEX CONCURRENTLY (pre-market, no write contention); the IF NOT EXISTS form here is an idempotent no-op where the index already exists and seeds a fresh DB.',
        '#185: Create flow_regime_snapshots table for the Flow Regime Recognition badge (Phase 2 of docs/superpowers/specs/flow-regime-badge-2026-06-06.md). One row per (date, slot) 30-min RTH bucket. The capture-flow-regime cron runs every 5 min during market hours, recomputes the CURRENT bucket from ws_option_trades, and UPSERTs via ON CONFLICT (date, slot) DO UPDATE so the in-progress slot is refined each tick until the bucket closes. nd_tilt / idx0dte_put_share are the two detrend-robust ratio metrics (Σ(side_sign·delta·size)/Σ(|delta|·size) and Σ(premium|0DTE index put)/Σ(premium)); nd_percentile / idxput_percentile score them against the SAME slot historically (from api/_lib/flow-regime-baseline.json) and are NULL when that slot lacks ≥15 baseline days. regime/color are the classified recognition label. RECOGNITION ONLY — not a predictor. UNIQUE(date, slot) gives the upsert its conflict target; the (date DESC) index serves the endpoint reading today’s slot series.',
        '#186: Add baseline_version INT column to flow_regime_snapshots so each captured snapshot records the schema_version of the flow-regime-baseline.json artifact it was scored against. The capture-flow-regime cron stamps FLOW_REGIME_BASELINE.schema_version on every upsert; the read store surfaces it. Makes a stale-vs-current baseline detectable after a regeneration (the baseline is rebuilt offline via scripts/build-flow-regime-baseline.py as the WS archive accumulates — see the spec). Nullable: legacy rows written before this migration stay NULL.',
        '#187: Create flow_regime_slot_daily table for the self-maintaining flow-regime baseline (resolves code-review finding #6 — the frozen, manually-refreshed baseline). One row per (date, slot) accumulates that trading day’s per-slot component sums (nd_num/nd_den for net_delta_tilt, idx_put_premium/total_premium for idx0dte_put_share) plus the bucket trade count. The capture-flow-regime-daily cron runs once post-close and UPSERTs all 13 RTH slots for the day via ON CONFLICT (date, slot) DO UPDATE. The live capture-flow-regime cron then computes percentile breakpoints ON READ from this accumulating table (api/_lib/flow-regime-baseline-live.ts), falling back per-slot to the committed flow-regime-baseline.json until a slot has ≥15 days of history. UNIQUE(date, slot) gives the daily upsert its conflict target. The (slot) index is NOT used by the loader’s aggregation — that query is a `GROUP BY slot` with no WHERE, so the planner full-scans this tiny table regardless; the index is retained only for potential future per-slot point reads (the table is small enough that dropping it isn’t worth a prod migration). No parquet / Desktop dependency — the baseline now self-maintains from Neon. See docs/superpowers/specs/flow-regime-baseline-refresh-2026-06-07.md.',
        '#188: Create lottery_kept_tickers table for the DB-backed never-vanish kept-set (Phase 1 of docs/superpowers/specs/2026-06-07-never-vanish-review-fixes-round2.md). Replaces the per-day Redis set (lf:kept:<date>) with a durable Postgres table so kept-ticker records survive Redis eviction and can be read page-independently by both the feed and ticker-counts endpoints. One row per (trade_date, underlying_symbol); the composite PRIMARY KEY enforces the natural dedup constraint and provides the lookup index — no separate index needed. The writer (lottery-finder.ts, Phase 3) derives the ever-shown set from the full ranked CTE (no LIMIT), so a ticker that flips Q1/Q2 while sitting past row 50 is still kept for the rest of the session. Both readKeptTickers and addKeptTickers swallow all errors and degrade to [] on DB failure, mirroring the prior Redis semantics.',
        '#189: Create flow_regime_0dte_daily table for the live 0DTE gamma-regime panel self-scoring scorecard. The nightly cron upserts one row per trading day with gate classification, GEX open/mid/flip context, intraday signal timestamps (mostly_red, iv_break, midday_deep_neg), and realized outcome columns (oc_ret_pct, range_pct, dir_eff, big_down, big_up). DATE PRIMARY KEY enforces one row per session; idempotent upsert on the cron path. Renumbered 186->189 after rebase/merge collisions with parallel migrations. See docs/superpowers/plans/2026-06-07-regime-0dte-panel.md Task 4.',
        '#190: Add timestamp column to greek_exposure and switch from in-place upsert to append-per-cron-run, retaining intraday history (Phase 6a of the analyze-endpoint lookahead-bias fix, H3). The table previously had UNIQUE(date, ticker, expiry, dte) with ON CONFLICT DO UPDATE/DO NOTHING, so it kept only the LATEST snapshot per (date, ticker, expiry, dte) — point-in-time analysis (review/backtest) leaked end-of-session greek state. This migration: (1) adds a nullable timestamp TIMESTAMPTZ, (2) backfills it to ONE canonical timestamp per (date, ticker) group via per-group MAX(created_at). The OLD cron inserted each expiry row + the aggregate as SEPARATE Neon HTTP calls (separate transactions = distinct NOW()), so a single logical pre-migration snapshot for one (date, ticker) has MANY distinct created_at values. Backfilling timestamp = created_at row-by-row would leave the new MAX(timestamp) readers matching only the single newest row, silently stripping the aggregate (dte=-1) and 0DTE (dte=0) rows from Claude context and corrupting ML rebuilds. Collapsing the whole group to one canonical timestamp restores the single-snapshot semantic the MAX(timestamp) readers expect. (3) sets DEFAULT NOW() so an old cron instance inserting mid-deploy without an explicit timestamp still gets a value, (4) sets NOT NULL once backfilled, (5) replaces the old greek_exposure_date_ticker_expiry_dte_key unique constraint (added by migration #6) with greek_exposure_date_ticker_expiry_dte_ts_key UNIQUE(date, ticker, expiry, dte, timestamp) so each cron run appends a fresh snapshot instead of overwriting, and (6) adds idx_greek_exposure_date_ticker_ts (date, ticker, timestamp DESC) to serve the asOf-clamped point-in-time read coming in the next phase. The fetch-greek-exposure cron now stamps one run timestamp on every row of a run and uses ON CONFLICT (date, ticker, expiry, dte, timestamp) DO NOTHING (conflicts only on same-run retry).',
        '#191: Widen the greek columns of gex_strike_0dte, strike_exposures and spot_exposures from NUMERIC(20,4) to NUMERIC(30,4) because 0DTE charm near the close exceeds 1e16, the NUMERIC(20,4) cap. Scale stays 4, so the change is metadata-only with no table rewrite.',
        '#192: Delete duplicate rows from gexbot_api_capture (keep the lowest id per (ticker, endpoint, category, source_timestamp)), then add the partial unique index gexbot_api_capture_natural_key on that key (WHERE source_timestamp IS NOT NULL) so insertCaptureRows can use ON CONFLICT DO NOTHING. The vendor repeats its frozen close snapshot at the 16:00 and 16:01 ET ticks (and the prior close at the 09:30/09:31 VIX ticks), and a retry after a db attempt timeout can write a batch twice; all duplicates found on production were byte-identical. Rows with a NULL source_timestamp are neither deleted nor constrained. gexbot_snapshots is deliberately left without a natural key: a snapshot row merges the orderflow call with a separate classic gex_zero call, so (ticker, source_timestamp) does not identify it. The Blob Parquet archive is untouched.',
        '#193: Add aggressor order-flow columns to futures_bars (buy/sell volume and print counts). Nullable, no default: NULL = unknown (websocket outage, OHLC repair, rows before this migration).',
        '#194: Add a nullable source column (no default) to periscope_snapshots. It records which feed produced each row, because the two measure different things: "scraper" = the UW Periscope scraper (market-maker position estimates), rows before 2026-05-26T17:20Z; "gexbot" = GEXBot State (classified taker flow, in the GEXBot taker-side sign, never negated), rows from then on. populate-periscope-from-gexbot writes "gexbot" on every new row, so apply this before deploying that code. scripts/tag-periscope-source.mts tags the existing rows once (values unchanged, only rows where source IS NULL).',
        '#195: Create gexbot_eod_reports index of GEXBot EOD ZIPs in R2 (spec: docs/superpowers/specs/2026-10-28-gexbot-eod-capture-design.md)',
        '#196: Create futures_blocks for CME block trades from the UW futures_blocks websocket channel. Keyed (trade_id, exchange, trade_date) because CME reuses trade_id across sessions; uw-stream upserts so the newest reported_at replaces earlier messages, and a delete is kept as action = delete, never removed.',
        '#197: Add exchange multi-leg anchor columns to lottery_finder_fires AND silent_boom_alerts (spec: docs/superpowers/specs/2026-10-28-classifier-replacement-design.md). They replace the Railway multileg classifier (migration #160 columns stay for history) with the exchange-reported multi-leg trade code. anchor_ws_trade_id UUID is the anchor print, and NULL when no anchor print was found; anchor_trade_code TEXT is its OPRA trade code; anchor_leg_kind TEXT is single, multi_leg or stock_tied, and NULL on a row with an anchor when the print carried no trade code; spread_shape TEXT is the spread shape; spread_legs JSONB is an array of legs grouped by contract, anchor first, at most 8. All five columns are NULLABLE, so pre-migration rows stay unclassified. No index: no reader filters on them yet.',
        '#198: Create futures_session_stats: one row per CME contract and settlement date from UW /futures/{contract}/stats (settlement, open interest, session volume) for the top 2 non-spread contracts of each root. The fetch-futures-session-stats cron runs twice a day and upserts on (contract, settlement_date), because open interest can finalize after the settlement prints; fetched_at shows which run wrote the stored values. No session high/low: UW reports those for the in-progress session, not the settled one.',
        '#199: Drop the redundant ws_net_flow_per_ticker_ticker_ts_idx (ticker, ts DESC; 4.5 GB on prod) and set per-table autovacuum thresholds on the large, hot tables. The index duplicates ws_net_flow_per_ticker_uq UNIQUE (ticker, ts): every reader filters ticker = X or ticker = ANY(...) plus a ts range, and the ORDER BYs apply to UNION or window results, so none needs a (ticker, ts DESC) scan, and the DESC copy only costs maintenance on every insert into a 31 GB table. Postgres defaults (analyze at 10% changed, vacuum at 20%, insert-vacuum at 20%) mean an 84M-row table re-analyzes only about every 9 trading days and its visibility map goes stale (the 2026-05-13 ws_gex_strike_expiry incident, see scripts/ops/neon-tune-autovac.py). ws_net_flow_per_ticker, strike_iv_snapshots, strike_exposures, lottery_finder_fires and net_flow_per_ticker_history get vacuum 1%, analyze 0.5%, insert-vacuum 1% and thresholds of 1000; the insert scale factor matters because ws_net_flow_per_ticker, strike_iv_snapshots, strike_exposures and net_flow_per_ticker_history are insert-only on prod (0 updates, 0 deletes), so the dead-tuple trigger never fires for them. ws_gex_strike_expiry, gex_strike_0dte and ws_option_trades were already tuned on prod by that script with the same four settings, and they are recorded here so a fresh DB matches; gex_strike_0dte is also insert-only, so it additionally gets the insert scale factor of 0.01 (the May tuning never made autovacuum vacuum it). Applied to prod by hand after the close (DROP INDEX CONCURRENTLY, then the ALTER TABLE SETs); the IF EXISTS drop and the ALTER SETs here are an idempotent no-op on prod and seed a fresh database.',
        '#200: Drop es_overnight_summaries and es_bars. Only the compute-es-overnight cron, now removed, wrote es_overnight_summaries; only it and the weekly backup read it. es_bars has had no writer since Databento was removed on 2026-09-29; migration #42 copied its history into futures_bars, which uw-stream fills live. Both tables had 0 rows on prod on 2026-10-29, and no foreign key, view or function depends on either, so the drops need no CASCADE.',
        '#201: Record how the outcomes of each fire were made: outcome_source + outcome_version on lottery_finder_fires and silent_boom_alerts, and inversion_source + inversion_version on lottery_finder_fires (the realized_flow_inversion_pct pass). A source is fulltape (a script reading the UW Full Tape, from R2 or a local dir), bot_eod (a script reading a local Bot-EOD dir) or ws_cron (the two Vercel enrich crons); inversion_source takes fulltape or bot_eod only. A version is a SMALLINT above 0 and is set exactly when its source is; 1 is the first computation. NULL in both means the row was written before this migration. A tape writer also tags a row it tried but could not price and leaves the outcomes NULL, so an outcome that is NULL next to a source means tried, not pending. The three CHECKs are added NOT VALID on purpose: they bind every later write and skip the scan of existing rows, which all hold NULL. Each CHECK spells out IS NOT NULL on the tagged branch, because a CHECK passes when its test evaluates to NULL and would otherwise let a lone tag or a lone version through. No index, default or backfill. Spec: docs/superpowers/specs/2026-10-28-nightly-pipeline-automation-design.md (Enrichment); plan: docs/superpowers/plans/2026-10-29-nightly-pipeline-phase2.md.',
        "#202: Record that the Full Tape examined a fire: outcome_tape_version on lottery_finder_fires and silent_boom_alerts. It is the version of the Full Tape outcome pass that examined the row, a SMALLINT above 0, and NULL means the tape has not examined it. The fulltape writer sets it on every row it examines: one it priced, one it tagged as unpriceable, and one it left with the outcome of another writer. It is separate from outcome_source, which says who wrote the values. A ws_cron outcome_source with a non-NULL marker means feed values the tape could not price, which the tape kept (owner, 2026-11-06): the websocket feed drops prints and cannot replay them, so the tape has the final say, but without the marker those days would come back as nightly work forever (a 1-2 GB tape refetch each), and tagging the rows fulltape would misstate who wrote them. The bot_eod and ws_cron writers never set it. The two CHECKs are added NOT VALID on purpose: they bind every later write and skip the scan of existing rows, which all hold NULL. Each CHECK spells out the IS NULL branch to state the intent; unlike #201's, it changes nothing, since a CHECK passes on NULL. No index, default or backfill. Spec: docs/superpowers/specs/2026-10-28-nightly-pipeline-automation-design.md (Enrichment); plan: docs/superpowers/plans/2026-10-29-nightly-pipeline-phase2.md.",
        '#203: Add the seven regime columns the calculator saves with every snapshot to market_snapshots: vix_term_shape and rv_iv_label TEXT; cluster_put_mult, cluster_call_mult, rv_iv_ratio and iv_accel_mult DECIMAL(6,4); rv_annualized DECIMAL(8,6). Production already has them (the retired pre-migration migrateDb added them in March 2026, in 7194ddff^), but neither initDb() nor MIGRATIONS did, so a database built from these alone lacked them and saveSnapshot, which writes them again, would fail with a missing-column error. ADD COLUMN IF NOT EXISTS makes this a no-op on production and seeds every fresh database. Nullable, no default, no backfill: NULL means the row was saved while the writer dropped them (every production row after 2026-03-16 until that fix).',
        '#204: Record which dated contract each futures_bars bar was built from: a nullable contract TEXT column holding the outright, such as ESZ6. Later phases fill it: the gap cron (Phase 4a) and the history scripts (Phase 4b) pass it to the shared TS insert in api/_lib/futures-bars.ts, and the uw-stream futures_trades handler (Phase 5) writes it from the websocket sym field. Until they do, every new row is NULL too. NULL means unknown, and covers every bar written before this migration plus any later bar whose writer does not pass one. The unique key stays (symbol, ts), so a stored bar keeps its contract (or its NULL) when a later write for the same minute is skipped by ON CONFLICT DO NOTHING. The CHECK is the acceptance test of the uw-stream handler (_OUTRIGHT_SYM in uw-stream/src/handlers/futures_trades.py): the root of the row itself, one CME month code and a one- or two-digit year. It cannot reject a bar the handler would write, and it keeps out a spread (ESZ6-ESH7), a bare root and a contract of another root. It is added NOT VALID on purpose: it binds every later write and skips the scan of existing rows, which all hold NULL (a CHECK passes on NULL). No index: readers select bars by (symbol, ts) through idx_futures_bars_symbol_ts, and the front-month decision reads futures_contract_volume (#205), not futures_bars, so nothing filters on contract and an index on it would only add write cost to every new bar. Deploy order: apply this migration BEFORE any code that names contract is deployed. The shared TS insert and reader in api/_lib/futures-bars.ts name it on every call, even when the caller passes none, so the gap cron fails loudly against a database without the column. The uw-stream handler swallows flush errors, so a handler that sends contract against a database without the column drops every bar. Spec: docs/superpowers/specs/2026-11-06-futures-session-front-month.md (Phase 1).',
        '#205: Create futures_contract_volume and futures_front_month, the two tables behind the one-contract-per-session front-month rule (spec: docs/superpowers/specs/2026-11-06-futures-session-front-month.md). A trade date is the America/Chicago date of ts + 7 h, so the 17:00 CT open starts the next date. futures_contract_volume holds one row per root (product), trade date and contract: that contract volume for the session. uw-stream writes it from its futures_trades tally (source live) with an upsert that only raises volume, so a restart recount cannot lower it; the seed fills past sessions from the UW daily candles (source candles) with DO NOTHING, and only for trade dates before the current one. futures_front_month holds one row per root and trade date: the contract that session bars are built from. Whoever needs it first writes it (source live for uw-stream, cron for the gap cron, script for a script, candles for the seed) with ON CONFLICT DO NOTHING and then re-reads the row, so every writer ends with the same answer; a row is never updated. contract in both tables is the canonical name: root, CME month code and the last year digit (ESZ6, also for ESZ26). No index beyond each primary key and no pruning: about 20 volume rows and 6 decision rows per session. No backfill here; the seed writes history. Nothing reads or writes either table until the later phases, so apply this before any of them is deployed.',
        "#206: Create flow_data_revisions, the append-only log of every value a closed-bucket flow_data row ever had (spec P0.7, docs/superpowers/specs/live-data-integrity-2026-11-06.md). The closed-bucket crons and backfills write spy_etf_tide, qqq_etf_tide, zero_dte_index and zero_dte_greek_flow through an upsert that replaces a row with UW's latest value, and UW restates these series after first publishing them, so the first-seen value is otherwise lost and a replay of 'what the signal said at 10:05' would use numbers that did not exist at 10:05. flow_data keeps the latest value, so no reader changes; each write that inserts a row or changes a value appends the row as stored (the same columns, is_first = true when the write inserted the flow_data row) with seen_at and the writer's name, in the same statement as the write, so a failed log insert fails the write. BIGSERIAL id: the log has no natural key (a row can return to an earlier value, and keying on seen_at would key on now()) and the id orders revisions that share a time. No foreign key: a revision outlives a Tier 2 delete of its flow_data row. Index (source, timestamp, seen_at) serves the as-of query. Seeded in the same migration from the current flow_data rows of those four sources, seen_at = created_at, writer = 'seed', is_first = true, guarded by NOT EXISTS on (date, timestamp, source) so a re-run adds nothing: before the upsert these rows were first-seen (DO NOTHING), so they are the live values history has, and they must survive the Tier 2 refills and deletes. The other flow_data sources (market_tide, market_tide_otm, spx_flow, spy_flow, qqq_flow) are first-write-wins and are not logged.",
        "#207: Create vega_flow_etf_revisions and nope_ticks_revisions, the append-only logs of every value a vega_flow_etf or nope_ticks row ever had (spec P0.9, docs/superpowers/specs/live-data-integrity-2026-11-06.md; owner decision 2026-11-07, the same pattern as flow_data_revisions, #206). UW restates both series and the writers overwrite: upsertGreekFlowTicks updated every conflicting vega_flow_etf row with no guard, every minute, and fetch-nope rewrote every nope_ticks column, ingested_at included, every minute, so the first-seen value is lost and a replay of 'what the signal said at 10:05' would use numbers that did not exist at 10:05. The tables keep the latest value, so no reader changes; each write that inserts a row or changes a value appends the row as stored (is_first = true when the write inserted it) with seen_at and the writer's name, in the same statement as the write. Each log has its source table's key and value columns with the same types (nope_ticks.ingested_at is not copied; seen_at is the log's time), a BIGSERIAL id (a row can return to an earlier value, and keying on seen_at would key on now()), and an index on (ticker, timestamp, seen_at) for the as-of query. Seeded in the same migration from the current rows, with seen_at = now() (the migration's time), writer = 'seed_restated' and is_first = true, guarded by NOT EXISTS on the key so a re-run adds nothing. Unlike #206 these rows are not first-seen: vega_flow_etf.inserted_at is the first-insert time but its values are the latest, and nope_ticks.ingested_at was overwritten every minute, so no first-seen value can be recovered; a strict as-of query before the migration finds nothing, and a fallback reader gets the restated value, labelled as such.",
        "#208: Create the versioned lottery weights store (spec: docs/superpowers/specs/2026-10-28-nightly-pipeline-automation-design.md; plan: docs/superpowers/plans/2026-11-05-nightly-pipeline-phase4.md, decision D5): lottery_score_versions, lottery_score_pointers and lottery_fire_value_snapshots, plus lottery_finder_fires.score_version. lottery_score_versions holds one row per set of weights: version is seed-<date> or refit-<trained_through> (one candidate per training session), weights is the validated weights object (schema_version 1), status is seed, shadow, passed, promoted or rejected, and a partial unique index allows at most one shadow. lottery_score_pointers holds two named pointers, active (the weights the scorer uses) and takeit (the weights Take-It's input score stays pinned to); each references a stored version, so neither can name a version that is not there, and a version a pointer names cannot be deleted. The takeit pointer is moved only by a Take-It retrain, never by the nightly refit. lottery_fire_value_snapshots keeps the values a bulk rescore overwrites, as parallel arrays of 1 to 50,000 fire ids with their old values and old version tags, so a promotion can be undone with one UPDATE ... FROM unnest(...); column_name is score or realized_flow_inversion_pct, and to_version is set exactly when it is score. lottery_finder_fires.score_version is nullable with no default: NULL means the fire was scored before the store existed. Seeded here with the seed-2026-06-17 row (the frozen 06-17 weights, status seed, trained_through 2026-06-16) and both pointers on it. The two seed inserts are ON CONFLICT DO NOTHING, so a re-run keeps a pointer that has moved since. No backfill of score_version and no index beyond the keys and the shadow index: the tables hold a handful of rows. Nothing reads or writes the store yet, so apply this before any of the code that does is deployed.",
        '#209: Retire the Lottery Finder fire-count score adjustment (owner decision 2026-11-15; spec: docs/superpowers/specs/2026-11-15-retire-lottery-fire-count-adjustment.md). A re-fire is no better an entry than the first fire, and the bucket stored on an early fire was the chain-day final count, so the adjustment rewarded hindsight. Drops the trigger lottery_finder_fires_fc_adj_trg and its function update_lottery_fire_count_score_adj() (migration #167), then the combined_score generated column and the fire_count_score_adjustment column it reads, then recreates combined_score exactly as migration #168 defined it minus the fire-count term, and its (date DESC, combined_score DESC NULLS LAST) index. The view lottery_finder_fires_with_outcome (#177, SELECT * FROM lottery_finder_fires) depends on both columns and would block the DROP COLUMNs, so the migration drops the view first and recreates it last with the definition #177 gave it; its SELECT * now also picks up the columns added since #177 (the live view stops at spot_at_trigger), and nothing in the code reads it. Dropping and re-adding a STORED generated column rewrites lottery_finder_fires (about 1.1M rows) under an ACCESS EXCLUSIVE lock, and the detect-lottery-fires cron writes to it every minute in market hours, so apply this on a weekend or after the close, right after the code that no longer reads the column is deployed.',
        '#210: Replace the plain unique index ws_net_flow_per_ticker_uq (ticker, ts) with the covering unique index ws_net_flow_per_ticker_cov_uq (ticker, ts) INCLUDE (net_call_prem, net_put_prem, net_call_vol, net_put_vol), and lower the table insert-vacuum scale factor from 0.01 to 0.001 (owner decision 2026-11-16, M1 of docs/superpowers/specs/lottery-flow-repair-and-indexes-2026-11-15.md). The per-ticker series read (fetchTickerFlowSeries, ticker-net-flow-current, net-flow-history, the Greek heatmap net flow) filters ticker = X plus a ts range and needs the premium and volume values, which the plain index does not hold, so the planner chose the (ts) index and scanned the whole day (about 0.9M rows) to return one ticker (5.7 to 7.6 s cold, 1.1 s warm, planner cost 14,079). The covering index lets it run as an index-only scan (planner cost 344). uw-stream writes with ON CONFLICT (ticker, ts) DO NOTHING, which infers the new unique index as its arbiter, so dedupe is unchanged. The table is insert-only, so the dead-tuple trigger never fires and only insert-vacuum keeps the visibility map current; at 0.001 it runs about every 96,000 inserts (roughly every 40 minutes of session) instead of about once a trading day, so today rows are all-visible and the index-only scan skips the heap for them. Applied to prod by hand on 2026-11-16 after the close with CREATE UNIQUE INDEX CONCURRENTLY, a check that the new index was valid, DROP INDEX CONCURRENTLY of the old one, then the ALTER TABLE SET; the IF NOT EXISTS and IF EXISTS statements here are an idempotent no-op on prod and seed a fresh database. This migration must never be the first time the index is built on a large table: the build here is not CONCURRENTLY (it cannot be, inside the migration transaction) and takes a SHARE lock, so over about 96 million rows it would block every insert into the table uw-stream writes to for tens of minutes. A guard statement right after the lock bound makes both hazards fail closed, before anything changes: it raises when ws_net_flow_per_ticker_cov_uq exists but is INVALID (a failed or cancelled CREATE INDEX CONCURRENTLY, which the IF NOT EXISTS would skip by name before the DROP removed the only valid (ticker, ts) unique index, leaving uw-stream ON CONFLICT (ticker, ts) with no arbiter), and when the covering index does not exist and pg_class.reltuples for the table is above 1,000,000 (the hand build has not run). A fresh database has reltuples 0 or -1 and still seeds. Even a skipped CREATE INDEX IF NOT EXISTS takes the SHARE lock before it checks the name, so the 5 s lock bound covers it as well as the ACCESS EXCLUSIVE lock of the DROP INDEX. Dropping ws_net_flow_per_ticker_ts_idx (M1b) is a separate, later step.',
        '#211: Create day_analog_windows, the cash-open analog windows of the day-analogs rebuild (spec: docs/superpowers/specs/day-analogs-rebuild-2026-10-02.md; plan: docs/superpowers/plans/2026-11-24-day-analogs-p1a.md). One row per CT trading date, feature set and window length N: the vector of the first N minutes of the 08:30 CT cash session, its prediction-only summary, and the labels of the full session. Columns: date is the CT trading date; feature_set names the vector recipe (the first is cash_open_pct_change_v2), so a v1 and a v2 recipe can coexist through the cut-over; n_minutes is N and is 15, 30 or 60 (CHECK); symbol is the instrument (ES) and contract the dated outright the bars came from, such as ESZ6 (NULL when unknown); source is archive for the rows P2 backfills up to 2026-04-17 and futures_bars after that (CHECK); features is the window vector, the close of each minute from 08:30 to 08:30+N-1 CT carried forward over gaps, divided by the open of the 08:30 bar, minus 1; summary is the prediction-only text of the window (open, N-minute delta, high, low, range and volume, nothing after the last window minute); embedding and embedding_model hold the text-backend embedding (vector(2000) and its model name) and are both NULL or both set (CHECK); vix_bucket is low, normal, elevated or crisis (CHECK) and is the bucket of the VIX close of the trading day before date, so it is known before the open and never reflects the day itself (owner decision 2026-11-24: a sell-off day closes with a higher VIX, which would drift big-range days into the higher buckets), and a NULL vix_bucket means there was no prior-day VIX close; session_open, session_high, session_low and session_close are the 08:30 CT open, high, low and last close of the full cash session in ES points, and range_pt (high minus low), up_exc (high minus open) and down_exc (open minus low) are measured from that open; all seven stay NULL until that session is complete, and stay NULL for good when the labels are refused on a complete session (a missing or bad bar, mixed contracts or an open gap), and a CHECK keeps the seven all NULL or all set; created_at is the write time. features is an untyped vector so that one column carries all three window lengths, and a CHECK ties vector_dims(features) to n_minutes. A plain HNSW index needs fixed dimensions, so a per-N partial expression index such as (features::vector(15)) WHERE n_minutes = 15 stays possible later. There are no vector indexes yet: the query shape that decides them (one HNSW per N, partial on n_minutes, or iterative scan) is written in P1b, which picks the index from its own EXPLAIN, and an index on an empty table buys nothing. The primary key (date, feature_set, n_minutes) is the upsert target. Nothing reads or writes the table until P1b, so the apply order is free.',
        '#212: interval_ba source column, live settings and tape days tables',
        '#213: Add the 15 prev_day_opt_* columns to training_features: the options volume, premium and open interest of the previous trading day, one for each opt_* column of #24 and of the same type. Morning models read these, because the same-day opt_* volume and premium are full-day totals, known only after the 16:00 ET close (spec: docs/superpowers/specs/2026-11-26-options-volume-prev-day-design.md, phase 1a). Nullable, no default, no backfill: NULL means not written yet. Nothing writes them until phase 1b, which must ship after this migration is applied, because its upsert names all 15 on every call.',
        "#214: Add the 23 morning-safe columns to training_features (spec: docs/superpowers/specs/2026-11-26-ml-morning-features-design.md, phase 1; plan: docs/superpowers/plans/2026-11-27-ml-morning-features.md, Task 1). The 10:00 CT models read PCR, strike-ladder, realized-vol, dark-pool and IV-rank features that the nightly build computes from full-day data, which are known only after the close. Each new column holds the value known by 10:00 CT (a _10ct column, cut at 10:00 CT) or the previous trading day's value (prev_day_*), beside its end-of-day twin and of the same type: 4 PCR, 8 strike-ladder, 3 realized-vol, 7 dark-pool columns and prev_day_iv_rank. Nullable, no default, no backfill: NULL means not written yet. Nothing writes them until the build tasks of the plan, which must ship after this migration is applied, because the upsert names all 23 on every call.",
        '#215: Add vix3m_close DECIMAL(6,2) to outcomes: the VIX3M close of the session, beside vix_close and of its type (spec: docs/superpowers/specs/2026-11-28-vix3m-close-design.md, phase 1). fetch-outcomes writes it from its own $VIX3M quote call (phase 2), and a local script fills the history from the Cboe VIX3M_History.csv (phase 3). Nullable, no default: NULL means no close was stored. After the live writer ships, a NULL on a trading day is a missing Schwab quote, and a row inserted by the ?backfill=true repair stays NULL by design. The phase 2 upsert names the column on every call, so apply this migration before phase 2 is deployed.',
        "#216: Add index_candles_1m.source (schwab, etf_live or etf_fit; NULL on rows written before it) and index_candles_1m_revisions, the append-only log of every value a regular-session index bar is written with (spec docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, section 1). The live cron and the nightly settle write through bulkUpsert's revisionLog, so a replay can read what a reader saw at any time. Seeded from the current regular-session rows: seen_at = created_at, writer = 'seed', is_first = true, guarded by NOT EXISTS on (symbol, date, timestamp) so a re-run adds nothing. Index (symbol, timestamp, seen_at) serves the as-of query.",
        '#217: Add ws_periscope_snapshots and ws_periscope_expiries: UW Periscope (periscope:SPX websocket) front-two-expiry arrays, written 08:00-15:15 CT on trading days (spec docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md).',
        "#218: Add the SQL function index_price_at(p_symbol, p_day, p_t), the closed-bar price lookup, and the one definition of the closed-bar rule (spec docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, section 6 and decision 8). The price at time t is the close of the latest regular ('r') bar of the ET day p_day whose minute has ended (timestamp + 1 minute <= t), with price_at the end of that minute. Inside the session's first minute (09:30:00 to 09:30:59.999 ET) no bar has closed, so the price is the 09:30 bar's open, with price_at 09:30:00 ET. A bar tagged r before the 09:30 ET open is never a price, and neither is a pre-market or post-market bar, so a lookup after the close or on a half day takes the last regular bar. At most one row: no row means no price. It is for the SQL price-at-time lookups (the Periscope lottery finder, the lottery-spot repair, fetchSpxSpot, Interval B/A) to call in place of their own timestamp <= t subqueries. The day's open is found in America/New_York, so the answer does not move with the session time zone, and the range predicate on timestamp lets the (symbol, date, timestamp) unique index serve it. Creates a function only: no table is touched and nothing calls it until the later code ships, so the apply order is free.",
        '#219: Add ws_iv_term_structure and ws_interpolated_iv: UW live implied volatility from the iv_term_structure and interpolated_iv websocket channels, one row per ticker, receive minute and expiry or horizon in trading days (spec docs/superpowers/specs/2026-12-11-uw-iv-capture-and-gexbot-strike-reader.md).',
        "#220: Add the streaming Lottery detector's three columns to lottery_finder_fires and create the empty lottery_finder_fires_shadow (spec docs/superpowers/specs/2026-12-29-lottery-streaming-detector-design.md, Phase 3). trigger_vol_to_oi_day is the day's volume over open interest at the trigger, the figure the service's gate uses; NULL on older rows and on the cron's. entry_provisional marks a fire written with its trigger print as a stand-in entry, cleared when the next print replaces it. fills_pending lists the deferred fills still to run on a fire. The shadow table is LIKE the live one with its own id sequence, for the service's shadow phase: a later migration that alters lottery_finder_fires must alter it the same way.",
      ]);
      // Pyramid migrations #65/66/67 remain in the chain (migration history is
      // immutable — fresh DBs replay create → alter → alter → drop). TRACE
      // migrations #56/57 also remain — #69 drops the table they created.
      // 134 (migrations #1-41) + 4 (#42) + 4 (#43) + 2 (#44) + 2 (#45) + 3 (#46) + 4 (#47: CREATE+2 INDEX+INSERT) + 2 (#48: ALTER+INSERT) + 4 (#49: CREATE+2 INDEX+INSERT) + 3 (#50: DELETE+CREATE UNIQUE INDEX+INSERT) + 5 (#51: CREATE+3 INDEX+INSERT) + 3 (#52: CREATE+1 INDEX+INSERT) + 4 (#53: CREATE+2 INDEX+INSERT) + 2 (#54: ALTER+INSERT) + 2 (#55: ALTER+INSERT) + 2 (#56: CREATE+INSERT) + 2 (#57: ALTER+INSERT) + 3 (#58: DROP INDEX+ALTER+INSERT) + 7 (#59: CREATE+5 INDEX+INSERT) + 2 (#60: CREATE+INSERT) + 2 (#61: ALTER+INSERT) + 7 (#62: CREATE+5 INDEX+INSERT) + 3 (#63: CREATE+1 INDEX+INSERT) + 2 (#64: ALTER+INSERT) + 6 (#65: CREATE chains+2 INDEX+CREATE legs+1 INDEX+INSERT) + 8 (#66: 7 ALTER+INSERT) + 5 (#67: DROP CONSTRAINT+ADD CONSTRAINT+2 ALTER+INSERT) + 3 (#68: 2 DROP+INSERT) + 3 (#69: DELETE+DROP+INSERT) + 4 (#70: CREATE+2 INDEX+INSERT) + 3 (#71: CREATE+1 INDEX+INSERT) + 3 (#72: CREATE+1 INDEX+INSERT) + 4 (#73: CREATE EXTENSION+CREATE TABLE+CREATE INDEX+INSERT) + 3 (#74: CREATE TABLE+CREATE INDEX+INSERT) + 3 (#75: CREATE TABLE+CREATE INDEX+INSERT) + 2 (#76: ALTER+INSERT) + 3 (#77: ALTER+INDEX+INSERT) + 3 (#78: CREATE TABLE+INDEX+INSERT) + 3 (#79: CREATE TABLE+INDEX+INSERT) + 2 (#80: CREATE TABLE+INSERT) + 4 (#81: CREATE TABLE+2 INDEX+INSERT) + 3 (#82: CREATE TABLE+1 INDEX+INSERT) + 4 (#83: CREATE TABLE+2 INDEX+INSERT) + 4 (#84: CREATE TABLE+2 INDEX+INSERT) + 2 (#85: ALTER+INSERT) + 3 (#86: 2 ALTER+INSERT) + 4 (#87: CREATE TABLE+2 INDEX+INSERT) + 5 (#88: CREATE EXTENSION+CREATE TABLE+2 INDEX+INSERT) + 2 (#89: ALTER+INSERT) + 3 (#90: ALTER+INDEX+INSERT) + 2 (#91: ALTER+INSERT) + 3 (#92: CREATE TABLE+1 INDEX+INSERT) + 4 (#93: CREATE TABLE+2 INDEX+INSERT) + 3 (#94: CREATE TABLE+1 INDEX+INSERT) + 5 (#95: 4 ALTER+INSERT) + 2 (#96: ALTER+INSERT) + 4 (#97: CREATE TABLE+2 INDEX+INSERT) + 11 (#98: 5 DELETE+5 CREATE UNIQUE INDEX+INSERT) + 5 (#99: CREATE TABLE+3 INDEX+INSERT) + 2 (#100: DROP TABLE+INSERT) + 2 (#101: ALTER+INSERT) + 2 (#102: CREATE TABLE+INSERT) + 6 (#103: CREATE TABLE+4 INDEX+INSERT) + 4 (#104: 3 ALTER+INSERT) + 2 (#105: ALTER DROP+INSERT) + 2 (#106: UPDATE+INSERT) + 2 (#107: DROP TABLE+INSERT) + 9 (#108: CREATE TABLE+6 INDEX+CREATE VIEW+INSERT) + 6 (#109: CREATE TABLE+4 INDEX+INSERT) + 7 (#110: CREATE TABLE+5 INDEX+INSERT) + 4 (#111: CREATE TABLE+2 INDEX+INSERT) + 8 (#112: ALTER RENAME+ALTER ADD COLUMN+ALTER DROP CONSTRAINT+ALTER ADD CONSTRAINT+DROP INDEX+CREATE PARTIAL UNIQUE INDEX+CREATE VIEW+INSERT) + 2 (#113: ALTER ADD COLUMN+INSERT) + 3 (#114: DROP VIEW+DROP INDEX+INSERT) + 3 (#115: DROP TABLE+DROP TABLE+INSERT) + 4 (#116: CREATE TABLE+2 INDEX+INSERT) + 2 (#117: DROP TABLE+INSERT) + 2 (#118: DROP TABLE+INSERT) + 2 (#119: DROP TABLE+INSERT) + 2 (#120: DROP TABLE+INSERT) + 5 (#121: CREATE TABLE+3 INDEX+INSERT) + 4 (#122: CREATE TABLE+2 INDEX+INSERT) + 2 (#123: CREATE INDEX+INSERT) + 2 (#124: ALTER+INSERT) + 4 (#125: CREATE TABLE+2 INDEX+INSERT) + 5 (#126: ALTER+INDEX+CREATE TABLE+INSERT seed+INSERT) + 3 (#127: 2 CREATE TABLE+INSERT) + 3 (#128: 2 DROP TABLE+INSERT) + 5 (#129: ALTER ADD COLUMN+ALTER DROP CONSTRAINT+ALTER ADD CONSTRAINT+CREATE INDEX+INSERT) + 8 (#130: DROP TABLE+CREATE TABLE+5 INDEX+INSERT) + 2 (#131: ALTER ADD COLUMN+INSERT) + 2 (#132: ALTER ADD COLUMN+INSERT) + 4 (#133: CREATE TABLE+2 INDEX+INSERT) + 6 (#134: CREATE TABLE+4 INDEX+INSERT) + 4 (#135: 2 ALTER+1 INDEX+INSERT) + 2 (#136: 1 ALTER+INSERT) + 3 (#137: 2 ALTER+INSERT) + 2 (#138: CREATE TABLE+INSERT) + 2 (#139: CREATE TABLE+INSERT) + 3 (#140: CREATE TABLE+INDEX+INSERT) + 2 (#141: ALTER ADD COLUMN+INSERT) + 8 (#142: 5 ALTER+UNIQUE INDEX+PARTIAL INDEX+INSERT) + 5 (#143: CREATE TABLE+3 INDEX+INSERT) + 4 (#144: CREATE TABLE+2 INDEX+INSERT) + 3 (#145: CREATE TABLE+1 INDEX+INSERT) + 3 (#146: ALTER ADD COLUMN+PARTIAL INDEX+INSERT) + 3 (#147: ALTER ADD COLUMN+GIN INDEX+INSERT) + 2 (#148: CREATE INDEX+INSERT) + 2 (#149: ALTER ADD COLUMN+INSERT) + 2 (#150: ALTER ADD COLUMN+INSERT) + 3 (#151: 2 ALTER ADD COLUMN+INSERT) + 2 (#152: ALTER ADD COLUMN+INSERT) + 2 (#153: ALTER ADD COLUMN+INSERT) + 7 (#154: 4 ALTER ADD COLUMN+2 PARTIAL INDEX+INSERT) + 9 (#155: 6 ALTER ADD COLUMN+2 PARTIAL INDEX+INSERT) + 9 (#156: 3 CREATE TABLE+5 INDEX+INSERT) + 3 (#157: 2 ALTER+INSERT) + 5 (#158: 4 ALTER ADD COLUMN+INSERT) + 5 (#159: 2 ALTER ADD GENERATED COLUMN+2 INDEX+INSERT) + 9 (#160: 8 ALTER ADD COLUMN+INSERT) + 4 (#161: CREATE TABLE+2 INDEX+INSERT) + 3 (#162: CREATE TABLE+1 INDEX+INSERT) + 3 (#163: CREATE TABLE+1 UNIQUE INDEX+INSERT) + 7 (#164: 4 ALTER ADD COLUMN+2 PARTIAL INDEX+INSERT) + 2 (#165: CREATE TABLE+INSERT) + 2 (#166: ALTER ADD 2 COLUMNS+INSERT) + 9 (#167: ALTER ADD COLUMN+UPDATE backfill+ALTER DROP combined_score+ALTER ADD GENERATED combined_score+CREATE INDEX+CREATE FUNCTION+DROP TRIGGER+CREATE TRIGGER+INSERT) + 6 (#168: 2 ALTER ADD COLUMN+ALTER DROP combined_score+ALTER ADD GENERATED combined_score+CREATE INDEX+INSERT) + 3 (#169: ALTER ADD COLUMN+PARTIAL INDEX+INSERT) + 3 (#170: ALTER ADD COLUMN+PARTIAL INDEX+INSERT) + 3 (#171: 2 ALTER ADD COLUMN+INSERT) + 5 (#172: CREATE TABLE+3 INDEX+INSERT) + 3 (#173: CREATE TABLE+1 INDEX+INSERT) + 2 (#174: 1 INDEX+INSERT) + 2 (#175: 1 ALTER ADD 6 COLUMNS+INSERT) + 2 (#176: 1 ALTER ADD COLUMN+INSERT) + 2 (#177: 1 CREATE VIEW+INSERT) + 2 (#178: 1 ALTER ADD COLUMN+INSERT) + 4 (#179: CREATE TABLE+2 INDEX+INSERT) + 2 (#180: 1 ALTER ADD 8 COLUMNS+INSERT) + 2 (#181: 1 ALTER ADD 8 COLUMNS+INSERT) + 3 (#182: CREATE TABLE+CREATE INDEX+INSERT) + 2 (#183: ALTER ADD COLUMN+INSERT) + 3 (#184: 2 PARTIAL INDEX+INSERT) + 3 (#185: CREATE TABLE+1 INDEX+INSERT) + 2 (#186: ALTER ADD COLUMN+INSERT) + 3 (#187: CREATE TABLE+1 INDEX+INSERT) + 2 (#188: CREATE TABLE+INSERT) + 2 (#189: CREATE TABLE+INSERT) + 8 (#190: ALTER ADD COLUMN+UPDATE backfill+ALTER SET DEFAULT+ALTER SET NOT NULL+DROP CONSTRAINT+ADD CONSTRAINT+CREATE INDEX+INSERT) + 5 (#191: SET LOCAL lock_timeout+3 ALTER+INSERT) + 5 (#192: SET LOCAL lock_timeout+LOCK TABLE+DELETE+CREATE UNIQUE INDEX+INSERT) + 3 (#193: SET LOCAL lock_timeout+ALTER+INSERT) + 3 (#194: SET LOCAL lock_timeout+ALTER+INSERT) + 3 (#195: CREATE TABLE+1 INDEX+INSERT) + 3 (#196: CREATE TABLE+1 INDEX+INSERT) + 4 (#197: SET LOCAL lock_timeout+2 ALTER+INSERT) + 2 (#198: CREATE TABLE+INSERT) + 11 (#199: SET LOCAL lock_timeout+8 ALTER SET+DROP INDEX+INSERT) + 3 (#200: 2 DROP TABLE+INSERT) + 4 (#201: SET LOCAL lock_timeout+2 ALTER+INSERT) + 4 (#202: SET LOCAL lock_timeout+2 ALTER+INSERT) + 3 (#203: SET LOCAL lock_timeout+ALTER+INSERT) + 3 (#204: SET LOCAL lock_timeout+ALTER+INSERT) + 3 (#205: 2 CREATE TABLE+INSERT) + 4 (#206: CREATE TABLE+CREATE INDEX+seed INSERT+INSERT) + 7 (#207: 2 CREATE TABLE+2 CREATE INDEX+2 seed INSERT+INSERT) + 9 (#208: SET LOCAL lock_timeout+3 CREATE TABLE+CREATE UNIQUE INDEX+ALTER ADD COLUMN+2 seed INSERT+INSERT) + 10 (#209: SET LOCAL lock_timeout+DROP VIEW+DROP TRIGGER+DROP FUNCTION+2 DROP COLUMN+ADD COLUMN+CREATE INDEX+CREATE VIEW+INSERT) + 6 (#210: SET LOCAL lock_timeout+DO guard+CREATE UNIQUE INDEX+ALTER SET+DROP INDEX+INSERT) + 2 (#211: CREATE TABLE+INSERT) + 7 (#212: SET LOCAL lock_timeout+ALTER ADD COLUMN+ALTER ADD CONSTRAINT+UPDATE+2 CREATE TABLE+INSERT) + 3 (#213: SET LOCAL lock_timeout+ALTER ADD 15 COLUMNS+INSERT) + 3 (#214: SET LOCAL lock_timeout+ALTER ADD 23 COLUMNS+INSERT) + 3 (#215: SET LOCAL lock_timeout+ALTER ADD COLUMN+INSERT) + 6 (#216: SET LOCAL lock_timeout+CREATE TABLE+CREATE INDEX+seed INSERT+ALTER ADD COLUMN+INSERT) + 3 (#217: 2 CREATE TABLE+INSERT) + 2 (#218: CREATE FUNCTION+INSERT) + 3 (#219: 2 CREATE TABLE+INSERT) + 7 (#220: SET LOCAL lock_timeout+ALTER ADD 3 COLUMNS+CREATE SEQUENCE+CREATE TABLE LIKE+ALTER SET DEFAULT+ALTER SEQUENCE OWNED BY+INSERT) = 807
      // Migration #3 was converted from run: to statements: (BE-CRON-010);
      // its 4 calls (DROP INDEX + ALTER + CREATE INDEX + INSERT) still count
      // toward the total — the only delta is that they route through
      // sql.transaction() instead of sequential awaits.
      expect(mockSql).toHaveBeenCalledTimes(807);
      // Migrations #3 and #15-220 each call sql.transaction() once for atomic execution
      expect(mockSql.transaction).toHaveBeenCalledTimes(207);
    });

    it('propagates errors from migration SQL', async () => {
      // CREATE TABLE schema_migrations succeeds
      mockSql.mockResolvedValueOnce([]);
      // SELECT applied succeeds (empty)
      mockSql.mockResolvedValueOnce([]);
      // Migration #1 throws
      mockSql.mockRejectedValueOnce(new Error('DB error'));

      await expect(migrateDb()).rejects.toThrow('DB error');
    });
  });

  // ============================================================
  // migration integrity
  // ============================================================
  describe('migration integrity', () => {
    it('has no duplicate migration ids', () => {
      const ids = MIGRATIONS.map((m) => m.id);
      const seen = new Set<number>();
      const duplicates: number[] = [];
      for (const id of ids) {
        if (seen.has(id)) duplicates.push(id);
        seen.add(id);
      }
      expect(
        duplicates,
        `Duplicate migration ids found: ${duplicates.join(', ')}`,
      ).toHaveLength(0);
    });

    it('has strictly monotonically increasing migration ids', () => {
      const ids = MIGRATIONS.map((m) => m.id);
      const violations: string[] = [];
      for (let i = 0; i < ids.length - 1; i++) {
        const curr = ids[i] as number;
        const next = ids[i + 1] as number;
        if (curr >= next) {
          violations.push(`ids[${i}]=${curr} >= ids[${i + 1}]=${next}`);
        }
      }
      expect(
        violations,
        `Migration ids are not strictly increasing: ${violations.join('; ')}`,
      ).toHaveLength(0);
    });

    it('has only positive integer migration ids', () => {
      const nonPositive = MIGRATIONS.filter(
        (m) => !Number.isInteger(m.id) || m.id < 1,
      );
      expect(
        nonPositive.map((m) => m.id),
        `Non-positive or non-integer migration ids: ${nonPositive.map((m) => m.id).join(', ')}`,
      ).toHaveLength(0);
    });
  });

  // ============================================================
  // assertMigrationsWellFormed
  // ============================================================
  describe('assertMigrationsWellFormed', () => {
    it('does not throw on a valid strictly-increasing array', () => {
      expect(() =>
        assertMigrationsWellFormed([
          { id: 1 },
          { id: 2 },
          { id: 5 },
          { id: 10 },
        ]),
      ).not.toThrow();
    });

    it('does not throw on a single-element array', () => {
      expect(() => assertMigrationsWellFormed([{ id: 42 }])).not.toThrow();
    });

    it('does not throw on an empty array', () => {
      expect(() => assertMigrationsWellFormed([])).not.toThrow();
    });

    it('throws on a duplicate id', () => {
      expect(() =>
        assertMigrationsWellFormed([
          { id: 1 },
          { id: 2 },
          { id: 2 },
          { id: 3 },
        ]),
      ).toThrow(
        'Malformed MIGRATIONS: id 2 is not strictly greater than previous id 2 (duplicate or out-of-order) at index 2',
      );
    });

    it('throws on an out-of-order (descending) id', () => {
      expect(() =>
        assertMigrationsWellFormed([{ id: 1 }, { id: 3 }, { id: 2 }]),
      ).toThrow(
        'Malformed MIGRATIONS: id 2 is not strictly greater than previous id 3 (duplicate or out-of-order) at index 2',
      );
    });

    it('throws naming the first offending pair when multiple violations exist', () => {
      // id 5 <= 5 is the FIRST violation; id 3 <= 5 is the second — only first is reported
      expect(() =>
        assertMigrationsWellFormed([
          { id: 1 },
          { id: 5 },
          { id: 5 }, // first violation
          { id: 3 }, // second violation — never reached
        ]),
      ).toThrow('at index 2');
    });

    it('passes on the real MIGRATIONS array (strictly increasing ids, no dups)', () => {
      // This is the critical integration assertion: the actual compile-time
      // MIGRATIONS constant must satisfy the guard that migrateDb() calls.
      expect(() => assertMigrationsWellFormed(MIGRATIONS)).not.toThrow();
    });
  });

  // ============================================================
  // savePositions
  // ============================================================
  describe('savePositions', () => {
    it('inserts and returns the new id', async () => {
      mockSql.mockResolvedValueOnce([{ id: 99 }]);

      const id = await savePositions({
        date: '2026-03-16',
        fetchTime: '09:35',
        accountHash: 'abc123',
        spxPrice: 5700,
        summary: 'No open positions.',
        legs: [],
        totalSpreads: 0,
        callSpreads: 0,
        putSpreads: 0,
      });

      expect(id).toBe(99);
      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('returns null when insert returns empty', async () => {
      mockSql.mockResolvedValueOnce([]);

      const id = await savePositions({
        date: '2026-03-16',
        fetchTime: '09:35',
        accountHash: 'abc123',
        summary: 'No open positions.',
        legs: [],
      });

      expect(id).toBeNull();
    });

    it('serializes legs as JSON', async () => {
      mockSql.mockResolvedValueOnce([{ id: 1 }]);

      const legs = [
        {
          putCall: 'PUT' as const,
          symbol: 'SPXW260316P05600',
          strike: 5600,
          expiration: '2026-03-16',
          quantity: -1,
          averagePrice: 2.5,
          marketValue: -150,
        },
      ];

      const id = await savePositions({
        date: '2026-03-16',
        fetchTime: '09:35',
        accountHash: 'abc123',
        summary: '1 put spread',
        legs,
        snapshotId: 42,
      });

      expect(id).toBe(1);
    });

    it('passes null for optional numeric fields when not provided', async () => {
      mockSql.mockResolvedValueOnce([{ id: 1 }]);

      await savePositions({
        date: '2026-03-16',
        fetchTime: '09:35',
        accountHash: 'abc123',
        summary: 'test',
        legs: [],
      });

      expect(mockSql).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // getLatestPositions
  // ============================================================
  describe('getLatestPositions', () => {
    it('returns latest positions for a date', async () => {
      mockSql.mockResolvedValueOnce([
        {
          summary: '1 put spread',
          legs: JSON.stringify([{ putCall: 'PUT', strike: 5600 }]),
          fetch_time: '09:35',
          total_spreads: 1,
          call_spreads: 0,
          put_spreads: 1,
          net_delta: -0.05,
          net_theta: 0.12,
          unrealized_pnl: 50,
        },
      ]);

      const result = await getLatestPositions('2026-03-16');

      expect(result).not.toBeNull();
      expect(result!.summary).toBe('1 put spread');
      expect(result!.legs).toEqual([{ putCall: 'PUT', strike: 5600 }]);
      expect(result!.fetchTime).toBe('09:35');
      expect(result!.stats.totalSpreads).toBe(1);
      expect(result!.stats.putSpreads).toBe(1);
      expect(result!.stats.netDelta).toBe(-0.05);
    });

    it('returns null when no positions found', async () => {
      mockSql.mockResolvedValueOnce([]);

      const result = await getLatestPositions('2026-03-16');

      expect(result).toBeNull();
    });

    it('handles legs already parsed as object (not string)', async () => {
      mockSql.mockResolvedValueOnce([
        {
          summary: 'No positions.',
          legs: [{ putCall: 'CALL', strike: 5800 }],
          fetch_time: '10:00',
          total_spreads: 0,
          call_spreads: 0,
          put_spreads: 0,
          net_delta: null,
          net_theta: null,
          unrealized_pnl: null,
        },
      ]);

      const result = await getLatestPositions('2026-03-16');

      expect(result!.legs).toEqual([{ putCall: 'CALL', strike: 5800 }]);
      expect(result!.stats.netDelta).toBeNull();
    });
  });

  // ============================================================
  // getPreviousRecommendation
  // ============================================================
  describe('getPreviousRecommendation', () => {
    it('returns null for entry mode', async () => {
      const result = await getPreviousRecommendation('2026-03-16', 'entry');

      expect(result).toBeNull();
      expect(mockSql).not.toHaveBeenCalled();
    });

    it('returns null for unknown mode', async () => {
      const result = await getPreviousRecommendation('2026-03-16', 'unknown');

      expect(result).toBeNull();
    });

    it('returns null when no previous analyses exist (midday)', async () => {
      mockSql.mockResolvedValueOnce([]);

      const result = await getPreviousRecommendation('2026-03-16', 'midday');

      expect(result).toBeNull();
    });

    it('returns formatted recommendation for midday mode', async () => {
      mockSql.mockResolvedValueOnce([
        {
          mode: 'entry',
          entry_time: '09:35',
          structure: 'IRON CONDOR',
          confidence: 'HIGH',
          suggested_delta: 8,
          hedge: 'Buy 1 VIX call',
          spx: 5700,
          vix: 18,
          vix1d: 15,
          full_response: JSON.stringify({
            reasoning: 'Balanced flow detected.',
            structureRationale: 'NCP ≈ NPP',
            managementRules: {
              profitTarget: 'Close at 50%',
              stopConditions: ['SPX < 5600', 'VIX > 25'],
              flowReversalSignal: 'NCP diverges from NPP',
            },
            entryPlan: {
              maxTotalSize: '3 spreads',
              entry1: {
                structure: 'PCS',
                delta: 5,
                sizePercent: 40,
                note: 'Initial',
              },
              entry2: { condition: 'Pullback to support' },
              entry3: { condition: 'Breakout confirmation' },
            },
            observations: [
              'NCP at +50M',
              'NPP at -40M',
              'Parallel lines',
              'Extra obs',
            ],
            strikeGuidance: {
              putStrikeNote: 'Below 5600',
              callStrikeNote: 'Above 5800',
            },
          }),
          created_at: '2026-03-16T14:35:00Z',
        },
      ]);

      const result = await getPreviousRecommendation('2026-03-16', 'midday');

      expect(result).not.toBeNull();
      expect(result).toContain('Previous ENTRY Analysis (09:35)');
      expect(result).toContain('IRON CONDOR');
      expect(result).toContain('Confidence: HIGH');
      expect(result).toContain('Delta: 8');
      expect(result).toContain('Balanced flow detected.');
      expect(result).toContain('NCP ≈ NPP');
      expect(result).toContain('Close at 50%');
      expect(result).toContain('SPX < 5600');
      expect(result).toContain('NCP diverges from NPP');
      expect(result).toContain('3 spreads');
      expect(result).toContain(
        'Entry 1 (recommended): PCS 5Δ at 40% — Initial',
      );
      expect(result).toContain('Entry 2 condition: Pullback to support');
      expect(result).toContain('Entry 3 condition: Breakout confirmation');
      // Only top 3 observations
      expect(result).toContain('NCP at +50M');
      expect(result).toContain('Parallel lines');
      expect(result).not.toContain('Extra obs');
      expect(result).toContain('Put strike guidance: Below 5600');
      expect(result).toContain('Call strike guidance: Above 5800');
    });

    it('queries review mode with midday preference', async () => {
      mockSql.mockResolvedValueOnce([
        {
          mode: 'midday',
          entry_time: '11:30',
          structure: 'PUT CREDIT SPREAD',
          confidence: 'MODERATE',
          suggested_delta: 6,
          hedge: null,
          spx: 5710,
          vix: 17.5,
          vix1d: 14.8,
          full_response: {
            reasoning: 'Continued selling.',
          },
          created_at: '2026-03-16T16:30:00Z',
        },
      ]);

      const result = await getPreviousRecommendation('2026-03-16', 'review');

      expect(result).toContain('Previous MIDDAY Analysis (11:30)');
      expect(result).toContain('PUT CREDIT SPREAD');
      expect(result).toContain('Hedge: N/A');
      expect(result).toContain('Continued selling.');
    });

    it('handles full_response already parsed as object', async () => {
      mockSql.mockResolvedValueOnce([
        {
          mode: 'entry',
          entry_time: '09:35',
          structure: 'IRON CONDOR',
          confidence: 'HIGH',
          suggested_delta: 8,
          hedge: null,
          spx: 5700,
          vix: 18,
          vix1d: 15,
          full_response: { reasoning: 'Already parsed.' },
          created_at: '2026-03-16T14:35:00Z',
        },
      ]);

      const result = await getPreviousRecommendation('2026-03-16', 'midday');

      expect(result).toContain('Already parsed.');
    });

    it('handles minimal full_response with no optional fields', async () => {
      mockSql.mockResolvedValueOnce([
        {
          mode: 'entry',
          entry_time: '09:35',
          structure: 'SIT OUT',
          confidence: 'LOW',
          suggested_delta: 0,
          hedge: null,
          spx: 5700,
          vix: 30,
          vix1d: 28,
          full_response: JSON.stringify({}),
          created_at: '2026-03-16T14:35:00Z',
        },
      ]);

      const result = await getPreviousRecommendation('2026-03-16', 'midday');

      expect(result).toContain('SIT OUT');
      expect(result).toContain('Confidence: LOW');
      // Should not crash when no optional fields exist
      expect(result).not.toContain('undefined');
    });
  });

  // ============================================================
  // getFlowData
  // ============================================================
  describe('getFlowData', () => {
    it('returns mapped flow data rows (non-greek-flow source has null OTM)', async () => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: '2026-03-24T14:00:00Z',
          ncp: '150000000',
          npp: '-120000000',
          net_volume: 5000,
          otm_ncp: null,
          otm_npp: null,
        },
        {
          timestamp: '2026-03-24T14:05:00Z',
          ncp: '160000000',
          npp: '-110000000',
          net_volume: -3000,
          otm_ncp: null,
          otm_npp: null,
        },
      ]);

      const result = await getFlowData('2026-03-24', 'market_tide');

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        timestamp: '2026-03-24T14:00:00Z',
        ncp: 150000000,
        npp: -120000000,
        netVolume: 5000,
        otmNcp: null,
        otmNpp: null,
      });
      expect(result[1]!.netVolume).toBe(-3000);
      expect(result[1]!.otmNcp).toBeNull();
    });

    it('maps otm_ncp/otm_npp columns for zero_dte_greek_flow source (ENH-FIX-001)', async () => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: '2026-03-24T14:00:00Z',
          ncp: '5000000',
          npp: '-3000000',
          net_volume: 120000,
          otm_ncp: '2500000',
          otm_npp: '-1800000',
        },
      ]);

      const result = await getFlowData('2026-03-24', 'zero_dte_greek_flow');

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        timestamp: '2026-03-24T14:00:00Z',
        ncp: 5_000_000,
        npp: -3_000_000,
        netVolume: 120_000,
        otmNcp: 2_500_000,
        otmNpp: -1_800_000,
      });
    });

    it('returns empty array when no rows', async () => {
      mockSql.mockResolvedValueOnce([]);
      const result = await getFlowData('2026-03-24', 'market_tide');
      expect(result).toEqual([]);
    });

    it('maps a NULL net_volume to null and types the field number | null (G01-S2)', async () => {
      // flow_data.net_volume is a nullable INTEGER; the writers store null.
      mockSql.mockResolvedValueOnce([
        {
          timestamp: '2026-03-24T14:00:00Z',
          ncp: '150000000',
          npp: '-120000000',
          net_volume: null,
          otm_ncp: null,
          otm_npp: null,
        },
      ]);

      const result = await getFlowData('2026-03-24', 'market_tide');

      expectTypeOf(result[0]!.netVolume).toEqualTypeOf<number | null>();
      expect(result[0]!.netVolume).toBeNull();
    });

    it('bounds the read at asOf and passes it as the third parameter', async () => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: '2026-03-24T14:00:00Z',
          ncp: '150000000',
          npp: '-120000000',
          net_volume: 5000,
          otm_ncp: null,
          otm_npp: null,
        },
      ]);

      const result = await getFlowData(
        '2026-03-24',
        'market_tide',
        '2026-03-24T15:00:00Z',
      );

      expect(result).toEqual([
        {
          timestamp: '2026-03-24T14:00:00Z',
          ncp: 150000000,
          npp: -120000000,
          netVolume: 5000,
          otmNcp: null,
          otmNpp: null,
        },
      ]);
      const [strings, ...params] = mockSql.mock.calls[0]!;
      expect((strings as string[]).join('?')).toContain('timestamp <=');
      expect(params).toEqual([
        '2026-03-24',
        'market_tide',
        '2026-03-24T15:00:00Z',
      ]);
    });

    it('omits the timestamp bound and the third parameter without asOf', async () => {
      mockSql.mockResolvedValueOnce([]);

      await getFlowData('2026-03-24', 'market_tide');

      const [strings, ...params] = mockSql.mock.calls[0]!;
      expect((strings as string[]).join('?')).not.toContain('timestamp <=');
      expect(params).toEqual(['2026-03-24', 'market_tide']);
    });

    // flow_data.timestamp is a TIMESTAMPTZ: the Neon driver can hand it back
    // as a Date, and the typed field is a string.
    it('returns a Date timestamp as an ISO string', async () => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: new Date('2026-03-24T14:00:00Z'),
          ncp: '150000000',
          npp: '-120000000',
          net_volume: 5000,
          otm_ncp: null,
          otm_npp: null,
        },
      ]);

      const result = await getFlowData('2026-03-24', 'market_tide');

      expect(result[0]!.timestamp).toBe('2026-03-24T14:00:00.000Z');
    });
  });

  // ============================================================
  // formatFlowDataForClaude
  // ============================================================
  describe('formatFlowDataForClaude', () => {
    it('returns null for empty rows', () => {
      expect(formatFlowDataForClaude([], 'Market Tide')).toBeNull();
    });

    it('prints N/A for a NULL net volume (G01-S2)', () => {
      const result = formatFlowDataForClaude(
        [
          {
            timestamp: '2026-03-24T14:00:00.000Z',
            ncp: 150_000_000,
            npp: -120_000_000,
            netVolume: null,
          },
        ],
        'Market Tide',
      )!;

      expect(result).toContain('Vol: N/A');
      expect(result).not.toContain('Vol: 0');
      expect(result).not.toContain('Vol: null');
    });

    it.each([
      {
        name: 'NCP falls and NPP stays flat',
        last: { ncp: 80_000_000, npp: -50_000_000 },
        expected: 'NCP falling (-$20.0M), NPP flat ($0)',
      },
      {
        name: 'NCP stays flat and NPP falls',
        last: { ncp: 100_000_000, npp: -70_000_000 },
        expected: 'NCP flat ($0), NPP falling (-$20.0M)',
      },
    ])('names the direction when $name', ({ last, expected }) => {
      const result = formatFlowDataForClaude(
        [
          {
            timestamp: '2026-03-24T14:00:00.000Z',
            ncp: 100_000_000,
            npp: -50_000_000,
            netVolume: 0,
          },
          { timestamp: '2026-03-24T14:30:00.000Z', ...last, netVolume: 0 },
        ],
        'Test',
      )!;

      expect(result).toContain(`Direction (30 min): ${expected}`);
    });

    // Repo-wide call 6: the direction word follows the rounded change it is
    // printed beside, so a change that rounds to zero reads "flat ($0)".
    // (The premium units and signs are tested once, beside formatSignedDollar.)
    it.each([
      { ncp: -0.3, npp: 0.4, expected: 'NCP flat ($0), NPP flat ($0)' },
      { ncp: 0.3, npp: -0.4, expected: 'NCP flat ($0), NPP flat ($0)' },
      {
        ncp: -0.6,
        npp: 0.6,
        expected: 'NCP falling (-$1), NPP rising (+$1)',
      },
    ])(
      'names the direction of a change of $ncp / $npp from its rounded figure',
      ({ ncp, npp, expected }) => {
        const result = formatFlowDataForClaude(
          [
            {
              timestamp: '2026-03-24T14:00:00.000Z',
              ncp: 0,
              npp: 0,
              netVolume: 0,
            },
            {
              timestamp: '2026-03-24T14:30:00.000Z',
              ncp,
              npp,
              netVolume: 0,
            },
          ],
          'Test',
        )!;

        expect(result).toContain(`Direction (30 min): ${expected}`);
      },
    );

    it('formats a single row without direction or divergence', () => {
      const result = formatFlowDataForClaude(
        [
          {
            timestamp: '2026-03-24T14:00:00.000Z',
            ncp: 150_000_000,
            npp: -120_000_000,
            netVolume: 5000,
          },
        ],
        'Market Tide',
      );

      expect(result).toContain('Market Tide (5-min intervals):');
      expect(result).toContain('NCP: +$150.0M');
      expect(result).toContain('NPP: -$120.0M');
      expect(result).toContain('Vol: +5,000');
      // No direction or pattern with only 1 row
      expect(result).not.toContain('Direction');
      expect(result).not.toContain('Pattern');
    });

    // A premium that prints as zero has no side (owner, 2026-12-07): "$0",
    // never "+$0" or "-$0", on the row lines and on the change beside the word.
    it('prints a premium that rounds to zero with no sign', () => {
      const result = formatFlowDataForClaude(
        [
          {
            timestamp: '2026-03-24T14:00:00.000Z',
            ncp: 0.3,
            npp: -0.4,
            netVolume: 5000,
          },
          {
            timestamp: '2026-03-24T14:30:00.000Z',
            ncp: 0,
            npp: -50_000_000,
            netVolume: 5000,
          },
        ],
        'Market Tide',
      );

      expect(result).toContain('NCP: $0, NPP: $0, Vol: +5,000');
      expect(result).toContain('NCP: $0, NPP: -$50.0M, Vol: +5,000');
      expect(result).toContain(
        'Direction (30 min): NCP flat ($0), NPP falling (-$50.0M)',
      );
      expect(result).not.toContain('+$0');
      expect(result).not.toContain('-$0');
    });

    const volumeLine = (netVolume: number): string | null =>
      formatFlowDataForClaude(
        [
          {
            timestamp: '2026-03-24T14:00:00.000Z',
            ncp: 150_000_000,
            npp: -120_000_000,
            netVolume,
          },
        ],
        'Market Tide',
      );

    // The volume's sign follows the figure it prints too: a volume that prints
    // as zero reads "0", whether it is exact, a fraction, or a tiny negative
    // (toLocaleString prints -0.0004 as "-0").
    it.each([
      [0, '0'],
      [0.0004, '0'],
      [-0.0004, '0'],
      [5000, '+5,000'],
      [1_234_567, '+1,234,567'],
      [-3000, '-3,000'],
      [-1, '-1'],
    ])('prints a net volume of %s as %s', (netVolume, printed) => {
      expect(volumeLine(netVolume)?.split('Vol: ').at(1)).toBe(printed);
    });

    // The volume prints through en-US whatever the process locale is. Under a
    // locale with non-Latin digits ("٣٬٠٠٠") a digit test on the printed text
    // never matches, so every non-zero volume would lose its sign.
    it('prints a net volume in en-US digits under a non-Latin default locale', () => {
      const toLocaleString = Number.prototype.toLocaleString;
      const spy = vi
        .spyOn(Number.prototype, 'toLocaleString')
        .mockImplementation(function (
          this: number,
          locales?: Intl.LocalesArgument,
          options?: Intl.NumberFormatOptions,
        ) {
          return toLocaleString.call(this, locales ?? 'ar-EG', options);
        });
      try {
        expect(volumeLine(-3000)?.split('Vol: ').at(1)).toBe('-3,000');
        expect(volumeLine(5000)?.split('Vol: ').at(1)).toBe('+5,000');
        expect(volumeLine(0)?.split('Vol: ').at(1)).toBe('0');
      } finally {
        spy.mockRestore();
      }
    });

    it('computes direction and bullish divergence widening', () => {
      const rows = [
        {
          timestamp: '2026-03-24T14:00:00.000Z',
          ncp: 100_000_000,
          npp: -80_000_000,
          netVolume: 1000,
        },
        {
          timestamp: '2026-03-24T15:00:00.000Z',
          ncp: 200_000_000,
          npp: -90_000_000,
          netVolume: 2000,
        },
      ];

      const result = formatFlowDataForClaude(rows, 'Market Tide')!;

      expect(result).toContain(
        'Direction (60 min): NCP rising (+$100.0M), NPP falling (-$10.0M)',
      );
      expect(result).toContain('Pattern: bullish divergence widening');
    });

    it('detects bearish divergence widening', () => {
      const rows = [
        {
          timestamp: '2026-03-24T14:00:00.000Z',
          ncp: -100_000_000,
          npp: 80_000_000,
          netVolume: 0,
        },
        {
          timestamp: '2026-03-24T14:30:00.000Z',
          ncp: -200_000_000,
          npp: 90_000_000,
          netVolume: 0,
        },
      ];

      const result = formatFlowDataForClaude(rows, 'Test')!;

      expect(result).toContain('Pattern: bearish divergence widening');
    });

    it('detects NCP/NPP converging pattern', () => {
      // prevGap = 200M - (-100M) = 300M; gap = 50M - (-50M) = 100M; 100 < 300*0.5=150 → converging
      const rows = [
        {
          timestamp: '2026-03-24T14:00:00.000Z',
          ncp: 200_000_000,
          npp: -100_000_000,
          netVolume: 0,
        },
        {
          timestamp: '2026-03-24T14:30:00.000Z',
          ncp: 50_000_000,
          npp: -50_000_000,
          netVolume: 0,
        },
      ];

      const result = formatFlowDataForClaude(rows, 'Test')!;

      expect(result).toContain('Pattern: NCP/NPP converging');
    });

    it('detects roughly parallel pattern', () => {
      const rows = [
        {
          timestamp: '2026-03-24T14:00:00.000Z',
          ncp: 100_000_000,
          npp: -50_000_000,
          netVolume: 0,
        },
        {
          timestamp: '2026-03-24T14:30:00.000Z',
          ncp: 130_000_000,
          npp: -20_000_000,
          netVolume: 0,
        },
      ];

      const result = formatFlowDataForClaude(rows, 'Test')!;

      expect(result).toContain('Pattern: Lines roughly parallel');
    });

    it('formats negative volume correctly', () => {
      const result = formatFlowDataForClaude(
        [
          {
            timestamp: '2026-03-24T14:00:00.000Z',
            ncp: 1000,
            npp: -500,
            netVolume: -2000,
          },
        ],
        'Test',
      )!;

      expect(result).toContain('Vol: -2,000');
    });

    it('formats billion-scale values', () => {
      const result = formatFlowDataForClaude(
        [
          {
            timestamp: '2026-03-24T14:00:00.000Z',
            ncp: 2_500_000_000,
            npp: -1_800_000_000,
            netVolume: 0,
          },
        ],
        'Test',
      )!;

      expect(result).toContain('NCP: +$2.5B');
      expect(result).toContain('NPP: -$1.8B');
    });

    it('formats thousand-scale values', () => {
      const result = formatFlowDataForClaude(
        [
          {
            timestamp: '2026-03-24T14:00:00.000Z',
            ncp: 50_000,
            npp: -25_000,
            netVolume: 0,
          },
        ],
        'Test',
      )!;

      expect(result).toContain('NCP: +$50K');
      expect(result).toContain('NPP: -$25K');
    });
  });

  // ============================================================
  // getGreekExposure
  // ============================================================
  describe('getGreekExposure', () => {
    it('returns mapped Greek exposure rows', async () => {
      // Single CTE query: the `latest` join returns the snapshot rows directly.
      mockSql.mockResolvedValueOnce([
        {
          expiry: '2026-03-24',
          dte: -1,
          call_gamma: '5000000',
          put_gamma: '-3000000',
          call_charm: '100000',
          put_charm: '-80000',
          call_delta: '200000',
          put_delta: '-150000',
          call_vanna: '50000',
          put_vanna: '-30000',
        },
      ]);

      const result = await getGreekExposure('2026-03-24');

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        expiry: '2026-03-24',
        dte: -1,
        callGamma: 5000000,
        putGamma: -3000000,
        netGamma: 2000000,
        callCharm: 100000,
        putCharm: -80000,
        netCharm: 20000,
        callDelta: 200000,
        putDelta: -150000,
        netDelta: 50000,
        callVanna: 50000,
        putVanna: -30000,
      });
    });

    it('handles null gamma values (basic tier)', async () => {
      mockSql.mockResolvedValueOnce([
        {
          expiry: '2026-03-24',
          dte: 0,
          call_gamma: null,
          put_gamma: null,
          call_charm: '50000',
          put_charm: '-40000',
          call_delta: '100000',
          put_delta: '-75000',
          call_vanna: '25000',
          put_vanna: '-15000',
        },
      ]);

      const result = await getGreekExposure('2026-03-24');

      expect(result[0]!.callGamma).toBeNull();
      expect(result[0]!.putGamma).toBeNull();
      expect(result[0]!.netGamma).toBeNull();
      expect(result[0]!.netCharm).toBe(10000);
    });

    it('coerces a Neon Date-object expiry to a YYYY-MM-DD string', async () => {
      // The Neon HTTP driver materializes a Postgres DATE column as a JS Date
      // at UTC midnight. The previous `as string` cast was erased at compile
      // time and left the Date in place, silently breaking downstream string
      // comparisons (e.g. e.expiry === analysisDate). Assert the runtime value
      // is the normalized 'YYYY-MM-DD' string.
      mockSql.mockResolvedValueOnce([
        {
          expiry: new Date('2026-06-08T00:00:00Z'),
          dte: 0,
          call_gamma: null,
          put_gamma: null,
          call_charm: '50000',
          put_charm: '-40000',
          call_delta: '100000',
          put_delta: '-75000',
          call_vanna: '25000',
          put_vanna: '-15000',
        },
      ]);

      const result = await getGreekExposure('2026-06-08');

      expect(result[0]!.expiry).toBe('2026-06-08');
      expect(typeof result[0]!.expiry).toBe('string');
    });

    it('yields null (not 0) for NULL charm/delta/vanna columns', async () => {
      // Number(null) === 0, which would fabricate a real zero greek. A SQL
      // NULL means the greek is unknown, so the mapped value must be null and
      // the net aggregates must propagate null rather than summing to 0.
      mockSql.mockResolvedValueOnce([
        {
          expiry: '2026-06-08',
          dte: 0,
          call_gamma: null,
          put_gamma: null,
          call_charm: null,
          put_charm: null,
          call_delta: null,
          put_delta: null,
          call_vanna: null,
          put_vanna: null,
        },
      ]);

      const result = await getGreekExposure('2026-06-08');

      expect(result[0]!.callCharm).toBeNull();
      expect(result[0]!.putCharm).toBeNull();
      expect(result[0]!.netCharm).toBeNull();
      expect(result[0]!.callDelta).toBeNull();
      expect(result[0]!.putDelta).toBeNull();
      expect(result[0]!.netDelta).toBeNull();
      expect(result[0]!.callVanna).toBeNull();
      expect(result[0]!.putVanna).toBeNull();
    });

    it('returns ALL rows of the latest snapshot in a single CTE query (no collapse to 1 row)', async () => {
      // REGRESSION GUARD (audit #1): the latest snapshot for a (date, ticker)
      // is a SET of rows — the aggregate (dte=-1), 0DTE (dte=0), and each
      // forward expiry — all sharing one MAX(timestamp). The bug being guarded
      // against returned only ONE row per date (the newest single created_at),
      // silently stripping the aggregate + 0DTE rows from Claude context. The
      // single CTE join must return the WHOLE snapshot set, ordered by dte ASC.
      mockSql.mockResolvedValueOnce([
        {
          expiry: '2026-06-08',
          dte: -1, // aggregate
          call_gamma: '5000000',
          put_gamma: '-3000000',
          call_charm: '0',
          put_charm: '0',
          call_delta: '0',
          put_delta: '0',
          call_vanna: '0',
          put_vanna: '0',
        },
        {
          expiry: '2026-06-08',
          dte: 0, // 0DTE
          call_gamma: '900',
          put_gamma: '100',
          call_charm: '0',
          put_charm: '0',
          call_delta: '0',
          put_delta: '0',
          call_vanna: '0',
          put_vanna: '0',
        },
        {
          expiry: '2026-06-12',
          dte: 4, // forward expiry
          call_gamma: '200',
          put_gamma: '50',
          call_charm: '0',
          put_charm: '0',
          call_delta: '0',
          put_delta: '0',
          call_vanna: '0',
          put_vanna: '0',
        },
      ]);

      const result = await getGreekExposure('2026-06-08');

      // ALL three rows return — aggregate AND 0DTE survive, not collapsed to 1.
      expect(result).toHaveLength(3);
      expect(result.map((r) => r.dte)).toEqual([-1, 0, 4]);
      expect(result.find((r) => r.dte === -1)!.netGamma).toBe(2000000);
      expect(result.find((r) => r.dte === 0)!.netGamma).toBe(1000);

      // ONE round-trip: the latest CTE + join is a single query.
      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('with asOf, runs a single CTE query carrying the cutoff', async () => {
      // The asOf cutoff is interpolated into the CTE; the join returns the
      // chosen snapshot's rows in the same single query.
      const asOf = '2026-06-08T14:00:00.000Z';
      mockSql.mockResolvedValueOnce([
        {
          expiry: '2026-06-08',
          dte: 0,
          call_gamma: '500',
          put_gamma: '200',
          call_charm: '0',
          put_charm: '0',
          call_delta: '0',
          put_delta: '0',
          call_vanna: '0',
          put_vanna: '0',
        },
      ]);

      const result = await getGreekExposure('2026-06-08', 'SPX', asOf);

      expect(result).toHaveLength(1);
      expect(result[0]!.netGamma).toBe(700);
      // Single round-trip whose interpolated args include the asOf cutoff.
      expect(mockSql).toHaveBeenCalledTimes(1);
      expect(mockSql.mock.calls[0]!).toContain(asOf);
    });

    it('returns empty when the CTE yields no rows (nothing at-or-before asOf)', async () => {
      // When MAX(timestamp <= asOf) is NULL, `g.timestamp = l.ts` is never
      // true, so the join returns zero rows. The driver returns []; the mapper
      // yields []. Still a single round-trip.
      mockSql.mockResolvedValueOnce([]);

      const result = await getGreekExposure(
        '2026-06-08',
        'SPX',
        '2026-06-08T09:00:00.000Z',
      );

      expect(result).toEqual([]);
      expect(mockSql).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // formatGreekExposureForClaude
  // ============================================================

  describe('formatGreekExposureForClaude', () => {
    it('returns null for empty rows', () => {
      expect(formatGreekExposureForClaude([], '2026-03-24')).toBeNull();
    });

    it('formats POSITIVE regime (gex > 50K)', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(100_000)],
        '2026-03-24',
      )!;
      expect(result).toContain('POSITIVE');
      expect(result).toContain('Periscope walls reliable');
    });

    it('formats MILDLY POSITIVE regime (0 < gex <= 50K)', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(25_000)],
        '2026-03-24',
      )!;
      expect(result).toContain('MILDLY POSITIVE');
    });

    it('formats MILDLY NEGATIVE regime (-50K < gex <= 0)', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(-25_000)],
        '2026-03-24',
      )!;
      expect(result).toContain('MILDLY NEGATIVE');
      expect(result).toContain('Tighten CCS time exits');
    });

    it('formats MODERATELY NEGATIVE regime (-150K <= gex <= -50K)', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(-100_000)],
        '2026-03-24',
      )!;
      expect(result).toContain('MODERATELY NEGATIVE');
      expect(result).toContain('Close CCS by 12:00 PM ET');
    });

    it('formats DEEPLY NEGATIVE regime (gex < -150K)', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(-200_000)],
        '2026-03-24',
      )!;
      expect(result).toContain('DEEPLY NEGATIVE');
      expect(result).toContain('Reduce size 10%');
    });

    it('includes 0DTE breakdown when present', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(100_000), makeZeroDteRow()],
        '2026-03-24',
      )!;

      expect(result).toContain('0DTE Breakdown:');
      expect(result).toContain('Net Charm:');
      expect(result).toContain('Net Delta:');
    });

    it('calculates 0DTE charm as percentage of total', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(100_000), makeZeroDteRow()],
        '2026-03-24',
      )!;

      // zeroDte netCharm = 20_000, aggregate netCharm = 200_000 → 10.0%
      expect(result).toContain('0DTE Charm as % of total: 10.0%');
    });

    // Repo-wide call 6: the percentage rounds first, then takes its sign.
    it.each([
      { zeroDteCharm: -80, printed: '0.0%' },
      { zeroDteCharm: 80, printed: '0.0%' },
      { zeroDteCharm: -120, printed: '-0.1%' },
      { zeroDteCharm: 120, printed: '0.1%' },
      { zeroDteCharm: -20_000, printed: '-10.0%' },
    ])(
      'prints a 0DTE charm of $zeroDteCharm against 200000 as $printed of total',
      ({ zeroDteCharm, printed }) => {
        const result = formatGreekExposureForClaude(
          [makeAggRow(100_000), makeZeroDteRow({ netCharm: zeroDteCharm })],
          '2026-03-24',
        )!;

        expect(result).toContain(`0DTE Charm as % of total: ${printed}`);
      },
    );

    it('skips charm percentage when aggregate charm is zero', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(100_000, { netCharm: 0 }), makeZeroDteRow()],
        '2026-03-24',
      )!;

      expect(result).not.toContain('0DTE Charm as % of total');
    });

    it('includes non-0DTE expiries sorted by charm magnitude', () => {
      const rows: GreekExposureRow[] = [
        makeAggRow(100_000),
        makeZeroDteRow(),
        {
          expiry: '2026-03-28',
          dte: 4,
          callGamma: null,
          putGamma: null,
          netGamma: null,
          callCharm: 300_000,
          putCharm: -200_000,
          netCharm: 100_000,
          callDelta: 500_000,
          putDelta: -400_000,
          netDelta: 100_000,
          callVanna: 50_000,
          putVanna: -30_000,
        },
      ];

      const result = formatGreekExposureForClaude(rows, '2026-03-24')!;

      expect(result).toContain('Largest Non-0DTE Charm Concentrations:');
      expect(result).toContain('2026-03-28 (4DTE)');
    });

    it('skips aggregate section when netGamma is null', () => {
      const result = formatGreekExposureForClaude(
        [{ ...makeAggRow(0), netGamma: null }],
        '2026-03-24',
      )!;

      expect(result).toContain('SPX Greek Exposure');
      expect(result).not.toContain('Rule 16 Regime');
    });

    it('renders null 0DTE greeks as n/a, not a misleading 0', () => {
      const zeroDteNull = makeZeroDteRow({
        callCharm: null,
        putCharm: null,
        netCharm: null,
        callDelta: null,
        putDelta: null,
        netDelta: null,
        callVanna: null,
        putVanna: null,
      });
      const result = formatGreekExposureForClaude(
        [makeAggRow(100_000), zeroDteNull],
        '2026-03-24',
      )!;

      expect(result).toContain('Net Charm: n/a');
      expect(result).toContain('Call Charm: n/a | Put Charm: n/a');
      expect(result).toContain('Net Delta: n/a');
      // A null netCharm must NOT produce a "0DTE Charm as % of total" line.
      expect(result).not.toContain('0DTE Charm as % of total');
    });

    it('renders null aggregate charm/delta as n/a', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(100_000, { netCharm: null, netDelta: null })],
        '2026-03-24',
      )!;

      expect(result).toContain('Net Charm (all expiries): n/a');
      expect(result).toContain('Net Delta (all expiries): n/a');
    });

    it('prints millions and billions with one decimal', () => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(-12_337_386, { netCharm: 2_500_000_000 })],
        '2026-03-24',
      )!;

      expect(result).toContain('OI Net Gamma Exposure (all expiries): -12.3M');
      expect(result).toContain('Net Charm (all expiries): +2.5B');
    });

    // Repo-wide call 6: a figure rounds first, then takes its unit and sign. A
    // figure that prints as zero has no side (owner, 2026-12-07): "0", never
    // "+0" or "-0".
    it.each([
      [999_960_000, '+1.0B'],
      [-999_960_000, '-1.0B'],
      [999_960, '+1.0M'],
      [-999_960, '-1.0M'],
      [999.6, '+1.0K'],
      [999.4, '+999'],
      [0.6, '+1'],
      [-0.6, '-1'],
      [0.4, '0'],
      [-0.4, '0'],
      [0, '0'],
    ])('prints a net gamma of %s as %s', (value, printed) => {
      const result = formatGreekExposureForClaude(
        [makeAggRow(value)],
        '2026-03-24',
      );

      expect(result).toContain(
        `OI Net Gamma Exposure (all expiries): ${printed}\n`,
      );
    });

    it.each(REGIME_EDGES)(
      'labels a net gamma of %s, printed %s, as %s',
      (gex, printed, tier) => {
        const result = formatGreekExposureForClaude(
          [makeAggRow(gex)],
          '2026-03-24',
        );

        expect(result).toContain(
          `OI Net Gamma Exposure (all expiries): ${printed}\n`,
        );
        expect(result).toContain(`Rule 16 Regime: ${tier} — `);
      },
    );

    // The charm and delta lines print through the same helper, so a value that
    // rounds to zero has no sign on any of them: aggregate, 0DTE, and the
    // non-0DTE expiry rows.
    it('prints a charm and a delta that round to zero with no sign', () => {
      const result = formatGreekExposureForClaude(
        [
          makeAggRow(100_000, { netCharm: 0.4, netDelta: -0.4 }),
          makeZeroDteRow({
            netCharm: 0,
            callCharm: -0.4,
            putCharm: 0.4,
            netDelta: -0,
            callDelta: 0.4,
            putDelta: -0.4,
          }),
          makeAggRow(0, {
            dte: 1,
            expiry: '2026-03-25',
            netCharm: -0.4,
            netDelta: 0.4,
          }),
        ],
        '2026-03-24',
      );

      expect(result).toContain('Net Charm (all expiries): 0\n');
      expect(result).toContain('Net Delta (all expiries): 0\n');
      expect(result).toContain('    Net Charm: 0\n');
      expect(result).toContain('Call Charm: 0 | Put Charm: 0\n');
      expect(result).toContain('    Net Delta: 0\n');
      expect(result).toContain('Call Delta: 0 | Put Delta: 0');
      expect(result).toContain('2026-03-25 (1DTE): Net Charm 0, Net Delta 0');
      expect(result).not.toMatch(/[+-]0\b/);
    });

    it('lists the three largest non-0DTE charm expiries by magnitude', () => {
      const netCharms = [-10_000, 500_000, -300_000, 20_000];
      const rows: GreekExposureRow[] = [
        makeAggRow(100_000),
        makeZeroDteRow(),
        ...netCharms.map((netCharm, i) =>
          makeAggRow(0, {
            dte: i + 1,
            expiry: `2026-03-${25 + i}`,
            netCharm,
          }),
        ),
      ];

      const result = formatGreekExposureForClaude(rows, '2026-03-24')!;

      const at = (dte: number) => result.indexOf(`(${dte}DTE): Net Charm`);
      expect(result).toContain('(2DTE): Net Charm +500.0K');
      expect(result).toContain('(3DTE): Net Charm -300.0K');
      expect(result).toContain('(4DTE): Net Charm +20.0K');
      expect(at(2)).toBeGreaterThan(-1);
      expect(at(2)).toBeLessThan(at(3));
      expect(at(3)).toBeLessThan(at(4));
      // The smallest magnitude falls outside the top three.
      expect(at(1)).toBe(-1);
    });

    it('sorts non-0DTE expiries whose charm is null without throwing', () => {
      const rows: GreekExposureRow[] = [
        makeAggRow(100_000),
        makeZeroDteRow(),
        makeAggRow(0, { dte: 1, expiry: '2026-03-25', netCharm: null }),
        makeAggRow(0, { dte: 2, expiry: '2026-03-26', netCharm: null }),
      ];

      const result = formatGreekExposureForClaude(rows, '2026-03-24')!;

      expect(result).toContain('2026-03-25 (1DTE): Net Charm n/a');
      expect(result).toContain('2026-03-26 (2DTE): Net Charm n/a');
    });
  });

  // ============================================================
  // getSpotExposures
  // ============================================================
  describe('getSpotExposures', () => {
    it('returns mapped spot exposure rows', async () => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: '2026-03-24T14:00:00Z',
          price: '5825.50',
          gamma_oi: '1500000000',
          gamma_vol: '200000000',
          gamma_dir: '150000000',
          charm_oi: '-500000000',
          charm_vol: '-100000000',
          charm_dir: '-80000000',
          vanna_oi: '300000000',
          vanna_vol: '50000000',
          vanna_dir: '40000000',
        },
      ]);

      const result = await getSpotExposures('2026-03-24');

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        timestamp: '2026-03-24T14:00:00Z',
        price: 5825.5,
        gammaOi: 1500000000,
        gammaVol: 200000000,
        gammaDir: 150000000,
        charmOi: -500000000,
        charmVol: -100000000,
        charmDir: -80000000,
        vannaOi: 300000000,
        vannaVol: 50000000,
        vannaDir: 40000000,
      });
    });

    it('returns empty array when no data', async () => {
      mockSql.mockResolvedValueOnce([]);
      const result = await getSpotExposures('2026-03-24');
      expect(result).toEqual([]);
    });

    it('bounds the read at asOf and passes it as the third parameter', async () => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: '2026-03-24T14:00:00Z',
          price: '5825.50',
          gamma_oi: '1500000000',
          gamma_vol: '200000000',
          gamma_dir: '150000000',
          charm_oi: '-500000000',
          charm_vol: '-100000000',
          charm_dir: '-80000000',
          vanna_oi: '300000000',
          vanna_vol: '50000000',
          vanna_dir: '40000000',
        },
      ]);

      const result = await getSpotExposures(
        '2026-03-24',
        'SPX',
        '2026-03-24T15:00:00Z',
      );

      expect(result).toHaveLength(1);
      expect(result[0]!.price).toBe(5825.5);
      expect(result[0]!.gammaOi).toBe(1_500_000_000);
      const [strings, ...params] = mockSql.mock.calls[0]!;
      expect((strings as string[]).join('?')).toContain('timestamp <=');
      expect(params).toEqual(['2026-03-24', 'SPX', '2026-03-24T15:00:00Z']);
    });

    it('omits the timestamp bound and the third parameter without asOf', async () => {
      mockSql.mockResolvedValueOnce([]);

      await getSpotExposures('2026-03-24');

      const [strings, ...params] = mockSql.mock.calls[0]!;
      expect((strings as string[]).join('?')).not.toContain('timestamp <=');
      expect(params).toEqual(['2026-03-24', 'SPX']);
    });

    // spot_exposures.timestamp is a TIMESTAMPTZ (see getFlowData).
    it('returns a Date timestamp as an ISO string', async () => {
      mockSql.mockResolvedValueOnce([
        {
          timestamp: new Date('2026-03-24T14:00:00Z'),
          price: '5825.50',
          gamma_oi: '1500000000',
          gamma_vol: '200000000',
          gamma_dir: '150000000',
          charm_oi: '-500000000',
          charm_vol: '-100000000',
          charm_dir: '-80000000',
          vanna_oi: '300000000',
          vanna_vol: '50000000',
          vanna_dir: '40000000',
        },
      ]);

      const result = await getSpotExposures('2026-03-24');

      expect(result[0]!.timestamp).toBe('2026-03-24T14:00:00.000Z');
    });
  });

  // ============================================================
  // getMarketInternalsToday
  // ============================================================
  describe('getMarketInternalsToday', () => {
    it('maps the numeric columns and reads the date as a bound parameter', async () => {
      mockSql.mockResolvedValueOnce([
        {
          ts: '2026-03-24T14:00:00Z',
          symbol: '$TICK',
          open: '120.0000',
          high: '310.0000',
          low: '-45.5000',
          close: '88.2500',
        },
      ]);

      const result = await getMarketInternalsToday('2026-03-24');

      expect(result).toEqual([
        {
          ts: '2026-03-24T14:00:00Z',
          symbol: '$TICK',
          open: 120,
          high: 310,
          low: -45.5,
          close: 88.25,
        },
      ]);
      const [strings, ...params] = mockSql.mock.calls[0]!;
      expect((strings as string[]).join('?')).toContain('market_internals');
      expect(params).toEqual(['2026-03-24']);
    });

    // market_internals.ts is a TIMESTAMPTZ (see getFlowData).
    it('returns a Date ts as an ISO string', async () => {
      mockSql.mockResolvedValueOnce([
        {
          ts: new Date('2026-03-24T14:00:00Z'),
          symbol: '$ADD',
          open: '1',
          high: '2',
          low: '0',
          close: '1',
        },
      ]);

      const result = await getMarketInternalsToday('2026-03-24');

      expect(result[0]!.ts).toBe('2026-03-24T14:00:00.000Z');
    });
  });

  // ============================================================
  // formatSpotExposuresForClaude
  // ============================================================

  describe('formatSpotExposuresForClaude', () => {
    it('returns null for empty rows', () => {
      expect(formatSpotExposuresForClaude([])).toBeNull();
    });

    it('formats single row with POSITIVE regime', () => {
      const result = formatSpotExposuresForClaude([makeSpotRow()])!;

      expect(result).toContain('SPX Aggregate GEX Panel');
      expect(result).toContain('POSITIVE');
      expect(result).toContain('Periscope walls reliable');
      expect(result).toContain('SPX at 5825');
      expect(result).toContain('OI Net Gamma Exposure:');
      expect(result).toContain('Volume Net Gamma Exposure:');
      expect(result).toContain('Directionalized Volume Net Gamma:');
      expect(result).toContain('OI Net Charm:');
      expect(result).toContain('Volume Net Charm:');
    });

    it('formats MILDLY POSITIVE regime', () => {
      // gammaOi ÷ 1M = 25_000 → MILDLY POSITIVE
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaOi: 25_000_000_000 }),
      ])!;
      expect(result).toContain('MILDLY POSITIVE');
    });

    it('formats MILDLY NEGATIVE regime', () => {
      // gammaOi ÷ 1M = -25_000 → MILDLY NEGATIVE
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaOi: -25_000_000_000 }),
      ])!;
      expect(result).toContain('MILDLY NEGATIVE');
      expect(result).toContain('Tighten CCS time exits');
    });

    it('formats MODERATELY NEGATIVE regime', () => {
      // gammaOi ÷ 1M = -100_000
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaOi: -100_000_000_000 }),
      ])!;
      expect(result).toContain('MODERATELY NEGATIVE');
      expect(result).toContain('Close CCS by 12:00 PM ET');
    });

    it('formats DEEPLY NEGATIVE regime', () => {
      // gammaOi ÷ 1M = -200_000
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaOi: -200_000_000_000 }),
      ])!;
      expect(result).toContain('DEEPLY NEGATIVE');
      expect(result).toContain('Reduce size 10%');
    });

    it.each(REGIME_EDGES)(
      'labels a net gamma of %s, printed %s, as %s',
      (gex, printed, tier) => {
        const result = formatSpotExposuresForClaude([
          makeSpotRow({ gammaOi: Math.round(gex * 1_000_000) }),
        ]);

        expect(result).toContain(`OI Net Gamma Exposure: ${printed}\n`);
        expect(result).toContain(`Rule 16 Regime: ${tier} — `);
      },
    );

    // The volume notes read the two figures printed above them: a gamma that
    // prints as zero is neither negative nor positive, so "OI GEX negative"
    // never sits beside "OI Net Gamma Exposure: 0".
    it.each([
      [-0.4, 50_000, 'none'],
      [-0.6, 50_000, 'suppression'],
      [-50_000, 0.4, 'none'],
      [-50_000, -0.4, 'none'],
      [-50_000, 0.6, 'suppression'],
      [-50_000, -0.6, 'worsening'],
      [-0.4, -50_000, 'none'],
      [-0.6, -50_000, 'worsening'],
      [0.4, -50_000, 'none'],
    ])(
      'writes the volume note for an OI gamma of %s and a volume gamma of %s as %s',
      (oiGex, volGex, note) => {
        const result = formatSpotExposuresForClaude([
          makeSpotRow({
            gammaOi: Math.round(oiGex * 1_000_000),
            gammaVol: Math.round(volGex * 1_000_000),
          }),
        ]);

        expect(
          result?.includes('Volume GEX positive while OI GEX negative'),
        ).toBe(note === 'suppression');
        expect(result?.includes('Volume GEX ALSO negative')).toBe(
          note === 'worsening',
        );
      },
    );

    // The vanna signal reads the figure printed on the line above it.
    it.each([
      [300_000, '+300.0K', 'POSITIVE'],
      [0.6, '+1', 'POSITIVE'],
      [0.4, '0', 'none'],
      [0, '0', 'none'],
      [-0.4, '0', 'none'],
      [-0.6, '-1', 'NEGATIVE'],
      [-300_000, '-300.0K', 'NEGATIVE'],
    ])(
      'signals an OI vanna of %s, printed %s, as %s',
      (oiVanna, printed, signal) => {
        const result = formatSpotExposuresForClaude([
          makeSpotRow({ vannaOi: Math.round(oiVanna * 1_000_000) }),
        ]);

        expect(result).toContain(`OI Net Vanna: ${printed}\n`);
        expect(result?.includes('Vanna Signal: POSITIVE')).toBe(
          signal === 'POSITIVE',
        );
        expect(result?.includes('Vanna Signal: NEGATIVE')).toBe(
          signal === 'NEGATIVE',
        );
      },
    );

    it('adds suppression note when OI negative and Vol positive', () => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaOi: -50_000_000_000, gammaVol: 10_000_000_000 }),
      ])!;

      expect(result).toContain('Volume GEX positive while OI GEX negative');
      expect(result).toContain('suppression');
    });

    it('adds worsening note when both OI and Vol negative', () => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaOi: -50_000_000_000, gammaVol: -10_000_000_000 }),
      ])!;

      expect(result).toContain('WORSENING the acceleration regime');
    });

    it('no volume note when OI positive', () => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaOi: 50_000_000_000, gammaVol: -10_000_000_000 }),
      ])!;

      expect(result).not.toContain('Volume GEX positive');
      expect(result).not.toContain('WORSENING');
    });

    it('includes intraday trend when 2+ rows', () => {
      const rows: SpotExposureRow[] = [
        makeSpotRow({
          timestamp: '2026-03-24T14:00:00.000Z',
          price: 5800,
          gammaOi: 80_000_000_000,
        }),
        makeSpotRow({
          timestamp: '2026-03-24T15:00:00.000Z',
          price: 5830,
          gammaOi: 100_000_000_000,
        }),
      ];

      const result = formatSpotExposuresForClaude(rows)!;

      expect(result).toContain('Intraday Trend (60 min):');
      expect(result).toContain('improving (toward positive)');
      expect(result).toContain('+30 pts');
    });

    it('shows deteriorating trend', () => {
      const rows: SpotExposureRow[] = [
        makeSpotRow({
          timestamp: '2026-03-24T14:00:00.000Z',
          gammaOi: 100_000_000_000,
        }),
        makeSpotRow({
          timestamp: '2026-03-24T14:30:00.000Z',
          gammaOi: 50_000_000_000,
        }),
      ];

      const result = formatSpotExposuresForClaude(rows)!;

      expect(result).toContain('deteriorating (toward negative)');
    });

    it('shows stable trend when no gamma change', () => {
      const rows: SpotExposureRow[] = [
        makeSpotRow({
          timestamp: '2026-03-24T14:00:00.000Z',
          gammaOi: 100_000_000_000,
        }),
        makeSpotRow({
          timestamp: '2026-03-24T14:30:00.000Z',
          gammaOi: 100_000_000_000,
        }),
      ];

      const result = formatSpotExposuresForClaude(rows)!;

      expect(result).toContain('stable');
    });

    it('includes recent history time series for multiple rows', () => {
      const rows: SpotExposureRow[] = [
        makeSpotRow({ timestamp: '2026-03-24T14:00:00.000Z', price: 5800 }),
        makeSpotRow({ timestamp: '2026-03-24T14:05:00.000Z', price: 5810 }),
        makeSpotRow({ timestamp: '2026-03-24T14:10:00.000Z', price: 5825 }),
      ];

      const result = formatSpotExposuresForClaude(rows)!;

      expect(result).toContain('Recent History (5-min intervals):');
      // Should show each row's data
      expect(result).toContain('SPX: 5800');
      expect(result).toContain('SPX: 5825');
    });

    // One row has no trend to print (the cash-open line stands in) and no
    // history to space out.
    it('shows no trend figures and no history for a single row', () => {
      const result = formatSpotExposuresForClaude([makeSpotRow()])!;

      expect(result).toContain(
        '\n  Intraday Trend: starts at the 09:30 ET cash open',
      );
      expect(result).not.toContain('Intraday Trend (');
      expect(result).not.toContain('Recent History');
    });

    // The history steps back from the latest row in 5-minute buckets, chosen
    // by timestamp. 2026-06-10 is in daylight time, so 10:20 ET is 14:20 UTC.
    describe('Recent History (5-min intervals)', () => {
      it('prints one row per 5-minute step, oldest first, for a feed with a row every minute', () => {
        const rows = spotRowsAt('2026-06-10', clockMinutes('13:55', '14:20'));

        const result = formatSpotExposuresForClaude(rows)!;

        expect(historyLabels(result)).toEqual([
          '09:55 AM ET — SPX: 5835',
          '10:00 AM ET — SPX: 5840',
          '10:05 AM ET — SPX: 5845',
          '10:10 AM ET — SPX: 5850',
          '10:15 AM ET — SPX: 5855',
          '10:20 AM ET — SPX: 5860',
        ]);
      });

      it('prints the step time and "no data" for a step with no row, and prints no row twice', () => {
        // No row from 10:02 to 10:13 ET: the 10:10 step is empty, and the
        // 10:01 row stands in for the 10:05 step under its own time.
        const rows = spotRowsAt('2026-06-10', [
          ...clockMinutes('13:55', '14:01'),
          ...clockMinutes('14:14', '14:20'),
        ]);

        const result = formatSpotExposuresForClaude(rows)!;

        expect(historyLabels(result)).toEqual([
          '09:55 AM ET — SPX: 5835',
          '10:00 AM ET — SPX: 5840',
          '10:01 AM ET — SPX: 5841',
          '10:10 AM ET — no data',
          '10:15 AM ET — SPX: 5855',
          '10:20 AM ET — SPX: 5860',
        ]);
        expect(result.match(/10:01 AM ET/g)).toHaveLength(1);
      });

      it('puts a row exactly 5 minutes before the latest in step 1, and drops one exactly 30 minutes before', () => {
        // Steps are (T-5k-5, T-5k]: 14:15 is T-5 (step 1, not step 0), 13:55
        // is T-25 (the oldest step), and 13:50 is T-30, outside all six.
        const rows = spotRowsAt('2026-06-10', [
          '13:50',
          '13:55',
          '14:15',
          '14:20',
        ]);

        const result = formatSpotExposuresForClaude(rows)!;

        expect(historyLabels(result)).toEqual([
          '09:55 AM ET — SPX: 5835',
          '10:00 AM ET — no data',
          '10:05 AM ET — no data',
          '10:10 AM ET — no data',
          '10:15 AM ET — SPX: 5855',
          '10:20 AM ET — SPX: 5860',
        ]);
        expect(result).not.toContain('09:50 AM ET');
      });

      it('prints the latest row of a step by timestamp, not by its place in the array', () => {
        // 14:01 sits after 14:03 in the array; both are in the 10:05 step.
        const rows = [
          ...spotRowsAt('2026-06-10', ['14:03', '14:01']),
          ...spotRowsAt('2026-06-10', ['14:20']),
        ];

        const result = formatSpotExposuresForClaude(rows)!;

        expect(historyLabels(result)).toContain('10:03 AM ET — SPX: 5843');
        expect(result).not.toContain('10:01 AM ET');
      });

      it('does not cut the history at the cash open: a pre-open row prints under its own time', () => {
        // 13:25 UTC is 09:25 ET, before the 09:30 open. 09:15 and 09:20 ET
        // have no row.
        const rows = spotRowsAt('2026-06-10', clockMinutes('13:25', '13:40'));

        const result = formatSpotExposuresForClaude(rows)!;

        expect(historyLabels(result)).toEqual([
          '09:15 AM ET — no data',
          '09:20 AM ET — no data',
          '09:25 AM ET — SPX: 5805',
          '09:30 AM ET — SPX: 5810',
          '09:35 AM ET — SPX: 5815',
          '09:40 AM ET — SPX: 5820',
        ]);
      });

      it('steps in the same ET time in winter, when 10:20 ET is 15:20 UTC', () => {
        const rows = spotRowsAt('2026-01-15', clockMinutes('14:55', '15:20'));

        const result = formatSpotExposuresForClaude(rows)!;

        expect(historyLabels(result)).toEqual([
          '09:55 AM ET — SPX: 5895',
          '10:00 AM ET — SPX: 5900',
          '10:05 AM ET — SPX: 5905',
          '10:10 AM ET — SPX: 5910',
          '10:15 AM ET — SPX: 5915',
          '10:20 AM ET — SPX: 5920',
        ]);
      });
    });

    // The trend and its price move start at the first row at or after 09:30 ET
    // on the latest row's ET date, not at the first row of the date (about
    // 05:37 CT, before the open).
    describe('Intraday Trend start', () => {
      const CASH_OPEN_LINE =
        '\n  Intraday Trend: starts at the 09:30 ET cash open';

      it('starts at the first row at or after the open, in daylight time (open 13:30 UTC)', () => {
        const rows = [
          makeSpotRow({
            timestamp: '2026-06-10T13:10:00.000Z',
            price: 5700,
            gammaOi: 10_000_000_000,
          }),
          makeSpotRow({
            timestamp: '2026-06-10T13:29:00.000Z',
            price: 5710,
            gammaOi: 20_000_000_000,
          }),
          makeSpotRow({
            timestamp: '2026-06-10T13:30:00.000Z',
            price: 5800,
            gammaOi: 80_000_000_000,
          }),
          makeSpotRow({
            timestamp: '2026-06-10T13:45:00.000Z',
            price: 5815,
            gammaOi: 90_000_000_000,
          }),
          makeSpotRow({
            timestamp: '2026-06-10T14:00:00.000Z',
            price: 5830,
            gammaOi: 100_000_000_000,
          }),
        ];

        const result = formatSpotExposuresForClaude(rows)!;

        // From the 13:30 row: 30 minutes, +20,000 of OI gamma, +30 points.
        expect(result).toContain('  Intraday Trend (30 min):');
        expect(result).toContain(
          'OI Gamma: improving (toward positive) (+20.0K change)',
        );
        expect(result).toContain('Price: 5800 → 5830 (+30 pts)');
        expect(result).not.toContain('5700 →');
        expect(result).not.toContain('5710 →');
        expect(result).not.toContain(CASH_OPEN_LINE);
      });

      it('starts at the first row at or after the open, in standard time (open 14:30 UTC)', () => {
        // 13:30 UTC is 08:30 ET in January: before the open, though it is the
        // daylight-time open's clock time.
        const rows = [
          makeSpotRow({
            timestamp: '2026-01-15T13:30:00.000Z',
            price: 5700,
            gammaOi: 10_000_000_000,
          }),
          makeSpotRow({
            timestamp: '2026-01-15T14:00:00.000Z',
            price: 5710,
            gammaOi: 20_000_000_000,
          }),
          makeSpotRow({
            timestamp: '2026-01-15T14:30:00.000Z',
            price: 5800,
            gammaOi: 80_000_000_000,
          }),
          makeSpotRow({
            timestamp: '2026-01-15T15:00:00.000Z',
            price: 5780,
            gammaOi: 60_000_000_000,
          }),
        ];

        const result = formatSpotExposuresForClaude(rows)!;

        expect(result).toContain('  Intraday Trend (30 min):');
        expect(result).toContain(
          'OI Gamma: deteriorating (toward negative) (-20.0K change)',
        );
        expect(result).toContain('Price: 5800 → 5780 (-20 pts)');
        expect(result).not.toContain(CASH_OPEN_LINE);
      });

      it.each([
        ['daylight time', '2026-06-10', ['12:00', '12:30', '13:00', '13:29']],
        ['standard time', '2026-01-15', ['13:00', '13:30', '14:00', '14:29']],
      ])(
        'says the trend starts at the open, and keeps the panel, when every row is before it (%s)',
        (_season, day, times) => {
          const result = formatSpotExposuresForClaude(spotRowsAt(day, times))!;

          expect(result).toContain('SPX Aggregate GEX Panel');
          expect(result).toContain('Rule 16 Regime:');
          expect(result).toContain(CASH_OPEN_LINE);
          expect(result).not.toContain('Intraday Trend (');
          expect(result).not.toContain('OI Gamma:');
          expect(result).not.toContain('Price:');
          // The history still prints, pre-open rows and all.
          expect(historyLabels(result)).toHaveLength(6);
        },
      );

      it('says the trend starts at the open, with no figures, when one row is at or after it', () => {
        const rows = [
          makeSpotRow({ timestamp: '2026-06-10T13:20:00.000Z', price: 5700 }),
          makeSpotRow({ timestamp: '2026-06-10T13:30:00.000Z', price: 5800 }),
        ];

        const result = formatSpotExposuresForClaude(rows)!;

        expect(result).toContain('SPX Aggregate GEX Panel');
        expect(result).toContain(CASH_OPEN_LINE);
        expect(result).not.toContain('Intraday Trend (');
        expect(result).not.toContain('Price:');
      });

      it('dates the open by the latest row, not by the first', () => {
        // A row from the day before sits ahead of the date's rows; its own
        // date's open is not the one in force.
        const rows = [
          makeSpotRow({ timestamp: '2026-06-09T20:00:00.000Z', price: 5600 }),
          makeSpotRow({ timestamp: '2026-06-10T13:30:00.000Z', price: 5800 }),
          makeSpotRow({ timestamp: '2026-06-10T13:40:00.000Z', price: 5810 }),
        ];

        const result = formatSpotExposuresForClaude(rows)!;

        expect(result).toContain('  Intraday Trend (10 min):');
        expect(result).toContain('Price: 5800 → 5810 (+10 pts)');
      });
    });

    it('adds no volume note when volume gamma is exactly zero', () => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaVol: 0, gammaOi: -100_000_000_000 }),
      ])!;

      expect(result).toContain('Volume Net Gamma Exposure: 0\n');
      expect(result).not.toContain('Volume GEX positive while OI GEX negative');
      expect(result).not.toContain('Volume GEX ALSO negative');
    });

    it('signals negative vanna', () => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ vannaOi: -300_000_000_000 }),
      ])!;

      expect(result).toContain('Vanna Signal: NEGATIVE');
      expect(result).not.toContain('Vanna Signal: POSITIVE');
    });

    it('gives no vanna signal when OI vanna is zero', () => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ vannaOi: 0 }),
      ])!;

      expect(result).toContain('OI Net Vanna: 0\n');
      expect(result).not.toContain('Vanna Signal');
    });

    it('prints a falling price change without a plus sign', () => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ price: 5850 }),
        makeSpotRow({ timestamp: '2026-03-24T14:05:00.000Z', price: 5830 }),
      ])!;

      expect(result).toContain('Price: 5850 → 5830 (-20 pts)');
    });

    // Repo-wide call 6: the price change rounds first, then takes its sign. A
    // move that rounds to zero has no side (owner, 2026-12-07): "(0 pts)",
    // never "(+0 pts)" or "(-0 pts)".
    it.each([
      { last: 5825, printed: '(0 pts)' },
      { last: 5824.6, printed: '(0 pts)' },
      { last: 5825.4, printed: '(0 pts)' },
      { last: 5824.4, printed: '(-1 pts)' },
      { last: 5825.6, printed: '(+1 pts)' },
    ])('prints a move from 5825 to $last as $printed', ({ last, printed }) => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ price: 5825 }),
        makeSpotRow({ timestamp: '2026-03-24T14:05:00.000Z', price: last }),
      ]);

      expect(result).toContain(`Price: 5825 → ${last} ${printed}`);
      expect(result).not.toMatch(/[+-]0 pts/);
    });

    // The trend word follows the same rounded figure it prints beside.
    it.each([
      { change: 400_000, printed: 'stable (0 change)' },
      { change: -400_000, printed: 'stable (0 change)' },
      { change: 600_000, printed: 'improving (toward positive) (+1 change)' },
      {
        change: -600_000,
        printed: 'deteriorating (toward negative) (-1 change)',
      },
    ])(
      'describes an OI gamma move of $change as $printed',
      ({ change, printed }) => {
        const result = formatSpotExposuresForClaude([
          makeSpotRow({ gammaOi: 100_000_000_000 }),
          makeSpotRow({
            timestamp: '2026-03-24T14:05:00.000Z',
            gammaOi: 100_000_000_000 + change,
          }),
        ])!;

        expect(result).toContain(`OI Gamma: ${printed}`);
      },
    );

    it('prints a screenshot-scale value over a million in thousands', () => {
      const result = formatSpotExposuresForClaude([
        makeSpotRow({ gammaOi: 2_000_000_000_000 }),
      ])!;

      expect(result).toContain('OI Net Gamma Exposure: +2000K');
    });

    // Repo-wide call 6: a figure rounds first, then takes its unit and sign.
    // gammaVol is divided by 1,000,000 before it is printed.
    it.each([
      { gammaVol: 250_000_000, printed: '+250' },
      { gammaVol: 999_400_000, printed: '+999' },
      { gammaVol: 999_600_000, printed: '+1.0K' },
      { gammaVol: -999_600_000, printed: '-1.0K' },
      { gammaVol: 999_960_000_000, printed: '+1000K' },
      { gammaVol: -999_960_000_000, printed: '-1000K' },
      { gammaVol: 400_000, printed: '0' },
      { gammaVol: -400_000, printed: '0' },
    ])(
      'prints a volume gamma of $gammaVol as $printed',
      ({ gammaVol, printed }) => {
        const result = formatSpotExposuresForClaude([
          makeSpotRow({ gammaVol }),
        ])!;

        expect(result).toContain(`Volume Net Gamma Exposure: ${printed}\n`);
      },
    );
  });
});

describe('getVixOhlcFromSnapshots', () => {
  beforeEach(() => {
    _resetDb();
    process.env.DATABASE_URL = 'postgresql://test';
    vi.mocked(neon).mockReturnValue(mockSql as never);
    vi.mocked(logger.warn).mockClear();
  });

  afterEach(() => {
    delete process.env.DATABASE_URL;
    vi.clearAllMocks();
  });

  it('returns null when no rows exist for the date', async () => {
    mockSql.mockResolvedValueOnce([]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toBeNull();
  });

  it('returns OHLC computed from multiple snapshot rows', async () => {
    // Rows in non-chronological text order to verify sort correctness
    // 10:00 AM, 9:35 AM, 2:30 PM → sorted: 9:35 AM, 10:00 AM, 2:30 PM
    mockSql.mockResolvedValueOnce([
      { entry_time: '10:00 AM', vix: '18.50' },
      { entry_time: '9:35 AM', vix: '17.80' },
      { entry_time: '2:30 PM', vix: '19.20' },
    ]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toEqual({
      open: 17.8, // earliest: 9:35 AM
      high: 19.2, // max
      low: 17.8, // min
      close: 19.2, // latest: 2:30 PM
      count: 3,
    });
  });

  it('handles a single snapshot row', async () => {
    mockSql.mockResolvedValueOnce([{ entry_time: '10:00 AM', vix: '18.50' }]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toEqual({
      open: 18.5,
      high: 18.5,
      low: 18.5,
      close: 18.5,
      count: 1,
    });
  });

  it('handles 12:00 PM (noon) correctly — not midnight', async () => {
    mockSql.mockResolvedValueOnce([
      { entry_time: '11:30 AM', vix: '17.00' },
      { entry_time: '12:00 PM', vix: '18.00' },
    ]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toEqual({
      open: 17.0,
      high: 18.0,
      low: 17.0,
      close: 18.0,
      count: 2,
    });
  });

  it('handles 12:00 AM (midnight) edge case', async () => {
    mockSql.mockResolvedValueOnce([
      { entry_time: '12:00 AM', vix: '15.00' },
      { entry_time: '9:30 AM', vix: '16.00' },
    ]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toEqual({
      open: 15.0,
      high: 16.0,
      low: 15.0,
      close: 16.0,
      count: 2,
    });
  });

  it('reads the "H:MM AM CT" labels the app writes (not null)', async () => {
    // src/App.tsx saves `${hour}:${minute} ${AM|PM} ${CT|ET}`. A parser that
    // stops at AM/PM drops every such row, so the endpoint answered
    // count 0 for every date.
    mockSql.mockResolvedValueOnce([
      { entry_time: '10:00 AM CT', vix: '18.50' },
      { entry_time: '9:35 AM CT', vix: '17.80' },
      { entry_time: '2:30 PM CT', vix: '19.20' },
    ]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toEqual({
      open: 17.8,
      high: 19.2,
      low: 17.8,
      close: 19.2,
      count: 3,
    });
  });

  it('orders mixed CT and ET labels by the moment they name', async () => {
    // 10:30 AM ET is 9:30 AM CT, so it opens the day ahead of 9:45 AM CT;
    // 3:00 PM ET is 2:00 PM CT, so it closes it after 1:00 PM CT.
    mockSql.mockResolvedValueOnce([
      { entry_time: '9:45 AM CT', vix: '18.00' },
      { entry_time: '3:00 PM ET', vix: '16.00' },
      { entry_time: '10:30 AM ET', vix: '17.00' },
      { entry_time: '1:00 PM CT', vix: '19.00' },
    ]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toEqual({
      open: 17.0,
      high: 19.0,
      low: 16.0,
      close: 16.0,
      count: 4,
    });
  });

  it('skips the pre-market row and counts only the clock-time rows', async () => {
    mockSql.mockResolvedValueOnce([
      { entry_time: 'pre-market', vix: '25.00' },
      { entry_time: '9:35 AM CT', vix: '17.80' },
    ]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toEqual({
      open: 17.8,
      high: 17.8,
      low: 17.8,
      close: 17.8,
      count: 1,
    });
  });

  it('returns null when every row has an unreadable label', async () => {
    mockSql.mockResolvedValueOnce([
      { entry_time: 'pre-market', vix: '25.00' },
      { entry_time: 'lunch', vix: '17.80' },
    ]);
    const result = await getVixOhlcFromSnapshots('2026-03-10');
    expect(result).toBeNull();
    // Only the 'lunch' row is a surprise; the pre-market row is meant to go.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        date: '2026-03-10',
        count: 1,
        samples: ['lunch'],
      }),
      expect.any(String),
    );
  });
});

// ============================================================
// saveDarkPoolSnapshot
// ============================================================

describe('saveDarkPoolSnapshot', () => {
  beforeEach(() => {
    mockSql.mockReset();
    mockSql.transaction.mockReset().mockResolvedValue([]);
    process.env.DATABASE_URL = 'postgresql://test';
    _resetDb();
  });

  it('inserts and returns the new id', async () => {
    mockSql.mockResolvedValueOnce([{ id: 1 }]);

    const id = await saveDarkPoolSnapshot({
      date: '2026-03-30',
      timestamp: '2026-03-30T14:30:00Z',
      snapshotId: 42,
      spxPrice: 5800,
      clusters: [
        {
          spyPriceLow: 579.5,
          spyPriceHigh: 580.5,
          spxApprox: 5800,
          totalPremium: 10_000_000,
          tradeCount: 3,
          totalShares: 50_000,
          buyerInitiated: 2,
          sellerInitiated: 1,
          neutral: 0,
          latestTime: '2026-03-30T14:20:00Z',
        },
      ],
    });

    expect(id).toBe(1);
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('returns null when upsert returns empty', async () => {
    mockSql.mockResolvedValueOnce([]);

    const id = await saveDarkPoolSnapshot({
      date: '2026-03-30',
      timestamp: '2026-03-30T14:30:00Z',
      snapshotId: null,
      spxPrice: null,
      clusters: [],
    });

    expect(id).toBeNull();
  });

  // ============================================================
  // withDbRetry / isRetryableDbError / TransientDbError
  // ============================================================
  describe('isRetryableDbError', () => {
    it('classifies a TransientDbError as retryable', () => {
      const wrapped = new TransientDbError(new Error('db attempt timeout'));
      expect(isRetryableDbError(wrapped)).toBe(true);
    });

    it('classifies a TransientDbError as retryable even with a benign message', () => {
      // The wrapper preserves the cause message, which may not match the
      // regex — the instanceof check must still win.
      const wrapped = new TransientDbError(new Error('whatever'));
      expect(isRetryableDbError(wrapped)).toBe(true);
    });

    it('matches a raw transient signature on a plain Error', () => {
      expect(isRetryableDbError(new Error('fetch failed'))).toBe(true);
      expect(isRetryableDbError(new Error('db attempt timeout'))).toBe(true);
    });

    it('does NOT match a genuine non-transient error', () => {
      expect(isRetryableDbError(new Error('syntax error at or near'))).toBe(
        false,
      );
    });

    it('returns false for a non-Error value', () => {
      expect(isRetryableDbError('nope')).toBe(false);
      expect(isRetryableDbError(null)).toBe(false);
    });
  });

  describe('TransientDbError', () => {
    it('is an Error subclass that preserves the cause message', () => {
      const cause = new Error('db attempt timeout');
      const err = new TransientDbError(cause);
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('TransientDbError');
      expect(err.message).toBe('db attempt timeout');
      expect(err.cause).toBe(cause);
    });

    it('stringifies a non-Error cause for its message', () => {
      const err = new TransientDbError('raw string boom');
      expect(err.message).toBe('raw string boom');
    });
  });

  describe('withDbRetry', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /**
     * Pump fake timers so the backoff sleeps resolve, while the rejection
     * handler is already attached to the promise — otherwise the rejection
     * surfaces as an unhandled rejection before `.rejects` can catch it.
     */
    async function pump<T>(p: Promise<T>): Promise<T> {
      const settled = p.then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      );
      await vi.runAllTimersAsync();
      const r = await settled;
      if (!r.ok) throw r.e;
      return r.v;
    }

    it('returns the result on the first successful attempt', async () => {
      const fn = vi.fn().mockResolvedValue('ok');
      const result = await pump(withDbRetry(fn, 2));
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('throws TransientDbError after exhausting retries on a retryable error', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('fetch failed'));
      await expect(pump(withDbRetry(fn, 2))).rejects.toBeInstanceOf(
        TransientDbError,
      );
      // initial attempt + 2 retries = 3 calls
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('preserves the original message on the thrown TransientDbError', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('db attempt timeout'));
      await expect(pump(withDbRetry(fn, 1))).rejects.toMatchObject({
        name: 'TransientDbError',
        message: 'db attempt timeout',
      });
    });

    it('throws the raw error (NOT wrapped) on a non-retryable error', async () => {
      const raw = new Error('syntax error at or near "FOO"');
      const fn = vi.fn().mockRejectedValue(raw);
      await expect(pump(withDbRetry(fn, 2))).rejects.toBe(raw);
      // Non-retryable bails immediately — no retries.
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('recovers on a later attempt without throwing', async () => {
      const fn = vi
        .fn()
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockResolvedValueOnce('recovered');
      const result = await pump(withDbRetry(fn, 2));
      expect(result).toBe('recovered');
      expect(fn).toHaveBeenCalledTimes(2);
    });
  });
});
