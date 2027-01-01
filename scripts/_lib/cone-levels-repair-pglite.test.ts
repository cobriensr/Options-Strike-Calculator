// @vitest-environment node

/**
 * REAL-SQL test for the cone_levels repair (scripts/repair-cone-levels.ts ->
 * ./cone-levels-repair.ts).
 *
 * cone-levels-repair.test.ts covers the pure plan. This runs every read and
 * write on pglite (Postgres in WASM), with `cone_levels` (migration #138) and
 * `cone_breach_events` (#139) built from the real migrations, so the column
 * types and the UNIQUE (date, direction) are the production ones. One module
 * boundary is replaced: `getDb()` returns a neon-shaped client over pglite,
 * whose `transaction` runs its queries in one pglite transaction, so a
 * rolled-back transaction is really rolled back. No database or network is
 * reached; the plan and backup files go to a temp directory.
 *
 * The stored table (all five rows hold the old half-width cone):
 *
 *   2026-08-25  stale marks (parity error 26.07), no breach events
 *   2026-10-19  stale marks (45.32), an upper and a lower breach event
 *   2026-11-13  already at the full width: no write
 *   2026-11-24  K 7195, C 20.25, P 21.00: 7174.00 to 7215.25 becomes 7153.75 to 7236.25
 *   2026-11-27  K 7265, C 24.90, P 25.75: 7239.25 to 7289.90 becomes 7214.35 to 7315.65,
 *               with an upper breach event of its own, which no run touches
 */

import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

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

import { databaseOf } from './db-host.js';
import {
  exitCodeOf,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  runRepair,
  runUndo,
  type RunOptions,
} from './cone-levels-repair.js';
import { exitCodeOfUndo } from './repair-files.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_DATABASE = 'ep-other.neon.tech/neondb';

/** A query a hook may run: inside the transaction when the statement is in one. */
type Query = (text: string, params?: unknown[]) => Promise<unknown>;
interface LazyQuery {
  text: string;
  params: unknown[];
}

let db: PGlite;
let dir: string;
const env = { ...process.env };
/** Rejects a statement whose SQL text and call number it matches. */
let failWhen: ((text: string, n: number) => Error | null) | null = null;
/** Runs once, just before the first statement its pattern matches. */
let hooks: Array<{ match: RegExp; run: (query: Query) => Promise<void> }> = [];
const statements: string[] = [];
/** The date count of each UPDATE, from its dates array. */
const updateSizes: number[] = [];
/** How many queries each `transaction` call held. */
const transactionSizes: number[] = [];

beforeAll(async () => {
  db = await PGlite.create();
  await applyMigration(db, 138);
  await applyMigration(db, 139);
  const check = (text: string): void => {
    statements.push(text);
    const error = failWhen?.(text, statements.length) ?? null;
    if (error) throw error;
  };
  const trigger = async (text: string, query: Query): Promise<void> => {
    const at = hooks.findIndex((h) => h.match.test(text));
    if (at < 0) return;
    const [hook] = hooks.splice(at, 1);
    await hook?.run(query);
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
      await trigger(text, (t, p) => db.query(t, p));
      return (await db.query(text, params)).rows;
    },
    transaction: (queries: LazyQuery[] | ((t: typeof txn) => LazyQuery[])) => {
      const list = typeof queries === 'function' ? queries(txn) : queries;
      transactionSizes.push(list.length);
      return db.transaction(async (tx) => {
        const results: unknown[][] = [];
        for (const q of list) {
          check(q.text);
          if (/UPDATE cone_levels/.test(q.text)) {
            updateSizes.push((q.params[0] as unknown[]).length);
          }
          await trigger(q.text, (t, p) => tx.query(t, p));
          results.push((await tx.query(q.text, q.params)).rows);
        }
        return results;
      });
    },
  };
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec('TRUNCATE cone_levels, cone_breach_events');
  dir = mkdtempSync(join(tmpdir(), 'cone-levels-repair-pglite-'));
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  hooks = [];
  statements.length = 0;
  updateSizes.length = 0;
  transactionSizes.length = 0;
  getDbSpy.mockClear();
});

afterEach(() => {
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

// ── The stored tables ───────────────────────────────────────────────────────

interface ConeSeed {
  date: string;
  spot: string;
  atm: number;
  call: string;
  put: string;
  upper: string;
  lower: string;
  width: string;
  asym: string;
  calcTime: string;
  insertedAt: string;
}

const ROWS: readonly ConeSeed[] = [
  {
    date: '2026-08-25',
    spot: '6450.07',
    atm: 6450,
    call: '12.0000',
    put: '38.0000',
    upper: '6462.00',
    lower: '6412.00',
    width: '50.00',
    asym: '26.00',
    calcTime: '2026-08-25 13:32:20.111111+00',
    insertedAt: '2026-08-25 13:32:21.000001+00',
  },
  {
    date: '2026-10-19',
    spot: '7705.52',
    atm: 7705,
    call: '10.7000',
    put: '55.5000',
    upper: '7715.70',
    lower: '7649.50',
    width: '66.20',
    asym: '44.80',
    calcTime: '2026-10-19 13:32:21.123456+00',
    insertedAt: '2026-10-19 13:32:22.654321+00',
  },
  {
    date: '2026-11-13',
    spot: '7241.60',
    atm: 7240,
    call: '30.0000',
    put: '28.5000',
    upper: '7298.50',
    lower: '7181.50',
    width: '117.00',
    asym: '-1.50',
    calcTime: '2026-11-13 14:32:19.000000+00',
    insertedAt: '2026-11-13 14:32:20.000000+00',
  },
  {
    date: '2026-11-24',
    spot: '7194.40',
    atm: 7195,
    call: '20.2500',
    put: '21.0000',
    upper: '7215.25',
    lower: '7174.00',
    width: '41.25',
    asym: '0.75',
    calcTime: '2026-11-24 14:32:18.500000+00',
    insertedAt: '2026-11-24 14:32:19.000000+00',
  },
  {
    date: '2026-11-27',
    spot: '7264.40',
    atm: 7265,
    call: '24.9000',
    put: '25.7500',
    upper: '7289.90',
    lower: '7239.25',
    width: '50.65',
    asym: '0.85',
    calcTime: '2026-11-27 14:32:21.123456+00',
    insertedAt: '2026-11-27 14:32:22.000001+00',
  },
];

interface EventSeed {
  id: number;
  date: string;
  direction: 'upper' | 'lower';
  breachTime: string;
  spot: string;
  bound: string;
  pts: string;
  insertedAt: string;
}

const EVENTS: readonly EventSeed[] = [
  {
    id: 41,
    date: '2026-10-19',
    direction: 'upper',
    breachTime: '2026-10-19 15:01:00+00',
    spot: '7720.10',
    bound: '7715.70',
    pts: '4.40',
    insertedAt: '2026-10-19 15:01:05.250000+00',
  },
  {
    id: 42,
    date: '2026-10-19',
    direction: 'lower',
    breachTime: '2026-10-19 18:44:00+00',
    spot: '7640.00',
    bound: '7649.50',
    pts: '9.50',
    insertedAt: '2026-10-19 18:44:03.000000+00',
  },
  {
    id: 43,
    date: '2026-11-27',
    direction: 'upper',
    breachTime: '2026-11-27 16:30:00+00',
    spot: '7295.00',
    bound: '7289.90',
    pts: '5.10',
    insertedAt: '2026-11-27 16:30:04.000000+00',
  },
];

async function seed(): Promise<void> {
  for (const r of ROWS) {
    await db.query(
      `INSERT INTO cone_levels (date, calc_time, spot_at_calc, atm_strike,
                                call_premium, put_premium, cone_upper, cone_lower,
                                cone_width, asymmetry_pts, inserted_at)
       VALUES ($1::date, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)`,
      [
        r.date,
        r.calcTime,
        r.spot,
        r.atm,
        r.call,
        r.put,
        r.upper,
        r.lower,
        r.width,
        r.asym,
        r.insertedAt,
      ],
    );
  }
  for (const e of EVENTS) {
    await db.query(
      `INSERT INTO cone_breach_events (id, date, direction, breach_time,
                                       spot_at_breach, cone_bound_at_breach,
                                       pts_past_bound, inserted_at)
       VALUES ($1, $2::date, $3, $4::timestamptz, $5, $6, $7, $8::timestamptz)`,
      [
        e.id,
        e.date,
        e.direction,
        e.breachTime,
        e.spot,
        e.bound,
        e.pts,
        e.insertedAt,
      ],
    );
  }
}

/** The table as text, every column, by date. */
async function table(): Promise<Record<string, Record<string, string>>> {
  const { rows } = await db.query<Record<string, string>>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, calc_time::text AS calc_time,
            spot_at_calc::text AS spot_at_calc, atm_strike::text AS atm_strike,
            call_premium::text AS call_premium, put_premium::text AS put_premium,
            cone_upper::text AS cone_upper, cone_lower::text AS cone_lower,
            cone_width::text AS cone_width, asymmetry_pts::text AS asymmetry_pts,
            inserted_at::text AS inserted_at
       FROM cone_levels ORDER BY date`,
  );
  return Object.fromEntries(rows.map((r) => [r.date, r]));
}

/** The events as text, every column, by id. */
async function events(): Promise<Array<Record<string, string>>> {
  const { rows } = await db.query<Record<string, string>>(
    `SELECT id::text AS id, to_char(date, 'YYYY-MM-DD') AS date, direction,
            breach_time::text AS breach_time, spot_at_breach::text AS spot_at_breach,
            cone_bound_at_breach::text AS cone_bound_at_breach,
            pts_past_bound::text AS pts_past_bound, inserted_at::text AS inserted_at
       FROM cone_breach_events ORDER BY id`,
  );
  return rows;
}

const BOUNDS = ['cone_upper', 'cone_lower', 'cone_width'] as const;
/** The three bounds of a stored date. */
const boundsOf = (
  t: Record<string, Record<string, string>>,
  date: string,
): string[] => BOUNDS.map((k) => t[date]?.[k] ?? 'missing');

/** What the full-width repair writes, by hand (see the header). */
const REPAIRED: Record<string, string[]> = {
  '2026-11-24': ['7236.25', '7153.75', '82.50'],
  '2026-11-27': ['7315.65', '7214.35', '101.30'],
};

function options(over: Partial<RunOptions> = {}): RunOptions {
  return {
    date: null,
    since: null,
    until: null,
    stale: 'skip',
    apply: false,
    planFile: null,
    all: false,
    backupDir: dir,
    ...over,
  };
}

/** A dry run: its plan file, and the result. */
async function dryRun(over: Partial<RunOptions> = {}) {
  const result = await runRepair(options(over));
  return { result, planFile: result.planFile as string };
}

const files = (prefix: string): string[] =>
  readdirSync(dir).filter((f) => f.startsWith(prefix));

const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

// ── The dry run ─────────────────────────────────────────────────────────────

describe('a dry run', () => {
  it('plans the two old rows, finds one right and two stale, and writes only the plan file', async () => {
    await seed();
    const before = await table();
    const eventsBefore = await events();

    const { result, planFile } = await dryRun();

    expect(await table()).toEqual(before);
    expect(await events()).toEqual(eventsBefore);
    expect(result.apply).toBe(false);
    expect(result.database).toBe(DATABASE);
    expect(result.plan.dates.map((d) => [d.date, d.status])).toEqual([
      ['2026-08-25', 'stale'],
      ['2026-10-19', 'stale'],
      ['2026-11-13', 'right'],
      ['2026-11-24', 'change'],
      ['2026-11-27', 'change'],
    ]);
    expect(result.plan.dates.map((d) => d.parityErrPts)).toEqual([
      26.07, 45.32, 0.1, 0.15, 0.25,
    ]);
    expect(readdirSync(dir)).toEqual([planFile.split(/[\\/]/).at(-1)]);
    const plan = json(planFile);
    expect(plan.database).toBe(DATABASE);
    expect(plan.stale).toBe('skip');
    expect(plan.scope).toEqual({ date: null, since: null, until: null });
    expect(plan.updates.map((u: { date: string }) => u.date)).toEqual([
      '2026-11-24',
      '2026-11-27',
    ]);
    expect(plan.deletes).toEqual([]);
    // Only reads: the dry run wrote nothing to the database.
    expect(statements.every((s) => /^\s*SELECT/.test(s))).toBe(true);
  });

  it('plans the same two rows to delete under --stale=delete, with the events it would take', async () => {
    await seed();

    const { result, planFile } = await dryRun({ stale: 'delete' });

    const plan = json(planFile);
    expect(plan.stale).toBe('delete');
    expect(
      plan.deletes.map((d: { row: { date: string } }) => d.row.date),
    ).toEqual(['2026-08-25', '2026-10-19']);
    expect(
      plan.deletes.map((d: { events: Array<{ id: string }> }) =>
        d.events.map((e) => e.id),
      ),
    ).toEqual([[], ['42', '41']]); // by direction: lower, then upper
    // The 11-27 event belongs to a row that is repaired, not deleted.
    expect(JSON.stringify(plan)).not.toContain('"id":"43"');
    const text = formatReport(result);
    expect(text).toContain('  2026-10-19  STALE: delete  parity error 45.32');
    expect(text).toContain('2 breach events lower+upper');
  });

  it('prints the counts, every changed value and the stale rows', async () => {
    await seed();

    const { result } = await dryRun();

    const text = formatReport(result);
    expect(text).toContain('cone_levels rows read: 5');
    expect(text).toContain('Planned: 2 dates to write');
    expect(text).toContain('    cone_upper: 7289.90 -> 7315.65');
    expect(text).toContain('    cone_lower: 7174.00 -> 7153.75');
    expect(text).toContain('    cone_width: 41.25 -> 82.50');
    expect(text).toContain('  2026-08-25  STALE: skip  parity error 26.07');
    expect(text).toContain('These rows are left as they are.');
  });

  it('names its plan and backup files by absolute path, a relative --backup-dir included', async () => {
    await seed();
    // `--backup-dir plans`, run from `dir`: the files go to <dir>/plans, and
    // every report and error says where, not "plans/...".
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const { result, planFile } = await dryRun({ backupDir: 'plans' });
      // `--plan plans/<file>` as typed: relative to the working directory.
      const typed = join('plans', planFile.split(/[\\/]/).at(-1) ?? '');
      const checked = await runRepair(
        options({ backupDir: 'plans', planFile: typed }),
      );
      const applied = await runRepair(
        options({
          backupDir: 'plans',
          apply: true,
          planFile: typed,
          all: true,
        }),
      );

      expect(isAbsolute(planFile)).toBe(true);
      expect(planFile).toBe(
        join(dir, 'plans', planFile.split(/[\\/]/).at(-1) ?? ''),
      );
      expect(readdirSync(join(dir, 'plans'))).toHaveLength(2);
      expect(formatReport(result)).toContain(`Plan file: ${planFile}`);
      // The check and the apply name the file they read by its absolute path,
      // not as it was typed.
      expect(checked.planFile).toBe(planFile);
      expect(formatReport(checked)).toContain(`Plan file: ${planFile}`);
      expect(applied.planFile).toBe(planFile);
      expect(formatReport(applied)).toContain(`Plan file: ${planFile}`);
      expect(isAbsolute(applied.backupFile ?? '')).toBe(true);
      expect(formatApplyReport(applied.applied!)).toContain(
        `Backup: ${applied.backupFile}`,
      );
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('prints absolute paths in a refusal that names a plan file, however it was given', async () => {
    await seed();
    const { planFile } = await dryRun();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const relative = planFile.slice(dir.length + 1);

      await expect(
        runRepair(options({ apply: true, planFile: relative })),
      ).rejects.toThrow(`${planFile} covers more than one date (all)`);
      const bogus = join(dir, 'bogus.json');
      writeFileSync(bogus, '{"updates":[]}');
      await expect(
        runRepair(options({ planFile: 'bogus.json' })),
      ).rejects.toThrow(`${bogus} is not a dry-run plan this script wrote`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('narrows to one date with --date, and to a range with --since and --until', async () => {
    await seed();

    const one = await dryRun({ date: '2026-11-24' });
    const range = await dryRun({ since: '2026-11-13', until: '2026-11-24' });

    expect(one.result.plan.dates.map((d) => d.date)).toEqual(['2026-11-24']);
    expect(one.planFile).toContain('dry-run-2026-11-24-');
    expect(range.result.plan.dates.map((d) => d.date)).toEqual([
      '2026-11-13',
      '2026-11-24',
    ]);
    expect(range.planFile).toContain('dry-run-2026-11-13..2026-11-24-');
  });

  it('says so, and writes no plan file, when there is no row in the range', async () => {
    await seed();

    await expect(dryRun({ date: '2026-12-01' })).rejects.toThrow(
      /no cone_levels rows in that range/,
    );
    expect(files('dry-run')).toEqual([]);
  });

  it('stops before anything is written when an input is not a number', async () => {
    await seed();
    await db.query(
      `UPDATE cone_levels SET call_premium = 'NaN' WHERE date = '2026-11-24'`,
    );
    const before = await table();

    await expect(dryRun()).rejects.toThrow(
      /2026-11-24: call_premium "NaN" is not a number\. Nothing was written to the database/,
    );

    expect(await table()).toEqual(before);
    expect(files('dry-run')).toEqual([]);
  });
});

// ── Applying ────────────────────────────────────────────────────────────────

describe('an apply', () => {
  it('refuses a plan of every date without --all, before it reads the database', async () => {
    await seed();
    const { planFile } = await dryRun();
    getDbSpy.mockClear();
    const before = await table();

    await expect(runRepair(options({ apply: true, planFile }))).rejects.toThrow(
      /covers more than one date \(all\)\. Apply one date first/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(await table()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('writes one date without --all, only that date, with a backup', async () => {
    await seed();
    const before = await table();
    const { planFile } = await dryRun({ date: '2026-11-27' });

    const result = await runRepair(options({ apply: true, planFile }));

    expect(result.applied).toMatchObject({
      planned: 1,
      written: 1,
      changedSinceRead: [],
    });
    expect(exitCodeOf(result)).toBe(0);
    const after = await table();
    expect(boundsOf(after, '2026-11-27')).toEqual(REPAIRED['2026-11-27']);
    expect({ ...after, '2026-11-27': before['2026-11-27'] }).toEqual(before);
    expect(files('backup-2026-11-27')).toHaveLength(1);
  });

  it('takes --since and --until naming one date as one date: no --all needed', async () => {
    await seed();
    const one = await dryRun({ since: '2026-11-24', until: '2026-11-24' });
    const two = await dryRun({ since: '2026-11-24', until: '2026-11-27' });

    await expect(
      runRepair(options({ apply: true, planFile: two.planFile })),
    ).rejects.toThrow(/covers more than one date \(2026-11-24\.\.2026-11-27\)/);
    const result = await runRepair(
      options({ apply: true, planFile: one.planFile }),
    );

    expect(result.applied).toMatchObject({ planned: 1, written: 1 });
    expect(boundsOf(await table(), '2026-11-24')).toEqual(
      REPAIRED['2026-11-24'],
    );
  });

  it('writes every changed date exactly, leaves the rest, and records the backup', async () => {
    await seed();
    const before = await table();
    const eventsBefore = await events();
    const { planFile } = await dryRun();

    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied).toMatchObject({
      planned: 2,
      written: 2,
      changedSinceRead: [],
    });
    expect(exitCodeOf(result)).toBe(0);
    const after = await table();
    expect(boundsOf(after, '2026-11-24')).toEqual(REPAIRED['2026-11-24']);
    expect(boundsOf(after, '2026-11-27')).toEqual(REPAIRED['2026-11-27']);
    // Everything else stays: the right row, both stale rows, every other column.
    for (const date of ['2026-08-25', '2026-10-19', '2026-11-13']) {
      expect(after[date]).toEqual(before[date]);
    }
    // The repaired rows differ in the three bounds and in nothing else.
    const otherColumns = (row: Record<string, string> | undefined) =>
      Object.entries(row ?? {}).filter(
        ([name]) => !(BOUNDS as readonly string[]).includes(name),
      );
    for (const date of ['2026-11-24', '2026-11-27']) {
      expect(boundsOf(after, date)).toEqual(REPAIRED[date]);
      expect(otherColumns(after[date])).toEqual(otherColumns(before[date]));
    }
    expect(await events()).toEqual(eventsBefore);
    const [backup] = files('backup-all');
    const saved = json(join(dir, backup as string));
    expect(saved.database).toBe(DATABASE);
    expect(saved.updates.map((u: { date: string }) => u.date)).toEqual([
      '2026-11-24',
      '2026-11-27',
    ]);
    expect(saved.updates[1].before).toEqual({
      cone_upper: '7289.90',
      cone_lower: '7239.25',
      cone_width: '50.65',
    });
    expect(saved.deletes).toEqual([]);
    expect(formatApplyReport(result.applied!)).toContain(
      'Wrote 2 of 2 planned writes.',
    );
    expect(updateSizes).toEqual([2]);
    expect(transactionSizes).toEqual([1]);
  });

  it('writes nothing the second time: the same plan, and a fresh dry run, both plan 0', async () => {
    await seed();
    const { planFile } = await dryRun();
    await runRepair(options({ apply: true, planFile, all: true }));
    const written = await table();
    const backups = files('backup').length;

    // The reviewed plan again: every date it lists already holds its new values.
    const again = await runRepair(
      options({ apply: true, planFile, all: true }),
    );
    expect(again.applied).toEqual({
      backupFile: null,
      planned: 0,
      written: 0,
      changedSinceRead: [],
      // The two stale rows are left as they are, under --stale=skip.
      skipped: 2,
    });
    expect(exitCodeOf(again)).toBe(0);
    // Not "every date is already right": two were skipped, not right.
    expect(formatApplyReport(again.applied!)).toBe(
      'Nothing to write; 2 dates skipped (listed above).',
    );

    // What a failed apply's message tells the reader to run: the same command
    // without --apply and --all. Once the apply has committed it plans nothing.
    const checked = await runRepair(options({ planFile }));
    expect(checked.apply).toBe(false);
    expect(checked.plan.dates.filter((d) => d.status === 'change')).toEqual([]);

    const fresh = await dryRun();
    expect(
      fresh.result.plan.dates.filter((d) => d.status === 'change'),
    ).toEqual([]);
    expect(json(fresh.planFile).updates).toEqual([]);
    expect(await table()).toEqual(written);
    expect(files('backup')).toHaveLength(backups);
  });

  it('only checks the plan without --apply, and writes nothing', async () => {
    await seed();
    const { planFile } = await dryRun();
    const before = await table();

    const checked = await runRepair(options({ planFile }));

    expect(checked.apply).toBe(false);
    expect(checked.applied).toBeNull();
    expect(await table()).toEqual(before);
  });

  it('leaves both stale rows and their events as they are under --stale=skip', async () => {
    await seed();
    const { planFile } = await dryRun();
    const eventsBefore = await events();
    const before = await table();

    await runRepair(options({ apply: true, planFile, all: true }));

    const after = await table();
    expect(after['2026-08-25']).toEqual(before['2026-08-25']);
    expect(after['2026-10-19']).toEqual(before['2026-10-19']);
    expect(await events()).toEqual(eventsBefore);
  });
});

// ── Deleting the stale rows ─────────────────────────────────────────────────

describe('--stale=delete', () => {
  it('deletes both stale rows and the 2026-10-19 events, in one transaction, and nothing else', async () => {
    await seed();
    const before = await table();
    const { planFile } = await dryRun({ stale: 'delete' });

    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    // 2 bound updates, 2 rows, 2 events.
    expect(result.applied).toMatchObject({
      planned: 6,
      written: 6,
      changedSinceRead: [],
    });
    expect(exitCodeOf(result)).toBe(0);
    const after = await table();
    expect(Object.keys(after)).toEqual([
      '2026-11-13',
      '2026-11-24',
      '2026-11-27',
    ]);
    expect(after['2026-11-13']).toEqual(before['2026-11-13']);
    expect(boundsOf(after, '2026-11-24')).toEqual(REPAIRED['2026-11-24']);
    expect((await events()).map((e) => e.id)).toEqual(['43']);
    // The updates and the deletes are two statements of one transaction.
    expect(transactionSizes).toEqual([2]);
    const [backup] = files('backup-all');
    const saved = json(join(dir, backup as string));
    expect(saved.deletes).toHaveLength(2);
    expect(saved.deletes[1].row).toEqual(before['2026-10-19']);
    expect(saved.deletes[1].events.map((e: { id: string }) => e.id)).toEqual([
      '42',
      '41',
    ]);
    expect(formatApplyReport(result.applied!)).toContain(
      'Wrote 6 of 6 planned writes.',
    );
  });

  it('is undone exactly: every row, event id and timestamp back as it was', async () => {
    await seed();
    const before = await table();
    const eventsBefore = await events();
    const { planFile } = await dryRun({ stale: 'delete' });
    const applied = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    const undone = await runUndo({
      file: applied.backupFile as string,
      apply: true,
    });

    expect(undone).toMatchObject({
      rows: 6,
      restored: 6,
      changedSince: [],
      database: DATABASE,
    });
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(formatUndoReport(undone)).toBe('Restored 6 of 6 writes.');
    expect(await table()).toEqual(before);
    expect(await events()).toEqual(eventsBefore);
  });

  it('writes nothing the second time, and a second undo restores nothing and exits 1', async () => {
    await seed();
    const { planFile } = await dryRun({ stale: 'delete' });
    const applied = await runRepair(
      options({ apply: true, planFile, all: true }),
    );
    const written = await table();

    // The reviewed plan again: both rows are gone, and the dates it moved hold their new values.
    const again = await runRepair(
      options({ apply: true, planFile, all: true }),
    );
    expect(again.applied?.planned).toBe(0);
    expect(await table()).toEqual(written);

    await runUndo({ file: applied.backupFile as string, apply: true });
    const twice = await runUndo({
      file: applied.backupFile as string,
      apply: true,
    });
    expect(twice.restored).toBe(0);
    expect(twice.changedSince).toContain('2026-10-19 (row)');
    expect(exitCodeOfUndo(twice)).toBe(1);
  });

  it('keeps a row and its events when the row changed between the read and the write', async () => {
    await seed();
    const { planFile } = await dryRun({ stale: 'delete' });
    hooks.push({
      match: /DELETE FROM cone_levels/,
      run: async (query) => {
        await query(
          `UPDATE cone_levels SET put_premium = 54.0 WHERE date = '2026-10-19'`,
        );
      },
    });

    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    // 2 updates + the 08-25 row written; the 10-19 row and its two events are not.
    expect(result.applied).toMatchObject({ planned: 6, written: 3 });
    expect(result.applied?.changedSinceRead).toEqual([
      '2026-10-19 (row)',
      '2026-10-19 lower event 42',
      '2026-10-19 upper event 41',
    ]);
    expect(exitCodeOf(result)).toBe(1);
    expect(Object.keys(await table())).toContain('2026-10-19');
    expect(Object.keys(await table())).not.toContain('2026-08-25');
    // The events go with their row or not at all.
    expect((await events()).map((e) => e.id)).toEqual(['41', '42', '43']);
  });

  it('rolls everything back, the bound updates too, when the delete is rejected', async () => {
    await seed();
    const before = await table();
    const eventsBefore = await events();
    const { planFile } = await dryRun({ stale: 'delete' });
    failWhen = (text) =>
      /DELETE FROM cone_levels/.test(text)
        ? new Error('connection reset by peer')
        : null;

    await expect(
      runRepair(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(
      /connection reset by peer\. The apply's outcome is not known: its 6 planned writes are one transaction, which commits all of them or none, and this error does not say which/,
    );

    expect(await table()).toEqual(before);
    expect(await events()).toEqual(eventsBefore);
    expect(files('backup-all')).toHaveLength(1);
  });

  it('does not claim none was written when the outcome of the commit is unknown, and names an absolute backup path and the undo command', async () => {
    await seed();
    const { planFile } = await dryRun({ stale: 'delete' });
    failWhen = (text) =>
      /DELETE FROM cone_levels/.test(text)
        ? new Error('connection reset by peer')
        : null;

    const failure = await runRepair(
      options({ apply: true, planFile, all: true }),
    ).then(
      () => {
        throw new Error('the apply was expected to fail');
      },
      (err: unknown) => err as Error,
    );

    const message = failure.message;
    // What it must not say: the run cannot know the transaction rolled back.
    expect(message).not.toMatch(/none of them was made|did not complete/);
    // What it tells the owner to do instead.
    // `--all` only goes with `--apply`, so the check command drops both.
    expect(message).toContain(
      'Run the same command without --apply (and without --all, which only goes with --apply) to see: it plans nothing to write if the apply committed',
    );
    expect(message).toContain('Running the apply again is safe');
    const [backup] = files('backup-all');
    const backupPath = join(dir, backup as string);
    expect(isAbsolute(backupPath)).toBe(true);
    expect(message).toContain(`Backup: ${backupPath}.`);
    expect(message).toContain(`--undo-file "${backupPath}" --apply`);
  });

  it('refuses the plan when the events of a stale row changed since the dry run', async () => {
    await seed();
    const { planFile } = await dryRun({ stale: 'delete' });
    await db.query(
      `INSERT INTO cone_breach_events (id, date, direction, breach_time, spot_at_breach,
                                       cone_bound_at_breach, pts_past_bound)
       VALUES (99, '2026-08-25', 'upper', '2026-08-25 15:00:00+00', 6470, 6462, 8)`,
    );
    const before = await table();

    await expect(
      runRepair(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(
      /2026-08-25: its breach events changed since the dry run/,
    );

    expect(await table()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });
});

// ── The guards ──────────────────────────────────────────────────────────────

describe('what an apply refuses, and what it leaves alone', () => {
  it('refuses a plan when a stored date has changed since the dry run, and writes nothing', async () => {
    await seed();
    const { planFile } = await dryRun();
    await db.query(
      `UPDATE cone_levels SET cone_upper = 7300.00 WHERE date = '2026-11-27'`,
    );
    const before = await table();

    await expect(
      runRepair(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(
      /A fresh plan is not the plan in .*\n {2}2026-11-27: the stored values changed since the dry run \(cone_upper 7289\.90 then, 7300\.00 now\)/,
    );

    expect(await table()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('refuses a plan when a premium changed since the dry run, even if the new values would match', async () => {
    await seed();
    const { planFile } = await dryRun();
    await db.query(
      `UPDATE cone_levels SET spot_at_calc = 7264.50 WHERE date = '2026-11-27'`,
    );

    await expect(
      runRepair(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(
      /2026-11-27: the premiums, strike or spot it is computed from changed since the dry run/,
    );
  });

  it('writes no date that changes between the read and the write, and says so', async () => {
    await seed();
    const { planFile } = await dryRun();
    hooks.push({
      match: /UPDATE cone_levels/,
      run: async (query) => {
        await query(
          `UPDATE cone_levels SET cone_lower = 7000.00 WHERE date = '2026-11-24'`,
        );
      },
    });

    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied).toMatchObject({
      planned: 2,
      written: 1,
      changedSinceRead: ['2026-11-24'],
    });
    expect(exitCodeOf(result)).toBe(1);
    expect(formatApplyReport(result.applied!)).toContain(
      'Changed since the read, not written (1): 2026-11-24',
    );
    const after = await table();
    expect(after['2026-11-24']?.cone_lower).toBe('7000.00');
    expect(after['2026-11-24']?.cone_upper).toBe('7215.25');
    expect(boundsOf(after, '2026-11-27')).toEqual(REPAIRED['2026-11-27']);
  });

  it('writes no date whose premium changes between the read and the write', async () => {
    await seed();
    const { planFile } = await dryRun();
    hooks.push({
      match: /UPDATE cone_levels/,
      run: async (query) => {
        await query(
          `UPDATE cone_levels SET put_premium = 25.7600 WHERE date = '2026-11-27'`,
        );
      },
    });

    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied?.changedSinceRead).toEqual(['2026-11-27']);
    expect((await table())['2026-11-27']?.cone_upper).toBe('7289.90');
  });

  it('refuses a plan written for another database, naming only the one the file recorded', async () => {
    await seed();
    const { planFile } = await dryRun();
    writeFileSync(
      planFile,
      JSON.stringify({ ...json(planFile), database: OTHER_DATABASE }),
    );
    getDbSpy.mockClear();

    const attempt = runRepair(options({ apply: true, planFile, all: true }));

    await expect(attempt).rejects.toThrow(
      `was written for the database ${OTHER_DATABASE}, and DATABASE_URL names a different database`,
    );
    await expect(attempt).rejects.not.toThrow(/ep-test|pw-secret|owner/);
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses a plan that records no usable database, and a dry run when DATABASE_URL names none', async () => {
    await seed();
    const { planFile } = await dryRun();
    writeFileSync(
      planFile,
      JSON.stringify({
        ...json(planFile),
        database: '(DATABASE_URL missing or not a URL)',
      }),
    );
    getDbSpy.mockClear();

    await expect(
      runRepair(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(/records no usable database name/);

    delete process.env.DATABASE_URL;
    await expect(dryRun()).rejects.toThrow(
      'DATABASE_URL is missing or is not a usable database URL. Nothing was read or written.',
    );
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses to apply without a plan, and a plan file that is not one', async () => {
    await expect(runRepair(options({ apply: true }))).rejects.toThrow(
      /Refusing to apply without --plan/,
    );
    const bogus = join(dir, 'bogus.json');
    writeFileSync(bogus, '{"updates":[]}');

    await expect(runRepair(options({ planFile: bogus }))).rejects.toThrow(
      /is not a dry-run plan this script wrote/,
    );
  });

  it('refuses to write over an existing backup, before it writes to the database', async () => {
    await seed();
    const { planFile } = await dryRun({ date: '2026-11-27' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    try {
      writeFileSync(
        join(dir, 'backup-2026-11-27-2026-12-03T12-00-00.000Z.json'),
        'earlier run',
      );
      const before = await table();

      await expect(
        runRepair(options({ apply: true, planFile })),
      ).rejects.toThrow(
        /Refusing to overwrite .*backup-2026-11-27-.*Nothing was written to the database/,
      );

      expect(await table()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Size and failure ────────────────────────────────────────────────────────

/** `count` consecutive calendar dates from 2025-03-03. */
function manyDates(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(2025, 2, 3 + i)).toISOString().slice(0, 10),
  );
}

/** Rows in the old half-width form: K 5800, C = P = 10, spot at the strike. */
async function seedMany(count: number): Promise<void> {
  await db.query(
    `INSERT INTO cone_levels (date, calc_time, spot_at_calc, atm_strike, call_premium,
                              put_premium, cone_upper, cone_lower, cone_width, asymmetry_pts)
     SELECT d::date, d::timestamptz + interval '13 hours', 5800, 5800, 10, 10,
            5810, 5790, 20, 0
       FROM unnest($1::text[]) AS d`,
    [manyDates(count)],
  );
}

describe('many rows', () => {
  it('writes in statements of 500 dates, all in one transaction', async () => {
    await seedMany(501);
    const { planFile } = await dryRun();

    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied).toMatchObject({ planned: 501, written: 501 });
    expect(updateSizes).toEqual([500, 1]);
    expect(transactionSizes).toEqual([2]);
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM cone_levels WHERE cone_upper = 5820 AND cone_lower = 5780 AND cone_width = 40`,
    );
    expect(rows[0]?.n).toBe(501);
  });

  it('rolls every chunk back when the second is rejected, and names the backup and the undo command', async () => {
    await seedMany(501);
    const { planFile } = await dryRun();
    let updates = 0;
    failWhen = (text) => {
      if (!/UPDATE cone_levels/.test(text)) return null;
      updates += 1;
      return updates === 2 ? new Error('connection reset by peer') : null;
    };

    await expect(
      runRepair(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(
      /connection reset by peer\. The apply's outcome is not known: its 501 planned writes are one transaction/,
    );

    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM cone_levels WHERE cone_upper = 5810`,
    );
    expect(rows[0]?.n).toBe(501);
    expect(files('backup-all')).toHaveLength(1);
  });
});

describe('a database error on a read', () => {
  it('is reported as it is, and writes nothing', async () => {
    await seed();
    const before = await table();
    failWhen = (text) =>
      /^\s*SELECT/.test(text)
        ? new Error('permission denied for table cone_levels')
        : null;

    await expect(dryRun()).rejects.toThrow(
      'permission denied for table cone_levels',
    );

    expect(await table()).toEqual(before);
    expect(files('dry-run')).toEqual([]);
  });
});

// ── Undo ────────────────────────────────────────────────────────────────────

describe('an undo', () => {
  async function applied() {
    await seed();
    const { planFile } = await dryRun();
    return runRepair(options({ apply: true, planFile, all: true }));
  }

  it('counts what the backup holds without --apply, and writes nothing', async () => {
    const result = await applied();
    const written = await table();

    const counted = await runUndo({
      file: result.backupFile as string,
      apply: false,
    });

    expect(counted).toMatchObject({ apply: false, rows: 2, restored: 0 });
    expect(formatUndoReport(counted)).toMatch(/The backup holds 2 writes/);
    expect(await table()).toEqual(written);
  });

  it('puts the bounds back, and a second undo restores nothing', async () => {
    await seed();
    const before = await table();
    const { planFile } = await dryRun();
    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    const undone = await runUndo({
      file: result.backupFile as string,
      apply: true,
    });

    expect(undone).toMatchObject({ rows: 2, restored: 2, changedSince: [] });
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(await table()).toEqual(before);
    const twice = await runUndo({
      file: result.backupFile as string,
      apply: true,
    });
    expect(twice.restored).toBe(0);
    expect(twice.changedSince).toEqual(['2026-11-24', '2026-11-27']);
    expect(exitCodeOfUndo(twice)).toBe(1);
  });

  it('restores no date that changed since the repair', async () => {
    const result = await applied();
    await db.query(
      `UPDATE cone_levels SET cone_width = 1 WHERE date = '2026-11-24'`,
    );

    const undone = await runUndo({
      file: result.backupFile as string,
      apply: true,
    });

    expect(undone).toMatchObject({ restored: 1, changedSince: ['2026-11-24'] });
    expect(exitCodeOfUndo(undone)).toBe(1);
    const after = await table();
    expect(after['2026-11-24']?.cone_width).toBe('1.00');
    expect(boundsOf(after, '2026-11-27')).toEqual([
      '7289.90',
      '7239.25',
      '50.65',
    ]);
  });

  it('says the outcome of an undo is not known, and to run it again, when its write is rejected', async () => {
    const result = await applied();
    const written = await table();
    failWhen = (text) =>
      /UPDATE cone_levels/.test(text)
        ? new Error('connection reset by peer')
        : null;

    await expect(
      runUndo({ file: result.backupFile as string, apply: true }),
    ).rejects.toThrow(
      /connection reset by peer\. The undo's outcome is not known: its writes are one transaction, which commits all of them or none, and this error does not say which\. Run the same command again: each restore is guarded, so one that already happened is not repeated \(if the first run committed, this one restores 0\)\./,
    );

    expect(await table()).toEqual(written);
  });

  it('refuses a backup written for another database, before it connects', async () => {
    const result = await applied();
    const backup = json(result.backupFile as string);
    writeFileSync(
      result.backupFile as string,
      JSON.stringify({ ...backup, database: OTHER_DATABASE }),
    );
    getDbSpy.mockClear();

    await expect(
      runUndo({ file: result.backupFile as string, apply: true }),
    ).rejects.toThrow(`was written for the database ${OTHER_DATABASE}`);

    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses a file that is not a backup', async () => {
    const bogus = join(dir, 'bogus.json');
    writeFileSync(bogus, '{"updates":[]}');

    await expect(runUndo({ file: bogus, apply: true })).rejects.toThrow(
      /is not a backup this script wrote/,
    );
  });
});

describe('the database name', () => {
  it('is the one DATABASE_URL names, without its credentials', async () => {
    await seed();

    const { result } = await dryRun();

    expect(result.database).toBe(databaseOf(DATABASE_URL));
    expect(result.database).not.toContain('pw-secret');
  });

  it('is named by no run whose read failed: its error is the driver’s, with nothing added', async () => {
    await seed();
    failWhen = (text) =>
      /^\s*SELECT/.test(text) ? new Error('connection refused') : null;

    const failure = await dryRun().catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('connection refused');
    expect(String(failure)).not.toMatch(/ep-test|neondb|pw-secret|owner/);
  });
});
