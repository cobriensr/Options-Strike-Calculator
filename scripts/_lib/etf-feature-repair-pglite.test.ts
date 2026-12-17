// @vitest-environment node

/**
 * REAL-SQL test for the ETF feature repair
 * (scripts/repair-etf-features.ts -> ./etf-feature-repair.ts).
 *
 * etf-feature-repair.test.ts covers the pure parts. This runs every read and
 * write on pglite (Postgres in WASM): `flow_data` and `training_features` come
 * from the real migrations #4 and #9, so the column types are the production
 * ones (DECIMAL(14,2), a DATE key). One module boundary is replaced: `getDb()`
 * returns a neon-shaped client over pglite, whose `transaction` runs its
 * queries in one pglite transaction, so a rolled-back transaction is really
 * rolled back. No database or network is reached; the plan and backup files go
 * to a temp directory.
 *
 * The clock is pinned (a faked `Date`) to Wednesday 2026-12-16 16:00 CST, so the
 * market-hours and overnight guards pass whatever hour the gate runs at, and
 * "today" is 2026-12-16. The seeded days are in winter, so the build's two
 * checkpoints, 10:00 and 10:30 ET, are 15:00Z and 15:30Z.
 *
 * The world (flow_data, then training_features; both ETF sources unless noted):
 *
 *   02-11  four candles on the checkpoints; stored: spy 0, qqq NULL      refilled
 *   02-12  four candles (a zero, a nearer-of-two); stored = computed     unchanged
 *   02-13  one spy candle 6 minutes off t1 (out of range); stored values refilled, to NULL
 *   02-17  spy t1 on the checkpoint, plus a copy stamped on 02-13; stored NULL  refilled
 *   02-18  a candle but no training_features row                         never created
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
  COLUMNS,
  WRITE_CHUNK,
  runApply,
  runDryRun,
  runUndo,
  type DryRunResult,
  type Values,
} from './etf-feature-repair.js';
import { exitCodeOfUndo } from './repair-files.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_URL = 'postgres://owner:pw-secret@ep-other.neon.tech/neondb';

/** Wednesday 2026-12-16 16:00 CST: after the crons, before Neon sleeps. */
const FOUR_PM_CT = '2026-12-16T22:00:00Z';
/** Wednesday 10:00 CST: the crons are running. */
const TEN_AM_CT = '2026-12-16T16:00:00Z';
/** Wednesday 22:00 CST: Neon is asleep. */
const TEN_PM_CT = '2026-12-17T04:00:00Z';
/** Saturday 10:00 CST: no cron runs on a weekend. */
const SATURDAY_TEN_AM_CT = '2026-12-19T16:00:00Z';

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
/** The text of each plain query. */
const queries: string[] = [];

beforeAll(async () => {
  db = await PGlite.create();
  await applyMigration(db, 4); // flow_data
  await applyMigration(db, 9); // training_features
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
      queries.push(text);
      check(text);
      await trigger(text);
      return (await db.query(text, params)).rows;
    },
    transaction: async (
      list: LazyQuery[] | ((t: typeof txn) => LazyQuery[]),
    ) => {
      const statements = typeof list === 'function' ? list(txn) : list;
      transactions.push(statements.map((q) => q.text));
      for (const q of statements) {
        check(q.text);
        await trigger(q.text);
      }
      const results = await db.transaction(async (tx) => {
        const out: unknown[][] = [];
        for (const q of statements) {
          out.push((await tx.query(q.text, q.params)).rows);
        }
        return out;
      });
      // The server committed; the answer is then lost on the way back.
      const late = statements.map((q) => failAfterCommit?.(q.text) ?? null);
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
  await db.exec('TRUNCATE training_features');
  dir = mkdtempSync(join(tmpdir(), 'etf-feature-repair-pglite-'));
  counter = 0;
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  failAfterCommit = null;
  hooks = [];
  transactions.length = 0;
  queries.length = 0;
  getDbSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(FOUR_PM_CT));
});

afterEach(() => {
  vi.useRealTimers();
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

// ── The stored tables ───────────────────────────────────────────────────────

const SPY = 'spy_etf_tide';
const QQQ = 'qqq_etf_tide';

/** The eight cells, NULL where not given. */
const vals = (given: Partial<Values> = {}): Values =>
  Object.fromEntries(COLUMNS.map((c) => [c, given[c] ?? null]));

interface FlowSeed {
  date: string;
  ts: string;
  source: string;
  ncp: string;
  npp: string;
}

async function seedFlow(rows: readonly FlowSeed[]): Promise<void> {
  await db.query(
    `INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume)
     SELECT t.d::date, t.ts::timestamptz, t.src, t.ncp::numeric, t.npp::numeric, 100
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
         AS t(d, ts, src, ncp, npp)`,
    [
      rows.map((r) => r.date),
      rows.map((r) => r.ts),
      rows.map((r) => r.source),
      rows.map((r) => r.ncp),
      rows.map((r) => r.npp),
    ],
  );
}

/** A training_features row: the eight cells, and two other columns that must never change. */
async function seedFeature(
  date: string,
  cells: Values,
  vix: string,
): Promise<void> {
  const placeholders = COLUMNS.map((_, i) => `$${i + 3}::numeric`);
  await db.query(
    `INSERT INTO training_features (date, vix, mt_ncp_t1, ${COLUMNS.join(', ')})
     VALUES ($1, $2, 5.00, ${placeholders.join(', ')})`,
    [date, vix, ...COLUMNS.map((c) => cells[c] ?? null)],
  );
}

/** What each seeded training_features row holds before any repair. */
const ORIGINAL: Record<string, Values> = {
  '2026-02-11': vals({
    spy_etf_ncp_t1: '0.00',
    spy_etf_npp_t1: '0.00',
    spy_etf_ncp_t2: '0.00',
    spy_etf_npp_t2: '0.00',
  }),
  '2026-02-12': vals({
    spy_etf_ncp_t1: '7.50',
    spy_etf_npp_t1: '0.00',
    spy_etf_ncp_t2: '8.00',
    spy_etf_npp_t2: '-1.00',
    qqq_etf_ncp_t1: '-3.00',
    qqq_etf_npp_t1: '2.00',
    qqq_etf_ncp_t2: '-3.50',
    qqq_etf_npp_t2: '2.25',
  }),
  '2026-02-13': vals({
    spy_etf_ncp_t1: '0.00',
    spy_etf_npp_t1: '0.00',
    spy_etf_ncp_t2: '5.00',
    spy_etf_npp_t2: '5.00',
    qqq_etf_ncp_t1: '1.00',
    qqq_etf_npp_t1: '1.00',
    qqq_etf_ncp_t2: '1.00',
    qqq_etf_npp_t2: '1.00',
  }),
  '2026-02-17': vals(),
};

/** What they hold after a repair: what the build computes from the flow rows. */
const REPAIRED: Record<string, Values> = {
  '2026-02-11': vals({
    spy_etf_ncp_t1: '100.50',
    spy_etf_npp_t1: '-20.25',
    spy_etf_ncp_t2: '120.00',
    spy_etf_npp_t2: '-25.00',
    qqq_etf_ncp_t1: '40.00',
    qqq_etf_npp_t1: '10.00',
    qqq_etf_ncp_t2: '45.50',
    qqq_etf_npp_t2: '11.00',
  }),
  '2026-02-12': ORIGINAL['2026-02-12'] as Values,
  '2026-02-13': vals(),
  '2026-02-17': vals({ spy_etf_ncp_t1: '11.11', spy_etf_npp_t1: '22.22' }),
};

async function seedWorld(): Promise<void> {
  await seedFlow([
    {
      date: '2026-02-11',
      ts: '2026-02-11T15:00:00Z',
      source: SPY,
      ncp: '100.50',
      npp: '-20.25',
    },
    {
      date: '2026-02-11',
      ts: '2026-02-11T15:30:00Z',
      source: SPY,
      ncp: '120.00',
      npp: '-25.00',
    },
    {
      date: '2026-02-11',
      ts: '2026-02-11T15:00:00Z',
      source: QQQ,
      ncp: '40.00',
      npp: '10.00',
    },
    {
      date: '2026-02-11',
      ts: '2026-02-11T15:30:00Z',
      source: QQQ,
      ncp: '45.50',
      npp: '11.00',
    },
    // Another source's candle on the checkpoint: never read.
    {
      date: '2026-02-11',
      ts: '2026-02-11T15:00:00Z',
      source: 'market_tide',
      ncp: '555.00',
      npp: '666.00',
    },
    {
      date: '2026-02-12',
      ts: '2026-02-12T15:00:00Z',
      source: SPY,
      ncp: '7.50',
      npp: '0.00',
    },
    {
      date: '2026-02-12',
      ts: '2026-02-12T15:30:00Z',
      source: SPY,
      ncp: '8.00',
      npp: '-1.00',
    },
    // Two candidates for t1: 2 minutes before beats 4 minutes after.
    {
      date: '2026-02-12',
      ts: '2026-02-12T14:58:00Z',
      source: QQQ,
      ncp: '-3.00',
      npp: '2.00',
    },
    {
      date: '2026-02-12',
      ts: '2026-02-12T15:04:00Z',
      source: QQQ,
      ncp: '999.00',
      npp: '999.00',
    },
    {
      date: '2026-02-12',
      ts: '2026-02-12T15:30:00Z',
      source: QQQ,
      ncp: '-3.50',
      npp: '2.25',
    },
    // 6 minutes off t1 and 24 off t2: out of range.
    {
      date: '2026-02-13',
      ts: '2026-02-13T15:06:00Z',
      source: SPY,
      ncp: '9.99',
      npp: '9.99',
    },
    {
      date: '2026-02-17',
      ts: '2026-02-17T15:00:00Z',
      source: SPY,
      ncp: '11.11',
      npp: '22.22',
    },
    // A copy of 02-13's session stamped on 02-17: a different ET date, so it is never a candle of 02-17.
    {
      date: '2026-02-17',
      ts: '2026-02-13T15:30:00Z',
      source: SPY,
      ncp: '99.00',
      npp: '99.00',
    },
    {
      date: '2026-02-18',
      ts: '2026-02-18T15:00:00Z',
      source: SPY,
      ncp: '1.00',
      npp: '1.00',
    },
  ]);
  let n = 0;
  for (const [date, cells] of Object.entries(ORIGINAL)) {
    await seedFeature(date, cells, `${18 + n}.50`);
    n += 1;
  }
}

/** Every training_features row by date: the eight cells as text. */
async function stored(): Promise<Record<string, Values>> {
  const asText = COLUMNS.map((c) => `${c}::text AS ${c}`).join(', ');
  const rows = (
    await db.query<Record<string, string | null>>(
      `SELECT date::text AS date, ${asText} FROM training_features ORDER BY date`,
    )
  ).rows;
  return Object.fromEntries(
    rows.map(({ date, ...cells }) => [String(date), cells]),
  );
}

/** Every column but the eight, by date: what a repair must leave alone. */
async function others(): Promise<unknown[]> {
  return (
    await db.query(
      `SELECT date::text AS date, to_jsonb(t) - $1::text[] AS rest
         FROM training_features t ORDER BY date`,
      [COLUMNS],
    )
  ).rows;
}

/** Both tables as text, row by row: a byte-level comparison. */
async function snapshot(): Promise<unknown> {
  return {
    features: (
      await db.query(
        `SELECT t::text AS r FROM training_features t ORDER BY date`,
      )
    ).rows,
    flow: (await db.query(`SELECT f::text AS r FROM flow_data f ORDER BY id`))
      .rows,
  };
}

// ── Running the tool ────────────────────────────────────────────────────────

/** A new path in the temp folder. */
function path(name: string): string {
  counter += 1;
  return join(dir, `${counter}-${name}`);
}

interface DryRunInput {
  from?: string | null;
  until?: string;
  allowNight?: boolean;
}

const dryRun = (input: DryRunInput = {}): Promise<DryRunResult> =>
  runDryRun({
    from: input.from === undefined ? null : input.from,
    until: input.until ?? '2026-02-18',
    planOut: path('plan.json'),
    allowNight: input.allowNight ?? false,
  });

const apply = (planFile: string, backupOut = path('backup.json')) =>
  runApply({ planFile, backupOut, allowNight: false });

const undo = (file: string, applyIt = true) =>
  runUndo({ file, apply: applyIt, allowNight: false });

/** The fields of a plan or backup file the tests read and edit. */
interface Json {
  extra?: number;
  database: string;
  from: string;
  until: string;
  read: number;
  unchanged: number;
  refilled: number;
  total: number;
  rows: Array<{ date: string; before: Values; after: Values }>;
}

const readJson = (file: string): Json =>
  JSON.parse(readFileSync(file, 'utf8')) as Json;

/** Row `index` of a file, or a failure of the test. */
function rowOf(json: Json, index: number): Json['rows'][number] {
  const row = json.rows[index];
  if (row === undefined) throw new Error(`the file has no row ${index}`);
  return row;
}

/** A copy of a plan or backup file, changed by `edit`; returns its path. */
function edited(file: string, edit: (json: Json) => void): string {
  const json = readJson(file);
  edit(json);
  const copy = path('edited.json');
  writeFileSync(copy, JSON.stringify(json));
  return copy;
}

/** Dry run, then apply: the repaired world, with its plan and backup files. */
async function repaired() {
  const plan = await dryRun();
  const backup = path('backup.json');
  const result = await apply(plan.planFile, backup);
  return { plan, backup, result };
}

// ── The dry run ─────────────────────────────────────────────────────────────

describe('dry run', () => {
  it('plans the rows whose stored values differ from the computed ones, and changes nothing', async () => {
    await seedWorld();
    const before = await snapshot();

    const result = await dryRun();

    expect(await snapshot()).toEqual(before);
    expect(result.database).toBe(DATABASE);
    const { plan } = result;
    expect(plan).toMatchObject({
      database: DATABASE,
      createdAt: '2026-12-16T22:00:00.000Z',
      from: '2026-02-11',
      until: '2026-02-18',
      read: 4,
      unchanged: 1,
      refilled: 3,
    });
    expect(plan.rows.map((r) => r.date)).toEqual([
      '2026-02-11',
      '2026-02-13',
      '2026-02-17',
    ]);
    // Each row holds the eight stored values and the eight computed ones.
    expect(plan.rows[0]).toEqual({
      date: '2026-02-11',
      before: ORIGINAL['2026-02-11'],
      after: REPAIRED['2026-02-11'],
    });
    expect(plan.rows[1]).toEqual({
      date: '2026-02-13',
      before: ORIGINAL['2026-02-13'],
      after: vals(),
    });
    // A candle on a wrong ET date never fills t2 of 02-17; the other source never counts.
    expect(plan.rows[2]?.after).toEqual(REPAIRED['2026-02-17']);
    // Per column: 02-11, 02-13 and 02-17 change spy t1; 02-17 keeps its NULL t2, and so on.
    expect(plan.counts.spy_etf_ncp_t1).toEqual({
      unchanged: 1,
      refilled: 3,
      toNull: 1,
    });
    expect(plan.counts.spy_etf_ncp_t2).toEqual({
      unchanged: 2,
      refilled: 2,
      toNull: 1,
    });
    expect(plan.counts.qqq_etf_ncp_t1).toEqual({
      unchanged: 2,
      refilled: 2,
      toNull: 1,
    });
    // The file on disk is the plan, and never holds the credentials.
    const onDisk = readFileSync(result.planFile, 'utf8');
    expect(JSON.parse(onDisk)).toEqual(plan);
    expect(onDisk).not.toContain('pw-secret');
    expect(onDisk).not.toContain('owner');
  });

  it('starts at 2026-02-11 by default and covers the days it is told to', async () => {
    await seedWorld();

    const wide = await dryRun({ from: null });
    const narrow = await dryRun({ from: '2026-02-13', until: '2026-02-17' });

    expect(wide.plan.from).toBe('2026-02-11');
    expect(narrow.plan).toMatchObject({
      from: '2026-02-13',
      until: '2026-02-17',
      read: 2,
      refilled: 2,
    });
    expect(narrow.plan.rows.map((r) => r.date)).toEqual([
      '2026-02-13',
      '2026-02-17',
    ]);
  });

  it('reads the tables a window of days at a time, not a query a row', async () => {
    await db.query(
      `INSERT INTO training_features (date, spy_etf_ncp_t1)
       SELECT d::date, 0 FROM generate_series('2023-01-01'::date, '2026-04-17'::date, interval '1 day') AS d`,
    );

    const { plan } = await dryRun({ from: '2023-01-01', until: '2026-04-17' });

    expect(plan.read).toBe(1203);
    expect(plan.refilled).toBe(1203);
    // 1203 days is 39 windows of 31 days, two reads each.
    expect(queries).toHaveLength(78);
  });

  it('creates no training_features row for a day that has flow rows and none of its own', async () => {
    await seedWorld();

    await repaired();

    expect(Object.keys(await stored())).toEqual([
      '2026-02-11',
      '2026-02-12',
      '2026-02-13',
      '2026-02-17',
    ]);
  });

  it('plans nothing, and writes a plan with no rows, for a database that already holds the computed values', async () => {
    await seedWorld();
    await repaired();

    const again = await dryRun();

    expect(again.plan).toMatchObject({
      read: 4,
      unchanged: 4,
      refilled: 0,
      rows: [],
    });
  });

  it.each([
    ['today', '2026-12-16', /--until 2026-12-16 is today or later/],
    ['a later day', '2026-12-17', /--until 2026-12-17 is today or later/],
  ])('refuses --until %s, before any query', async (_name, until, message) => {
    await expect(dryRun({ until })).rejects.toThrow(message);

    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses a range that ends before it starts, before any query', async () => {
    await expect(
      dryRun({ from: '2026-02-19', until: '2026-02-18' }),
    ).rejects.toThrow(/--from 2026-02-19 is after --until 2026-02-18/);

    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('writes no plan file when a read fails, and says which error', async () => {
    await seedWorld();
    const planOut = path('plan.json');
    failWhen = (text) =>
      text.includes('FROM flow_data') ? new Error('connection lost') : null;

    await expect(
      runDryRun({
        from: null,
        until: '2026-02-18',
        planOut,
        allowNight: false,
      }),
    ).rejects.toThrow('connection lost');

    expect(existsSync(planOut)).toBe(false);
  });

  it('writes no plan file over an existing one', async () => {
    await seedWorld();
    const planOut = path('plan.json');
    writeFileSync(planOut, 'mine');

    await expect(
      runDryRun({
        from: null,
        until: '2026-02-18',
        planOut,
        allowNight: false,
      }),
    ).rejects.toThrow(/Refusing to overwrite/);

    expect(readFileSync(planOut, 'utf8')).toBe('mine');
  });
});

// ── Apply ───────────────────────────────────────────────────────────────────

describe('apply', () => {
  it('writes the computed values, NULL over a stored 0 included, and nothing else', async () => {
    await seedWorld();
    const othersBefore = await others();

    const { result } = await repaired();

    expect(result).toMatchObject({
      database: DATABASE,
      planned: 3,
      written: 3,
    });
    expect(await stored()).toEqual(REPAIRED);
    // The other columns, and the unchanged row, are as they were.
    expect(await others()).toEqual(othersBefore);
    // One transaction, one DO block.
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toHaveLength(1);
    expect(transactions[0]?.[0]).toMatch(/^DO \$etf_features\$/);
  });

  it('writes a backup that holds the stored values before and after, and the database it was for', async () => {
    await seedWorld();
    const before = await stored();

    const { backup, result } = await repaired();
    const after = await stored();

    expect(result.backupFile).toBe(backup);
    const file = readJson(backup);
    expect(file).toMatchObject({
      database: DATABASE,
      appliedAt: '2026-12-16T22:00:00.000Z',
      from: '2026-02-11',
      until: '2026-02-18',
      total: 3,
    });
    expect(file.rows).toHaveLength(3);
    for (const row of file.rows) {
      expect(row.before).toEqual(before[row.date]);
      expect(row.after).toEqual(after[row.date]);
    }
    expect(JSON.stringify(file)).not.toContain('pw-secret');
  });

  it('never overwrites a backup, and writes nothing to the database when the backup cannot be written', async () => {
    await seedWorld();
    const plan = await dryRun();
    const backup = path('backup.json');
    writeFileSync(backup, 'the earlier backup');
    const before = await snapshot();

    await expect(apply(plan.planFile, backup)).rejects.toThrow(
      /Refusing to overwrite/,
    );

    expect(readFileSync(backup, 'utf8')).toBe('the earlier backup');
    expect(await snapshot()).toEqual(before);
    expect(transactions).toHaveLength(0);
  });

  it('refuses a plan written for another database, before any query', async () => {
    await seedWorld();
    const plan = await dryRun();
    process.env.DATABASE_URL = OTHER_URL;
    getDbSpy.mockClear();
    const backup = path('backup.json');

    await expect(apply(plan.planFile, backup)).rejects.toThrow(
      /was written for the database ep-test\.neon\.tech\/neondb, and DATABASE_URL names a different database/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(existsSync(backup)).toBe(false);
  });

  it.each<[string, (plan: Json) => void, RegExp]>([
    [
      'an extra key',
      (p) => {
        p.extra = 1;
      },
      /is not a dry-run plan this script wrote/,
    ],
    [
      'a row whose after equals its before',
      (p) => {
        rowOf(p, 0).after = rowOf(p, 0).before;
      },
      /before and after values are the same/,
    ],
    [
      'a header count that is not the rows',
      (p) => {
        p.refilled = 2;
      },
      /different number of rows/,
    ],
    [
      'counts that do not add up',
      (p) => {
        p.read = 99;
      },
      /counts do not add up/,
    ],
    [
      'a date listed twice',
      (p) => {
        rowOf(p, 1).date = rowOf(p, 0).date;
      },
      /a date appears in two rows/,
    ],
    [
      'a range that ends before it starts',
      (p) => {
        p.from = '2026-03-01';
      },
      /ends before it starts/,
    ],
    [
      'a cell that is not a cell',
      (p) => {
        rowOf(p, 0).after.spy_etf_ncp_t1 =
          '1.00); DROP TABLE training_features; --';
      },
      /is not a dry-run plan this script wrote/,
    ],
    [
      'a date that is not a date',
      (p) => {
        rowOf(p, 0).date = "2026-02-11'); --";
      },
      /is not a dry-run plan this script wrote/,
    ],
  ])(
    'refuses a plan with %s, before any query',
    async (_name, edit, message) => {
      await seedWorld();
      const plan = await dryRun();
      getDbSpy.mockClear();
      const handEdited = edited(plan.planFile, edit);
      const backup = path('backup.json');

      await expect(apply(handEdited, backup)).rejects.toThrow(message);

      expect(getDbSpy).not.toHaveBeenCalled();
      expect(existsSync(backup)).toBe(false);
    },
  );

  it.each<[string, (plan: Json) => void, RegExp]>([
    [
      'a new value changed by hand',
      (p) => {
        rowOf(p, 0).after.spy_etf_ncp_t1 = '1.00';
      },
      /2026-02-11: the new values differ from the file.s \(spy_etf_ncp_t1 1\.00 then, 100\.50 now\)/,
    ],
    [
      'a stored value changed by hand',
      (p) => {
        rowOf(p, 0).before.qqq_etf_npp_t2 = '3.00';
      },
      /2026-02-11: the stored values changed since the dry run/,
    ],
    [
      'a row dropped (the header fixed to match)',
      (p) => {
        p.rows.splice(0, 1);
        p.refilled = 2;
        p.unchanged = 2;
      },
      /2026-02-11 is planned now and is not in the file/,
    ],
    [
      'a row invented for a day that needs none',
      (p) => {
        const { before } = rowOf(p, 0);
        p.rows.push({
          date: '2026-02-12',
          before,
          after: { ...before, spy_etf_ncp_t1: '1.00' },
        });
        p.refilled = 4;
        p.unchanged = 0;
      },
      /2026-02-12 is in the file and is no longer planned/,
    ],
  ])(
    'refuses a plan with %s, with no backup and no write',
    async (_name, edit, message) => {
      await seedWorld();
      const plan = await dryRun();
      const handEdited = edited(plan.planFile, edit);
      const backup = path('backup.json');
      const before = await snapshot();

      const failure = apply(handEdited, backup);

      await expect(failure).rejects.toThrow(
        /A fresh dry run is not the plan[\s\S]*Nothing was written/,
      );
      await expect(failure).rejects.toThrow(message);

      expect(existsSync(backup)).toBe(false);
      expect(await snapshot()).toEqual(before);
      expect(transactions).toHaveLength(0);
    },
  );

  it('refuses when a training_features row changed since the dry run', async () => {
    await seedWorld();
    const plan = await dryRun();
    await db.query(
      `UPDATE training_features SET spy_etf_ncp_t1 = 1.00 WHERE date = '2026-02-11'`,
    );
    const backup = path('backup.json');

    await expect(apply(plan.planFile, backup)).rejects.toThrow(
      /2026-02-11: the stored values changed since the dry run \(spy_etf_ncp_t1 0\.00 then, 1\.00 now\)/,
    );

    expect(existsSync(backup)).toBe(false);
    expect(transactions).toHaveLength(0);
  });

  it('refuses when a flow_data row changed since the dry run', async () => {
    await seedWorld();
    const plan = await dryRun();
    await db.query(
      `UPDATE flow_data SET ncp = 101.00 WHERE date = '2026-02-11' AND source = '${SPY}' AND timestamp = '2026-02-11T15:00:00Z'`,
    );
    const backup = path('backup.json');

    await expect(apply(plan.planFile, backup)).rejects.toThrow(
      /2026-02-11: the new values differ from the file.s \(spy_etf_ncp_t1 100\.50 then, 101\.00 now\)/,
    );

    expect(existsSync(backup)).toBe(false);
    expect(transactions).toHaveLength(0);
  });

  it('refuses a second apply of the same plan, naming the rows already written, and writes no backup', async () => {
    await seedWorld();
    const { plan } = await repaired();
    const backup = path('backup.json');
    transactions.length = 0;

    await expect(apply(plan.planFile, backup)).rejects.toThrow(
      /2026-02-11 is in the file and is no longer planned[\s\S]*applied already/,
    );

    expect(existsSync(backup)).toBe(false);
    expect(transactions).toHaveLength(0);
  });

  it('writes nothing and no backup for a plan with no rows', async () => {
    await seedWorld();
    await repaired();
    const plan = await dryRun();
    const backup = path('backup.json');
    transactions.length = 0;

    const result = await apply(plan.planFile, backup);

    expect(result).toMatchObject({ planned: 0, written: 0, backupFile: null });
    expect(existsSync(backup)).toBe(false);
    expect(transactions).toHaveLength(0);
  });

  describe('when the update does not go through', () => {
    it('rolls back and says so when a row changes between the check and the write', async () => {
      await seedWorld();
      const plan = await dryRun();
      const backup = path('backup.json');
      // After the fresh read, before the transaction: another writer.
      hooks.push({
        match: /^DO \$etf_features\$/,
        run: async (query) => {
          await query(
            `UPDATE training_features SET spy_etf_ncp_t1 = 1.00 WHERE date = '2026-02-11'`,
          );
        },
      });

      const failure = apply(plan.planFile, backup);

      await expect(failure).rejects.toThrow(
        /ETF features update: expected 3 rows, updated 2, rolled back/,
      );
      await expect(failure).rejects.toThrow(
        /state is unknown: of the 3 planned rows, 2 hold the values read before, 0 hold the planned values and 1 hold others/,
      );
      // Nothing of the update remains: only the other writer's change.
      const now = await stored();
      expect(now['2026-02-11']).toEqual({
        ...ORIGINAL['2026-02-11'],
        spy_etf_ncp_t1: '1.00',
      });
      expect(now['2026-02-13']).toEqual(ORIGINAL['2026-02-13']);
      expect(now['2026-02-17']).toEqual(ORIGINAL['2026-02-17']);
      // The backup was written first and is named.
      expect(existsSync(backup)).toBe(true);
    });

    it('says it rolled back, naming the backup, when the transaction fails before it commits', async () => {
      await seedWorld();
      const plan = await dryRun();
      const backup = path('backup.json');
      failWhen = (text) =>
        text.startsWith('DO $etf_features$')
          ? new Error('link went down')
          : null;
      const before = await stored();

      const failure = apply(plan.planFile, backup);

      await expect(failure).rejects.toThrow(
        /link went down\. The update rolled back: all 3 rows still hold the values the dry run read/,
      );
      await expect(failure).rejects.toThrow(backup);
      expect(await stored()).toEqual(before);
    });

    it('says it COMMITTED, keeping the backup, when the answer is lost after the commit', async () => {
      await seedWorld();
      const plan = await dryRun();
      const backup = path('backup.json');
      failAfterCommit = (text) =>
        text.startsWith('DO $etf_features$')
          ? new Error('link went down')
          : null;

      const failure = apply(plan.planFile, backup);

      await expect(failure).rejects.toThrow(
        /link went down\. The update COMMITTED: all 3 rows now hold the planned values/,
      );
      await expect(failure).rejects.toThrow(
        /only copy of the values they held before/,
      );
      expect(await stored()).toEqual(REPAIRED);
      expect(existsSync(backup)).toBe(true);
    });

    it('says the state is unknown when the rows cannot be read again', async () => {
      await seedWorld();
      const plan = await dryRun();
      const backup = path('backup.json');
      failWhen = (text) => {
        if (text.startsWith('DO $etf_features$'))
          return new Error('link went down');
        return text.includes('date = ANY') ? new Error('still down') : null;
      };

      const failure = apply(plan.planFile, backup);

      await expect(failure).rejects.toThrow(
        /link went down\. The state is unknown: reading the rows again failed \(still down\)/,
      );
      await expect(failure).rejects.toThrow(backup);
    });
  });
});

// ── Chunking ────────────────────────────────────────────────────────────────

describe('a range of more than one block', () => {
  /** 1203 rows, one per day from 2023-01-01, each holding 0 and 5 and nothing to compute them from. */
  async function seedBig(): Promise<void> {
    await db.query(
      `INSERT INTO training_features (date, spy_etf_ncp_t1, spy_etf_npp_t2)
       SELECT d::date, 0, 5 FROM generate_series('2023-01-01'::date, '2026-04-17'::date, interval '1 day') AS d`,
    );
  }

  const bigDryRun = () => dryRun({ from: '2023-01-01', until: '2026-04-17' });

  it('writes 500 rows to a block, all blocks in one transaction, and undoes them the same way', async () => {
    await seedBig();
    const before = await snapshot();
    const plan = await bigDryRun();
    const backup = path('backup.json');

    const result = await apply(plan.planFile, backup);

    expect(WRITE_CHUNK).toBe(500);
    expect(result).toMatchObject({ planned: 1203, written: 1203 });
    expect(transactions).toHaveLength(1);
    const blocks = transactions[0] ?? [];
    expect(
      blocks.map((b) => (b.match(/'\d{4}-\d{2}-\d{2}'/g) ?? []).length),
    ).toEqual([500, 500, 203]);
    expect(
      (
        await db.query(
          `SELECT count(*)::int AS n FROM training_features WHERE spy_etf_ncp_t1 IS NULL AND spy_etf_npp_t2 IS NULL`,
        )
      ).rows,
    ).toEqual([{ n: 1203 }]);

    transactions.length = 0;
    const undone = await undo(backup);

    expect(undone).toMatchObject({
      rows: 1203,
      restored: 1203,
      changedSince: [],
    });
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toHaveLength(3);
    expect(await snapshot()).toEqual(before);
  });

  it('rolls every block back when the last block finds a row changed', async () => {
    await seedBig();
    const plan = await bigDryRun();
    const backup = path('backup.json');
    // The last day belongs to the third block: the first two would have written.
    hooks.push({
      match: /^DO \$etf_features\$/,
      run: async (query) => {
        await query(
          `UPDATE training_features SET spy_etf_ncp_t1 = 1.00 WHERE date = '2026-04-17'`,
        );
      },
    });

    await expect(apply(plan.planFile, backup)).rejects.toThrow(
      /expected 203 rows, updated 202, rolled back/,
    );

    expect(
      (
        await db.query(
          `SELECT count(*)::int AS n FROM training_features WHERE spy_etf_ncp_t1 IS NULL`,
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    expect(transactions[0]).toHaveLength(3);
  });
});

// ── Undo ────────────────────────────────────────────────────────────────────

describe('undo', () => {
  it('writes the stored values back, in one transaction, and touches nothing else', async () => {
    await seedWorld();
    const before = await snapshot();
    const { backup } = await repaired();
    transactions.length = 0;

    const result = await undo(backup);

    expect(result).toMatchObject({
      apply: true,
      database: DATABASE,
      rows: 3,
      restored: 3,
      changedSince: [],
    });
    expect(exitCodeOfUndo(result)).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(transactions).toHaveLength(1);
  });

  it('leaves a row changed since the apply alone and lists it', async () => {
    await seedWorld();
    const { backup } = await repaired();
    await db.query(
      `UPDATE training_features SET spy_etf_ncp_t1 = 7.77 WHERE date = '2026-02-13'`,
    );

    const result = await undo(backup);

    expect(result).toMatchObject({
      rows: 3,
      restored: 2,
      changedSince: ['2026-02-13'],
    });
    expect(exitCodeOfUndo(result)).toBe(1);
    const now = await stored();
    expect(now['2026-02-11']).toEqual(ORIGINAL['2026-02-11']);
    expect(now['2026-02-17']).toEqual(ORIGINAL['2026-02-17']);
    expect(now['2026-02-13']).toEqual({
      ...REPAIRED['2026-02-13'],
      spy_etf_ncp_t1: '7.77',
    });
  });

  it('restores nothing the second time, and lists every row', async () => {
    await seedWorld();
    const { backup } = await repaired();
    await undo(backup);

    const again = await undo(backup);

    expect(again).toMatchObject({
      rows: 3,
      restored: 0,
      changedSince: ['2026-02-11', '2026-02-13', '2026-02-17'],
    });
    expect(exitCodeOfUndo(again)).toBe(1);
    expect(await stored()).toEqual(ORIGINAL);
  });

  it('only counts without --apply, and does not touch the database', async () => {
    await seedWorld();
    const { backup } = await repaired();
    getDbSpy.mockClear();
    const before = await snapshot();

    const result = await undo(backup, false);

    expect(result).toMatchObject({
      apply: false,
      rows: 3,
      restored: 0,
      changedSince: [],
    });
    expect(exitCodeOfUndo(result)).toBe(0);
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a backup written for another database, counting or not, before any query', async () => {
    await seedWorld();
    const { backup } = await repaired();
    process.env.DATABASE_URL = OTHER_URL;
    getDbSpy.mockClear();

    const different =
      /was written for the database ep-test\.neon\.tech\/neondb, and DATABASE_URL names a different database/;
    await expect(undo(backup, false)).rejects.toThrow(different);
    await expect(undo(backup)).rejects.toThrow(different);

    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it.each<[string, (backup: Json) => void]>([
    [
      'a row cut from the file',
      (b) => {
        b.rows.pop();
      },
    ],
    [
      'an extra key',
      (b) => {
        b.extra = 1;
      },
    ],
    [
      'a cell that is not a cell',
      (b) => {
        rowOf(b, 0).before.spy_etf_ncp_t1 = '1e9';
      },
    ],
  ])('refuses a backup with %s, before any query', async (_name, edit) => {
    await seedWorld();
    const { backup } = await repaired();
    getDbSpy.mockClear();

    await expect(undo(edited(backup, edit))).rejects.toThrow(
      /is not a backup this script wrote/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
  });

  describe('when the undo does not go through', () => {
    it('says it rolled back, or changed nothing, when the transaction fails before it commits', async () => {
      await seedWorld();
      const { backup } = await repaired();
      failWhen = (text) =>
        text.startsWith('UPDATE training_features')
          ? new Error('link went down')
          : null;

      const failure = undo(backup);

      await expect(failure).rejects.toThrow(
        /link went down\. The undo rolled back, or changed nothing: no row holds the backup's values \(3 still hold the repaired values/,
      );
      expect(await stored()).toEqual(REPAIRED);
    });

    it('says it COMMITTED when the answer is lost after the commit', async () => {
      await seedWorld();
      const { backup } = await repaired();
      failAfterCommit = (text) =>
        text.startsWith('UPDATE training_features')
          ? new Error('link went down')
          : null;

      await expect(undo(backup)).rejects.toThrow(
        /link went down\. The undo COMMITTED: all 3 rows now hold the backup's values/,
      );
      expect(await stored()).toEqual(ORIGINAL);
    });

    it('says the state is unknown when the rows cannot be read again', async () => {
      await seedWorld();
      const { backup } = await repaired();
      failWhen = (text) => {
        if (text.startsWith('UPDATE training_features'))
          return new Error('link went down');
        return text.includes('date = ANY') ? new Error('still down') : null;
      };

      await expect(undo(backup)).rejects.toThrow(
        /link went down\. The state is unknown: reading the rows again failed \(still down\)/,
      );
    });
  });
});

// ── The hour guards ─────────────────────────────────────────────────────────

describe('the hour guards', () => {
  const MARKET_HOURS = /Refusing to run 08:15–15:30 CT on a weekday/;

  it.each([
    ['a dry run', () => dryRun({ allowNight: true })],
    [
      'an apply',
      () =>
        runApply({ planFile: 'p.json', backupOut: 'b.json', allowNight: true }),
    ],
    [
      'an undo',
      () => runUndo({ file: 'b.json', apply: false, allowNight: true }),
    ],
  ])(
    'refuses %s on a weekday between 08:15 and 15:30 CT, even with --allow-night, before any query',
    async (_name, run) => {
      vi.setSystemTime(new Date(TEN_AM_CT));

      await expect(run()).rejects.toThrow(MARKET_HOURS);

      expect(getDbSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a dry run', () => dryRun()],
    [
      'an apply',
      () =>
        runApply({
          planFile: 'p.json',
          backupOut: 'b.json',
          allowNight: false,
        }),
    ],
    [
      'an undo',
      () => runUndo({ file: 'b.json', apply: false, allowNight: false }),
    ],
  ])(
    'refuses %s between 18:00 and 05:00 CT unless --allow-night is given, and names the flag',
    async (_name, run) => {
      vi.setSystemTime(new Date(TEN_PM_CT));

      await expect(run()).rejects.toThrow(
        /Neon sleeps overnight[\s\S]*--allow-night/,
      );

      expect(getDbSpy).not.toHaveBeenCalled();
    },
  );

  it('runs a dry run at night with --allow-night', async () => {
    await seedWorld();
    vi.setSystemTime(new Date(TEN_PM_CT));

    const { plan } = await dryRun({ allowNight: true });

    expect(plan.refilled).toBe(3);
  });

  it('runs on a Saturday morning, when no cron is running', async () => {
    await seedWorld();
    vi.setSystemTime(new Date(SATURDAY_TEN_AM_CT));

    const { plan } = await dryRun();

    expect(plan.refilled).toBe(3);
  });
});
