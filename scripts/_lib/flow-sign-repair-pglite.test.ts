// @vitest-environment node

/**
 * REAL-SQL test for the flow-sign repair
 * (scripts/repair-flow-sign.ts -> ./flow-sign-repair.ts).
 *
 * flow-sign-repair.test.ts covers the pure plan. This runs every read and write
 * on pglite (Postgres in WASM): `flow_data`, `training_features` and
 * `day_labels` come from the real migrations #4, #9 and #10, so the column types
 * (DECIMAL(14,2), INTEGER, BOOLEAN, DECIMAL(4,2)) are the production ones. One
 * module boundary is replaced: `getDb()` returns a neon-shaped client over
 * pglite, whose `transaction` runs its queries in one pglite transaction, so a
 * rolled-back transaction is really rolled back. No database or network is
 * reached; the plan and backup files go to a temp directory.
 *
 * The clock is pinned (a faked `Date`) to a Monday noon in CT, 2026-12-14 12:00
 * CST, so the overnight guard passes whatever hour the gate runs at, and "today"
 * is 2026-12-14. Each run is a second after the last, because a plan or backup
 * file is named by its instant and an existing file is never overwritten.
 *
 * Every date holds the five-source day S1 (see flow-sign-repair.test.ts): NCP is
 * positive on all five, NCP - NPP on two. The old rule gives agreement 5,
 * divergence false and, on a DOWN day, label false; the new rule gives 3, true
 * and true. The stored table, with --until 2026-12-11:
 *
 *   2026-12-01  S1, stored as the old rule built it: every column sign-rule
 *   2026-12-02  flow_agreement_t1 stored 4 (neither rule gives 4): data drift,
 *               held; the other three training columns and the label sign-rule
 *   2026-12-03  no flow_data rows: every column skipped
 *   2026-12-04  no stored settlement_direction: the label is skipped, the
 *               training columns sign-rule
 *   2026-12-07  already holds the new values: unchanged
 *   2026-12-08  a training_features row only
 *   2026-12-09  a day_labels row only
 *   2026-12-14  today, built by the new rule's deploy: outside --until
 * Seven rows are written (four training_features, three day_labels).
 */

import {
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
  GUARD_COLUMNS,
  runRepair,
  runUndo,
  type RunOptions,
  type Values,
} from './flow-sign-repair.js';
import { exitCodeOfUndo } from './repair-files.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_DATABASE = 'ep-other.neon.tech/neondb';

/** Monday 2026-12-14 12:00 CST: daytime, and "today" is 2026-12-14. */
const NOON = '2026-12-14T18:00:00Z';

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
/** The row count of each UPDATE, from its dates array, with its table. */
const updates: Array<{ table: string; rows: number }> = [];
/** How many queries each `transaction` call held. */
const transactionSizes: number[] = [];

beforeAll(async () => {
  db = await PGlite.create();
  await applyMigration(db, 4); // flow_data
  await applyMigration(db, 9); // training_features
  await db.query('CREATE TABLE analyses (id SERIAL PRIMARY KEY)');
  await applyMigration(db, 10); // day_labels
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
          const table = /UPDATE (\w+) AS t/.exec(q.text)?.[1];
          if (table != null) {
            updates.push({
              table,
              rows: (q.params[0] as unknown[]).length,
            });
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
  await db.exec(
    'TRUNCATE flow_data, training_features, day_labels RESTART IDENTITY',
  );
  dir = mkdtempSync(join(tmpdir(), 'flow-sign-repair-pglite-'));
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  hooks = [];
  statements.length = 0;
  updates.length = 0;
  transactionSizes.length = 0;
  getDbSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOON));
});

afterEach(() => {
  vi.useRealTimers();
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

/** A second later: a plan or backup file is named by its instant. */
function advance(): void {
  vi.setSystemTime(Date.now() + 1000);
}

// ── The stored table ────────────────────────────────────────────────────────

type Entry = readonly [source: string, ncp: string, npp: string];

const S1: readonly Entry[] = [
  ['market_tide', '100', '300'],
  ['spx_flow', '50', '10'],
  ['spy_flow', '20', '5'],
  ['qqq_flow', '10', '40'],
  ['spy_etf_tide', '30', '90'],
];

const D = {
  sign: '2026-12-01',
  drift: '2026-12-02',
  noRows: '2026-12-03',
  noSettlement: '2026-12-04',
  right: '2026-12-07',
  trainingOnly: '2026-12-08',
  labelOnly: '2026-12-09',
  today: '2026-12-14',
};

const OLD_TRAINING: Values = {
  flow_agreement_t1: '5',
  flow_agreement_t2: '5',
  etf_tide_divergence_t1: 'false',
  etf_tide_divergence_t2: 'false',
};
const NEW_TRAINING: Values = {
  flow_agreement_t1: '3',
  flow_agreement_t2: '3',
  etf_tide_divergence_t1: 'true',
  etf_tide_divergence_t2: 'true',
};
/** A DOWN day's label as the old rule built it: 4 of the 9 keys set. */
const OLD_LABEL: Values = {
  structure_correct: 'true',
  charm_diverged: null,
  naive_charm_signal: null,
  spx_flow_signal: null,
  market_tide_signal: null,
  gex_signal: null,
  settlement_direction: 'DOWN',
  range_category: 'NORMAL',
  flow_was_directional: 'false',
  label_completeness: '0.44',
};
const NEW_LABEL: Values = { ...OLD_LABEL, flow_was_directional: 'true' };
/** No stored settlement_direction: 2 of the 9 keys set. */
const NO_SETTLEMENT_LABEL: Values = {
  ...OLD_LABEL,
  settlement_direction: null,
  flow_was_directional: null,
  label_completeness: '0.22',
};

async function seedFlow(
  date: string,
  entries: readonly Entry[],
): Promise<void> {
  for (const time of ['15:00:00', '15:30:00']) {
    for (const [source, ncp, npp] of entries) {
      await db.query(
        `INSERT INTO flow_data (date, timestamp, source, ncp, npp)
         VALUES ($1::date, $2::timestamptz, $3, $4, $5)`,
        [date, `${date}T${time}Z`, source, ncp, npp],
      );
    }
  }
}

async function insertRow(
  table: 'training_features' | 'day_labels',
  date: string,
  values: Values,
): Promise<void> {
  // Literals, not parameters: pglite takes only a JS boolean for a boolean
  // parameter, and an unknown-typed literal is coerced to its column's type.
  // Every value is a constant of this file.
  const names = Object.keys(values);
  const literals = names.map((n) => {
    const value = values[n];
    return value == null ? 'NULL' : `'${value}'`;
  });
  await db.query(
    `INSERT INTO ${table} (date, ${names.join(', ')})
     VALUES ($1::date, ${literals.join(', ')})`,
    [date],
  );
}

/** The two tables: date -> the columns the repair reads, as text. */
async function tables(): Promise<{
  training: Record<string, Values>;
  labels: Record<string, Values>;
}> {
  const read = async (
    table: string,
    names: readonly string[],
  ): Promise<Record<string, Values>> => {
    const casts = names.map((n) => `${n}::text AS ${n}`).join(', ');
    const { rows } = await db.query<Record<string, string | null>>(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d, ${casts} FROM ${table} ORDER BY date`,
    );
    return Object.fromEntries(
      rows.map((r) => [
        r.d as string,
        Object.fromEntries(names.map((n) => [n, r[n] ?? null])),
      ]),
    );
  };
  return {
    training: await read('training_features', GUARD_COLUMNS.training_features),
    labels: await read('day_labels', GUARD_COLUMNS.day_labels),
  };
}

/** The seed in the header comment. */
async function seed(): Promise<void> {
  for (const date of [
    D.sign,
    D.drift,
    D.noSettlement,
    D.right,
    D.trainingOnly,
    D.labelOnly,
    D.today,
  ]) {
    await seedFlow(date, S1);
  }
  await insertRow('training_features', D.sign, OLD_TRAINING);
  await insertRow('training_features', D.drift, {
    ...OLD_TRAINING,
    flow_agreement_t1: '4',
  });
  await insertRow('training_features', D.noRows, OLD_TRAINING);
  await insertRow('training_features', D.noSettlement, OLD_TRAINING);
  await insertRow('training_features', D.right, NEW_TRAINING);
  await insertRow('training_features', D.trainingOnly, OLD_TRAINING);
  await insertRow('training_features', D.today, OLD_TRAINING);
  await insertRow('day_labels', D.sign, OLD_LABEL);
  await insertRow('day_labels', D.drift, OLD_LABEL);
  await insertRow('day_labels', D.noRows, OLD_LABEL);
  await insertRow('day_labels', D.noSettlement, NO_SETTLEMENT_LABEL);
  await insertRow('day_labels', D.right, NEW_LABEL);
  await insertRow('day_labels', D.labelOnly, OLD_LABEL);
  await insertRow('day_labels', D.today, OLD_LABEL);
}

/** What the tables hold once the repair has written every planned row. */
function repaired(includeDrift = false): {
  training: Record<string, Values>;
  labels: Record<string, Values>;
} {
  return {
    training: {
      [D.sign]: NEW_TRAINING,
      [D.drift]: {
        ...NEW_TRAINING,
        flow_agreement_t1: includeDrift ? '3' : '4',
      },
      [D.noRows]: OLD_TRAINING,
      [D.noSettlement]: NEW_TRAINING,
      [D.right]: NEW_TRAINING,
      [D.trainingOnly]: NEW_TRAINING,
      [D.today]: OLD_TRAINING,
    },
    labels: {
      [D.sign]: NEW_LABEL,
      [D.drift]: NEW_LABEL,
      [D.noRows]: OLD_LABEL,
      [D.noSettlement]: NO_SETTLEMENT_LABEL,
      [D.right]: NEW_LABEL,
      [D.labelOnly]: NEW_LABEL,
      [D.today]: OLD_LABEL,
    },
  };
}

function options(over: Partial<RunOptions> = {}): RunOptions {
  return {
    date: null,
    since: null,
    until: '2026-12-11',
    includeDrift: false,
    apply: false,
    planFile: null,
    all: false,
    backupDir: dir,
    allowNight: false,
    ...over,
  };
}

/** A dry run: its plan file, and the result. */
async function dryRun(over: Partial<RunOptions> = {}) {
  advance();
  const result = await runRepair(options(over));
  return { result, planFile: result.planFile as string };
}

/** The apply of a reviewed plan file. */
function applyOf(planFile: string, over: Partial<RunOptions> = {}) {
  advance();
  return runRepair(
    options({ apply: true, planFile, all: true, until: null, ...over }),
  );
}

const files = (prefix: string): string[] =>
  readdirSync(dir).filter((f) => f.startsWith(prefix));

const planJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

// ── The dry run ─────────────────────────────────────────────────────────────

describe('a dry run', () => {
  it('plans seven rows, reads one date at a time, and writes only the plan file', async () => {
    await seed();
    const before = await tables();

    const { result, planFile } = await dryRun();

    expect(await tables()).toEqual(before);
    expect(result.apply).toBe(false);
    expect(result.database).toBe(DATABASE);
    expect(result.plan.dates.map((d) => d.date)).toEqual([
      D.sign,
      D.drift,
      D.noRows,
      D.noSettlement,
      D.right,
      D.trainingOnly,
      D.labelOnly,
    ]);
    expect(readdirSync(dir)).toEqual([planFile.split(/[\\/]/).at(-1)]);
    expect(planFile).toContain('dry-run-first..2026-12-11-');
    const plan = planJson(planFile);
    expect(plan.database).toBe(DATABASE);
    expect(plan.scope).toEqual({
      date: null,
      since: null,
      until: '2026-12-11',
    });
    expect(plan.includeDrift).toBe(false);
    expect(
      plan.rows.map((r: { table: string; date: string }) => [r.table, r.date]),
    ).toEqual([
      ['training_features', D.sign],
      ['day_labels', D.sign],
      ['training_features', D.drift],
      ['day_labels', D.drift],
      ['training_features', D.noSettlement],
      ['training_features', D.trainingOnly],
      ['day_labels', D.labelOnly],
    ]);
    // Only reads, and one flow_data query a date, a page of its rows.
    expect(statements.every((s) => /^\s*SELECT/.test(s))).toBe(true);
    expect(statements.filter((s) => /FROM flow_data/.test(s))).toHaveLength(7);
  });

  it('counts each kind per column, and lists every column that is not unchanged', async () => {
    await seed();

    const { planFile } = await dryRun();

    const plan = planJson(planFile);
    expect(plan.counts).toEqual({
      flow_agreement_t1: {
        unchanged: 1,
        'sign-rule': 3,
        drift: 1,
        skipped: 1,
        written: 3,
      },
      flow_agreement_t2: {
        unchanged: 1,
        'sign-rule': 4,
        drift: 0,
        skipped: 1,
        written: 4,
      },
      etf_tide_divergence_t1: {
        unchanged: 1,
        'sign-rule': 4,
        drift: 0,
        skipped: 1,
        written: 4,
      },
      etf_tide_divergence_t2: {
        unchanged: 1,
        'sign-rule': 4,
        drift: 0,
        skipped: 1,
        written: 4,
      },
      flow_was_directional: {
        unchanged: 1,
        'sign-rule': 3,
        drift: 0,
        skipped: 2,
        written: 3,
      },
    });
    const drift = plan.changes.filter(
      (c: { kind: string }) => c.kind === 'drift',
    );
    expect(drift).toEqual([
      {
        date: D.drift,
        table: 'training_features',
        column: 'flow_agreement_t1',
        kind: 'drift',
        reason: null,
        stored: '4',
        oldRule: '5',
        newRule: '3',
        written: false,
      },
    ]);
    const skipped = plan.changes
      .filter((c: { kind: string }) => c.kind === 'skipped')
      .map((c: { date: string; column: string; reason: string }) => [
        c.date,
        c.column,
        c.reason,
      ]);
    expect(skipped).toContainEqual([
      D.noRows,
      'flow_agreement_t1',
      'no-flow-rows',
    ]);
    expect(skipped).toContainEqual([
      D.noRows,
      'flow_was_directional',
      'no-flow-rows',
    ]);
    expect(skipped).toContainEqual([
      D.noSettlement,
      'flow_was_directional',
      'no-settlement-direction',
    ]);
    // 2026-12-03: four training columns and the label; 2026-12-04: the label.
    expect(skipped).toHaveLength(6);
  });

  it('prints a report with the counts, the changes, the drift and the skipped dates', async () => {
    await seed();

    const { result } = await dryRun();

    const text = formatReport(result);
    expect(text).toContain('Scope: first..2026-12-11, drift held');
    expect(text).toContain(
      'Dates read: 7 (6 in training_features, 6 in day_labels)',
    );
    expect(text).toContain(
      'Planned: 7 rows to write (4 training_features, 3 day_labels)',
    );
    expect(text).toContain(
      'flow_agreement_t1: 1 unchanged, 3 sign-rule, 1 drift, 1 skipped; 3 written',
    );
    expect(text).toContain('2026-12-01  flow_agreement_t1: 5 -> 3');
    expect(text).toContain(
      '2026-12-01  flow_was_directional: false -> true (label_completeness 0.44 -> 0.44)',
    );
    expect(text).toContain(
      "2026-12-02  flow_agreement_t1: stored 4, old rule on today's rows 5, new rule 3 (held)",
    );
    expect(text).toContain(
      'No flow_data rows, every column left alone (1): 2026-12-03',
    );
    expect(text).toContain(
      'No stored settlement_direction, label left alone (1): 2026-12-04',
    );
  });

  it('writes the drift column into the plan when asked, and records that it did', async () => {
    await seed();

    const { planFile, result } = await dryRun({ includeDrift: true });

    const plan = planJson(planFile);
    expect(plan.includeDrift).toBe(true);
    const row = plan.rows.find(
      (r: { table: string; date: string }) =>
        r.table === 'training_features' && r.date === D.drift,
    );
    expect(row.after.flow_agreement_t1).toBe('3');
    expect(formatReport(result)).toContain('drift included');
    expect(formatReport(result)).toContain('(written)');
  });

  it('narrows to one date with --date, and then needs no --until', async () => {
    await seed();

    const { result, planFile } = await dryRun({
      date: D.sign,
      until: null,
    });

    expect(result.plan.dates.map((d) => d.date)).toEqual([D.sign]);
    expect(planFile).toContain('dry-run-2026-12-01-');
  });

  it('says so, and writes no plan file, when there is no row in the range', async () => {
    await seed();

    await expect(dryRun({ date: '2026-12-12', until: null })).rejects.toThrow(
      /no training_features or day_labels rows in that range/,
    );
    expect(files('dry-run')).toEqual([]);
  });

  it('reads a date that only one of the two tables holds', async () => {
    await seed();

    const { result } = await dryRun({ date: D.labelOnly, until: null });

    expect(result.plan.dates[0]?.columns.map((c) => c.column)).toEqual([
      'flow_was_directional',
    ]);
    expect(result.plan.dates[0]?.moves.map((m) => m.table)).toEqual([
      'day_labels',
    ]);
  });
});

// ── The scope and the clock ─────────────────────────────────────────────────

describe('the scope', () => {
  it('refuses a run over more than one date without --until, before it connects', async () => {
    await seed();

    await expect(dryRun({ until: null })).rejects.toThrow(
      /A run over more than one date needs --until/,
    );
    await expect(dryRun({ since: '2026-12-01', until: null })).rejects.toThrow(
      /A run over more than one date needs --until/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(files('dry-run')).toEqual([]);
  });

  it.each([
    [
      '--date of today',
      { date: '2026-12-14', until: null },
      /--date 2026-12-14 is today or later/,
    ],
    [
      '--until of today',
      { until: '2026-12-14' },
      /--until 2026-12-14 is today or later/,
    ],
    [
      '--until of a later day',
      { until: '2026-12-15' },
      /--until 2026-12-15 is today or later/,
    ],
    [
      '--date of a later day',
      { date: '2026-12-15', until: null },
      /--date 2026-12-15 is today or later/,
    ],
  ])('refuses %s, before it connects', async (_label, over, message) => {
    await seed();

    await expect(dryRun(over)).rejects.toThrow(message);

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(files('dry-run')).toEqual([]);
  });

  it('judges "today" by the ET date of the clock: at 05:30 CT on the next morning, 2026-12-14 is yesterday', async () => {
    await seed();
    vi.setSystemTime(new Date('2026-12-15T11:30:00Z')); // 05:30 CST, 06:30 EST

    const result = await runRepair(options({ until: '2026-12-14' }));

    expect(result.plan.dates.at(-1)?.date).toBe(D.today);
  });

  it('takes --since and --until naming one date as one date', async () => {
    await seed();

    const { result, planFile } = await dryRun({
      since: D.sign,
      until: D.sign,
    });

    expect(result.plan.dates.map((d) => d.date)).toEqual([D.sign]);
    expect(planFile).toContain('dry-run-2026-12-01..2026-12-01-');
    await applyOf(planFile, { all: false });
    expect((await tables()).training[D.sign]).toEqual(NEW_TRAINING);
  });
});

describe('the overnight guard (18:00 to 05:00 CT)', () => {
  const OVERNIGHT = [
    ['18:00 CT', '2026-12-15T00:00:00Z'],
    ['23:30 CT', '2026-12-15T05:30:00Z'],
    ['04:59 CT', '2026-12-15T10:59:00Z'],
  ] as const;

  it.each(OVERNIGHT)(
    'refuses a dry run at %s, before it reads anything',
    async (_label, instant) => {
      await seed();
      vi.setSystemTime(new Date(instant));

      await expect(runRepair(options())).rejects.toThrow(
        /Refusing to run between 18:00 and 05:00 CT: Neon sleeps overnight.* Nothing was read or written\./,
      );

      expect(getDbSpy).not.toHaveBeenCalled();
      expect(statements).toEqual([]);
      expect(files('dry-run')).toEqual([]);
    },
  );

  it.each(OVERNIGHT)(
    'refuses an apply of a pending plan at %s, and writes nothing',
    async (_label, instant) => {
      await seed();
      const { planFile } = await dryRun();
      const before = await tables();
      getDbSpy.mockClear();
      statements.length = 0;
      vi.setSystemTime(new Date(instant));

      await expect(
        runRepair(options({ apply: true, planFile, all: true, until: null })),
      ).rejects.toThrow(/Refusing to run between 18:00 and 05:00 CT/);

      expect(getDbSpy).not.toHaveBeenCalled();
      expect(statements).toEqual([]);
      expect(await tables()).toEqual(before);
      expect(files('backup')).toEqual([]);
    },
  );

  it.each(OVERNIGHT)(
    'refuses an undo at %s, with or without --apply, and restores nothing',
    async (_label, instant) => {
      await seed();
      const { planFile } = await dryRun();
      const applied = await applyOf(planFile);
      const written = await tables();
      getDbSpy.mockClear();
      statements.length = 0;
      vi.setSystemTime(new Date(instant));

      await expect(
        runUndo({
          file: applied.backupFile as string,
          apply: true,
          allowNight: false,
        }),
      ).rejects.toThrow(/Refusing to run between 18:00 and 05:00 CT/);
      await expect(
        runUndo({
          file: applied.backupFile as string,
          apply: false,
          allowNight: false,
        }),
      ).rejects.toThrow(/Refusing to run between 18:00 and 05:00 CT/);

      expect(getDbSpy).not.toHaveBeenCalled();
      expect(statements).toEqual([]);
      expect(await tables()).toEqual(written);
    },
  );

  it('names --allow-night in its refusal, and an explicit allowNight: false still refuses', async () => {
    await seed();
    vi.setSystemTime(new Date('2026-12-15T05:30:00Z')); // 23:30 CST

    await expect(runRepair(options({ allowNight: false }))).rejects.toThrow(
      /Refusing to run between 18:00 and 05:00 CT: Neon sleeps overnight and a query would wake it\. Run it in daytime, or pass --allow-night for an owner-approved overnight run\. Nothing was read or written\./,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });

  it('lets --allow-night through at 23:30 CT: a dry run, an apply of that plan and an undo all run', async () => {
    await seed();
    const before = await tables();
    vi.setSystemTime(new Date('2026-12-15T05:30:00Z')); // 23:30 CST

    const { planFile } = await dryRun({ allowNight: true });
    const applied = await applyOf(planFile, { allowNight: true });
    expect(await tables()).toEqual(repaired());
    const undone = await runUndo({
      file: applied.backupFile as string,
      apply: true,
      allowNight: true,
    });

    expect(applied.applied).toMatchObject({ planned: 7, written: 7 });
    expect(undone.restored).toBe(7);
    expect(await tables()).toEqual(before);
  });

  it('runs at 05:00 CT and at 17:59 CT', async () => {
    await seed();
    vi.setSystemTime(new Date('2026-12-15T11:00:00Z')); // 05:00 CST
    await expect(runRepair(options())).resolves.toMatchObject({
      apply: false,
    });
    vi.setSystemTime(new Date('2026-12-15T23:59:00Z')); // 17:59 CST
    await expect(runRepair(options())).resolves.toMatchObject({
      apply: false,
    });
  });
});

// ── Applying ────────────────────────────────────────────────────────────────

describe('an apply', () => {
  it('refuses a plan of every date without --all, before it reads the database', async () => {
    await seed();
    const { planFile } = await dryRun();
    getDbSpy.mockClear();
    const before = await tables();

    await expect(applyOf(planFile, { all: false })).rejects.toThrow(
      /covers more than one date \(first\.\.2026-12-11\)\. Apply one date first/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(await tables()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('writes one date without --all, only that date, in both tables, with a backup', async () => {
    await seed();
    const before = await tables();
    const { planFile } = await dryRun({ date: D.sign, until: null });

    const result = await applyOf(planFile, { all: false });

    expect(result.applied).toMatchObject({
      planned: 2,
      written: 2,
      changedSinceRead: [],
    });
    expect(exitCodeOf(result)).toBe(0);
    const after = await tables();
    expect(after.training[D.sign]).toEqual(NEW_TRAINING);
    expect(after.labels[D.sign]).toEqual(NEW_LABEL);
    expect({
      training: { ...after.training, [D.sign]: before.training[D.sign] },
      labels: { ...after.labels, [D.sign]: before.labels[D.sign] },
    }).toEqual(before);
    expect(files('backup-2026-12-01')).toHaveLength(1);
  });

  it('writes every planned row exactly, per column: a drift column is held while the rest of its date is written, and the rest is left alone', async () => {
    await seed();
    const { planFile } = await dryRun();

    const result = await applyOf(planFile);

    expect(result.applied).toMatchObject({
      planned: 7,
      written: 7,
      changedSinceRead: [],
    });
    expect(exitCodeOf(result)).toBe(0);
    expect(await tables()).toEqual(repaired());
    // The held drift column: stored 4, and the other three of its date written.
    expect((await tables()).training[D.drift]?.flow_agreement_t1).toBe('4');
    const [backup] = files('backup-first..2026-12-11');
    expect(backup).toBeDefined();
    const saved = planJson(join(dir, backup as string));
    expect(saved.database).toBe(DATABASE);
    expect(saved.rows).toHaveLength(7);
    expect(formatApplyReport(result.applied!)).toContain(
      'Wrote 7 of 7 planned rows.',
    );
    // One statement a table, in one transaction.
    expect(updates).toEqual([
      { table: 'training_features', rows: 4 },
      { table: 'day_labels', rows: 3 },
    ]);
    expect(transactionSizes).toEqual([2]);
  });

  it('writes the drift column when the plan includes it, taking that from the plan and not from the apply', async () => {
    await seed();
    const { planFile } = await dryRun({ includeDrift: true });

    // An apply cannot choose: its own flag is refused.
    await expect(applyOf(planFile, { includeDrift: true })).rejects.toThrow(
      /--include-drift belongs to a dry run/,
    );
    expect(files('backup')).toEqual([]);
    const result = await applyOf(planFile);

    expect(result.plan.includeDrift).toBe(true);
    expect(await tables()).toEqual(repaired(true));
  });

  it('holds the drift column through an apply of a plan that held it', async () => {
    await seed();
    const { planFile } = await dryRun({ includeDrift: false });

    await applyOf(planFile);

    expect((await tables()).training[D.drift]?.flow_agreement_t1).toBe('4');
  });

  it('writes nothing the second time: the same plan, and a fresh dry run, both plan 0 rows', async () => {
    await seed();
    const { planFile } = await dryRun();
    await applyOf(planFile);
    const written = await tables();
    const backups = files('backup').length;

    // The reviewed plan again: every row it lists already holds its new values.
    const again = await applyOf(planFile);
    expect(again.applied).toEqual({
      backupFile: null,
      planned: 0,
      written: 0,
      changedSinceRead: [],
    });
    expect(exitCodeOf(again)).toBe(0);
    expect(formatApplyReport(again.applied!)).toBe(
      'Nothing to write: every date is already right.',
    );

    // A fresh dry run.
    const fresh = await dryRun();
    expect(planJson(fresh.planFile).rows).toEqual([]);
    expect(await tables()).toEqual(written);
    expect(files('backup')).toHaveLength(backups);
  });

  it('only checks the plan without --apply, and writes nothing', async () => {
    await seed();
    const { planFile } = await dryRun();
    const before = await tables();
    advance();

    const checked = await runRepair(options({ planFile, until: null }));

    expect(checked.apply).toBe(false);
    expect(checked.applied).toBeNull();
    expect(await tables()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('writes in statements of 500 rows a table, all in one transaction', async () => {
    await seedMany(501);
    const { planFile } = await dryRun({ until: '2026-12-10' });

    const result = await applyOf(planFile);

    expect(result.applied).toMatchObject({ planned: 501, written: 501 });
    expect(updates).toEqual([
      { table: 'training_features', rows: 500 },
      { table: 'training_features', rows: 1 },
    ]);
    expect(transactionSizes).toEqual([2]);
    const { rows } = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM training_features WHERE flow_agreement_t1 = 3',
    );
    expect(rows[0]?.n).toBe(501);
  });
});

/** `count` consecutive calendar dates from 2025-03-03. */
function manyDates(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(2025, 2, 3 + i)).toISOString().slice(0, 10),
  );
}

/**
 * `count` dates stored as the old rule built S1, with flow rows at both the EDT
 * and the EST clock time of each checkpoint: the one that is 10:00 and 10:30 ET
 * on that date is read, the other is an hour away and ignored.
 */
async function seedMany(count: number): Promise<void> {
  const dates = manyDates(count);
  await db.query(
    `INSERT INTO training_features
       (date, flow_agreement_t1, flow_agreement_t2, etf_tide_divergence_t1, etf_tide_divergence_t2)
     SELECT d::date, 5, 5, false, false FROM unnest($1::text[]) AS d`,
    [dates],
  );
  const rows = dates.flatMap((date) =>
    ['14:00', '14:30', '15:00', '15:30'].flatMap((time) =>
      S1.map(([source, ncp, npp]) => ({
        date,
        timestamp: `${date}T${time}:00Z`,
        source,
        ncp,
        npp,
      })),
    ),
  );
  await db.query(
    `INSERT INTO flow_data (date, timestamp, source, ncp, npp)
     SELECT * FROM unnest($1::date[], $2::timestamptz[], $3::text[], $4::numeric[], $5::numeric[])`,
    [
      rows.map((r) => r.date),
      rows.map((r) => r.timestamp),
      rows.map((r) => r.source),
      rows.map((r) => r.ncp),
      rows.map((r) => r.npp),
    ],
  );
}

// ── The guards ──────────────────────────────────────────────────────────────

describe('what an apply refuses, and what it leaves alone', () => {
  it('refuses a plan when a stored value has changed since the dry run, and writes nothing', async () => {
    await seed();
    const { planFile } = await dryRun();
    await db.query(
      `UPDATE training_features SET flow_agreement_t2 = 42 WHERE date = '2026-12-01'`,
    );
    const before = await tables();

    await expect(applyOf(planFile)).rejects.toThrow(
      /A fresh plan is not the plan in [\s\S]*training_features 2026-12-01: the stored values changed since the dry run \(flow_agreement_t2 5 then, 42 now\)/,
    );

    expect(await tables()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('refuses a plan when flow_data was restated since the dry run, though the new values are the same (a changed pin)', async () => {
    await seed();
    const { planFile } = await dryRun();
    // Market Tide's NPP 300 -> 301: still bear, so the values do not move.
    await db.query(
      `UPDATE flow_data SET npp = 301 WHERE date = '2026-12-01' AND source = 'market_tide'`,
    );
    const before = await tables();

    const attempt = applyOf(planFile);

    await expect(attempt).rejects.toThrow(
      /day_labels 2026-12-01: the flow_data rows or the stored settlement_direction changed since the dry run/,
    );
    await expect(attempt).rejects.toThrow(
      /training_features 2026-12-01: the flow_data rows or the stored settlement_direction changed since the dry run/,
    );
    expect(await tables()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('refuses a plan when a stored settlement_direction changed since the dry run', async () => {
    await seed();
    const { planFile } = await dryRun();
    await db.query(
      `UPDATE day_labels SET settlement_direction = 'UP' WHERE date = '2026-12-01'`,
    );
    const before = await tables();

    const attempt = applyOf(planFile);

    // The pin of the date holds the settlement direction: both rows of the date
    // are flagged, and the label no longer gives what the file writes.
    await expect(attempt).rejects.toThrow(
      /training_features 2026-12-01: the flow_data rows or the stored settlement_direction changed since the dry run/,
    );
    await expect(attempt).rejects.toThrow(
      /day_labels 2026-12-01 is in the file and is no longer planned \(it holds other values than the file writes\)/,
    );
    expect(await tables()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('refuses a plan when a date it lists has lost its flow_data rows, and a date the plan did not list is now planned', async () => {
    await seed();
    const { planFile } = await dryRun();
    await db.query(`DELETE FROM flow_data WHERE date = '2026-12-01'`);
    // The "right" date drifts back to the old rule: now a sign-rule change.
    await db.query(
      `UPDATE training_features SET flow_agreement_t1 = 5 WHERE date = '2026-12-07'`,
    );

    const attempt = applyOf(planFile);

    await expect(attempt).rejects.toThrow(
      /training_features 2026-12-07 is planned now and is not in the file/,
    );
    await expect(attempt).rejects.toThrow(
      /training_features 2026-12-01 is in the file and is no longer planned \(it is skipped now: no flow_data rows\)/,
    );
    expect(files('backup')).toEqual([]);
  });

  it('writes no row whose training_features columns changed between the read and the write, lists it, and still writes the other table of that date', async () => {
    await seed();
    const { planFile } = await dryRun();
    hooks.push({
      match: /UPDATE training_features/,
      run: async (query) => {
        await query(
          `UPDATE training_features SET flow_agreement_t2 = 42 WHERE date = '2026-12-02'`,
        );
      },
    });

    const result = await applyOf(planFile);

    expect(result.applied).toMatchObject({
      planned: 7,
      written: 6,
      changedSinceRead: [{ table: 'training_features', date: D.drift }],
    });
    expect(exitCodeOf(result)).toBe(1);
    expect(formatApplyReport(result.applied!)).toContain(
      'Changed since the read, not written (1): training_features 2026-12-02',
    );
    const after = await tables();
    // The row was left alone: the concurrent value stays, nothing else on it moved.
    expect(after.training[D.drift]).toEqual({
      ...OLD_TRAINING,
      flow_agreement_t1: '4',
      flow_agreement_t2: '42',
    });
    // The same date's label is a row of the other table, and it was written.
    expect(after.labels[D.drift]).toEqual(NEW_LABEL);
    expect(after.training[D.sign]).toEqual(NEW_TRAINING);
  });

  it('writes no label row whose completeness keys changed between the read and the write', async () => {
    await seed();
    const { planFile } = await dryRun();
    // range_category is one of the nine keys label_completeness counts.
    hooks.push({
      match: /UPDATE day_labels/,
      run: async (query) => {
        await query(
          `UPDATE day_labels SET range_category = NULL WHERE date = '2026-12-02'`,
        );
      },
    });

    const result = await applyOf(planFile);

    expect(result.applied).toMatchObject({
      planned: 7,
      written: 6,
      changedSinceRead: [{ table: 'day_labels', date: D.drift }],
    });
    const after = await tables();
    expect(after.labels[D.drift]).toEqual({
      ...OLD_LABEL,
      range_category: null,
    });
    expect(after.training[D.drift]?.flow_agreement_t2).toBe('3');
  });

  it('refuses a plan written for another database, naming only the one the file recorded', async () => {
    await seed();
    const { planFile } = await dryRun();
    const plan = planJson(planFile);
    writeFileSync(
      planFile,
      JSON.stringify({ ...plan, database: OTHER_DATABASE }),
    );
    getDbSpy.mockClear();

    const attempt = applyOf(planFile);

    await expect(attempt).rejects.toThrow(
      `was written for the database ${OTHER_DATABASE}, and DATABASE_URL names a different database`,
    );
    await expect(attempt).rejects.not.toThrow(/ep-test|pw-secret|owner/);
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(files('backup')).toEqual([]);
  });

  it('refuses a plan that records no usable database, and a dry run when DATABASE_URL names none', async () => {
    await seed();
    const { planFile } = await dryRun();
    const plan = planJson(planFile);
    writeFileSync(
      planFile,
      JSON.stringify({
        ...plan,
        database: '(DATABASE_URL missing or not a URL)',
      }),
    );
    getDbSpy.mockClear();

    await expect(applyOf(planFile)).rejects.toThrow(
      /records no usable database name/,
    );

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
    writeFileSync(bogus, '{"rows":[]}');

    await expect(runRepair(options({ planFile: bogus }))).rejects.toThrow(
      /is not a dry-run plan this script wrote/,
    );
  });

  it('refuses to write over an existing backup, before it writes to the database', async () => {
    await seed();
    const { planFile } = await dryRun({ date: D.sign, until: null });
    vi.setSystemTime(new Date('2026-12-14T18:30:00Z'));
    writeFileSync(
      join(dir, 'backup-2026-12-01-2026-12-14T18-30-00.000Z.json'),
      'earlier run',
    );
    const before = await tables();

    await expect(
      runRepair(options({ apply: true, planFile, until: null })),
    ).rejects.toThrow(
      /Refusing to overwrite .*backup-2026-12-01-.*Nothing was written to the database/,
    );

    expect(await tables()).toEqual(before);
  });

  it('refuses to overwrite an existing plan file', async () => {
    await seed();
    vi.setSystemTime(new Date('2026-12-14T18:30:00Z'));
    writeFileSync(
      join(dir, 'dry-run-first..2026-12-11-2026-12-14T18-30-00.000Z.json'),
      'earlier run',
    );

    await expect(runRepair(options())).rejects.toThrow(
      /Refusing to overwrite .*dry-run-first\.\.2026-12-11-/,
    );
  });
});

// ── A failure ───────────────────────────────────────────────────────────────

describe('a database error while writing', () => {
  it('rolls every statement back, in both tables, writes nothing, and names the backup and the undo command', async () => {
    await seed();
    const { planFile } = await dryRun();
    const before = await tables();
    // The training_features statement runs and succeeds; the day_labels one is
    // rejected, so the transaction must undo the first.
    failWhen = (text) =>
      /UPDATE day_labels/.test(text)
        ? new Error('connection reset by peer')
        : null;

    const attempt = applyOf(planFile);

    await expect(attempt).rejects.toThrow(
      /connection reset by peer\. The apply did not complete: the 7 planned rows are written in one transaction, so none of them was written by it\. Backup: .*backup-first\.\.2026-12-11-.*\.json\. .*npx tsx scripts\/repair-flow-sign\.ts --undo-file .*backup-first\.\.2026-12-11-.* --apply/,
    );
    // The first statement ran, and the second was rejected before it did.
    expect(updates.map((u) => u.table)).toEqual(['training_features']);
    expect(await tables()).toEqual(before);
    expect(files('backup-first')).toHaveLength(1);
  });

  it('reports a failure in a read as it is, and writes no plan file', async () => {
    await seed();
    const before = await tables();
    failWhen = (text) =>
      /FROM training_features/.test(text)
        ? new Error('permission denied for table training_features')
        : null;

    await expect(dryRun()).rejects.toThrow(
      'permission denied for table training_features',
    );

    expect(await tables()).toEqual(before);
    expect(files('dry-run')).toEqual([]);
  });

  it('reports a failure reading one date’s flow_data as it is, and writes no plan file', async () => {
    await seed();
    failWhen = (text) =>
      /FROM flow_data/.test(text) ? new Error('connection refused') : null;

    await expect(dryRun()).rejects.toThrow('connection refused');

    expect(files('dry-run')).toEqual([]);
  });

  it('says an undo did not complete, and restores nothing, when its write is rejected', async () => {
    await seed();
    const { planFile } = await dryRun();
    const applied = await applyOf(planFile);
    const written = await tables();
    failWhen = (text) =>
      /UPDATE day_labels/.test(text)
        ? new Error('connection reset by peer')
        : null;

    await expect(
      runUndo({
        file: applied.backupFile as string,
        apply: true,
        allowNight: false,
      }),
    ).rejects.toThrow(
      /connection reset by peer\. The undo did not complete: the rows are restored in one transaction, so none of them was restored by it\. Run the same command again\./,
    );

    expect(await tables()).toEqual(written);
  });
});

// ── Undo ────────────────────────────────────────────────────────────────────

describe('an undo', () => {
  it('counts what the backup holds without --apply, and writes nothing', async () => {
    await seed();
    const { planFile } = await dryRun();
    const applied = await applyOf(planFile);
    const written = await tables();

    const counted = await runUndo({
      file: applied.backupFile as string,
      apply: false,
      allowNight: false,
    });

    expect(counted).toMatchObject({ apply: false, rows: 7, restored: 0 });
    expect(formatUndoReport(counted)).toMatch(/The backup holds 7 rows/);
    expect(await tables()).toEqual(written);
  });

  it('restores every row to what it held, drift held and all, and a second undo restores nothing', async () => {
    await seed();
    const before = await tables();
    const { planFile } = await dryRun();
    const applied = await applyOf(planFile);

    const undone = await runUndo({
      file: applied.backupFile as string,
      apply: true,
      allowNight: false,
    });

    expect(undone).toMatchObject({
      rows: 7,
      restored: 7,
      changedSince: [],
      database: DATABASE,
    });
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(await tables()).toEqual(before);
    expect(formatUndoReport(undone)).toBe('Restored 7 of 7 rows.');

    const twice = await runUndo({
      file: applied.backupFile as string,
      apply: true,
      allowNight: false,
    });
    expect(twice.restored).toBe(0);
    expect(twice.changedSince).toHaveLength(7);
    expect(exitCodeOfUndo(twice)).toBe(1);
    expect(await tables()).toEqual(before);
  });

  it('restores no row that changed since the repair', async () => {
    await seed();
    const { planFile } = await dryRun();
    const applied = await applyOf(planFile);
    await db.query(
      `UPDATE training_features SET flow_agreement_t1 = 99 WHERE date = '2026-12-01'`,
    );

    const undone = await runUndo({
      file: applied.backupFile as string,
      apply: true,
      allowNight: false,
    });

    expect(undone).toMatchObject({
      restored: 6,
      changedSince: [{ table: 'training_features', date: D.sign }],
    });
    expect(exitCodeOfUndo(undone)).toBe(1);
    const after = await tables();
    expect(after.training[D.sign]?.flow_agreement_t1).toBe('99');
    expect(after.labels[D.sign]).toEqual(OLD_LABEL);
    expect(after.training[D.drift]).toEqual({
      ...OLD_TRAINING,
      flow_agreement_t1: '4',
    });
  });

  it('refuses a backup written for another database, before it connects', async () => {
    await seed();
    const { planFile } = await dryRun();
    const applied = await applyOf(planFile);
    const backup = planJson(applied.backupFile as string);
    writeFileSync(
      applied.backupFile as string,
      JSON.stringify({ ...backup, database: OTHER_DATABASE }),
    );
    getDbSpy.mockClear();
    const written = await tables();

    await expect(
      runUndo({
        file: applied.backupFile as string,
        apply: true,
        allowNight: false,
      }),
    ).rejects.toThrow(`was written for the database ${OTHER_DATABASE}`);
    // A count is refused too: the file is not this database's.
    await expect(
      runUndo({
        file: applied.backupFile as string,
        apply: false,
        allowNight: false,
      }),
    ).rejects.toThrow(`was written for the database ${OTHER_DATABASE}`);

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(await tables()).toEqual(written);
  });

  it('refuses a file that is not a backup', async () => {
    const bogus = join(dir, 'bogus.json');
    writeFileSync(bogus, '{"rows":[]}');

    await expect(
      runUndo({ file: bogus, apply: true, allowNight: false }),
    ).rejects.toThrow(/is not a backup this script wrote/);
  });
});

// ── The paths it prints ─────────────────────────────────────────────────────

describe('the files it names', () => {
  // `--backup-dir plans` and `--plan plans/<file>`, run from `dir`: the files go
  // to <dir>/plans, and every report and error says where, not "plans/...".
  const typedPlan = (file: string): string => join('plans', basename(file));

  it('names its plan and backup files by absolute path, a relative --backup-dir and --plan included', async () => {
    await seed();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const { result, planFile } = await dryRun({ backupDir: 'plans' });
      const typed = typedPlan(planFile);
      advance();
      const checked = await runRepair(
        options({ backupDir: 'plans', planFile: typed, until: null }),
      );
      const applied = await applyOf(typed, { backupDir: 'plans' });

      expect(isAbsolute(planFile)).toBe(true);
      expect(planFile).toBe(join(dir, 'plans', basename(planFile)));
      expect(readdirSync(join(dir, 'plans'))).toHaveLength(2);
      expect(formatReport(result)).toContain(`Plan file: ${planFile}`);
      // The check and the apply name the file they read by its absolute path,
      // not as it was typed.
      expect(checked.planFile).toBe(planFile);
      expect(formatReport(checked)).toContain(`Plan file: ${planFile}`);
      expect(applied.planFile).toBe(planFile);
      expect(formatReport(applied)).toContain(`Plan file: ${planFile}`);
      const backup = applied.backupFile ?? '';
      expect(isAbsolute(backup)).toBe(true);
      expect(dirname(backup)).toBe(join(dir, 'plans'));
      expect(formatApplyReport(applied.applied!)).toContain(
        `Backup: ${backup}`,
      );
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names a file by absolute path in every refusal, however it was typed', async () => {
    await seed();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const { planFile } = await dryRun({ backupDir: 'plans' });
      const typed = typedPlan(planFile);

      await expect(
        applyOf(typed, { backupDir: 'plans', all: false }),
      ).rejects.toThrow(`${planFile} covers more than one date (first..`);

      // A stored value moves, so the plan is stale.
      await db.query(
        `UPDATE training_features SET flow_agreement_t2 = 42 WHERE date = '2026-12-01'`,
      );
      await expect(applyOf(typed, { backupDir: 'plans' })).rejects.toThrow(
        `A fresh plan is not the plan in ${planFile}. Nothing was written.`,
      );

      const bogus = join(dir, 'bogus.json');
      writeFileSync(bogus, '{"rows":[]}');
      await expect(
        runRepair(options({ planFile: 'bogus.json' })),
      ).rejects.toThrow(`${bogus} is not a dry-run plan this script wrote`);
      await expect(
        runUndo({ file: 'bogus.json', apply: true, allowNight: false }),
      ).rejects.toThrow(`${bogus} is not a backup this script wrote`);

      writeFileSync(
        planFile,
        JSON.stringify({ ...planJson(planFile), database: OTHER_DATABASE }),
      );
      await expect(applyOf(typed, { backupDir: 'plans' })).rejects.toThrow(
        `${planFile} was written for the database ${OTHER_DATABASE}`,
      );
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names the backup and the undo file by absolute path when a write fails, and when an undo is refused', async () => {
    await seed();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const { planFile } = await dryRun({ backupDir: 'plans' });
      failWhen = (text) =>
        /UPDATE day_labels/.test(text)
          ? new Error('connection reset by peer')
          : null;

      const failure = await applyOf(planFile, { backupDir: 'plans' }).catch(
        (err: unknown) => err,
      );

      const name = readdirSync(join(dir, 'plans')).find((f) =>
        f.startsWith('backup-'),
      );
      const backup = join(dir, 'plans', name ?? '');
      expect((failure as Error).message).toContain(`Backup: ${backup}.`);
      expect((failure as Error).message).toContain(
        `--undo-file "${backup}" --apply`,
      );
      failWhen = null;
      writeFileSync(
        backup,
        JSON.stringify({ ...planJson(backup), database: OTHER_DATABASE }),
      );
      await expect(
        runUndo({
          file: join('plans', name ?? ''),
          apply: false,
          allowNight: false,
        }),
      ).rejects.toThrow(`${backup} was written for the database`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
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
