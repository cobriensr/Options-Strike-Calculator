// @vitest-environment node

/**
 * REAL-SQL test for the ETF tide repair
 * (scripts/repair-etf-tide.ts -> ./etf-tide-repair.ts).
 *
 * etf-tide-repair.test.ts covers the pure parts. This runs every read and write
 * on pglite (Postgres in WASM): `flow_data` comes from the real migrations #4
 * and #48 (the created_at NOT NULL of the later migration is added by hand,
 * since that migration alters many tables), so the column types are the
 * production ones. One module boundary is replaced: `getDb()` returns a
 * neon-shaped client over pglite, whose `transaction` runs its queries in one
 * pglite transaction, so a rolled-back transaction is really rolled back. No
 * database or network is reached; the plan and backup files go to a temp
 * directory.
 *
 * The clock is pinned (a faked `Date`) to Wednesday 2026-12-16 16:00 CST, so
 * the market-hours and overnight guards pass whatever hour the gate runs at,
 * and "today" is 2026-12-16 (yesterday, the default `--until`, is 12-15).
 *
 * The seeded table, both sources unless noted (start-labelled, old
 * `created_at`), with the protected date 2026-02-12 (next trading day 02-13):
 *
 *   02-11  3 same-day real rows                         deleted
 *   02-12  protected: 1 real, 1 zero                    kept
 *   02-13  1 real + 1 zero same-day                     deleted
 *          2 rows stamped on 02-12 (X's session)        kept (wrong-day copy)
 *   02-17  1 same-day real, a wrong-day real + zero     deleted
 *   11-06  1 zero row (the cutoff day itself)           deleted
 *   11-09  2 rows (after the cutoff)                    untouched
 *   market_tide on 02-11 and 02-13, zero_dte_index      untouched (other sources)
 *
 * So 9 rows a source are deleted (18 in all) and 4 a source kept (8).
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration } from '../../api/__tests__/pglite-migrations.js';

const holder = vi.hoisted(() => ({ sql: null as unknown }));
const { getDbSpy } = vi.hoisted(() => ({ getDbSpy: vi.fn() }));

vi.mock('../../api/_lib/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/_lib/db.js')>()),
  getDb: () => {
    getDbSpy();
    return holder.sql;
  },
}));

import {
  WRITE_CHUNK,
  exitCodeOfCheck,
  runApply,
  runCheck,
  runDryRun,
  runUndo,
  type DryRunResult,
} from './etf-tide-repair.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_URL = 'postgres://owner:pw-secret@ep-other.neon.tech/neondb';

/** Wednesday 2026-12-16 16:00 CST: after the crons, before Neon sleeps. */
const FOUR_PM_CT = '2026-12-16T22:00:00Z';
/** Wednesday 10:00 CST: the crons are running. */
const TEN_AM_CT = '2026-12-16T16:00:00Z';
/** Wednesday 22:00 CST: Neon is asleep. */
const TEN_PM_CT = '2026-12-17T04:00:00Z';

/** Before any apply, whatever the clock. */
const OLD = '2026-01-01T00:00:00Z';
/** After any apply: the refill's rows. */
const REFILLED = '2099-01-01T00:00:00Z';

type Query = (text: string, params?: unknown[]) => Promise<unknown>;
interface LazyQuery {
  text: string;
  params: unknown[];
}

let db: PGlite;
let dir: string;
let counter = 0;
const env = { ...process.env };
/** Rejects a statement whose SQL text it matches. */
let failWhen: ((text: string) => Error | null) | null = null;
/** Rejects a transaction, after it has committed, when one of its statements matches. */
let failAfterCommit: ((text: string) => Error | null) | null = null;
/** Runs once, outside any transaction, just before the first statement (or transaction) it matches. */
let hooks: Array<{ match: RegExp; run: (query: Query) => Promise<void> }> = [];
/** The statements of each `transaction` call. */
const transactions: string[][] = [];

beforeAll(async () => {
  db = await PGlite.create();
  await applyMigration(db, 4); // flow_data
  await applyMigration(db, 48); // otm_ncp, otm_npp
  await db.exec('ALTER TABLE flow_data ALTER COLUMN created_at SET NOT NULL');
  const check = (text: string): void => {
    const error = failWhen?.(text) ?? null;
    if (error) throw error;
  };
  const trigger = async (text: string): Promise<void> => {
    const at = hooks.findIndex((h) => h.match.test(text));
    if (at < 0) return;
    const [hook] = hooks.splice(at, 1);
    await hook?.run((t, p) => db.query(t, p));
  };
  const txn = {
    query: (text: string, params: unknown[] = []): LazyQuery => ({
      text,
      params,
    }),
  };
  holder.sql = {
    query: async (text: string, params: unknown[] = []) => {
      check(text);
      await trigger(text);
      return (await db.query(text, params)).rows;
    },
    transaction: async (
      queries: LazyQuery[] | ((t: typeof txn) => LazyQuery[]),
    ) => {
      const list = typeof queries === 'function' ? queries(txn) : queries;
      transactions.push(list.map((q) => q.text));
      for (const q of list) {
        check(q.text);
        await trigger(q.text);
      }
      const results = await db.transaction(async (tx) => {
        const out: unknown[][] = [];
        for (const q of list) {
          out.push((await tx.query(q.text, q.params)).rows);
        }
        return out;
      });
      // The server committed; the answer is then lost on the way back.
      const late = list.map((q) => failAfterCommit?.(q.text) ?? null);
      const lost = late.find((error) => error !== null);
      if (lost) throw lost;
      return results;
    },
  };
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec('TRUNCATE flow_data RESTART IDENTITY');
  dir = mkdtempSync(join(tmpdir(), 'etf-tide-repair-pglite-'));
  counter = 0;
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  failAfterCommit = null;
  hooks = [];
  transactions.length = 0;
  getDbSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(FOUR_PM_CT));
});

afterEach(() => {
  vi.useRealTimers();
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

// ── The stored table ────────────────────────────────────────────────────────

interface SeedRow {
  date: string;
  ts: string;
  source: string;
  ncp?: string;
  npp?: string;
  createdAt?: string;
}

/** Insert rows, one statement; the ids come from the sequence, in order. */
async function seed(rows: readonly SeedRow[]): Promise<void> {
  if (rows.length === 0) return;
  await db.query(
    `INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at)
     SELECT t.d::date, t.ts::timestamptz, t.src, t.ncp::numeric, t.npp::numeric, 100, t.ca::timestamptz
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
         AS t(d, ts, src, ncp, npp, ca)`,
    [
      rows.map((r) => r.date),
      rows.map((r) => r.ts),
      rows.map((r) => r.source),
      rows.map((r) => r.ncp ?? '12.50'),
      rows.map((r) => r.npp ?? '-3.25'),
      rows.map((r) => r.createdAt ?? OLD),
    ],
  );
}

const TICKERS = ['spy_etf_tide', 'qqq_etf_tide'];
/** The ETF tide sources as an SQL condition (the table also holds other sources). */
const ETF_SOURCES = `source IN ('spy_etf_tide', 'qqq_etf_tide')`;
const ZERO = { ncp: '0.00', npp: '0.00' };

/** One row for each ticker. */
const both = (row: Omit<SeedRow, 'source'>): SeedRow[] =>
  TICKERS.map((source) => ({ ...row, source }));

/** The table as text, id order: every column, so a byte-level comparison. */
async function snapshot(): Promise<unknown[]> {
  return (
    await db.query(
      `SELECT id, date::text AS date, timestamp::text AS timestamp, source,
              ncp::text AS ncp, npp::text AS npp, net_volume,
              created_at::text AS created_at, otm_ncp::text AS otm_ncp,
              otm_npp::text AS otm_npp
         FROM flow_data ORDER BY id`,
    )
  ).rows;
}

const idsWhere = async (where: string): Promise<number[]> =>
  (
    await db.query<{ id: number }>(
      `SELECT id FROM flow_data WHERE ${where} ORDER BY id`,
    )
  ).rows.map((r) => r.id);

async function seedTable(): Promise<void> {
  await seed([
    ...both({ date: '2026-02-11', ts: '2026-02-11T14:30:00Z' }),
    ...both({ date: '2026-02-11', ts: '2026-02-11T14:35:00Z' }),
    // ncp 0 alone is not a zero row: npp is not 0.
    ...both({ date: '2026-02-11', ts: '2026-02-11T14:40:00Z', ncp: '0.00' }),
    ...both({ date: '2026-02-12', ts: '2026-02-12T14:30:00Z' }),
    ...both({ date: '2026-02-12', ts: '2026-02-12T14:35:00Z', ...ZERO }),
    ...both({ date: '2026-02-13', ts: '2026-02-13T14:30:00Z' }),
    ...both({ date: '2026-02-13', ts: '2026-02-13T14:35:00Z', ...ZERO }),
    ...both({ date: '2026-02-13', ts: '2026-02-12T14:30:00Z' }),
    ...both({ date: '2026-02-13', ts: '2026-02-12T20:55:00Z' }),
    // 19:30 ET on 02-12 is already 02-13 in UTC: the ET date decides.
    ...both({ date: '2026-02-13', ts: '2026-02-13T00:30:00Z' }),
    ...both({ date: '2026-02-17', ts: '2026-02-17T14:30:00Z' }),
    ...both({ date: '2026-02-17', ts: '2026-02-13T14:30:00Z' }),
    ...both({ date: '2026-02-17', ts: '2026-02-13T14:35:00Z', ...ZERO }),
    ...both({ date: '2026-11-06', ts: '2026-11-06T15:30:00Z', ...ZERO }),
    ...both({ date: '2026-11-09', ts: '2026-11-09T14:35:00Z' }),
    ...both({ date: '2026-11-09', ts: '2026-11-09T14:40:00Z' }),
    { date: '2026-02-11', ts: '2026-02-11T14:30:00Z', source: 'market_tide' },
    { date: '2026-02-13', ts: '2026-02-12T14:30:00Z', source: 'market_tide' },
    {
      date: '2026-02-11',
      ts: '2026-02-11T14:30:00Z',
      source: 'zero_dte_index',
    },
  ]);
}

// ── Running the tool ────────────────────────────────────────────────────────

/** A new file in the temp folder; returns its path. */
function path(name: string): string {
  counter += 1;
  return join(dir, `${counter}-${name}`);
}

function jsonFile(name: string, value: unknown): string {
  const file = path(name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

interface DryRunInput {
  protectedDates?: string[];
  shortfalls?: Record<string, Record<string, string[]>>;
  until?: string | null;
  allowNight?: boolean;
}

async function dryRun(input: DryRunInput = {}): Promise<DryRunResult> {
  return runDryRun({
    protectedFile: jsonFile(
      'protected.json',
      (input.protectedDates ?? ['2026-02-12']).map((date) => ({
        date,
        source: 'spy_etf_tide',
        reasons: ['uwEmpty'],
      })),
    ),
    shortfallsFile: jsonFile('shortfalls.json', input.shortfalls ?? {}),
    planOut: path('plan.json'),
    until: input.until === undefined ? '2026-02-18' : input.until,
    allowNight: input.allowNight ?? false,
  });
}

const apply = (planFile: string, backupOut = path('backup.json')) =>
  runApply({ planFile, backupOut, allowNight: false });

const readJson = (file: string) =>
  JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
    rows: Array<Record<string, string | null>>;
    expected: Record<string, Record<string, string[]>>;
  };

/** The refill: every expected key of every day, END-labelled, created after the apply. */
async function refill(plan: DryRunResult['plan']): Promise<void> {
  await seed(
    Object.entries(plan.expected).flatMap(([date, bySource]) =>
      (['spy_etf_tide', 'qqq_etf_tide'] as const).flatMap((source) =>
        bySource[source].map((ts) => ({
          date,
          ts,
          source,
          createdAt: REFILLED,
        })),
      ),
    ),
  );
}

// ── The dry run ─────────────────────────────────────────────────────────────

describe('dry run', () => {
  it('counts the rows to delete by date and kind, and the rows kept, and changes nothing', async () => {
    await seedTable();
    const before = await snapshot();

    const result = await dryRun();

    expect(await snapshot()).toEqual(before);
    expect(result.database).toBe(DATABASE);
    const { plan } = result;
    expect(plan).toMatchObject({
      database: DATABASE,
      cutoff: '2026-11-06',
      since: '2026-02-11',
      until: '2026-02-18',
      total: 18,
      kept: 10,
      protectedDates: ['2026-02-12'],
      nextDays: [{ date: '2026-02-12', next: '2026-02-13' }],
    });
    expect(plan.days).toEqual([
      {
        date: '2026-02-11',
        sameDayReal: 6,
        sameDayZero: 0,
        wrongDayReal: 0,
        wrongDayZero: 0,
        kept: 0,
      },
      {
        date: '2026-02-12',
        sameDayReal: 0,
        sameDayZero: 0,
        wrongDayReal: 0,
        wrongDayZero: 0,
        kept: 4,
      },
      {
        date: '2026-02-13',
        sameDayReal: 2,
        sameDayZero: 2,
        wrongDayReal: 0,
        wrongDayZero: 0,
        kept: 6,
      },
      {
        date: '2026-02-17',
        sameDayReal: 2,
        sameDayZero: 0,
        wrongDayReal: 2,
        wrongDayZero: 2,
        kept: 0,
      },
      {
        date: '2026-11-06',
        sameDayReal: 0,
        sameDayZero: 2,
        wrongDayReal: 0,
        wrongDayZero: 0,
        kept: 0,
      },
    ]);
    // The file on disk is the plan, and never holds the credentials.
    const onDisk = readFileSync(result.planFile, 'utf8');
    expect(JSON.parse(onDisk)).toEqual(plan);
    expect(onDisk).not.toContain('pw-secret');
    expect(onDisk).not.toContain('owner');
  });

  it('keeps a Friday’s wrong-day copies on the next trading day, past the weekend and Presidents Day', async () => {
    await seedTable();

    const { plan } = await dryRun({ protectedDates: ['2026-02-13'] });

    expect(plan.nextDays).toEqual([{ date: '2026-02-13', next: '2026-02-17' }]);
    expect(plan.days.find((d) => d.date === '2026-02-17')).toEqual({
      date: '2026-02-17',
      sameDayReal: 2,
      sameDayZero: 0,
      wrongDayReal: 0,
      wrongDayZero: 0,
      kept: 4,
    });
    // 02-11 (6), 02-12 (4), 02-17's own rows (2) and 11-06 (2).
    expect(plan.total).toBe(14);
    // 02-13's 10 rows and the 4 copies on 02-17.
    expect(plan.kept).toBe(14);
  });

  it('holds the expected key set of every non-protected trading day, minus the shortfalls', async () => {
    await seedTable();
    const missing = '2026-02-18T15:00:00.000Z';

    const { plan } = await dryRun({
      shortfalls: { '2026-02-18': { qqq_etf_tide: ['2026-02-18T15:00:00Z'] } },
    });

    expect(Object.keys(plan.expected)).toEqual([
      '2026-02-11',
      '2026-02-13',
      '2026-02-17',
      '2026-02-18',
    ]);
    expect(plan.expected['2026-02-11']?.spy_etf_tide).toHaveLength(78);
    expect(plan.expected['2026-02-18']?.spy_etf_tide).toContain(missing);
    expect(plan.expected['2026-02-18']?.qqq_etf_tide).toHaveLength(77);
    expect(plan.expected['2026-02-18']?.qqq_etf_tide).not.toContain(missing);
    expect(plan.shortfalls).toEqual({
      '2026-02-18': { qqq_etf_tide: [missing] },
    });
  });

  it('defaults --until to yesterday ET, and refuses today or a day before the first refilled day', async () => {
    const { plan } = await dryRun({ until: null });
    expect(plan.until).toBe('2026-12-15');

    await expect(dryRun({ until: '2026-12-16' })).rejects.toThrow(
      /--until 2026-12-16 is today or later/,
    );
    await expect(dryRun({ until: '2026-02-10' })).rejects.toThrow(
      /before the first refilled day, 2026-02-11/,
    );
  });

  it('writes no plan file when a read fails, and says which error', async () => {
    const planOut = path('plan.json');
    failWhen = (text) =>
      text.includes('GROUP BY') ? new Error('connection lost') : null;

    await expect(
      runDryRun({
        protectedFile: jsonFile('p.json', []),
        shortfallsFile: jsonFile('s.json', {}),
        planOut,
        until: '2026-02-18',
        allowNight: false,
      }),
    ).rejects.toThrow('connection lost');

    expect(existsSync(planOut)).toBe(false);
  });
});

// ── The delete predicate and apply ──────────────────────────────────────────

describe('apply', () => {
  it('deletes the old rows of both sources, keeps the protected date and its next day’s wrong-day copy, and touches nothing else', async () => {
    await seedTable();
    const before = await snapshot();
    const { planFile } = await dryRun();

    const result = await apply(planFile);

    expect(result).toMatchObject({
      database: DATABASE,
      planned: 18,
      deleted: 18,
    });
    const after = await snapshot();
    expect(after).toHaveLength(before.length - 18);
    // Every surviving row is byte-for-byte a row of the original table.
    expect(before).toEqual(expect.arrayContaining(after));
    const kept = (
      await db.query<{ date: string; ts: string; source: string }>(
        `SELECT date::text AS date, to_char(timestamp AT TIME ZONE 'UTC', 'MM-DD"T"HH24:MI') AS ts, source
         FROM flow_data
        WHERE source IN ('spy_etf_tide', 'qqq_etf_tide') AND date <= '2026-11-06'
        ORDER BY source, date, timestamp`,
      )
    ).rows;
    expect(kept.filter((r) => r.source === 'qqq_etf_tide')).toEqual([
      { date: '2026-02-12', ts: '02-12T14:30', source: 'qqq_etf_tide' },
      { date: '2026-02-12', ts: '02-12T14:35', source: 'qqq_etf_tide' },
      { date: '2026-02-13', ts: '02-12T14:30', source: 'qqq_etf_tide' },
      { date: '2026-02-13', ts: '02-12T20:55', source: 'qqq_etf_tide' },
      { date: '2026-02-13', ts: '02-13T00:30', source: 'qqq_etf_tide' },
    ]);
    expect(kept).toHaveLength(10);
    // After the cutoff, and the other sources, are untouched.
    expect(await idsWhere("date = '2026-11-09'")).toHaveLength(4);
    expect(
      await idsWhere("source IN ('market_tide', 'zero_dte_index')"),
    ).toHaveLength(3);
  });

  it('writes the backup first: the database, the start time, and every column of every deleted row', async () => {
    await seedTable();
    await db.query(
      `UPDATE flow_data SET otm_ncp = 1.25, otm_npp = NULL, net_volume = NULL
        WHERE date = '2026-02-11' AND source = 'spy_etf_tide' AND timestamp = '2026-02-11T14:30:00Z'`,
    );
    const before = await snapshot();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');

    const result = await apply(planFile, backupOut);

    expect(result.backupFile).toBe(backupOut);
    const backup = readJson(backupOut);
    expect(backup).toMatchObject({
      database: DATABASE,
      cutoff: '2026-11-06',
      total: 18,
      startedAt: result.startedAt,
    });
    expect(backup.startedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
    );
    expect(backup.rows).toHaveLength(18);
    expect(JSON.stringify(backup)).not.toContain('pw-secret');
    // Each backed-up row is a row of the table as it was, in every column.
    const gone = new Set(backup.rows.map((r) => Number(r.id)));
    expect(gone.size).toBe(18);
    const deleted = (before as Array<{ id: number }>).filter((r) =>
      gone.has(r.id),
    );
    expect(deleted).toHaveLength(18);
    const nulls = backup.rows.find((r) => r.otm_ncp === '1.25');
    expect(nulls).toMatchObject({
      otm_npp: null,
      net_volume: null,
      source: 'spy_etf_tide',
    });
    // The backup's text is what the table showed, so a restore is exact.
    expect(
      backup.rows.map((r) => [
        r.id,
        r.date,
        r.source,
        r.ncp,
        r.npp,
        r.created_at,
      ]),
    ).toEqual(
      deleted.map((r) => {
        const row = r as unknown as Record<string, string | number>;
        return [
          String(row.id),
          row.date,
          row.source,
          row.ncp,
          row.npp,
          '2026-01-01T00:00:00.000000Z',
        ];
      }),
    );
  });

  it('refuses a plan written for another database, before any query', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const before = await snapshot();
    const calls = getDbSpy.mock.calls.length;
    process.env.DATABASE_URL = OTHER_URL;

    await expect(apply(planFile)).rejects.toThrow(
      /was written for the database ep-test.neon.tech\/neondb/,
    );

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses when a fresh count is not the plan’s total, and writes no backup', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    await seed(both({ date: '2026-02-17', ts: '2026-02-17T14:45:00Z' }));
    const backupOut = path('backup.json');
    const before = await snapshot();

    await expect(apply(planFile, backupOut)).rejects.toThrow(
      /plans 18 rows to delete and the database holds 20 now. Nothing was written/,
    );

    expect(existsSync(backupOut)).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a backup path that exists, leaves it as it was, and deletes nothing', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const backupOut = jsonFile('backup.json', { keep: 'me' });
    const before = await snapshot();

    await expect(apply(planFile, backupOut)).rejects.toThrow(
      `Refusing to overwrite ${backupOut}. Nothing was written to the database.`,
    );

    expect(JSON.parse(readFileSync(backupOut, 'utf8'))).toEqual({ keep: 'me' });
    expect(await snapshot()).toEqual(before);
  });

  it('rolls back inside the database when it would delete another count than the plan’s: nothing is deleted, the error names the counts and the unknown state', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    // A row that arrives after the count and the backup read, just before the delete.
    hooks.push({
      match: /^DO \$etf_tide\$/,
      run: async (query) => {
        await query(
          `INSERT INTO flow_data (date, timestamp, source, ncp, npp, created_at)
           VALUES ('2026-02-17', '2026-02-17T14:45:00Z', 'spy_etf_tide', 1, 1, '${OLD}')`,
        );
      },
    });
    const backupOut = path('backup.json');
    const before = await snapshot();
    let error: Error | undefined;

    try {
      await apply(planFile, backupOut);
    } catch (err) {
      error = err as Error;
    }

    expect(error?.message).toMatch(
      /ETF tide delete: expected 18 rows, deleted 19, rolled back/,
    );
    // The re-count finds 19 rows to delete, neither the plan's 18 nor none.
    expect(error?.message).toMatch(
      /The state is unknown: the database now holds 19 rows to delete, and the plan counted 18\. Run a dry run before anything else, and keep .*backup\.json/,
    );
    expect(error?.message).toContain(backupOut);
    expect(error?.message).not.toContain('unused');
    // Nothing was deleted: the table is as it was, plus the row that arrived.
    const after = await snapshot();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
  });

  it('rolls back, naming the id mismatch, when one row is swapped for another between the backup read and the delete', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    // Same count, other ids: a doomed row goes and a new doomed row arrives.
    hooks.push({
      match: /^DO \$etf_tide\$/,
      run: async (query) => {
        await query(
          `DELETE FROM flow_data
            WHERE id = (SELECT min(id) FROM flow_data WHERE date = '2026-02-11')`,
        );
        await query(
          `INSERT INTO flow_data (date, timestamp, source, ncp, npp, created_at)
           VALUES ('2026-02-17', '2026-02-17T14:45:00Z', 'spy_etf_tide', 1, 1, '${OLD}')`,
        );
      },
    });
    const backupOut = path('backup.json');
    const before = await snapshot();
    let error: Error | undefined;

    try {
      await apply(planFile, backupOut);
    } catch (err) {
      error = err as Error;
    }

    expect(error?.message).toMatch(
      /ETF tide delete: the deleted rows are not the backed-up rows \(id digest [0-9a-f]{32} <> [0-9a-f]{32}\), rolled back/,
    );
    // The count was right (18), so this is the id check, and the re-count says rolled back.
    expect(error?.message).not.toContain('expected 18 rows, deleted');
    expect(error?.message).toMatch(
      /The delete rolled back: the database still holds all 18 rows it was to delete\. The backup .*backup\.json holds the rows read just before the delete; keep it until a new dry run counts the same 18, and pass a new --backup-out to run again/,
    );
    // The backup is not claimed to match what is in the table: the ids moved.
    expect(error?.message).not.toContain('holds those same rows');
    expect(error?.message).not.toContain('nothing was deleted');
    // Nothing was deleted by the block: one row out, one row in, the rest as it was.
    expect(await snapshot()).toHaveLength(before.length);
    // 02-11 held 6 rows; the hook took one and the rolled-back delete took none.
    expect(
      await idsWhere(`date = '2026-02-11' AND ${ETF_SOURCES}`),
    ).toHaveLength(5);
  });

  it('refuses, deleting nothing, when the backup read finds another count than the plan’s', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    // A row that arrives after the count, before the backup read.
    hooks.push({
      match: /flow_data\.id > \$4/,
      run: async (query) => {
        await query(
          `INSERT INTO flow_data (date, timestamp, source, ncp, npp, created_at)
           VALUES ('2026-02-17', '2026-02-17T14:45:00Z', 'spy_etf_tide', 1, 1, '${OLD}')`,
        );
      },
    });
    const backupOut = path('backup.json');
    const before = await snapshot();

    await expect(apply(planFile, backupOut)).rejects.toThrow(
      /found 19, not the plan's 18. Nothing was written/,
    );

    expect(existsSync(backupOut)).toBe(false);
    expect((await snapshot()).length).toBe(before.length + 1);
  });

  it('says the delete rolled back, by name, when the error came before any commit: the re-count finds the plan’s rows, and the backup path is named', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const before = await snapshot();
    failWhen = (text) =>
      text.startsWith('DO $etf_tide$')
        ? new Error('connection terminated unexpectedly')
        : null;
    const backupOut = path('backup.json');
    let error: Error | undefined;

    try {
      await apply(planFile, backupOut);
    } catch (err) {
      error = err as Error;
    }

    expect(error?.message).toMatch(
      /^connection terminated unexpectedly\. The delete rolled back: the database still holds all 18 rows it was to delete\. The backup .*backup\.json holds the rows read just before the delete; keep it until a new dry run counts the same 18, and pass a new --backup-out to run again \(an existing file is never overwritten\)\.$/,
    );
    expect(error?.message).toContain(backupOut);
    expect(error?.message).not.toContain('holds those same rows');
    expect(error?.message).not.toContain('unused');
    expect(error?.message).not.toContain('COMMITTED');
    expect(await snapshot()).toEqual(before);
    expect(readJson(backupOut).rows).toHaveLength(18);
  });

  it('says the delete COMMITTED, and that the backup is the only copy, when the transaction commits and then the answer is lost', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const before = await snapshot();
    failAfterCommit = (text) =>
      text.startsWith('DO $etf_tide$') ? new Error('fetch failed') : null;
    const backupOut = path('backup.json');
    let error: Error | undefined;

    try {
      await apply(planFile, backupOut);
    } catch (err) {
      error = err as Error;
    }

    expect(error?.message).toMatch(
      /^fetch failed\. The delete COMMITTED: the database now holds none of the 18 rows it was to delete\. .*backup\.json is the only backup of those rows: keep it, and use it for --check and --undo-file\.$/,
    );
    expect(error?.message).toContain(backupOut);
    expect(error?.message).not.toContain('unused');
    expect(error?.message).not.toContain('rolled back');
    // The delete really happened, and the backup holds what it removed.
    expect(
      await idsWhere(`date = '2026-02-11' AND ${ETF_SOURCES}`),
    ).toHaveLength(0);
    const backup = readJson(backupOut);
    expect(backup.rows).toHaveLength(18);
    expect((await snapshot()).length + backup.rows.length).toBe(before.length);
  });

  it('says the state is unknown when the re-count after the error itself fails, and still names the backup', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const before = await snapshot();
    let deleteSeen = false;
    failWhen = (text) => {
      if (text.startsWith('DO $etf_tide$')) {
        deleteSeen = true;
        return new Error('connection terminated unexpectedly');
      }
      // A permission error is not transient, so it is not retried.
      return deleteSeen &&
        text.includes('SELECT count(*)::int AS n FROM flow_data')
        ? new Error('permission denied for table flow_data')
        : null;
    };
    const backupOut = path('backup.json');
    let error: Error | undefined;

    try {
      await apply(planFile, backupOut);
    } catch (err) {
      error = err as Error;
    }

    expect(error?.message).toMatch(
      /^connection terminated unexpectedly\. The state is unknown: counting the rows again failed \(permission denied for table flow_data\)\. Run a dry run before anything else, and keep .*backup\.json: it may be the only backup of the rows\.$/,
    );
    expect(error?.message).toContain(backupOut);
    expect(error?.message).not.toContain('unused');
    expect(await snapshot()).toEqual(before);
  });
});

// ── Undo ────────────────────────────────────────────────────────────────────

describe('undo', () => {
  it('puts the table back byte-for-byte after a simulated refill, and leaves rows after the cutoff alone', async () => {
    await seedTable();
    const before = await snapshot();
    const { plan, planFile } = await dryRun();
    const { backupFile } = await apply(planFile);
    await refill(plan);
    // A live row after the cutoff, created after the apply: not the refill's.
    await seed([
      {
        date: '2026-11-10',
        ts: '2026-11-10T14:35:00Z',
        source: 'spy_etf_tide',
        createdAt: REFILLED,
      },
    ]);
    expect((await snapshot()).length).toBeGreaterThan(before.length);

    const undone = await runUndo({
      file: backupFile,
      apply: true,
      allowNight: false,
    });

    expect(undone).toMatchObject({
      apply: true,
      rows: 18,
      restored: 18,
      database: DATABASE,
    });
    expect(undone.deletedRefill).toBeGreaterThan(0);
    const after = await snapshot();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
    expect(await idsWhere("date = '2026-11-10'")).toHaveLength(1);
  });

  it('restores in chunks of 500 in one transaction', async () => {
    const rows = Array.from({ length: 1203 }, (_, i) => ({
      date: '2026-02-11',
      ts: new Date(Date.parse('2026-02-11T14:30:00Z') + i * 5000).toISOString(),
      source: 'spy_etf_tide',
    }));
    await seed(rows);
    const before = await snapshot();
    const { planFile } = await dryRun({ protectedDates: [] });
    const { backupFile } = await apply(planFile);
    expect(await snapshot()).toEqual([]);
    transactions.length = 0;

    const undone = await runUndo({
      file: backupFile,
      apply: true,
      allowNight: false,
    });

    expect(undone).toMatchObject({ rows: 1203, restored: 1203 });
    expect(WRITE_CHUNK).toBe(500);
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toHaveLength(1 + 3);
    expect(await snapshot()).toEqual(before);
  });

  it('only counts without --apply, and refuses a backup written for another database', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const { backupFile } = await apply(planFile);
    const before = await snapshot();
    const calls = getDbSpy.mock.calls.length;

    const counted = await runUndo({
      file: backupFile,
      apply: false,
      allowNight: false,
    });

    expect(counted).toMatchObject({
      apply: false,
      rows: 18,
      restored: 0,
      deletedRefill: 0,
    });
    expect(getDbSpy).toHaveBeenCalledTimes(calls);
    process.env.DATABASE_URL = OTHER_URL;
    await expect(
      runUndo({ file: backupFile, apply: true, allowNight: false }),
    ).rejects.toThrow(/was written for the database ep-test.neon.tech\/neondb/);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a backup whose row list was cut, and changes nothing', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const { backupFile } = await apply(planFile);
    const backup = readJson(backupFile);
    writeFileSync(
      backupFile,
      JSON.stringify({ ...backup, rows: backup.rows.slice(1) }),
    );
    const before = await snapshot();

    await expect(
      runUndo({ file: backupFile, apply: true, allowNight: false }),
    ).rejects.toThrow(
      /is not a backup this script wrote[\s\S]*different number of rows/,
    );

    expect(await snapshot()).toEqual(before);
  });

  it('fails a second undo on the primary key and changes nothing', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const { backupFile } = await apply(planFile);
    await runUndo({ file: backupFile, apply: true, allowNight: false });
    const restored = await snapshot();

    await expect(
      runUndo({ file: backupFile, apply: true, allowNight: false }),
    ).rejects.toThrow(
      /duplicate key.*The undo did not report success, and the state is unknown.*Run --check or a dry run before anything else, and keep the backup .*backup\.json\. If this was a second undo, the rows are already back/,
    );

    expect(await snapshot()).toEqual(restored);
  });

  it('says the state is unknown, not that nothing changed, when the undo commits and then the answer is lost', async () => {
    await seedTable();
    const before = await snapshot();
    const { plan, planFile } = await dryRun();
    const { backupFile } = await apply(planFile);
    await refill(plan);
    failAfterCommit = (text) =>
      text.startsWith('WITH gone AS') ? new Error('fetch failed') : null;
    let error: Error | undefined;

    try {
      await runUndo({ file: backupFile, apply: true, allowNight: false });
    } catch (err) {
      error = err as Error;
    }

    expect(error?.message).toMatch(
      /^fetch failed\. The undo did not report success, and the state is unknown: it is one transaction, but a connection lost after the server commits reads the same as a rollback\. Run --check or a dry run before anything else/,
    );
    expect(error?.message).not.toContain('nothing was changed');
    // The undo did commit: the original rows are back.
    expect(await snapshot()).toEqual(before);
  });
});

// ── Check ───────────────────────────────────────────────────────────────────

describe('check', () => {
  /**
   * Dry run to the cutoff (2026-11-06, nine read windows), apply, refill every
   * expected key: the plan covers every day the delete did, as a real one does.
   */
  async function refilled(
    shortfalls: Record<string, Record<string, string[]>> = {},
  ) {
    await seedTable();
    const { plan, planFile } = await dryRun({
      until: '2026-11-06',
      shortfalls,
    });
    const { backupFile } = await apply(planFile);
    await refill(plan);
    return { plan, planFile, backupFile };
  }
  const check = (planFile: string, backupFile: string) =>
    runCheck({ planFile, backupFile, allowNight: false });

  it('passes a clean refilled table over every read window, with the protected rows and a recorded shortfall', async () => {
    const { plan, planFile, backupFile } = await refilled({
      '2026-03-17': { qqq_etf_tide: ['2026-03-17T15:00:00.000Z'] },
    });

    const result = await check(planFile, backupFile);

    expect(result.failures).toEqual([]);
    expect(exitCodeOfCheck(result)).toBe(0);
    expect(result.database).toBe(DATABASE);
    // 187 trading days from 02-11 to 11-06 (193 weekdays less the six holidays:
    // Presidents Day, Good Friday, Memorial Day, Juneteenth, July 3 and Labor
    // Day), less the protected 02-12.
    expect(result.daysChecked).toBe(186);
    expect(plan.expected['2026-03-17']?.qqq_etf_tide).toHaveLength(77);
  });

  it('fails, naming the unchecked days, when the plan ends before the cutoff: the delete covered days the check never reads', async () => {
    await seedTable();
    const { plan, planFile } = await dryRun({ until: '2026-02-18' });
    const { backupFile } = await apply(planFile);
    await refill(plan);

    const result = await check(planFile, backupFile);

    expect(result.failures).toEqual([
      "2026-02-19 to 2026-11-06 is not checked: the plan's days end at 2026-02-18, and the delete covered every day through 2026-11-06. Dry-run again with --until on or after 2026-11-06 (it only reads) and run --check with that plan and the same backup.",
    ]);
    expect(exitCodeOfCheck(result)).toBe(1);
  });

  it('fails naming a missing key, an extra key, an all-zero row, a wrong-day row and an old created_at', async () => {
    const { planFile, backupFile } = await refilled();
    // Window 2 (03-14 to 04-13): a missing key.
    await db.query(
      `DELETE FROM flow_data WHERE date = '2026-03-17' AND source = 'spy_etf_tide' AND timestamp = '2026-03-17T15:00:00Z'`,
    );
    await seed([
      {
        date: '2026-02-19',
        ts: '2026-02-19T14:32:00Z',
        source: 'spy_etf_tide',
        createdAt: REFILLED,
      },
      {
        date: '2026-02-24',
        ts: '2026-02-24T00:30:00Z',
        source: 'qqq_etf_tide',
        createdAt: REFILLED,
      },
    ]);
    // ncp 0 alone is not an all-zero row.
    await db.query(
      `UPDATE flow_data SET ncp = 0
        WHERE date = '2026-02-26' AND source = 'spy_etf_tide' AND timestamp = '2026-02-26T14:35:00Z'`,
    );
    await db.query(
      `UPDATE flow_data SET ncp = 0, npp = 0
        WHERE date = '2026-02-20' AND source = 'qqq_etf_tide' AND timestamp = '2026-02-20T14:35:00Z'`,
    );
    await db.query(
      `UPDATE flow_data SET created_at = '${OLD}'
        WHERE date = '2026-02-25' AND source = 'spy_etf_tide' AND timestamp = '2026-02-25T14:35:00Z'`,
    );

    const result = await check(planFile, backupFile);

    expect(result.failures).toEqual([
      '2026-02-19 spy_etf_tide: 1 keys that are not expected: 2026-02-19T14:32:00.000Z',
      '2026-02-20 qqq_etf_tide: 1 all-zero rows: 2026-02-20T14:35:00.000Z',
      '2026-02-24 qqq_etf_tide: 1 keys that are not expected: 2026-02-24T00:30:00.000Z',
      '2026-02-24 qqq_etf_tide: 1 wrong-day rows, timestamped on another ET date: 2026-02-24T00:30:00.000Z (ET 2026-02-23)',
      '2026-02-25 spy_etf_tide: 1 rows created before the apply time, so not refilled: 2026-02-25T14:35:00.000Z',
      '2026-03-17 spy_etf_tide: missing 1 of 78 keys: 2026-03-17T15:00:00.000Z',
    ]);
    expect(exitCodeOfCheck(result)).toBe(1);
  });

  it('fails every day before a refill: all of its keys are missing', async () => {
    await seedTable();
    const { plan, planFile } = await dryRun({ until: '2026-02-13' });
    const { backupFile } = await apply(planFile);

    const result = await check(planFile, backupFile);

    expect(result.failures).toContain(
      `2026-02-11 spy_etf_tide: missing 78 of 78 keys: ${plan.expected['2026-02-11']?.spy_etf_tide.slice(0, 6).join(', ')}, and 72 more`,
    );
    expect(exitCodeOfCheck(result)).toBe(1);
  });

  it('refuses a plan or a backup written for another database, before any query', async () => {
    const { planFile, backupFile } = await refilled();
    const calls = getDbSpy.mock.calls.length;
    process.env.DATABASE_URL = OTHER_URL;

    await expect(check(planFile, backupFile)).rejects.toThrow(
      /was written for the database/,
    );

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
  });

  it('refuses a plan whose since was hand-edited later, in the check and in the apply, before any query: the early deleted days would go unchecked', async () => {
    const { planFile, backupFile } = await refilled();
    const calls = getDbSpy.mock.calls.length;
    const plan = readJson(planFile);
    writeFileSync(planFile, JSON.stringify({ ...plan, since: '2026-03-02' }));

    await expect(check(planFile, backupFile)).rejects.toThrow(
      /is not a dry-run plan this script wrote[\s\S]*"since"/,
    );
    await expect(apply(planFile)).rejects.toThrow(
      /is not a dry-run plan this script wrote[\s\S]*"since"/,
    );

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
  });

  it('names whichever of the two files was written for another database, before any query', async () => {
    const { planFile, backupFile } = await refilled();
    const calls = getDbSpy.mock.calls.length;
    const other = 'ep-other.neon.tech/neondb';
    const plan = readJson(planFile);
    const backup = readJson(backupFile);

    writeFileSync(planFile, JSON.stringify({ ...plan, database: other }));
    await expect(check(planFile, backupFile)).rejects.toThrow(
      `${planFile} was written for the database ${other}`,
    );

    writeFileSync(planFile, JSON.stringify(plan));
    writeFileSync(backupFile, JSON.stringify({ ...backup, database: other }));
    await expect(check(planFile, backupFile)).rejects.toThrow(
      `${backupFile} was written for the database ${other}`,
    );

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
  });
});

// ── The guards ──────────────────────────────────────────────────────────────

describe('guards', () => {
  it('refuses the crons’ hours on a weekday with every mode, and --allow-night does not lift it', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const { backupFile } = await apply(planFile);
    const calls = getDbSpy.mock.calls.length;
    vi.setSystemTime(new Date(TEN_AM_CT));
    const window = /Refusing to run 08:15–15:30 CT on a weekday/;

    await expect(dryRun({ allowNight: true })).rejects.toThrow(window);
    await expect(apply(planFile)).rejects.toThrow(window);
    await expect(
      runUndo({ file: backupFile, apply: true, allowNight: true }),
    ).rejects.toThrow(window);
    await expect(
      runCheck({ planFile, backupFile, allowNight: true }),
    ).rejects.toThrow(window);

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
  });

  it('refuses 18:00-05:00 CT unless --allow-night is given, before any query', async () => {
    await seedTable();
    const { planFile } = await dryRun();
    const calls = getDbSpy.mock.calls.length;
    vi.setSystemTime(new Date(TEN_PM_CT));

    await expect(dryRun()).rejects.toThrow(
      /between 18:00 and 05:00 CT.*--allow-night/,
    );
    await expect(apply(planFile)).rejects.toThrow(/between 18:00 and 05:00 CT/);
    expect(getDbSpy).toHaveBeenCalledTimes(calls);

    const allowed = await dryRun({ allowNight: true });
    expect(allowed.plan.total).toBe(18);
  });
});
