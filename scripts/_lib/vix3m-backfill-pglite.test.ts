// @vitest-environment node

/**
 * REAL-SQL test for the VIX3M close backfill (scripts/backfill-vix3m-close.ts ->
 * ./vix3m-backfill.ts).
 *
 * vix3m-backfill.test.ts covers the pure plan. This runs every read and write on
 * pglite (Postgres in WASM), on the `outcomes` table the real `initDb()` builds
 * plus migration #215's column, so the column types and the unique date are the
 * production ones. Two module boundaries are replaced: the Neon driver
 * (`neon()` returns a client over pglite, whose `transaction` runs its queries in
 * one pglite transaction, so a rolled-back transaction is really rolled back)
 * and the global `fetch`, which answers the two Cboe files. No database or
 * network is reached; the plan and undo files go to a temp directory.
 *
 * The stored table, against Cboe's two files (VIX3M, then VIX):
 *
 *   2026-11-23  24.01, 24.80   no close stored
 *   2026-11-24  25.47, 26.36   no close stored (the hand-checked date)
 *   2026-11-25  26.29, 28.29   no close stored (the hand-checked date)
 *   2026-11-27  24.90, 26.10   no close stored
 *   2026-11-30  24.00, 25.00   no close stored, after the cut-off of most runs
 */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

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

vi.mock('@neondatabase/serverless', () => ({ neon: () => holder.sql }));

import { _resetDb, initDb } from '../../api/_lib/db.js';
import {
  exitCodeOf,
  exitCodeOfVerify,
  formatApplyReport,
  formatReport,
  runBackfill,
  runUndo,
  runVerify,
  VIX3M_URL,
  VIX_URL,
  type RunOptions,
  type RunResult,
} from './vix3m-backfill.js';
import { exitCodeOfUndo } from './repair-files.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_URL = 'postgres://owner:pw-secret@ep-other.neon.tech/neondb';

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
/** Every statement sent through `query` or `transaction` (not `initDb`'s). */
const statements: string[] = [];
/** The date count of each fill UPDATE, from its dates array. */
const updateSizes: number[] = [];
/** How many queries each `transaction` call held. */
const transactionSizes: number[] = [];

beforeAll(async () => {
  db = await PGlite.create();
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
  const tag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, i) => `${acc}$${i}${part}`);
    return (await db.query(text, values)).rows;
  };
  holder.sql = Object.assign(tag, {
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
          if (/SET vix3m_close = v\.close/.test(q.text)) {
            updateSizes.push((q.params[0] as unknown[]).length);
          }
          await trigger(q.text, (t, p) => tx.query(t, p));
          results.push((await tx.query(q.text, q.params)).rows);
        }
        return results;
      });
    },
  });
  process.env.DATABASE_URL = DATABASE_URL;
  _resetDb();
  await initDb();
  await applyMigration(db, 215);
}, 120_000);

afterAll(async () => {
  await db.close();
  _resetDb();
});

// ── Cboe, stubbed at fetch ──────────────────────────────────────────────────

function cboeCsv(rows: ReadonlyArray<readonly [string, number]>): string {
  const body = rows.map(([iso, close]) => {
    const [y, m, d] = iso.split('-');
    const f = (v: number): string => v.toFixed(6);
    return `${m}/${d}/${y},${f(close - 1)},${f(close + 1)},${f(close - 2)},${f(close)}`;
  });
  return ['DATE,OPEN,HIGH,LOW,CLOSE', ...body, ''].join('\n');
}

const VIX3M_ROWS: Array<readonly [string, number]> = [
  ['2026-11-23', 24.01],
  ['2026-11-24', 25.47],
  ['2026-11-25', 26.29],
  ['2026-11-27', 24.9],
  ['2026-11-30', 24.0],
];
const VIX_ROWS: Array<readonly [string, number]> = [
  ['2026-11-23', 24.8],
  ['2026-11-24', 26.36],
  ['2026-11-25', 28.29],
  ['2026-11-26', 28.29],
  ['2026-11-27', 26.1],
  ['2026-11-30', 25.0],
];

let fetchStub: ReturnType<typeof vi.fn>;
let vix3mFile = '';
let vixFile = '';
let vix3mStatus = 200;
/** Make the VIX3M answer a 200 whose body then fails to arrive. */
let vix3mBodyFails = false;

beforeEach(async () => {
  await db.exec('TRUNCATE outcomes RESTART IDENTITY');
  dir = mkdtempSync(join(tmpdir(), 'vix3m-backfill-pglite-'));
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  hooks = [];
  statements.length = 0;
  updateSizes.length = 0;
  transactionSizes.length = 0;
  vix3mFile = cboeCsv(VIX3M_ROWS);
  vixFile = cboeCsv(VIX_ROWS);
  vix3mStatus = 200;
  vix3mBodyFails = false;
  fetchStub = vi.fn((url: string) => {
    if (url === VIX3M_URL) {
      const body = vix3mBodyFails
        ? new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          })
        : vix3mFile;
      return Promise.resolve(new Response(body, { status: vix3mStatus }));
    }
    if (url === VIX_URL) return Promise.resolve(new Response(vixFile));
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  });
  vi.stubGlobal('fetch', fetchStub);
});

afterEach(() => {
  process.env = { ...env };
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

// ── The stored table ────────────────────────────────────────────────────────

type Seed = readonly [date: string, vix: string | null, vix3m?: string | null];

const FIVE: Seed[] = [
  ['2026-11-23', '24.80'],
  ['2026-11-24', '26.36'],
  ['2026-11-25', '28.29'],
  ['2026-11-27', '26.10'],
  ['2026-11-30', '25.00'],
];

async function seed(rows: readonly Seed[] = FIVE): Promise<void> {
  for (const [date, vix, vix3m] of rows) {
    await db.query(
      'INSERT INTO outcomes (date, vix_close, vix3m_close) VALUES ($1, $2, $3)',
      [date, vix, vix3m ?? null],
    );
  }
}

/** Date -> stored VIX3M close, as text: NULL stays null. */
async function closes(): Promise<Record<string, string | null>> {
  const res = await db.query<{ date: string; v: string | null }>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, vix3m_close::text AS v
       FROM outcomes ORDER BY date`,
  );
  return Object.fromEntries(res.rows.map((r) => [r.date, r.v]));
}

const writes = (): string[] => statements.filter((s) => /UPDATE/.test(s));

const files = (prefix: string): string[] =>
  readdirSync(dir).filter((f) => f.startsWith(prefix));

const THROUGH = '2026-11-27';

/** A run of the library with these options over the defaults. */
function run(over: Partial<RunOptions> = {}): Promise<RunResult> {
  return runBackfill({
    date: null,
    through: THROUGH,
    apply: false,
    planFile: null,
    all: false,
    backupDir: dir,
    ...over,
  });
}

/** Dry run, then apply the file it wrote. */
async function dryThenApply(
  scope: { date: string | null; through: string },
  over: Partial<RunOptions> = {},
): Promise<{ dry: RunResult; applied: RunResult }> {
  const dry = await run(scope);
  const applied = await run({
    apply: true,
    planFile: dry.planFile,
    all: scope.date === null,
    ...over,
  });
  return { dry, applied };
}

// ── The dry run ─────────────────────────────────────────────────────────────

describe('a dry run', () => {
  it('plans 11-24 as 25.47 and 11-25 as 26.29, writes a plan file and nothing to the database', async () => {
    await seed();

    const result = await run();

    expect(result.plan.fills).toEqual([
      { date: '2026-11-23', vix: '24.80', vix3m: '24.01' },
      { date: '2026-11-24', vix: '26.36', vix3m: '25.47' },
      { date: '2026-11-25', vix: '28.29', vix3m: '26.29' },
      { date: '2026-11-27', vix: '26.10', vix3m: '24.90' },
    ]);
    expect(result.apply).toBe(false);
    expect(result.applied).toBeNull();
    expect(exitCodeOf(result)).toBe(0);
    // The name comes from a run whose read succeeded.
    expect(result.database).toBe(DATABASE);
    expect(writes()).toEqual([]);
    expect(await closes()).toEqual({
      '2026-11-23': null,
      '2026-11-24': null,
      '2026-11-25': null,
      '2026-11-27': null,
      '2026-11-30': null,
    });
    // An absolute path that is the file written, holding no credential.
    expect(result.planFile && isAbsolute(result.planFile)).toBe(true);
    const text = readFileSync(result.planFile ?? '', 'utf8');
    const file = JSON.parse(text) as Record<string, unknown>;
    expect(file).toMatchObject({
      database: DATABASE,
      scope: { date: null, through: THROUGH },
      fills: result.plan.fills,
    });
    expect(text).not.toContain('pw-secret');
  });

  it('never touches a row after --through', async () => {
    await seed();

    const { applied } = await dryThenApply({
      date: null,
      through: '2026-11-25',
    });

    expect(applied.applied?.written).toBe(3);
    expect(await closes()).toEqual({
      '2026-11-23': '24.01',
      '2026-11-24': '25.47',
      '2026-11-25': '26.29',
      '2026-11-27': null,
      '2026-11-30': null,
    });
  });

  it('skips a date with no VIX to check or a VIX that does not line up, and fills the rest', async () => {
    await seed([
      ['2026-11-23', null],
      ['2026-11-24', '26.40'],
      ['2026-11-25', '28.29'],
    ]);

    const { dry, applied } = await dryThenApply({
      date: null,
      through: '2026-11-25',
    });

    expect(dry.plan.skips.map((s) => [s.date, s.reason])).toEqual([
      ['2026-11-23', 'no_vix_close'],
      ['2026-11-24', 'vix_mismatch'],
    ]);
    expect(applied.applied?.written).toBe(1);
    expect(await closes()).toEqual({
      '2026-11-23': null,
      '2026-11-24': null,
      '2026-11-25': '26.29',
    });
  });

  it('refuses a --date with no outcomes row, before it plans', async () => {
    await seed();

    await expect(run({ date: '2026-11-20' })).rejects.toThrow(
      'no outcomes row for 2026-11-20',
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a dry run when DATABASE_URL is not a usable database URL, before any download', async () => {
    process.env.DATABASE_URL = 'not a url';

    await expect(run()).rejects.toThrow(
      'DATABASE_URL is missing or is not a usable database URL',
    );
    expect(fetchStub).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });
});

// ── One date first, then the rest ───────────────────────────────────────────

describe('one date first, then every date', () => {
  it('applies one date, checks it writes nothing a second time, then fills the rest with --all', async () => {
    await seed();

    // One date.
    const one = await run({ date: '2026-11-24' });
    expect(one.plan.fills.map((f) => f.date)).toEqual(['2026-11-24']);
    const first = await run({ apply: true, planFile: one.planFile });
    expect(first.applied).toMatchObject({ planned: 1, written: 1 });
    expect((await closes())['2026-11-24']).toBe('25.47');
    expect((await closes())['2026-11-25']).toBeNull();
    // The undo file names the date and the value, and no earlier value.
    expect(files('undo-2026-11-24')).toHaveLength(1);
    const undo = JSON.parse(
      readFileSync(first.applied?.undoFile ?? '', 'utf8'),
    ) as { fills: unknown; database: string };
    expect(undo).toMatchObject({
      database: DATABASE,
      fills: [{ date: '2026-11-24', vix3m: '25.47' }],
    });

    // The same plan again: the date holds the file's value, so nothing is
    // written and no second undo file appears.
    const second = await run({ apply: true, planFile: one.planFile });
    expect(second.applied).toMatchObject({ planned: 0, written: 0 });
    expect(files('undo-')).toHaveLength(1);
    expect(exitCodeOf(second)).toBe(0);

    // Every date: the one already written is Cboe's, so it is not unplanned.
    const many = await run();
    expect(many.plan.alreadySet).toEqual([
      { date: '2026-11-24', stored: '25.47' },
    ]);
    expect(many.plan.unplanned).toEqual([]);
    expect(many.plan.fills.map((f) => f.date)).toEqual([
      '2026-11-23',
      '2026-11-25',
      '2026-11-27',
    ]);
    await expect(run({ apply: true, planFile: many.planFile })).rejects.toThrow(
      /covers every date through 2026-11-27/,
    );
    expect((await closes())['2026-11-25']).toBeNull();
    const rest = await run({ apply: true, planFile: many.planFile, all: true });
    expect(rest.applied).toMatchObject({ planned: 3, written: 3 });
    expect(await closes()).toEqual({
      '2026-11-23': '24.01',
      '2026-11-24': '25.47',
      '2026-11-25': '26.29',
      '2026-11-27': '24.90',
      '2026-11-30': null,
    });
  });

  it('checks a plan file without writing when --apply is absent', async () => {
    await seed();
    const dry = await run();
    statements.length = 0;

    const checked = await run({ planFile: dry.planFile });

    expect(checked.apply).toBe(false);
    expect(checked.applied).toBeNull();
    expect(checked.planFile).toBe(dry.planFile);
    expect(writes()).toEqual([]);
    expect((await closes())['2026-11-25']).toBeNull();
  });

  it('refuses to apply a plan written for another database, before any download', async () => {
    await seed();
    const dry = await run();
    fetchStub.mockClear();
    statements.length = 0;
    process.env.DATABASE_URL = OTHER_URL;

    await expect(
      run({ apply: true, planFile: dry.planFile, all: true }),
    ).rejects.toThrow(
      /was written for the database ep-test\.neon\.tech\/neondb/,
    );
    expect(fetchStub).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });

  it('refuses to apply a plan that is not a plan this script wrote', async () => {
    await seed();

    await expect(
      run({
        apply: true,
        planFile: join(dir, 'not-there.json'),
        all: true,
      }),
    ).rejects.toThrow(/is not a dry-run plan this script wrote/);
  });
});

// ── The files it names ──────────────────────────────────────────────────────

describe('the files it names', () => {
  // `--backup-dir plans` and `--plan plans/<file>`, run from `dir`: the files go
  // to <dir>/plans, and every report and error says where, not "plans/...".
  const plansDir = (): string => join(dir, 'plans');
  const typedPlan = (file: string | null): string =>
    join('plans', basename(file ?? ''));

  it('names its plan and undo files by absolute path, a relative --backup-dir and --plan included', async () => {
    await seed();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const dry = await run({ backupDir: 'plans', date: '2026-11-24' });
      const typed = typedPlan(dry.planFile);
      const checked = await run({ backupDir: 'plans', planFile: typed });
      const applied = await run({
        backupDir: 'plans',
        apply: true,
        planFile: typed,
      });

      const planFile = dry.planFile ?? '';
      expect(isAbsolute(planFile)).toBe(true);
      expect(planFile).toBe(join(plansDir(), basename(planFile)));
      expect(formatReport(dry)).toContain(`Plan file: ${planFile}`);
      // The check and the apply name the file they read by its absolute path,
      // not as it was typed.
      expect(checked.planFile).toBe(planFile);
      expect(formatReport(checked)).toContain(`Plan file: ${planFile}`);
      expect(applied.planFile).toBe(planFile);
      const undo = applied.applied?.undoFile ?? '';
      expect(isAbsolute(undo)).toBe(true);
      expect(dirname(undo)).toBe(plansDir());
      expect(readdirSync(plansDir()).sort()).toEqual(
        [basename(planFile), basename(undo)].sort(),
      );
      expect(formatApplyReport(applied.applied!)).toContain(
        `Undo file: ${undo}`,
      );
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names a file by absolute path in every refusal, however it was typed', async () => {
    await seed();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const all = await run({ backupDir: 'plans' });
      const typed = typedPlan(all.planFile);
      const planFile = all.planFile ?? '';

      // A plan over every date, applied without --all.
      await expect(
        run({ backupDir: 'plans', apply: true, planFile: typed }),
      ).rejects.toThrow(`${planFile} covers every date through ${THROUGH}.`);

      // A plan the database no longer matches.
      await db.query(
        "UPDATE outcomes SET vix_close = 26.37 WHERE date = '2026-11-24'",
      );
      await expect(
        run({ backupDir: 'plans', apply: true, planFile: typed, all: true }),
      ).rejects.toThrow(
        `A fresh plan is not the plan in ${planFile}. Nothing was written.`,
      );

      // A file that is not a plan, and one written for another database.
      await expect(
        run({ backupDir: 'plans', planFile: 'bogus.json' }),
      ).rejects.toThrow(
        `${join(dir, 'bogus.json')} is not a dry-run plan this script wrote`,
      );
      process.env.DATABASE_URL = OTHER_URL;
      await expect(
        run({ backupDir: 'plans', planFile: typed }),
      ).rejects.toThrow(`${planFile} was written for the database ${DATABASE}`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names the folder it read undo files from by absolute path when a close no undo file records blocks the apply', async () => {
    await seed([
      ['2026-11-23', '24.80'],
      ['2026-11-24', '26.36', '25.47'],
      ['2026-11-25', '28.29'],
    ]);
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const dry = await run({ backupDir: 'plans', through: '2026-11-25' });

      await expect(
        run({
          backupDir: 'plans',
          apply: true,
          planFile: typedPlan(dry.planFile),
          all: true,
        }),
      ).rejects.toThrow(
        `0 undo files of this database were read from ${plansDir()}, and every run needs the same --backup-dir.`,
      );
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });
});

// ── Refusals at apply time ──────────────────────────────────────────────────

describe('apply refusals', () => {
  it('refuses when a row on or before --through holds a close the backfill did not make (a live write), and writes nothing', async () => {
    await seed([
      ['2026-11-23', '24.80'],
      ['2026-11-24', '26.36'],
      ['2026-11-25', '28.29', '30.00'],
    ]);

    const dry = await run({ through: '2026-11-25' });
    expect(dry.plan.unplanned).toEqual([
      expect.objectContaining({ date: '2026-11-25', stored: '30.00' }),
    ]);
    // A dry run lists it and exits 1; the file is still a record of the plan.
    expect(exitCodeOf(dry)).toBe(1);
    expect(dry.planFile).not.toBeNull();

    await expect(
      run({ apply: true, planFile: dry.planFile, all: true }),
    ).rejects.toThrow(
      /1 outcomes rows on or before 2026-11-25 already hold a vix3m_close this backfill did not make/,
    );
    expect(writes()).toEqual([]);
    expect(files('undo-')).toEqual([]);
    expect(await closes()).toEqual({
      '2026-11-23': null,
      '2026-11-24': null,
      '2026-11-25': '30.00',
    });
  });

  it('refuses a close that equals Cboe’s when no undo file of this tool records it: a correct live write matches Cboe too', async () => {
    await seed([
      ['2026-11-23', '24.80'],
      ['2026-11-24', '26.36', '25.47'],
      ['2026-11-25', '28.29'],
    ]);

    const dry = await run({ through: '2026-11-25' });

    expect(dry.plan.alreadySet).toEqual([]);
    expect(dry.plan.unplanned).toEqual([
      expect.objectContaining({ date: '2026-11-24', stored: '25.47' }),
    ]);
    expect(exitCodeOf(dry)).toBe(1);
    await expect(
      run({ apply: true, planFile: dry.planFile, all: true }),
    ).rejects.toThrow(
      /1 outcomes rows on or before 2026-11-25 already hold a vix3m_close this backfill did not make/,
    );
    // The message says where it looked for undo files, and how many it found.
    await expect(
      run({ apply: true, planFile: dry.planFile, all: true }),
    ).rejects.toThrow(
      /0 undo files of this database were read from .*--backup-dir/,
    );
    expect(writes()).toEqual([]);
    expect(await closes()).toMatchObject({
      '2026-11-23': null,
      '2026-11-24': '25.47',
      '2026-11-25': null,
    });
  });

  describe('the undo files that say what this tool wrote', () => {
    const undoFor = (database: string, fills: object[]) =>
      JSON.stringify({
        note: 'a hand-written undo file',
        createdAt: '2026-12-02T00:00:00.000Z',
        database,
        scope: { date: '2026-11-24', through: '2026-11-25' },
        fills,
      });

    it('counts a close an undo file of this database records as written by this tool', async () => {
      await seed([
        ['2026-11-23', '24.80'],
        ['2026-11-24', '26.36', '25.47'],
        ['2026-11-25', '28.29'],
      ]);
      writeFileSync(
        join(dir, 'undo-2026-11-24-earlier.json'),
        undoFor(DATABASE, [{ date: '2026-11-24', vix3m: '25.47' }]),
      );

      const dry = await run({ through: '2026-11-25' });

      expect(dry.plan.alreadySet).toEqual([
        { date: '2026-11-24', stored: '25.47' },
      ]);
      expect(dry.plan.unplanned).toEqual([]);
      expect(dry.plan.fills.map((f) => f.date)).toEqual([
        '2026-11-23',
        '2026-11-25',
      ]);
    });

    it('does not count a close an undo file of another database records', async () => {
      await seed([
        ['2026-11-24', '26.36', '25.47'],
        ['2026-11-25', '28.29'],
      ]);
      writeFileSync(
        join(dir, 'undo-2026-11-24-elsewhere.json'),
        undoFor('ep-other.neon.tech/neondb', [
          { date: '2026-11-24', vix3m: '25.47' },
        ]),
      );

      const dry = await run({ through: '2026-11-25' });

      expect(dry.plan.alreadySet).toEqual([]);
      expect(dry.plan.unplanned.map((u) => u.date)).toEqual(['2026-11-24']);
    });

    it('does not count the right date with another value, or the right value on another date', async () => {
      await seed([
        ['2026-11-24', '26.36', '25.47'],
        ['2026-11-25', '28.29', '26.29'],
      ]);
      writeFileSync(
        join(dir, 'undo-swapped.json'),
        undoFor(DATABASE, [
          { date: '2026-11-24', vix3m: '26.29' },
          { date: '2026-11-25', vix3m: '25.47' },
        ]),
      );

      const dry = await run({ through: '2026-11-25' });

      expect(dry.plan.alreadySet).toEqual([]);
      expect(dry.plan.unplanned.map((u) => u.date)).toEqual([
        '2026-11-24',
        '2026-11-25',
      ]);
    });

    it('stops before any download when a file named undo-* is not an undo file this tool wrote', async () => {
      await seed();
      writeFileSync(join(dir, 'undo-garbled.json'), '{"fills": "none"}');

      await expect(run()).rejects.toThrow(
        /undo-garbled\.json is not a undo file/,
      );
      expect(fetchStub).not.toHaveBeenCalled();
      expect(statements).toEqual([]);
    });
  });

  it('refuses a --through later than the newest outcomes date, naming that date', async () => {
    await seed();

    await expect(run({ through: '2026-12-01' })).rejects.toThrow(
      '--through 2026-12-01 is later than the newest outcomes date, 2026-11-30',
    );
    expect(readdirSync(dir)).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it('accepts a --through equal to the newest outcomes date', async () => {
    await seed();

    const dry = await run({ through: '2026-11-30' });

    expect(dry.plan.fills.map((f) => f.date)).toContain('2026-11-30');
  });

  it('refuses a run over an outcomes table with no rows', async () => {
    await expect(run()).rejects.toThrow('outcomes has no rows');
    expect(readdirSync(dir)).toEqual([]);
  });

  describe('Cboe has not posted the through date', () => {
    beforeEach(() => {
      // Cboe's files stop at 11-25: 11-27 is the through date and has an
      // outcomes row, but no VIX3M row yet (it posts about 16:30 CT).
      vix3mFile = cboeCsv(VIX3M_ROWS.slice(0, 3));
    });

    it('lists it, exits 1, and refuses the apply with Cboe’s newest date', async () => {
      await seed();

      const dry = await run();

      expect(dry.plan.notPosted).toEqual({
        through: '2026-11-27',
        file: 'VIX3M',
        newest: '2026-11-25',
      });
      expect(exitCodeOf(dry)).toBe(1);
      await expect(
        run({ apply: true, planFile: dry.planFile, all: true }),
      ).rejects.toThrow(
        'Cboe has not posted 2026-11-27 to its VIX3M file yet; its newest VIX3M row is 2026-11-25. Re-run after Cboe posts both files (VIX3M about 16:30 CT, VIX can be later). Nothing was written.',
      );
      expect(writes()).toEqual([]);
      expect(files('undo-')).toEqual([]);
    });

    it('does the same when only the VIX file is behind: it can post hours after the VIX3M file', async () => {
      await seed();
      vix3mFile = cboeCsv(VIX3M_ROWS);
      // The VIX file stops at 11-26, the day before the through date.
      vixFile = cboeCsv(VIX_ROWS.slice(0, 4));

      const dry = await run();

      expect(dry.plan.notPosted).toEqual({
        through: '2026-11-27',
        file: 'VIX',
        newest: '2026-11-26',
      });
      expect(exitCodeOf(dry)).toBe(1);
      await expect(
        run({ apply: true, planFile: dry.planFile, all: true }),
      ).rejects.toThrow(
        'Cboe has not posted 2026-11-27 to its VIX file yet; its newest VIX row is 2026-11-26. Re-run after Cboe posts both files (VIX3M about 16:30 CT, VIX can be later). Nothing was written.',
      );
      expect(writes()).toEqual([]);
      expect(files('undo-')).toEqual([]);
    });

    it('still lets one earlier date be planned and applied', async () => {
      await seed();

      const { dry, applied } = await dryThenApply({
        date: '2026-11-24',
        through: '2026-11-27',
      });

      expect(dry.plan.notPosted).toBeNull();
      expect(exitCodeOf(applied)).toBe(0);
      expect((await closes())['2026-11-24']).toBe('25.47');
    });
  });

  it('refuses a plan whose dates changed since the dry run, naming each', async () => {
    await seed();
    const dry = await run();
    // A VIX close rewritten (the value to write is checked against it), and a
    // session inserted that the file does not list.
    await db.query(
      "UPDATE outcomes SET vix_close = 26.37 WHERE date = '2026-11-24'",
    );
    await db.query('DELETE FROM outcomes WHERE date = $1', ['2026-11-27']);
    statements.length = 0;

    const attempt = run({ apply: true, planFile: dry.planFile, all: true });

    await expect(attempt).rejects.toThrow(
      /A fresh plan is not the plan in .*\n {2}2026-11-24: the file has VIX3M 25\.47 \(outcomes VIX 26\.36\), now 25\.47 \(outcomes VIX 26\.37\)\n {2}2026-11-27: in the file but no longer planned/,
    );
    expect(writes()).toEqual([]);
    expect(files('undo-')).toEqual([]);
  });

  it('cuts a long list of changed dates at ten', async () => {
    const rows: Seed[] = Array.from({ length: 12 }, (_, i) => [
      `2026-01-${String(i + 1).padStart(2, '0')}`,
      '20.00',
    ]);
    vix3mFile = cboeCsv(rows.map(([d]) => [d, 22.5] as const));
    vixFile = cboeCsv(rows.map(([d]) => [d, 20] as const));
    await seed(rows);
    const dry = await run({ through: '2026-01-12' });
    await db.query('UPDATE outcomes SET vix_close = 20.01 WHERE true');

    await expect(
      run({ apply: true, planFile: dry.planFile, all: true }),
    ).rejects.toThrow(/\.\.\. and 2 more/);
    expect(writes()).toEqual([]);
  });
});

// ── The write guards ────────────────────────────────────────────────────────

describe('the guarded write', () => {
  it('leaves a close another writer set after the read, writes the rest, and exits 1 naming the date', async () => {
    await seed();
    const dry = await run();
    hooks.push({
      match: /UPDATE outcomes/,
      run: async (query) => {
        await query(
          "UPDATE outcomes SET vix3m_close = 30.00 WHERE date = '2026-11-25'",
        );
      },
    });

    const result = await run({
      apply: true,
      planFile: dry.planFile,
      all: true,
    });

    expect(result.applied).toMatchObject({
      planned: 4,
      written: 3,
      changedSinceRead: ['2026-11-25'],
    });
    expect(exitCodeOf(result)).toBe(1);
    expect(await closes()).toMatchObject({
      '2026-11-23': '24.01',
      '2026-11-24': '25.47',
      '2026-11-25': '30.00',
      '2026-11-27': '24.90',
    });
  });

  it('leaves a date whose outcomes VIX changed after the read: the close was checked against another VIX', async () => {
    await seed();
    const dry = await run();
    hooks.push({
      match: /UPDATE outcomes/,
      run: async (query) => {
        await query(
          "UPDATE outcomes SET vix_close = 26.37 WHERE date = '2026-11-24'",
        );
      },
    });

    const result = await run({
      apply: true,
      planFile: dry.planFile,
      all: true,
    });

    expect(result.applied?.changedSinceRead).toEqual(['2026-11-24']);
    expect((await closes())['2026-11-24']).toBeNull();
    expect((await closes())['2026-11-23']).toBe('24.01');
  });

  it('writes 500 dates to a statement, all in one transaction', async () => {
    const days = Array.from({ length: 1001 }, (_, i) => {
      const date = new Date(Date.UTC(2020, 0, 1 + i))
        .toISOString()
        .slice(0, 10);
      return { date, vix: 20 + (i % 50) / 100, vix3m: 22 + (i % 70) / 100 };
    });
    vix3mFile = cboeCsv(days.map((d) => [d.date, d.vix3m] as const));
    vixFile = cboeCsv(days.map((d) => [d.date, d.vix] as const));
    await seed(days.map((d) => [d.date, d.vix.toFixed(2)] as const));
    const through = days.at(-1)?.date ?? '';

    const { applied } = await dryThenApply({ date: null, through });

    expect(applied.applied).toMatchObject({ planned: 1001, written: 1001 });
    expect(transactionSizes).toEqual([3]);
    expect(updateSizes).toEqual([500, 500, 1]);
    const res = await db.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM outcomes WHERE vix3m_close IS NOT NULL',
    );
    expect(res.rows[0]?.n).toBe(1001);
  }, 60_000);

  it('rolls every statement back when the third fails, and says the outcome is not known, with the undo file', async () => {
    const days = Array.from({ length: 1001 }, (_, i) => {
      const date = new Date(Date.UTC(2020, 0, 1 + i))
        .toISOString()
        .slice(0, 10);
      return { date, vix: 20.5, vix3m: 22.5 };
    });
    vix3mFile = cboeCsv(days.map((d) => [d.date, d.vix3m] as const));
    vixFile = cboeCsv(days.map((d) => [d.date, d.vix] as const));
    await seed(days.map((d) => [d.date, '20.50'] as const));
    const through = days.at(-1)?.date ?? '';
    const dry = await run({ through });
    let updates = 0;
    failWhen = (text) => {
      if (/UPDATE outcomes/.test(text)) updates += 1;
      return updates === 3 ? new Error('connection reset by peer') : null;
    };

    const attempt = run({ apply: true, planFile: dry.planFile, all: true });

    await expect(attempt).rejects.toThrow(
      /connection reset by peer\. The apply's outcome is not known: its 1001 planned writes are one transaction/,
    );
    await expect(attempt).rejects.toThrow(
      new RegExp(`--undo-file ".*undo-through-${through}`),
    );
    const res = await db.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM outcomes WHERE vix3m_close IS NOT NULL',
    );
    expect(res.rows[0]?.n).toBe(0);
    expect(files('undo-')).toHaveLength(1);
  }, 60_000);
});

// ── Failures upstream of the write ──────────────────────────────────────────

describe('failures before anything is written', () => {
  it('surfaces a Cboe HTTP error and writes no plan file', async () => {
    await seed();
    vix3mStatus = 503;

    await expect(run()).rejects.toThrow('Cboe VIX3M download failed: HTTP 503');
    expect(readdirSync(dir)).toEqual([]);
    expect(statements).toEqual([]);
  });

  it('names the file when a 2xx body fails to arrive, and writes no plan file and reads no row', async () => {
    await seed();
    vix3mBodyFails = true;

    await expect(run()).rejects.toThrow(
      'Cboe VIX3M download failed: terminated',
    );
    expect(readdirSync(dir)).toEqual([]);
    expect(statements).toEqual([]);
  });

  it('surfaces a database read error and writes no plan file', async () => {
    failWhen = (text) =>
      /FROM outcomes/.test(text)
        ? new Error('relation "outcomes" does not exist')
        : null;

    await expect(run()).rejects.toThrow('relation "outcomes" does not exist');
    expect(readdirSync(dir)).toEqual([]);
  });
});

// ── Undo ────────────────────────────────────────────────────────────────────

describe('undo', () => {
  async function appliedAll(): Promise<string> {
    await seed();
    const { applied } = await dryThenApply({ date: null, through: THROUGH });
    return applied.applied?.undoFile ?? '';
  }

  it('only counts without --apply', async () => {
    const undoFile = await appliedAll();
    statements.length = 0;

    const result = await runUndo({ file: undoFile, apply: false });

    expect(result).toMatchObject({ rows: 4, restored: 0, apply: false });
    expect(result.database).toBe(DATABASE);
    expect(writes()).toEqual([]);
    expect((await closes())['2026-11-24']).toBe('25.47');
  });

  it('sets the written dates back to NULL, and a second undo restores none', async () => {
    const undoFile = await appliedAll();

    const result = await runUndo({ file: undoFile, apply: true });

    expect(result).toMatchObject({ rows: 4, restored: 4, changedSince: [] });
    expect(exitCodeOfUndo(result)).toBe(0);
    expect(await closes()).toEqual({
      '2026-11-23': null,
      '2026-11-24': null,
      '2026-11-25': null,
      '2026-11-27': null,
      '2026-11-30': null,
    });
    const again = await runUndo({ file: undoFile, apply: true });
    expect(again).toMatchObject({ restored: 0 });
    expect(again.changedSince).toHaveLength(4);
  });

  it('leaves a date whose close changed since the backfill, and exits 1 naming it', async () => {
    const undoFile = await appliedAll();
    await db.query(
      "UPDATE outcomes SET vix3m_close = 26.30 WHERE date = '2026-11-25'",
    );

    const result = await runUndo({ file: undoFile, apply: true });

    expect(result).toMatchObject({
      restored: 3,
      changedSince: ['2026-11-25'],
    });
    expect(exitCodeOfUndo(result)).toBe(1);
    expect((await closes())['2026-11-25']).toBe('26.30');
    expect((await closes())['2026-11-24']).toBeNull();
  });

  it('refuses a file written for another database, counting or not', async () => {
    const undoFile = await appliedAll();
    process.env.DATABASE_URL = OTHER_URL;
    statements.length = 0;

    await expect(runUndo({ file: undoFile, apply: false })).rejects.toThrow(
      /was written for the database ep-test\.neon\.tech\/neondb/,
    );
    await expect(runUndo({ file: undoFile, apply: true })).rejects.toThrow(
      /was written for the database/,
    );
    expect(statements).toEqual([]);
  });

  it('says the outcome is not known when the undo transaction fails, and writes nothing', async () => {
    const undoFile = await appliedAll();
    failWhen = (text) =>
      /SET vix3m_close = NULL/.test(text) ? new Error('connection lost') : null;

    await expect(runUndo({ file: undoFile, apply: true })).rejects.toThrow(
      /connection lost\. The undo's outcome is not known/,
    );
    expect((await closes())['2026-11-24']).toBe('25.47');
  });

  it('refuses a file this script did not write', async () => {
    await expect(
      runUndo({ file: join(dir, 'missing.json'), apply: true }),
    ).rejects.toThrow(/is not a undo file this script wrote/);
  });
});

// ── Verify ──────────────────────────────────────────────────────────────────

describe('verify', () => {
  it('compares the live closes from the first live date with Cboe, writing nothing', async () => {
    await seed([
      ['2026-11-23', '24.80', '99.00'], // before --verify-from: not read
      ['2026-11-24', '26.36', '25.47'],
      ['2026-11-25', '28.29', '25.47'], // a lagged session
      ['2026-11-27', '26.10', null],
      ['2026-12-01', '25.00', '24.00'], // Cboe has no row yet
    ]);
    statements.length = 0;

    const result = await runVerify({ from: '2026-11-24' });

    expect(result).toEqual({
      from: '2026-11-24',
      database: DATABASE,
      compared: 2,
      matched: 1,
      mismatches: [{ date: '2026-11-25', stored: '25.47', cboe: '26.29' }],
      nulls: ['2026-11-27'],
      unverified: ['2026-12-01'],
    });
    expect(writes()).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    // A mismatch makes it exit 1.
    expect(exitCodeOfVerify(result)).toBe(1);
  });

  it('exits 1 for a NULL close alone, and 0 when every session matches', async () => {
    await seed([
      ['2026-11-24', '26.36', '25.47'],
      ['2026-11-27', '26.10', null],
    ]);

    expect(exitCodeOfVerify(await runVerify({ from: '2026-11-24' }))).toBe(1);

    await db.query(
      "UPDATE outcomes SET vix3m_close = 24.90 WHERE date = '2026-11-27'",
    );

    expect(exitCodeOfVerify(await runVerify({ from: '2026-11-24' }))).toBe(0);
  });

  it('refuses when DATABASE_URL is not a usable database URL, before any download', async () => {
    process.env.DATABASE_URL = 'not a url';

    await expect(runVerify({ from: '2026-11-24' })).rejects.toThrow(
      'DATABASE_URL is missing or is not a usable database URL',
    );
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('surfaces a Cboe failure', async () => {
    vix3mStatus = 503;

    await expect(runVerify({ from: '2026-11-24' })).rejects.toThrow(
      'Cboe VIX3M download failed: HTTP 503',
    );
  });
});
