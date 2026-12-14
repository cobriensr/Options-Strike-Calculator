// @vitest-environment node

/**
 * Tests for the late-snapshot-picks repair (scripts/repair-late-snapshot-picks.ts
 * -> ./late-snapshot-picks.ts): the pure planner, then every read and write on
 * pglite (Postgres in WASM).
 *
 * `training_features` is the real table, built from every migration that touches
 * it (the list `build-features-upsert-pglite.test.ts` uses), so its column types
 * are the production ones. `market_snapshots` is a stub that carries
 * the real column types of the columns the build's pick reads, so
 * SNAPSHOT_TRUST_COLUMNS_SQL (the CT time-zone math) runs against real Postgres.
 * Three module boundaries are replaced: `getDb()` returns a neon-shaped client
 * over pglite (tagged template, `query` and `transaction`, the last in one pglite
 * transaction); `fetch`, which stands for the deployed cron: its stub runs a
 * small stand-in for the rebuild on pglite, so the apply sees a row really
 * change; and `node:timers/promises`, whose `setTimeout` is the wait before a
 * restore after no answer (it records the wait and moves the faked clock, it
 * never sleeps). No database or network is reached; the plan and backup files go
 * to a temp directory, and the progress lines the library writes to stderr are
 * caught.
 *
 * The world (45 dates, 2026-09-01 on, every one picked at 10:00 CT unless said):
 *
 *   A  (index 12)  stored from its 10:05 row. 09:45 is trusted (the new pick); a
 *                  09:58 row was saved three hours late (not trusted)
 *   B  (index 14)  stored from its 10:05 row, the only trusted one: no new pick
 *   H  (index 20)  stored values match no snapshot: check by hand
 *   X  (index 25)  stored values match a 09:50 and a 10:05 row: check by hand
 *   N  (index 30)  no stored vix, vix1d, spx_open, sigma and no vvix, and
 *                  feature_completeness 0: what a build with no pick stores
 *   Z  (index 40)  the same NULLs but feature_completeness 0.90: what a stopped
 *                  apply leaves, so check by hand
 *
 * vvix is 90 to 102 by index, so a date's percentile is its rank in the 20
 * earlier values: `percentilesOf` below is that rule written out for the test.
 */

import {
  existsSync,
  mkdirSync,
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
  type MockInstance,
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

// The wait before a restore after no answer: recorded, never slept.
const { sleepMock } = vi.hoisted(() => ({ sleepMock: vi.fn() }));
vi.mock('node:timers/promises', () => ({ setTimeout: sleepMock }));

// The rename that puts a finished backup in place, which a test makes fail the
// way a file lock does. It runs the real rename unless a test says otherwise.
const { renameMock } = vi.hoisted(() => ({ renameMock: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) =>
      renameMock(...args) as ReturnType<typeof actual.renameSync>,
  };
});
const fsActual = await vi.importActual<typeof import('node:fs')>('node:fs');

import {
  featureSnapshotRejection,
  featureSnapshotRejectionBeforeCut,
} from '../../api/cron/build-features.js';
import { parseEntryTimeMinutes } from '../../src/utils/entry-time.js';
import { databaseOf } from './db-host.js';
import {
  BLANK_COLUMNS,
  USAGE,
  buildPlan,
  checkApplyScope,
  classifyAll,
  classifyDate,
  comparePlan,
  exitCodeOf,
  exitCodeOfUndo,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  parseArgs,
  requireByHandDates,
  runRepair,
  runUndo,
  scopeLabel,
  type ApplyResult,
  type RepairPlan,
  type RunOptions,
  type RunResult,
  type SnapshotRow,
  type StoredRow,
} from './late-snapshot-picks.js';

/**
 * The migrations that create training_features (#9) or add a column to it, in
 * order: the list build-features-upsert-pglite.test.ts builds the table from.
 */
const TRAINING_FEATURES_MIGRATIONS = [
  9, 11, 21, 22, 24, 26, 29, 31, 33, 61, 213, 214,
];

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_DATABASE_URL =
  'postgres://owner:pw-secret@ep-other.neon.tech/neondb';
const APP_URL = 'https://app.example.test';
const CRON_SECRET = 'cron-bearer-s3cr3t-value';

// ── The pure planner ────────────────────────────────────────────────────────

/** A trusted live save at its own slot, SPX 5700 in 5690-5710. */
function snapshot(
  id: number,
  entryTime: string,
  values: Partial<SnapshotRow> = {},
): SnapshotRow {
  const slot = parseEntryTimeMinutes(entryTime);
  return {
    id,
    entry_time: entryTime,
    vix: '18.00',
    vix1d: '16.00',
    spx_open: '5700.00',
    sigma: '0.012000',
    spx: '5700',
    spx_low: '5690',
    spx_high: '5710',
    is_backtest: false,
    flag_reliable: true,
    missing_yesterday: false,
    saved_day_offset: 0,
    saved_minutes_ct: Number.isNaN(slot) ? 600 : slot,
    ...values,
  };
}

function stored(values: Partial<StoredRow> = {}): StoredRow {
  return {
    date: '2026-09-14',
    vix: '18.00',
    vix1d: '16.00',
    spx_open: '5700.00',
    sigma: '0.012000',
    feature_completeness: '0.90',
    rowMd5: 'a'.repeat(32),
    ...values,
  };
}

describe('featureSnapshotRejectionBeforeCut', () => {
  it.each([
    [
      'a trusted 10:05 row passes the rule before the cut',
      '10:05 AM CT',
      {},
      null,
    ],
    [
      'a 10:05 row saved 3 hours late still fails saved-late, which the cut hides',
      '10:05 AM CT',
      { saved_minutes_ct: 785 },
      'saved-late',
    ],
    [
      'a 10:05 row with no range fails no-price-range',
      '10:05 AM CT',
      { spx_low: null },
      'no-price-range',
    ],
    ['11:05 AM CT is outside the window', '11:05 AM CT', {}, 'outside-window'],
    ['pre-market has no slot', 'pre-market', {}, 'no-slot'],
    ['10:00 AM CT passes', '10:00 AM CT', {}, null],
    [
      'a 9:55 stale tab fails stale-tab',
      '9:55 AM CT',
      { saved_day_offset: 1, saved_minutes_ct: 595 },
      'stale-tab',
    ],
  ])('%s', (_label, entryTime, overrides, expected) => {
    const row = snapshot(1, entryTime, overrides as Partial<SnapshotRow>);
    expect(featureSnapshotRejectionBeforeCut(row)).toBe(expected);
  });

  it('agrees with featureSnapshotRejection on every slot at or before 10:00', () => {
    for (const entryTime of [
      '9:00 AM CT',
      '9:30 AM CT',
      '9:59 AM CT',
      '10:00 AM CT',
    ]) {
      for (const overrides of [
        {},
        { saved_minutes_ct: 900 },
        { spx: null },
        { missing_yesterday: true },
      ]) {
        const row = snapshot(1, entryTime, overrides as Partial<SnapshotRow>);
        expect(featureSnapshotRejectionBeforeCut(row), entryTime).toBe(
          featureSnapshotRejection(row),
        );
      }
    }
  });
});

describe('classifyDate', () => {
  const nine45 = snapshot(1, '9:45 AM CT', { vix: '17.00', vix1d: '15.00' });
  const ten05 = snapshot(2, '10:05 AM CT');
  const nine55 = snapshot(3, '9:55 AM CT', { vix: '19.00', vix1d: '17.00' });

  it('a stored row equal to the 10:05 snapshot is affected, and gets the cron rule’s new pick', () => {
    expect(classifyDate(stored(), [nine45, ten05])).toEqual({
      kind: 'affected',
      stored: [{ id: 2, entryTime: '10:05 AM CT' }],
      newPick: { id: 1, entryTime: '9:45 AM CT' },
    });
  });

  it('a stored row equal to the 9:55 snapshot is not affected', () => {
    const row = stored({ vix: '19.00', vix1d: '17.00' });
    expect(classifyDate(row, [nine55, ten05])).toEqual({ kind: 'fine' });
  });

  it('a stored row equal to no snapshot goes to the check-by-hand list', () => {
    const verdict = classifyDate(stored({ vix: '25.55' }), [nine45, ten05]);
    expect(verdict).toMatchObject({ kind: 'by-hand' });
    expect(verdict.kind === 'by-hand' && verdict.reason).toMatch(
      /no trusted snapshot/,
    );
  });

  it('a stored row that equals a 9:50 and a 10:05 row goes to the check-by-hand list', () => {
    const nine50 = snapshot(4, '9:50 AM CT');
    const verdict = classifyDate(stored(), [nine50, ten05]);
    expect(verdict.kind).toBe('by-hand');
    expect(verdict.kind === 'by-hand' && verdict.reason).toContain(
      '9:50 AM CT, 10:05 AM CT',
    );
  });

  it('matches only rows the rule before the cut trusted: a late save does not stand for the stored row', () => {
    const late = snapshot(5, '10:05 AM CT', { saved_minutes_ct: 785 });
    expect(classifyDate(stored(), [late]).kind).toBe('by-hand');
  });

  it('a date with no trusted slot by 10:00 has no new pick', () => {
    expect(classifyDate(stored(), [ten05])).toEqual({
      kind: 'affected',
      stored: [{ id: 2, entryTime: '10:05 AM CT' }],
      newPick: null,
    });
  });

  const NO_VALUES = { vix: null, vix1d: null, spx_open: null, sigma: null };

  it('a date with no vix, vix1d or sigma and a completeness of 0 has no pick to repair', () => {
    const row = stored({ ...NO_VALUES, feature_completeness: '0.00' });
    expect(classifyDate(row, [ten05])).toEqual({ kind: 'no-stored-pick' });
  });

  it('a date left with no pick keeps an spx_open from outcomes, which is not a stored pick', () => {
    const row = stored({
      ...NO_VALUES,
      spx_open: '5701.00',
      feature_completeness: '0',
    });
    expect(classifyDate(row, [ten05])).toEqual({ kind: 'no-stored-pick' });
  });

  it.each([
    ['0.90', '0.90'],
    ['0.01', '0.01'],
    [null, 'NULL'],
  ])(
    'the same NULLs with a completeness of %s are what a stopped apply leaves: check by hand',
    (completeness, shownAs) => {
      const row = stored({ ...NO_VALUES, feature_completeness: completeness });

      const verdict = classifyDate(row, [ten05]);

      expect(verdict.kind).toBe('by-hand');
      expect(verdict.kind === 'by-hand' && verdict.reason).toContain(
        `feature_completeness is ${shownAs}`,
      );
    },
  );

  it('the same NULLs on a date with no snapshot row are not a blank: there was nothing to blank', () => {
    const row = stored({ ...NO_VALUES, feature_completeness: '0.70' });
    expect(classifyDate(row, [])).toEqual({ kind: 'no-stored-pick' });
  });

  it('reads a NaN or NULL open on the snapshot as the NULL the build stores', () => {
    const noOpen = snapshot(6, '10:05 AM CT', { spx_open: 'NaN' });
    expect(classifyDate(stored({ spx_open: null }), [noOpen]).kind).toBe(
      'affected',
    );
  });

  it('compares numbers, not text: 18 and 18.00 are equal', () => {
    expect(classifyDate(stored({ vix: '18' }), [ten05]).kind).toBe('affected');
  });
});

describe('buildPlan', () => {
  const rows = [
    stored({ date: '2026-09-01', rowMd5: '1'.repeat(32) }),
    stored({ date: '2026-09-02', rowMd5: '2'.repeat(32) }),
    stored({
      date: '2026-09-03',
      vix: null,
      vix1d: null,
      spx_open: null,
      sigma: null,
    }),
    stored({ date: '2026-09-04', vix: '99.00' }),
    stored({ date: '2026-09-05', rowMd5: '5'.repeat(32) }),
  ];
  const snapshotsOf = new Map<string, readonly SnapshotRow[]>([
    ['2026-09-01', [snapshot(1, '10:05 AM CT')]],
    ['2026-09-02', [snapshot(2, '9:50 AM CT'), snapshot(3, '10:05 AM CT')]],
    ['2026-09-04', [snapshot(4, '10:00 AM CT')]],
    ['2026-09-05', [snapshot(5, '9:55 AM CT'), snapshot(6, '10:05 AM CT')]],
  ]);

  it('lists only the dates picked after 10:00 CT, and counts the rest', () => {
    const plan = buildPlan(classifyAll(rows, snapshotsOf), new Map());
    expect(plan.dates.map((d) => d.date)).toEqual(['2026-09-01']);
    expect(plan).toMatchObject({
      read: 5,
      fine: 0,
      noStoredPick: 1,
    });
    expect(plan.byHand.map((b) => b.date)).toEqual([
      '2026-09-02',
      '2026-09-04',
      '2026-09-05',
    ]);
  });

  it('leaves a date the plan repairs itself out of an earlier date’s vvix list', () => {
    const both = [
      stored({ date: '2026-09-01', rowMd5: '1'.repeat(32) }),
      stored({ date: '2026-09-02', rowMd5: '2'.repeat(32) }),
    ];
    const snaps = new Map<string, readonly SnapshotRow[]>([
      ['2026-09-01', [snapshot(1, '10:05 AM CT')]],
      ['2026-09-02', [snapshot(2, '10:05 AM CT')]],
    ]);
    const later = new Map([
      ['2026-09-01', ['2026-09-02', '2026-09-03', '2026-09-04']],
      ['2026-09-02', ['2026-09-03', '2026-09-04']],
    ]);

    const plan = buildPlan(classifyAll(both, snaps), later);

    expect(plan.dates.map((d) => d.vvixDates)).toEqual([
      ['2026-09-03', '2026-09-04'],
      ['2026-09-03', '2026-09-04'],
    ]);
  });

  it('blanks exactly 23 columns: the 18 copied fields and the 5 derived ones', () => {
    expect(BLANK_COLUMNS).toHaveLength(23);
    expect(new Set(BLANK_COLUMNS).size).toBe(23);
    expect([...BLANK_COLUMNS]).toEqual([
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
      'spx_open',
      'sigma',
      'hours_remaining',
      'ic_ceiling',
      'put_spread_ceiling',
      'call_spread_ceiling',
      'opening_range_signal',
      'opening_range_pct_consumed',
      'prev_day_vix_change',
      'rv_iv_ratio',
      'vix_term_slope',
      'vvix_percentile',
      'rv_iv_ratio_10ct',
    ]);
  });

  it('comparePlan names a date whose pin moved, and lets a date already repaired go', () => {
    const plan = buildPlan(
      classifyAll(rows.slice(0, 1), snapshotsOf),
      new Map(),
    );
    const moved = {
      ...plan,
      dates: plan.dates.map((d) => ({ ...d, rowMd5: 'f'.repeat(32) })),
    };
    expect(comparePlan(plan.dates, moved.dates)).toHaveLength(1);
    expect(comparePlan(plan.dates, plan.dates)).toEqual([]);
    expect(comparePlan(plan.dates, [])).toEqual([]);
  });
});

describe('parseArgs, exit codes and reports', () => {
  it.each([
    [['--date', '2026-09-14'], { date: '2026-09-14', apply: false }],
    [['--plan', 'p.json'], { planFile: 'p.json', apply: false }],
    [['--plan', 'p.json', '--apply'], { planFile: 'p.json', apply: true }],
    [
      ['--plan', 'p.json', '--apply', '--all'],
      { planFile: 'p.json', apply: true, all: true },
    ],
    [['--undo-file', 'b.json', '--apply'], { undoFile: 'b.json', apply: true }],
    [['--help'], { help: true }],
    [['--env-file', 'e.env'], { envFile: 'e.env' }],
  ])('parses %j', (argv, expected) => {
    expect(parseArgs(argv)).toMatchObject(expected);
  });

  it.each([
    [['--apply'], /without --plan/],
    [['--all'], /only confirms --apply/],
    [['--plan', 'p.json', '--date', '2026-09-14'], /contradicts --date/],
    [['--undo-file', 'b.json', '--plan', 'p.json'], /contradicts/],
    [['--date', '2026-02-30'], /real date/],
    [['--date'], /needs a value/],
    [['--nope'], /unknown argument/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('exits 1 for an apply with a date that is not done, and 0 otherwise', () => {
    const done = {
      date: 'd',
      state: 'done' as const,
      backupFile: null,
      note: '',
      moved: [],
      vvixMoved: [],
      restored: false,
    };
    expect(exitCodeOf({ applied: null })).toBe(0);
    expect(exitCodeOf({ applied: { dates: [done], notRun: [] } })).toBe(0);
    for (const state of ['stale', 'failed'] as const) {
      expect(
        exitCodeOf({ applied: { dates: [{ ...done, state }], notRun: [] } }),
      ).toBe(1);
    }
  });

  it('exits 1 for an undo that left a row changed since', () => {
    const base = {
      apply: true,
      rows: 2,
      restored: 1,
      already: 0,
      database: DATABASE,
      closeError: null,
    };
    expect(exitCodeOfUndo({ ...base, changedSince: [] })).toBe(0);
    expect(exitCodeOfUndo({ ...base, changedSince: ['2026-09-14'] })).toBe(1);
    expect(exitCodeOfUndo({ ...base, apply: false, changedSince: ['x'] })).toBe(
      0,
    );
    // Restored, but the backup could not be marked finished: still a failure.
    expect(
      exitCodeOfUndo({ ...base, changedSince: [], closeError: 'EPERM' }),
    ).toBe(1);
  });

  it('says NOT RESTORED for a failed date whose restore failed too, and names the undo commands newest first', () => {
    const applied: ApplyResult = {
      dates: [
        {
          date: '2026-09-14',
          state: 'done',
          backupFile: 'b-14.json',
          note: 'HTTP 200',
          moved: [{ column: 'vix', before: '18.50', after: '18.00' }],
          vvixMoved: ['2026-09-15'],
          restored: false,
        },
        {
          date: '2026-09-16',
          state: 'done',
          backupFile: 'b-16.json',
          note: 'HTTP 200',
          moved: [],
          vvixMoved: [],
          restored: false,
        },
        {
          date: '2026-09-18',
          state: 'failed',
          backupFile: 'b-18.json',
          note: 'the rebuild failed',
          moved: [],
          vvixMoved: [],
          restored: false,
        },
      ],
      notRun: ['2026-09-20'],
    };
    const text = formatApplyReport(applied);
    expect(text).toContain('NOT RESTORED');
    expect(text).toContain('vix: 18.50 -> 18.00');
    expect(text).toContain('Not run, the run stopped: 2026-09-20');
    expect(text.indexOf('b-16.json --apply')).toBeLessThan(
      text.indexOf('b-14.json --apply'),
    );
  });

  it('reports an empty apply and an undo count', () => {
    expect(formatApplyReport({ dates: [], notRun: [] })).toMatch(
      /Nothing to write/,
    );
    expect(
      formatUndoReport({
        apply: false,
        rows: 3,
        restored: 0,
        already: 0,
        changedSince: [],
        database: DATABASE,
        closeError: null,
      }),
    ).toMatch(/holds 3 rows/);
  });
});

// ── The database side, on pglite ────────────────────────────────────────────

/** A query a hook may run: inside the transaction when the statement is in one. */
type Query = (text: string, params?: unknown[]) => Promise<unknown>;
interface LazyQuery {
  text: string;
  params: unknown[];
}
interface Hook {
  match: RegExp;
  /** Runs just before the nth statement the pattern matches. */
  nth: number;
  seen: number;
  run: (query: Query) => Promise<void>;
}

let db: PGlite;
let dir: string;
const env = { ...process.env };
/** Rejects a statement by its SQL text and parameters. */
let failWhen: ((text: string, params: unknown[]) => Error | null) | null = null;
/** A statement this matches runs and commits, and then its answer is lost. */
let loseAnswerOf: RegExp | null = null;
let hooks: Hook[] = [];
const statements: string[] = [];
/** What the library wrote to stderr (its progress lines), one entry per write. */
const stderrLines: string[] = [];
let stderrSpy: MockInstance<typeof process.stderr.write>;
const fetchMock = vi.fn();

const writes = (): string[] =>
  statements.filter((s) => /^\s*(UPDATE|INSERT|DELETE)\b/i.test(s));

/** Run `run` just before the nth statement whose text matches. */
function onStatement(
  match: RegExp,
  run: (query: Query) => Promise<void>,
  nth = 1,
): void {
  hooks.push({ match, nth, seen: 0, run });
}

beforeAll(async () => {
  db = await PGlite.create();
  // Every migration that creates training_features (#9) or adds a column to it:
  // the list build-features-upsert-pglite.test.ts builds the table from.
  for (const id of TRAINING_FEATURES_MIGRATIONS) await applyMigration(db, id);
  await db.exec(`
    CREATE TABLE market_snapshots (
      id SERIAL PRIMARY KEY,
      date DATE NOT NULL,
      entry_time TEXT NOT NULL,
      spx DECIMAL(10,2), spx_open DECIMAL(10,2),
      spx_high DECIMAL(10,2), spx_low DECIMAL(10,2),
      vix DECIMAL(6,2), vix1d DECIMAL(6,2), vvix DECIMAL(6,2),
      sigma DECIMAL(8,6), cluster_mult DECIMAL(6,4), rv_annualized DECIMAL(8,6),
      is_backtest BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (date, entry_time));
  `);

  const check = (text: string, params: unknown[]): void => {
    statements.push(text);
    const error = failWhen?.(text, params) ?? null;
    if (error) throw error;
  };
  const trigger = async (text: string, query: Query): Promise<void> => {
    for (const hook of hooks) {
      if (!hook.match.test(text)) continue;
      hook.seen += 1;
      if (hook.seen === hook.nth) await hook.run(query);
    }
  };
  const run = async (text: string, params: unknown[]): Promise<unknown[]> => {
    check(text, params);
    await trigger(text, (t, p) => db.query(t, p));
    const { rows } = await db.query(text, params);
    if (loseAnswerOf?.test(text)) throw new Error('answer lost');
    return rows;
  };
  const txn = {
    query: (text: string, params: unknown[] = []): LazyQuery => ({
      text,
      params,
    }),
  };
  holder.sql = Object.assign(
    (strings: TemplateStringsArray, ...params: unknown[]) =>
      run(
        strings.reduce((acc, part, i) => `${acc}$${i}${part}`),
        params,
      ),
    {
      query: (text: string, params: unknown[] = []) => run(text, params),
      transaction: (
        queries: LazyQuery[] | ((t: typeof txn) => LazyQuery[]),
      ) => {
        const list = typeof queries === 'function' ? queries(txn) : queries;
        return db
          .transaction(async (tx) => {
            const results: unknown[][] = [];
            for (const q of list) {
              check(q.text, q.params);
              await trigger(q.text, (t, p) => tx.query(t, p));
              results.push((await tx.query(q.text, q.params)).rows);
            }
            return results;
          })
          .then((results) => {
            // Committed, and the answer is lost on the way back.
            if (list.some((q) => loseAnswerOf?.test(q.text))) {
              throw new Error('answer lost');
            }
            return results;
          });
      },
    },
  );
}, 120_000);

afterAll(async () => {
  await db.close();
});

// ── The world ───────────────────────────────────────────────────────────────

const TOTAL = 45;
const A = 12;
const B = 14;
const H = 20;
const X = 25;
const N = 30;
const Z = 40;
const dateOf = (i: number): string =>
  new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10);

/** The stored vvix by index; N and Z hold none, A and B the 10:05 rows' 96 and 97. */
const INITIAL_VVIX: Array<number | null> = Array.from(
  { length: TOTAL },
  (_, i) => (i === N || i === Z ? null : 90 + ((i * 7) % 13)),
);
/** The new pick of A is a 9:45 row that holds a vvix of 120. */
const A_NEW_VVIX = 120;

/** Each date's percentile of its vvix over its 20 earlier values (10 at least). */
function percentilesOf(
  vvix: ReadonlyArray<number | null>,
): Array<string | null> {
  return vvix.map((v, i) => {
    if (v == null) return null;
    const prior = vvix
      .slice(0, i)
      .filter((x): x is number => x != null)
      .slice(-20);
    if (prior.length < 10) return null;
    return (prior.filter((x) => x <= v).length / prior.length).toFixed(4);
  });
}

/** The first `n` indexes after `from` that hold a vvix in `vvix`. */
const nextWithVvix = (
  vvix: ReadonlyArray<number | null>,
  from: number,
  n: number,
): number[] =>
  vvix
    .map((v, i) => (v != null && i > from ? i : -1))
    .filter((i) => i >= 0)
    .slice(0, n);

/** The date after B's 20th: its percentile is seeded wrong, to show it is not touched. */
const SENTINEL = nextWithVvix(INITIAL_VVIX, B, 21).at(-1)!;
const SENTINEL_PCT = '0.1111';

/** The id of each seeded snapshot, by `date|entry_time`. */
const snapshotIds = new Map<string, number>();
const idOf = (i: number, entry: string): number =>
  snapshotIds.get(`${dateOf(i)}|${entry}`)!;

interface SnapValues {
  vix: string | null;
  vix1d: string | null;
  spxOpen: string | null;
  sigma: string | null;
  vvix: string | null;
}

async function seedSnapshot(
  i: number,
  entry: string,
  clock: string,
  v: SnapValues,
  savedClock = clock,
): Promise<void> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO market_snapshots
       (date, entry_time, spx, spx_low, spx_high, spx_open, vix, vix1d, vvix,
        sigma, cluster_mult, rv_annualized, is_backtest, created_at)
     VALUES ($1::date, $2, 5700, 5690, 5710, $3, $4, $5, $6, $7, 1, 0.15, false,
             ($1::date + $8::time) AT TIME ZONE 'America/Chicago')
     RETURNING id`,
    [dateOf(i), entry, v.spxOpen, v.vix, v.vix1d, v.vvix, v.sigma, savedClock],
  );
  snapshotIds.set(`${dateOf(i)}|${entry}`, rows[0]!.id);
}

/** The 10:00 row every date is stored from, unless the world says otherwise. */
const baseValues = (i: number): SnapValues => ({
  vix: (15 + i / 10).toFixed(2),
  vix1d: (14 + i / 10).toFixed(2),
  spxOpen: (5700 + i).toFixed(2),
  sigma: (0.01 + i / 10000).toFixed(6),
  vvix: INITIAL_VVIX[i] == null ? null : INITIAL_VVIX[i]!.toFixed(2),
});

const A_TEN05: SnapValues = {
  vix: '18.50',
  vix1d: '16.20',
  spxOpen: '5700.00',
  sigma: '0.012300',
  vvix: '96.00',
};
const A_NINE45: SnapValues = {
  vix: '18.00',
  vix1d: '15.90',
  spxOpen: '5699.50',
  sigma: '0.011900',
  vvix: A_NEW_VVIX.toFixed(2),
};
const B_TEN05: SnapValues = {
  vix: '19.50',
  vix1d: '17.20',
  spxOpen: '5710.00',
  sigma: '0.013000',
  vvix: '97.00',
};

/** The 23 columns, all filled, for a stored row. */
function stored23(
  v: SnapValues,
  vvixPct: string | null,
): Record<string, string | null> {
  return {
    vix: v.vix,
    vix1d: v.vix1d,
    vix9d: '17.00',
    vvix: v.vvix,
    vix1d_vix_ratio: '0.9000',
    vix_vix9d_ratio: '1.0500',
    regime_zone: 'GREEN',
    cluster_mult: '1.2000',
    dow_mult: '1.1000',
    dow_label: 'Tue',
    spx_open: v.spxOpen,
    sigma: v.sigma,
    hours_remaining: '5.00',
    ic_ceiling: '12',
    put_spread_ceiling: '14',
    call_spread_ceiling: '15',
    opening_range_signal: 'BULLISH',
    opening_range_pct_consumed: '0.4500',
    prev_day_vix_change: '0.50',
    rv_iv_ratio: '0.8000',
    vix_term_slope: '0.0100',
    vvix_percentile: vvixPct,
    rv_iv_ratio_10ct: '0.7500',
  };
}

async function insertTf(
  i: number,
  v: SnapValues,
  vvixPct: string | null,
  completeness = '0.90',
): Promise<void> {
  const values: Record<string, string | null> = {
    ...stored23(v, vvixPct),
    feature_completeness: completeness,
    realized_vol_5d: '0.100000',
  };
  const names = Object.keys(values);
  const marks = names.map((_, k) => '$' + String(k + 2)).join(', ');
  await db.query(
    `INSERT INTO training_features (date, ${names.join(', ')})
     VALUES ($1::date, ${marks})`,
    [dateOf(i), ...names.map((n) => values[n])],
  );
}

async function seedWorld(): Promise<void> {
  snapshotIds.clear();
  const pct = percentilesOf(INITIAL_VVIX);
  for (let i = 0; i < TOTAL; i += 1) {
    let v = baseValues(i);
    if (i === A) v = A_TEN05;
    if (i === B) v = B_TEN05;
    if (i === H) v = { ...v, vix: '19.99' };
    const storedPct = i === SENTINEL ? SENTINEL_PCT : pct[i]!;
    if (i === N || i === Z) {
      const none = {
        vix: null,
        vix1d: null,
        spxOpen: null,
        sigma: null,
        vvix: null,
      };
      // N is what a build with no pick stores (completeness 0). Z is what a
      // stopped apply leaves: the same NULLs under the old completeness.
      await insertTf(i, none, null, i === N ? '0.00' : '0.90');
    } else {
      await insertTf(i, v, storedPct);
    }
    if (i === A) {
      await seedSnapshot(i, '9:45 AM CT', '09:45', A_NINE45);
      await seedSnapshot(
        i,
        '9:58 AM CT',
        '09:58',
        { ...A_NINE45, vix: '17.00' },
        '13:30',
      );
      await seedSnapshot(i, '10:05 AM CT', '10:05', A_TEN05);
    } else if (i === B) {
      await seedSnapshot(i, '10:05 AM CT', '10:05', B_TEN05);
      await seedSnapshot(i, '11:30 AM CT', '11:30', {
        ...B_TEN05,
        vix: '20.00',
      });
    } else if (i === X) {
      await seedSnapshot(i, '9:50 AM CT', '09:50', baseValues(i));
      await seedSnapshot(i, '10:05 AM CT', '10:05', baseValues(i));
    } else if (i === H) {
      await seedSnapshot(i, '10:00 AM CT', '10:00', baseValues(i));
    } else {
      await seedSnapshot(i, '10:00 AM CT', '10:00', baseValues(i));
    }
  }
}

beforeEach(async () => {
  await db.exec(
    `TRUNCATE training_features, market_snapshots RESTART IDENTITY`,
  );
  await db.exec('RESET TimeZone');
  await seedWorld();
  dir = mkdtempSync(join(tmpdir(), 'late-snapshot-picks-'));
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.APP_URL = APP_URL;
  process.env.CRON_SECRET = CRON_SECRET;
  failWhen = null;
  loseAnswerOf = null;
  hooks = [];
  statements.length = 0;
  stderrLines.length = 0;
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderrLines.push(String(chunk));
    return true;
  });
  getDbSpy.mockClear();
  // A wait is recorded among the statements, and moves the faked clock when
  // the test has one, so the order of a wait and a restore can be read.
  sleepMock.mockReset().mockImplementation((ms: number) => {
    statements.push(`SLEEP ${ms}`);
    if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  });
  renameMock
    .mockReset()
    .mockImplementation((from: string, to: string) =>
      fsActual.renameSync(from, to),
    );
  fetchMock.mockReset();
  cron.reset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  stderrSpy.mockRestore();
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

// ── The deployed cron, stood in for ─────────────────────────────────────────

const SUCCESS = {
  job: 'build-features',
  status: 'success',
  dates: 1,
  featuresBuilt: 1,
  labelsExtracted: 0,
  errors: 0,
};

/** The row the cron found when it was called, by date: blanked or not. */
const seenByCron: Record<string, Record<string, unknown>> = {};
/** What had been written to stderr when the cron was called, by date. */
const stderrAtCall: Record<string, string> = {};
/**
 * A date's own stand-in for the cron's rebuild, for a date the world's default
 * (A takes the 9:45 row, anything else has no pick) does not fit. Cleared with
 * the cron.
 */
const standIns = new Map<string, (date: string) => Promise<void>>();

const cron = {
  /** Whether the stand-in rebuilds the row before it answers. */
  rebuilds: true,
  /**
   * Which slot the stand-in's rebuild picks: the new rule's (`new`) or, as a
   * cron deployed before the cut would, the 10:05 slot the date was stored from
   * (`old`).
   */
  pick: 'new' as 'new' | 'old',
  answer: (): Response | Promise<Response> =>
    new Response(JSON.stringify(SUCCESS), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  throws: null as Error | null,
  /** How long the call takes (ms) on a faked clock, before it answers or throws. */
  takes: 0,
  reset(): void {
    this.rebuilds = true;
    this.pick = 'new';
    this.throws = null;
    this.takes = 0;
    this.answer = (): Response | Promise<Response> =>
      new Response(JSON.stringify(SUCCESS), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    for (const k of Object.keys(seenByCron)) delete seenByCron[k];
    for (const k of Object.keys(stderrAtCall)) delete stderrAtCall[k];
    standIns.clear();
    fetchMock.mockImplementation(async (url: URL | string) => {
      const date = new URL(String(url)).searchParams.get('date')!;
      stderrAtCall[date] = stderrLines.join('');
      seenByCron[date] = (
        await db.query(
          `SELECT * FROM training_features WHERE date = $1::date`,
          [date],
        )
      ).rows[0] as Record<string, unknown>;
      if (this.rebuilds) {
        const standIn = standIns.get(date);
        if (standIn == null) await rebuildStandIn(date, this.pick);
        else await standIn(date);
      }
      if (this.takes > 0) vi.setSystemTime(Date.now() + this.takes);
      if (this.throws != null) throw this.throws;
      return this.answer();
    });
  },
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

/**
 * What the cron's rebuild leaves, as far as this test needs: A takes the 9:45
 * row, B has no pick (its 23 columns stay NULL, its open comes from outcomes and
 * its completeness is 0), and other columns move too, as a full rebuild moves
 * them.
 */
async function rebuildStandIn(
  date: string,
  pick: 'new' | 'old' = 'new',
): Promise<void> {
  // A cron deployed before the cut re-picks the 10:05 slot the date (and B)
  // was stored from, and still answers success.
  const picked =
    pick === 'old' ? (date === dateOf(A) ? A_TEN05 : B_TEN05) : A_NINE45;
  if (date === dateOf(A) || pick === 'old') {
    await db.query(
      `UPDATE training_features SET vix = $2, vix1d = $3, spx_open = $4,
         sigma = $5, vvix = $6, vvix_percentile = 0.4242,
         feature_completeness = 0.85, realized_vol_5d = 0.123400
       WHERE date = $1::date`,
      [
        date,
        picked.vix,
        picked.vix1d,
        picked.spxOpen,
        picked.sigma,
        picked.vvix,
      ],
    );
  } else {
    await db.query(
      `UPDATE training_features SET spx_open = 5701.00, feature_completeness = 0,
         realized_vol_5d = 0.123400
       WHERE date = $1::date`,
      [date],
    );
  }
}

// ── Helpers over the database ───────────────────────────────────────────────

const opts = (overrides: Partial<RunOptions> = {}): RunOptions => ({
  date: null,
  apply: false,
  planFile: null,
  all: false,
  backupDir: dir,
  ...overrides,
});

async function images(): Promise<Record<string, string>> {
  const { rows } = await db.query<{ day: string; md5: string }>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS day, md5(to_jsonb(t)::text) AS md5
       FROM training_features t ORDER BY date`,
  );
  return Object.fromEntries(rows.map((r) => [r.day, r.md5]));
}

/** Each row's md5 with `vvix_percentile` taken out, which a recompute may move. */
async function imagesWithoutPercentile(): Promise<Record<string, string>> {
  const { rows } = await db.query<{ day: string; md5: string }>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS day,
            md5((to_jsonb(t) - 'vvix_percentile')::text) AS md5
       FROM training_features t ORDER BY date`,
  );
  return Object.fromEntries(rows.map((r) => [r.day, r.md5]));
}

async function row(i: number): Promise<Record<string, string | null>> {
  const asText = BLANK_COLUMNS.map((c) => c + '::text AS ' + c).join(', ');
  const { rows } = await db.query<Record<string, string | null>>(
    `SELECT ${asText},
            feature_completeness::text AS feature_completeness,
            realized_vol_5d::text AS realized_vol_5d
       FROM training_features WHERE date = $1::date`,
    [dateOf(i)],
  );
  return rows[0]!;
}

const percentileText = async (i: number): Promise<string | null> =>
  (
    await db.query<{ p: string | null }>(
      `SELECT vvix_percentile::text AS p FROM training_features WHERE date = $1::date`,
      [dateOf(i)],
    )
  ).rows[0]!.p;

const backupFiles = (): string[] =>
  readdirSync(dir).filter((f) => f.startsWith('backup-'));

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

/**
 * A run that was stopped on date A after its blank, as a killed process leaves
 * it: the backup written with no record of the end, and the rows as the run left
 * them. The restore is made to fail, so nothing puts them back: they stay blank,
 * or rebuilt when `rebuilt`.
 */
async function stopped(
  { rebuilt }: { rebuilt: boolean } = { rebuilt: false },
): Promise<{ file: string; dry: RunResult }> {
  const dry = await dryRunOf(A);
  cron.rebuilds = rebuilt;
  cron.answer = () => json({ ...SUCCESS, status: 'error', featuresBuilt: 0 });
  failWhen = (text) =>
    /jsonb_populate_record/.test(text) ? new Error('the process died') : null;
  const result = await applyOf(dry);
  failWhen = null;
  return { file: result.applied!.dates[0]!.backupFile!, dry };
}

/** A dry run of one date, and the apply of its plan. */
async function dryRunOf(i: number | null): Promise<RunResult> {
  return runRepair(opts({ date: i == null ? null : dateOf(i) }));
}
async function applyOf(
  dry: RunResult,
  extra: Partial<RunOptions> = {},
): Promise<RunResult> {
  return runRepair(opts({ apply: true, planFile: dry.planFile, ...extra }));
}

/** The 20 later dates a plan over A alone recomputes: B is among them. */
const A_LATER_ONE = nextWithVvix(INITIAL_VVIX, A, 20).map(dateOf);
/** In a plan over every date B repairs itself, so A's list leaves it out. */
const A_LATER_ALL = A_LATER_ONE.filter((d) => d !== dateOf(B));
const B_LATER = nextWithVvix(INITIAL_VVIX, B, 20).map(dateOf);

// ── The dry run ─────────────────────────────────────────────────────────────

describe('the dry run', () => {
  it('lists only the dates picked after 10:00 CT, and writes nothing to the database', async () => {
    delete process.env.APP_URL;
    delete process.env.CRON_SECRET;

    const result = await dryRunOf(null);

    expect(result.plan.dates.map((d) => d.date)).toEqual([
      dateOf(A),
      dateOf(B),
    ]);
    expect(result.plan).toMatchObject({
      read: TOTAL,
      // Not fine: A and B (to repair), H, X and Z (by hand) and N (no pick).
      fine: TOTAL - 6,
      noStoredPick: 1,
    });
    expect(result.plan.byHand.map((b) => b.date)).toEqual([
      dateOf(H),
      dateOf(X),
      dateOf(Z),
    ]);
    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.database).toBe(DATABASE);
  });

  it('names, per date, the stored slot, the new pick the cron’s rule takes and no pick', async () => {
    // The plan file is named for the clock. This instant puts "0.08" in its
    // path (…T14-45-50.088Z.json), which the report prints, as a real run
    // does about once in a thousand: nothing below may depend on it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-11T14:45:50.088Z'));
    const result = await dryRunOf(null);
    expect(result.planFile).toMatch(/50\.088Z\.json$/);

    const [a, b] = result.plan.dates;
    expect(a).toMatchObject({
      date: dateOf(A),
      stored: [{ id: idOf(A, '10:05 AM CT'), entryTime: '10:05 AM CT' }],
      // 9:45, not the 9:58 row saved three hours late, which is not trusted.
      newPick: { id: idOf(A, '9:45 AM CT'), entryTime: '9:45 AM CT' },
      rowMd5: (await images())[dateOf(A)],
    });
    expect(b).toMatchObject({
      date: dateOf(B),
      stored: [{ id: idOf(B, '10:05 AM CT'), entryTime: '10:05 AM CT' }],
      newPick: null,
    });
    // The report without its "Plan file:" line: the path holds the clock, and
    // what this checks is the report's body, which must print no predicted
    // completeness (0.08 is the share the rebuild tests below have the cron
    // compute; the report says only that the cron computes it).
    const text = formatReport({ ...result, planFile: null });
    expect(text).toContain(
      'no pick (feature_completeness 0: the date leaves training, and the snapshot features stay NULL, except that spx_open may come back from outcomes)',
    );
    expect(text).toContain('9:45 AM CT');
    expect(text).toContain(BLANK_COLUMNS.join(', '));
    expect(text).not.toContain('0.08');
  });

  it('lists up to 20 later dates with a vvix, leaving out a date the plan repairs and one with no vvix', async () => {
    const result = await dryRunOf(null);

    const [a, b] = result.plan.dates;
    // A's first 20 hold B, which repairs itself: 19 are recomputed at A's turn.
    expect(a!.vvixDates).toEqual(A_LATER_ALL);
    expect(a!.vvixDates).toHaveLength(19);
    expect(a!.vvixDates).not.toContain(dateOf(B));
    expect(a!.vvixDates).not.toContain(dateOf(N));
    expect(b!.vvixDates).toEqual(B_LATER);
    expect(b!.vvixDates).toHaveLength(20);
    expect(b!.vvixDates).not.toContain(dateOf(SENTINEL));
  });

  it('puts the check-by-hand dates on a list with the reason, and never in the plan', async () => {
    const result = await dryRunOf(null);

    expect(result.plan.byHand).toEqual([
      expect.objectContaining({
        date: dateOf(H),
        reason: expect.stringMatching(/no trusted snapshot/),
      }),
      expect.objectContaining({
        date: dateOf(X),
        reason: expect.stringContaining('9:50 AM CT, 10:05 AM CT'),
      }),
      // No vix, vix1d or sigma, yet the completeness of a built date: what a
      // stopped apply leaves. N, with completeness 0, is not listed.
      expect.objectContaining({
        date: dateOf(Z),
        reason: expect.stringContaining('feature_completeness is 0.90'),
      }),
    ]);
    const text = formatReport(result);
    expect(text).toContain('Check by hand (never written):');
    expect(result.plan.dates.map((d) => d.date)).not.toContain(dateOf(H));
    expect(result.plan.byHand.map((b) => b.date)).not.toContain(dateOf(N));
  });

  it('scopes to one date, and records its scope in the plan file', async () => {
    const result = await dryRunOf(A);

    expect(result.plan.dates.map((d) => d.date)).toEqual([dateOf(A)]);
    expect(result.plan.read).toBe(1);
    const file = readJson(result.planFile!);
    expect(file).toMatchObject({
      scope: { date: dateOf(A) },
      database: DATABASE,
    });
  });

  it('writes a plan file that holds no secret and no connection string', async () => {
    const result = await dryRunOf(null);

    const text = readFileSync(result.planFile!, 'utf8');
    for (const secret of [CRON_SECRET, APP_URL, 'pw-secret', DATABASE_URL]) {
      expect(text).not.toContain(secret);
    }
  });

  it('refuses a plan file written for another database, before any query', async () => {
    const dry = await dryRunOf(A);
    process.env.DATABASE_URL = OTHER_DATABASE_URL;
    getDbSpy.mockClear();

    await expect(applyOf(dry, { all: true })).rejects.toThrow(
      /written for the database ep-test\.neon\.tech\/neondb/,
    );
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses a dry run when DATABASE_URL names no database, before any query', async () => {
    process.env.DATABASE_URL = 'not a url';
    getDbSpy.mockClear();

    await expect(dryRunOf(null)).rejects.toThrow(/DATABASE_URL is missing/);
    expect(getDbSpy).not.toHaveBeenCalled();
  });
});

// ── The apply ───────────────────────────────────────────────────────────────

describe('the apply, one date', () => {
  it('blanks the 23 columns before the cron is called, calls it once, and recomputes the later percentiles', async () => {
    const before = await images();
    const dry = await dryRunOf(A);

    const result = await applyOf(dry);

    // The cron found the 23 columns NULL and everything else as it was.
    const seen = seenByCron[dateOf(A)]!;
    for (const column of BLANK_COLUMNS) expect(seen[column], column).toBeNull();
    expect(seen.feature_completeness).toBe('0.90');
    expect(seen.realized_vol_5d).toBe('0.100000');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      `${APP_URL}/api/cron/build-features?date=${dateOf(A)}`,
    );
    expect(init.headers).toEqual({ authorization: `Bearer ${CRON_SECRET}` });

    expect(result.applied!.dates).toHaveLength(1);
    expect(result.applied!.dates[0]).toMatchObject({
      date: dateOf(A),
      state: 'done',
      note: 'HTTP 200, status success, featuresBuilt 1, errors 0',
    });
    expect(exitCodeOf(result)).toBe(0);

    // The rebuilt row holds the 9:45 values, and only A and its later dates moved.
    expect(await row(A)).toMatchObject({
      vix: '18.00',
      vix1d: '15.90',
      spx_open: '5699.50',
      vvix: '120.00',
      vix9d: null,
      regime_zone: null,
    });
    const after = await images();
    const moved = Object.keys(after).filter((d) => after[d] !== before[d]);
    expect(moved).toEqual(
      [dateOf(A), ...result.applied!.dates[0]!.vvixMoved].sort(),
    );
    for (const d of moved) expect([dateOf(A), ...A_LATER_ONE]).toContain(d);

    // Every later date holds the rank of its vvix in the table as it stands now.
    const finalVvix = INITIAL_VVIX.map((v, i) => (i === A ? A_NEW_VVIX : v));
    const expected = percentilesOf(finalVvix);
    for (const i of nextWithVvix(INITIAL_VVIX, A, 20)) {
      expect(await percentileText(i), dateOf(i)).toBe(expected[i]);
    }
    // At least one of them moved, so the check above is not vacuous.
    expect(result.applied!.dates[0]!.vvixMoved.length).toBeGreaterThan(3);
    // A date past the 20th, whose percentile was seeded wrong, was not touched.
    expect(await percentileText(SENTINEL)).toBe(SENTINEL_PCT);
  });

  it('prints every column of the rebuilt row that moved against its backup, exactly', async () => {
    const dry = await dryRunOf(A);

    const result = await applyOf(dry);

    const { moved } = result.applied!.dates[0]!;
    const byColumn = Object.fromEntries(moved.map((m) => [m.column, m]));
    expect(byColumn.vix).toEqual({
      column: 'vix',
      before: '18.50',
      after: '18.00',
    });
    expect(byColumn.spx_open).toEqual({
      column: 'spx_open',
      before: '5700.00',
      after: '5699.50',
    });
    // A column the blank never touched, moved by the rebuild.
    expect(byColumn.realized_vol_5d).toEqual({
      column: 'realized_vol_5d',
      before: '0.100000',
      after: '0.123400',
    });
    // A blanked column the rebuild left NULL moved too: from its value to NULL.
    expect(byColumn.regime_zone).toEqual({
      column: 'regime_zone',
      before: '"GREEN"',
      after: null,
    });
    expect(byColumn.feature_completeness).toMatchObject({
      before: '0.90',
      after: '0.85',
    });
    expect(byColumn.date).toBeUndefined();
    const text = formatApplyReport(result.applied!);
    expect(text).toContain('vix: 18.50 -> 18.00');
    expect(text).toContain('regime_zone: "GREEN" -> NULL');
  });

  it('backs up the full rows of the date and its later dates before the first write, and records what it left', async () => {
    const before = await images();
    const dry = await dryRunOf(A);

    const result = await applyOf(dry);

    const file = result.applied!.dates[0]!.backupFile!;
    expect(file).toContain(`backup-${dateOf(A)}-`);
    const backup = readJson(file) as {
      database: string;
      date: string;
      rows: Array<{ date: string; role: string; md5: string; json: string }>;
      applied: { rows: Array<{ date: string; md5: string }> };
    };
    expect(backup.database).toBe(DATABASE);
    expect(backup.rows.map((r) => r.date)).toEqual([dateOf(A), ...A_LATER_ONE]);
    expect(backup.rows[0]!.role).toBe('target');
    expect(backup.rows.slice(1).every((r) => r.role === 'later')).toBe(true);
    for (const r of backup.rows) {
      expect(r.md5).toBe(before[r.date]);
      // A full row, every column, as the database printed it.
      expect(JSON.parse(r.json)).toMatchObject({
        date: r.date,
        feature_completeness: 0.9,
      });
      expect(Object.keys(JSON.parse(r.json) as object).length).toBeGreaterThan(
        100,
      );
    }
    // After the apply: what the rows hold now.
    const after = await images();
    expect(backup.applied.rows.map((r) => [r.date, r.md5])).toEqual(
      backup.rows.map((r) => [r.date, after[r.date]]),
    );
    // The backup was written before the first write.
    const firstWrite = statements.findIndex((s) => /^\s*UPDATE/i.test(s));
    expect(firstWrite).toBeGreaterThan(0);
  });

  it('keeps the backup free of the cron’s address and bearer', async () => {
    const dry = await dryRunOf(A);
    const result = await applyOf(dry);

    const text =
      readFileSync(result.applied!.dates[0]!.backupFile!, 'utf8') +
      formatApplyReport(result.applied!) +
      formatReport(result);
    for (const secret of [CRON_SECRET, APP_URL, 'pw-secret', DATABASE_URL]) {
      expect(text).not.toContain(secret);
    }
  });

  it('a second dry run after the apply lists no dates for it, and the apply of the old plan writes nothing', async () => {
    const dry = await dryRunOf(A);
    await applyOf(dry);
    statements.length = 0;
    fetchMock.mockClear();

    const again = await dryRunOf(A);
    expect(again.plan.dates).toEqual([]);

    const replay = await applyOf(dry);
    expect(replay.applied).toEqual({ dates: [], notRun: [] });
    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exitCodeOf(replay)).toBe(0);
  });

  it('refuses to apply a plan that covers every date without --all, and writes nothing', async () => {
    const dry = await dryRunOf(null);

    await expect(applyOf(dry)).rejects.toThrow(/covers every date/);

    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(backupFiles()).toEqual([]);
  });

  it('refuses to apply without --plan', async () => {
    await expect(runRepair(opts({ apply: true }))).rejects.toThrow(
      /without --plan/,
    );
  });

  it('checks a plan without writing when --apply is absent', async () => {
    const dry = await dryRunOf(A);

    const checked = await runRepair(opts({ planFile: dry.planFile }));

    expect(checked.applied).toBeNull();
    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the apply, every date', () => {
  it('runs oldest first, leaves a date the plan repairs itself out of an earlier recompute, and ends with every percentile right', async () => {
    const before = await images();
    const sansPercentileBefore = await imagesWithoutPercentile();
    const dry = await dryRunOf(null);

    const result = await applyOf(dry, { all: true });

    expect(result.applied!.dates.map((d) => [d.date, d.state])).toEqual([
      [dateOf(A), 'done'],
      [dateOf(B), 'done'],
    ]);
    expect(
      fetchMock.mock.calls.map((c) =>
        new URL(String(c[0])).searchParams.get('date'),
      ),
    ).toEqual([dateOf(A), dateOf(B)]);
    expect(exitCodeOf(result)).toBe(0);

    // B has no pick: its 23 columns are NULL, its completeness 0, its open from outcomes.
    const b = await row(B);
    for (const column of BLANK_COLUMNS) {
      if (column === 'spx_open') expect(b[column]).toBe('5701.00');
      else expect(b[column], column).toBeNull();
    }
    expect(b.feature_completeness).toBe('0.00');

    // The check-by-hand and no-stored-pick dates were not repaired: every
    // column but the percentile the recompute may move is as it was. The
    // sentinel, past every window, is not touched at all.
    const after = await images();
    expect(after[dateOf(SENTINEL)]).toBe(before[dateOf(SENTINEL)]);
    expect(after[dateOf(N)]).toBe(before[dateOf(N)]);
    const sansPercentileAfter = await imagesWithoutPercentile();
    for (const i of [H, X, N, SENTINEL]) {
      expect(sansPercentileAfter[dateOf(i)], dateOf(i)).toBe(
        sansPercentileBefore[dateOf(i)],
      );
    }
    // Every other date holds the rank of its vvix in the final table: B's
    // vvix is NULL now, so it is in no window.
    const finalVvix = INITIAL_VVIX.map((v, i) =>
      i === A ? A_NEW_VVIX : i === B ? null : v,
    );
    const expected = percentilesOf(finalVvix);
    for (let i = 0; i < TOTAL; i += 1) {
      if ([A, B, SENTINEL].includes(i)) continue;
      expect(await percentileText(i), dateOf(i)).toBe(expected[i]);
    }
    expect(await percentileText(SENTINEL)).toBe(SENTINEL_PCT);

    // A re-run shows 0 to repair.
    const again = await dryRunOf(null);
    expect(again.plan.dates).toEqual([]);
    // B, repaired to no pick, reads as a date with no stored pick, not as one to
    // check by hand: its completeness is the 0 a build with no pick stores.
    expect(again.plan.byHand.map((b2) => b2.date)).toEqual([
      dateOf(H),
      dateOf(X),
      dateOf(Z),
    ]);
  });
});

describe('a guard before the first write', () => {
  it('refuses an apply when the row changed since the dry run: 0 writes, no backup, no call', async () => {
    const dry = await dryRunOf(A);
    await db.query(
      `UPDATE training_features SET vix9d = 17.25 WHERE date = $1::date`,
      [dateOf(A)],
    );
    statements.length = 0;

    await expect(applyOf(dry)).rejects.toThrow(/not the plan in/);

    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(backupFiles()).toEqual([]);
  });

  it('stops without blanking when the row changes between the read and the blank (the md5 guard in the UPDATE)', async () => {
    const dry = await dryRunOf(A);
    // The fresh plan agrees; then, just before the blank statement, a writer
    // changes the row in the same transaction.
    onStatement(
      /UPDATE training_features t\s+SET vix = NULL/,
      async (query) => {
        await query(
          `UPDATE training_features SET vix9d = 17.75 WHERE date = $1::date`,
          [dateOf(A)],
        );
      },
    );

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      date: dateOf(A),
      state: 'stale',
    });
    expect(exitCodeOf(result)).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    // Nothing of ours was written: the row holds the writer's value and its vix.
    expect(await row(A)).toMatchObject({ vix: '18.50', vix9d: '17.75' });
    // The backup has nothing to undo, so it is closed: the next run is not
    // told that an apply was stopped.
    expect(readJson(result.applied!.dates[0]!.backupFile!)).toMatchObject({
      applied: { rows: [] },
    });
    expect((await dryRunOf(A)).plan.dates.map((d) => d.date)).toEqual([
      dateOf(A),
    ]);
    expect(formatApplyReport(result.applied!)).toContain('stale');
  });

  it('refuses an existing backup file, never overwriting it, and writes nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
    const dry = await dryRunOf(A);
    const existing = join(
      dir,
      `backup-${dateOf(A)}-2026-12-02T20-00-00.000Z.json`,
    );
    writeFileSync(existing, 'an earlier run’s backup');
    statements.length = 0;

    const result = await applyOf(dry);

    // An outcome, not a throw: the report of the run stays whole.
    expect(result.applied!.dates).toEqual([
      expect.objectContaining({
        date: dateOf(A),
        state: 'refused',
        note: expect.stringContaining('Refusing to overwrite'),
      }),
    ]);
    expect(exitCodeOf(result)).toBe(1);
    expect(readFileSync(existing, 'utf8')).toBe('an earlier run’s backup');
    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['APP_URL', /APP_URL is not set/],
    ['CRON_SECRET', /CRON_SECRET is not set/],
  ])(
    'refuses an apply with no %s, before any read of the plan or the database',
    async (name, message) => {
      const dry = await dryRunOf(A);
      delete process.env[name];
      getDbSpy.mockClear();

      await expect(applyOf(dry)).rejects.toThrow(message);

      expect(getDbSpy).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['http://app.example.test', /must be an https URL/],
    ['not a url', /APP_URL is not a URL/],
  ])('refuses APP_URL %s, and never echoes it', async (appUrl, message) => {
    const dry = await dryRunOf(A);
    process.env.APP_URL = appUrl;

    const failure = applyOf(dry);

    await expect(failure).rejects.toThrow(message);
    await failure.catch((err: Error) => {
      expect(err.message).not.toContain(appUrl);
      expect(err.message).not.toContain(CRON_SECRET);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows http for a local dev server on a loopback host', async () => {
    const dry = await dryRunOf(A);
    process.env.APP_URL = 'http://localhost:3000';

    await applyOf(dry);

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `http://localhost:3000/api/cron/build-features?date=${dateOf(A)}`,
    );
  });
});

describe('a failed rebuild restores the date and exits 1', () => {
  /** A date's full row as the database prints it, and the md5 of that. */
  const imageOf = async (i: number): Promise<string> =>
    (await images())[dateOf(i)]!;

  it.each([
    [
      '200 with status error and featuresBuilt 0',
      () => json({ ...SUCCESS, status: 'error', featuresBuilt: 0, errors: 1 }),
      'status error, featuresBuilt 0, errors 1',
    ],
    [
      '200 with status partial',
      () => json({ ...SUCCESS, status: 'partial' }),
      'status partial',
    ],
    [
      '200 with status success and featuresBuilt 0',
      () => json({ ...SUCCESS, featuresBuilt: 0 }),
      'featuresBuilt 0',
    ],
    [
      '200 with status success and featuresBuilt 2',
      () => json({ ...SUCCESS, featuresBuilt: 2 }),
      'featuresBuilt 2',
    ],
    [
      '200 with status skipped',
      () => json({ ...SUCCESS, status: 'skipped', featuresBuilt: 0 }),
      'status skipped',
    ],
    ['500 whose body says success', () => json(SUCCESS, 500), 'HTTP 500'],
  ])('%s', async (_label, answer, summary) => {
    const before = await imageOf(A);
    const beforeAll = await images();
    const dry = await dryRunOf(A);
    // The stand-in rebuilds the row before it answers, so the restore has
    // something to undo.
    cron.answer = answer;

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: true });
    expect(outcome.note).toContain('the rebuild failed');
    expect(outcome.note).toContain(summary);
    expect(exitCodeOf(result)).toBe(1);
    // Every row of the backup is exactly as it was, A's rebuild included.
    expect(await imageOf(A)).toBe(before);
    expect(await images()).toEqual(beforeAll);
    expect(formatApplyReport(result.applied!)).toContain(
      'restored from the backup',
    );
    // The cron answered in its own JSON, so its function is done: nothing to
    // wait for.
    expect(sleepMock).not.toHaveBeenCalled();
  });

  // An answer that is not the cron's own JSON is a platform page: its function
  // may have run on, so the restore waits like it does for no answer.
  it.each([
    [
      '504 with a Vercel timeout page (HTML)',
      () =>
        new Response('<html>FUNCTION_INVOCATION_TIMEOUT</html>', {
          status: 504,
        }),
      'HTTP 504',
    ],
    [
      '502 with a text body',
      () => new Response('Bad Gateway', { status: 502 }),
      'HTTP 502',
    ],
    [
      '500 with a text body',
      () => new Response('boom', { status: 500 }),
      'HTTP 500',
    ],
    [
      '200 with a body that is not JSON',
      () => new Response('<html>', { status: 200 }),
      "not the cron's JSON",
    ],
    [
      '200 with a JSON body that has no status',
      () => json({ ok: true }),
      "not the cron's JSON",
    ],
    [
      '200 with a status the cron never answers',
      () => json({ ...SUCCESS, status: 'weird' }),
      "not the cron's JSON",
    ],
  ])(
    '%s waits until 330 s after the call began, then restores',
    async (_label, answer, summary) => {
      const beforeAll = await images();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
      const dry = await dryRunOf(A);
      // The call takes 300 s (the function's limit), then the platform answers.
      cron.takes = 300_000;
      cron.answer = answer;

      const result = await applyOf(dry);

      const outcome = result.applied!.dates[0]!;
      expect(outcome).toMatchObject({ state: 'failed', restored: true });
      expect(outcome.note).toContain(summary);
      expect(outcome.note).toContain(
        'its function may still have been running',
      );
      expect(sleepMock).toHaveBeenCalledTimes(1);
      expect(sleepMock).toHaveBeenCalledWith(30_000);
      // Nothing ran between the blank and the wait, and every restore statement
      // came after it.
      const blank = statements.findIndex((s) => /SET vix = NULL/.test(s));
      const wait = statements.indexOf('SLEEP 30000');
      const firstRestore = statements.findIndex((s) =>
        /jsonb_populate_record/.test(s),
      );
      expect(wait).toBe(blank + 1);
      expect(firstRestore).toBeGreaterThan(wait);
      expect(await images()).toEqual(beforeAll);
    },
  );

  it('a call that throws (a timeout) restores the date', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    cron.rebuilds = false;
    cron.throws = Object.assign(
      new Error('The operation was aborted due to timeout'),
      {
        name: 'TimeoutError',
      },
    );

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    expect(result.applied!.dates[0]!.note).toContain(
      'no answer from the cron (TimeoutError)',
    );
    // An abort is no answer: the restore waits for the function to be dead.
    expect(sleepMock).toHaveBeenCalledTimes(1);
    expect(await images()).toEqual(before);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('a vvix step that throws restores the date and exits 1', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    failWhen = (text) =>
      /UPDATE training_features t SET vvix_percentile/.test(text)
        ? new Error('vvix write failed')
        : null;

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    expect(result.applied!.dates[0]!.note).toContain(
      'the vvix_percentile recompute failed: vvix write failed',
    );
    expect(await images()).toEqual(before);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('restores the later dates too when a step after the vvix recompute fails', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    // The recompute has written the later percentiles by the time the diff is read.
    failWhen = (text) =>
      /jsonb_each/.test(text) ? new Error('diff read failed') : null;

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    expect(await images()).toEqual(before);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('says so when the restore fails too, and exits 1', async () => {
    const dry = await dryRunOf(A);
    cron.answer = () => json({ ...SUCCESS, status: 'error', featuresBuilt: 0 });
    failWhen = (text) =>
      /jsonb_populate_record/.test(text) ? new Error('restore failed') : null;

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: false,
    });
    expect(result.applied!.dates[0]!.note).toContain(
      'The restore failed too: restore failed',
    );
    expect(formatApplyReport(result.applied!)).toContain('NOT RESTORED');
    expect(exitCodeOf(result)).toBe(1);
  });

  it('stops the run at the failed date and leaves the later ones alone', async () => {
    const dry = await dryRunOf(null);
    cron.answer = () => json({ ...SUCCESS, status: 'partial' });
    const before = await images();

    const result = await applyOf(dry, { all: true });

    expect(result.applied!.dates.map((d) => [d.date, d.state])).toEqual([
      [dateOf(A), 'failed'],
    ]);
    expect(result.applied!.notRun).toEqual([dateOf(B)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await images()).toEqual(before);
    expect(formatApplyReport(result.applied!)).toContain(
      `Not run, the run stopped: ${dateOf(B)}`,
    );
  });

  it('never prints the secret, the origin or the response body for a failure', async () => {
    const dry = await dryRunOf(A);
    cron.answer = () =>
      json({
        ...SUCCESS,
        status: 'error',
        featuresBuilt: 0,
        detail: `leak ${CRON_SECRET} ${APP_URL}`,
      });

    const result = await applyOf(dry);

    const text =
      formatApplyReport(result.applied!) +
      JSON.stringify(result.applied) +
      stderrLines.join('');
    for (const secret of [CRON_SECRET, APP_URL, 'leak']) {
      expect(text).not.toContain(secret);
    }
  });

  it('prints no text of the body through its status: a status outside the cron’s own is not its answer', async () => {
    const dry = await dryRunOf(A);
    cron.answer = () =>
      json({ ...SUCCESS, status: `leak ${CRON_SECRET} ${APP_URL}` });

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: true });
    expect(outcome.note).toContain("the answer was not the cron's JSON");
    const text =
      formatApplyReport(result.applied!) +
      JSON.stringify(result.applied) +
      stderrLines.join('');
    for (const secret of [CRON_SECRET, APP_URL, 'leak']) {
      expect(text).not.toContain(secret);
    }
  });
});

// ── The undo ────────────────────────────────────────────────────────────────

describe('the undo', () => {
  it('restores every row of a full apply: the date and its later dates, byte for byte', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    const applied = await applyOf(dry);
    const file = applied.applied!.dates[0]!.backupFile!;
    expect(await images()).not.toEqual(before);

    const counted = await runUndo({ file, apply: false });
    expect(counted).toMatchObject({
      rows: 1 + A_LATER_ONE.length,
      restored: 0,
    });
    expect(await images()).not.toEqual(before);

    const undone = await runUndo({ file, apply: true });

    expect(undone).toMatchObject({
      rows: 1 + A_LATER_ONE.length,
      changedSince: [],
      database: DATABASE,
    });
    expect(undone.restored).toBeGreaterThan(1);
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(await images()).toEqual(before);
    expect(formatUndoReport(undone)).toMatch(
      new RegExp(`^Restored \\d+ of ${1 + A_LATER_ONE.length} rows`),
    );
  });

  it('undoes a run of two dates, newest first, back to the start', async () => {
    const before = await images();
    const applied = await applyOf(await dryRunOf(null), { all: true });
    const [a, b] = applied.applied!.dates;

    const second = await runUndo({ file: b!.backupFile!, apply: true });
    const first = await runUndo({ file: a!.backupFile!, apply: true });

    expect(second.changedSince).toEqual([]);
    expect(first.changedSince).toEqual([]);
    expect(await images()).toEqual(before);
  });

  it('undoing the older date first leaves the rows the newer one changed since, and exits 1', async () => {
    const before = await images();
    const applied = await applyOf(await dryRunOf(null), { all: true });
    const [a] = applied.applied!.dates;

    const first = await runUndo({ file: a!.backupFile!, apply: true });

    // A itself, and the later dates only A touched, are back; the ones B
    // recomputed after A hold B's values now, and are listed, not written.
    expect(first.changedSince.length).toBeGreaterThan(0);
    expect(first.changedSince.every((d) => B_LATER.includes(d))).toBe(true);
    expect(exitCodeOfUndo(first)).toBe(1);
    expect((await images())[dateOf(A)]).toBe(before[dateOf(A)]);
  });

  it('leaves a row changed since the apply alone, and lists it', async () => {
    const applied = await applyOf(await dryRunOf(A));
    const file = applied.applied!.dates[0]!.backupFile!;
    await db.query(
      `UPDATE training_features SET vix9d = 19.19 WHERE date = $1::date`,
      [dateOf(A)],
    );

    const undone = await runUndo({ file, apply: true });

    expect(undone.changedSince).toEqual([dateOf(A)]);
    expect(exitCodeOfUndo(undone)).toBe(1);
    expect(await row(A)).toMatchObject({ vix: '18.00' });
    expect(formatUndoReport(undone)).toContain(`not restored: ${dateOf(A)}`);
  });

  it('leaves a row alone that changes between the undo’s read and its write (the md5 guard in the UPDATE)', async () => {
    const applied = await applyOf(await dryRunOf(A));
    const file = applied.applied!.dates[0]!.backupFile!;
    // The undo's read sees the row as the apply left it; then, inside the
    // transaction and just before the first write, a writer changes it.
    onStatement(/jsonb_populate_record/, async (query) => {
      await query(
        `UPDATE training_features SET vix9d = 19.19 WHERE date = $1::date`,
        [dateOf(A)],
      );
    });

    const undone = await runUndo({ file, apply: true });

    expect(undone.changedSince).toEqual([dateOf(A)]);
    expect(exitCodeOfUndo(undone)).toBe(1);
    expect(await row(A)).toMatchObject({ vix: '18.00' });
    // The other rows of the backup were restored.
    expect(undone.restored).toBeGreaterThan(0);
  });

  it('restores nothing when a row is gone, and lists it', async () => {
    const applied = await applyOf(await dryRunOf(A));
    const file = applied.applied!.dates[0]!.backupFile!;
    await db.query(`DELETE FROM training_features WHERE date = $1::date`, [
      dateOf(A),
    ]);

    const undone = await runUndo({ file, apply: true });

    expect(undone.changedSince).toContain(dateOf(A));
    expect(exitCodeOfUndo(undone)).toBe(1);
  });

  it('refuses a backup written for another database, counting or not', async () => {
    const applied = await applyOf(await dryRunOf(A));
    const file = applied.applied!.dates[0]!.backupFile!;
    process.env.DATABASE_URL = OTHER_DATABASE_URL;
    getDbSpy.mockClear();

    await expect(runUndo({ file, apply: false })).rejects.toThrow(
      /was written for the database/,
    );
    await expect(runUndo({ file, apply: true })).rejects.toThrow(
      /was written for the database/,
    );
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses to restore a backup of a run that did not finish when its date was rebuilt since, and still counts it', async () => {
    // The run ended after the rebuild but before it recorded what the rows
    // hold: the date holds neither the backup nor the backup with the 23
    // columns blank, so it is for a person to check.
    const { file } = await stopped({ rebuilt: true });
    statements.length = 0;

    const counted = await runUndo({ file, apply: false });
    expect(counted.rows).toBe(1 + A_LATER_ONE.length);
    await expect(runUndo({ file, apply: true })).rejects.toThrow(
      /neither the backup nor the backup with the 23 columns blank/,
    );
    expect(writes()).toEqual([]);
  });

  it('refuses a file that is not a backup, and a column the table no longer has', async () => {
    const stray = join(dir, 'stray.json');
    writeFileSync(stray, JSON.stringify({ rows: [] }));
    await expect(runUndo({ file: stray, apply: true })).rejects.toThrow(
      /is not a backup this script wrote/,
    );

    const applied = await applyOf(await dryRunOf(A));
    const file = applied.applied!.dates[0]!.backupFile!;
    const backup = readJson(file) as { rows: Array<{ json: string }> };
    const row0 = JSON.parse(backup.rows[0]!.json) as Record<string, unknown>;
    row0['no_such_column'] = 1;
    backup.rows[0]!.json = JSON.stringify(row0);
    writeFileSync(file, JSON.stringify(backup));
    await db.query(
      `UPDATE training_features SET vix9d = 17.01 WHERE date = $1::date`,
      [dateOf(A)],
    );

    // The row 0 hash no longer matches either side, so make it the left value.
    const after = readJson(file) as {
      applied: { rows: Array<{ date: string; md5: string }> };
    };
    const { rows } = await db.query<{ md5: string }>(
      `SELECT md5(to_jsonb(t)::text) AS md5 FROM training_features t WHERE date = $1::date`,
      [dateOf(A)],
    );
    after.applied.rows[0]!.md5 = rows[0]!.md5;
    writeFileSync(file, JSON.stringify(after));

    await expect(runUndo({ file, apply: true })).rejects.toThrow(
      /no_such_column/,
    );
    expect(existsSync(file)).toBe(true);
  });
});

// ── An apply that was stopped ───────────────────────────────────────────────

describe('an apply that was stopped between the blank and its end', () => {
  it('makes the next dry run and the next apply refuse, naming the date and the backup file', async () => {
    const { file, dry } = await stopped();
    statements.length = 0;
    fetchMock.mockClear();
    const plans = readdirSync(dir).filter((f) => f.startsWith('dry-run-'));

    const failure = dryRunOf(null);

    await expect(failure).rejects.toThrow(/An earlier apply did not finish/);
    await failure.catch((err: Error) => {
      expect(err.message).toContain(`${dateOf(A)}: ${file}`);
      expect(err.message).toContain('Nothing was written.');
    });
    await expect(applyOf(dry)).rejects.toThrow(
      new RegExp(`${dateOf(A)}: .*backup-${dateOf(A)}-`),
    );
    // Neither wrote a thing: no statement, no new plan file, no cron call.
    expect(writes()).toEqual([]);
    expect(readdirSync(dir).filter((f) => f.startsWith('dry-run-'))).toEqual(
      plans,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses even when the row was rebuilt (the backup has no record of the end)', async () => {
    const { file } = await stopped({ rebuilt: true });

    await expect(dryRunOf(null)).rejects.toThrow(file);
  });

  it('does not block while the date still holds its backup: a backup written, and then nothing', async () => {
    const { file } = await stopped();
    // The date goes back to the backup, and the backup is as it was first
    // written (no record of the end): as if the run had stopped before its blank.
    const written = readFileSync(file, 'utf8');
    await runUndo({ file, apply: true });
    writeFileSync(file, written);
    expect(readJson(file)).toMatchObject({ applied: null });

    const again = await dryRunOf(A);

    expect(again.plan.dates.map((d) => d.date)).toEqual([dateOf(A)]);
  });

  it('closes the backup of a failed date that was restored, so repairing the date later does not block the next run', async () => {
    const dry = await dryRunOf(A);
    cron.answer = () => json({ ...SUCCESS, status: 'error', featuresBuilt: 0 });
    const failed = await applyOf(dry);
    expect(failed.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    const file = failed.applied!.dates[0]!.backupFile!;
    // Nothing left to undo: a record of the end with no rows.
    expect(readJson(file)).toMatchObject({
      applied: { at: expect.any(String), rows: [] },
    });
    // Tried again, it works: the date now differs from the first backup.
    cron.reset();
    const retried = await applyOf(await dryRunOf(A));
    expect(retried.applied!.dates[0]).toMatchObject({ state: 'done' });

    const later = await dryRunOf(null);

    expect(later.plan.dates.map((d) => d.date)).toEqual([dateOf(B)]);
  });

  it('closes the backup of an undo, so repairing the date later does not block the next run', async () => {
    const { file } = await stopped();
    const undone = await runUndo({ file, apply: true });
    expect(undone.changedSince).toEqual([]);
    expect(readJson(file)).toMatchObject({ applied: { rows: [] } });
    cron.reset();
    const retried = await applyOf(await dryRunOf(A));
    expect(retried.applied!.dates[0]).toMatchObject({ state: 'done' });

    const later = await dryRunOf(null);

    expect(later.plan.dates.map((d) => d.date)).toEqual([dateOf(B)]);
  });

  it('leaves the backup open when its undo left a row, for a person to settle', async () => {
    const { file } = await stopped();
    const later = A_LATER_ONE[1]!;
    await db.query(
      `UPDATE training_features SET vvix_percentile = 0.0001, realized_vol_5d = 0.777000 WHERE date = $1::date`,
      [later],
    );

    const undone = await runUndo({ file, apply: true });

    expect(undone.changedSince).toEqual([later]);
    expect(readJson(file)).toMatchObject({ applied: null });
  });

  it('is not fooled by a backup for another database, a cut one, a file that is not JSON, or one not named like a backup', async () => {
    const { file } = await stopped();
    const unfinished = readFileSync(file, 'utf8');
    const other = JSON.parse(unfinished) as Record<string, unknown>;
    other.database = 'ep-other.neon.tech/neondb';
    writeFileSync(
      join(dir, 'backup-other-database.json'),
      JSON.stringify(other),
    );
    writeFileSync(join(dir, 'backup-cut.json'), unfinished.slice(0, 200));
    writeFileSync(join(dir, 'backup-garbage.json'), 'not json');
    writeFileSync(join(dir, 'notes.json'), unfinished);

    const failure = dryRunOf(null);

    // Only the real one is named.
    await expect(failure).rejects.toThrow(file);
    await failure.catch((err: Error) => {
      for (const decoy of ['other-database', 'cut', 'garbage', 'notes']) {
        expect(err.message).not.toContain(decoy);
      }
    });
    // Settled, none of them blocks.
    await runUndo({ file, apply: true });
    const result = await dryRunOf(A);
    expect(result.plan.dates.map((d) => d.date)).toEqual([dateOf(A)]);
  });

  it('undoes a date that is exactly its backup with the 23 columns blank, and a later percentile that moved', async () => {
    const before = await images();
    const { file } = await stopped();
    expect(await row(A)).toMatchObject({ vix: null, regime_zone: null });
    // The vvix step could have written a later percentile before the stop.
    const later = A_LATER_ONE[0]!;
    await db.query(
      `UPDATE training_features SET vvix_percentile = 0.0001 WHERE date = $1::date`,
      [later],
    );
    statements.length = 0;

    const counted = await runUndo({ file, apply: false });
    expect(counted).toMatchObject({ restored: 0, changedSince: [] });
    expect(writes()).toEqual([]);

    const undone = await runUndo({ file, apply: true });

    expect(undone).toMatchObject({ changedSince: [], database: DATABASE });
    expect(undone.restored).toBe(2);
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(await images()).toEqual(before);
    // Settled: the next dry run is not refused.
    expect((await dryRunOf(A)).plan.dates).toHaveLength(1);
  });

  it('writes the date back only while its row is the backup with the 23 columns blank: the guard is in the UPDATE too', async () => {
    const { file } = await stopped();
    // Just before the restore statement, in its transaction, a writer changes a
    // column the blank did not touch.
    onStatement(/jsonb_populate_record/, async (query) => {
      await query(
        `UPDATE training_features SET realized_vol_5d = 0.777000 WHERE date = $1::date`,
        [dateOf(A)],
      );
    });

    const undone = await runUndo({ file, apply: true });

    expect(undone.changedSince).toEqual([dateOf(A)]);
    expect(exitCodeOfUndo(undone)).toBe(1);
    expect(await row(A)).toMatchObject({
      vix: null,
      realized_vol_5d: '0.777000',
    });
  });

  it('refuses, writing nothing, when the date holds a blank row that something else changed', async () => {
    const { file } = await stopped();
    await db.query(
      `UPDATE training_features SET realized_vol_5d = 0.777000 WHERE date = $1::date`,
      [dateOf(A)],
    );
    statements.length = 0;

    await expect(runUndo({ file, apply: true })).rejects.toThrow(
      /neither the backup nor the backup with the 23 columns blank/,
    );

    expect(writes()).toEqual([]);
  });

  it('puts a later percentile back only where the rest of that row is still the backup’s', async () => {
    const { file } = await stopped();
    const [moved, changed] = [A_LATER_ONE[0]!, A_LATER_ONE[1]!];
    const percentile = async (day: string): Promise<string | null> =>
      (
        await db.query<{ p: string | null }>(
          `SELECT vvix_percentile::text AS p FROM training_features WHERE date = $1::date`,
          [day],
        )
      ).rows[0]!.p;
    const original = {
      moved: await percentile(moved),
      changed: await percentile(changed),
    };
    await db.query(
      `UPDATE training_features SET vvix_percentile = 0.0001 WHERE date = ANY($1::date[])`,
      [[moved, changed]],
    );
    await db.query(
      `UPDATE training_features SET realized_vol_5d = 0.777000 WHERE date = $1::date`,
      [changed],
    );

    const undone = await runUndo({ file, apply: true });

    expect(await percentile(moved)).toBe(original.moved);
    // Its other columns changed, so it is listed and its percentile left.
    expect(await percentile(changed)).toBe('0.0001');
    expect(undone.changedSince).toEqual([changed]);
    expect(exitCodeOfUndo(undone)).toBe(1);
  });

  it('names the date on stderr at every step, and before the call that can take minutes', async () => {
    const dry = await dryRunOf(A);

    await applyOf(dry);

    const lines = stderrLines.join('').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(5);
    for (const line of lines) {
      expect(line.startsWith(`${dateOf(A)}: `), line).toBe(true);
    }
    const text = lines.join('\n');
    expect(text).toContain('backup written');
    expect(text).toContain('blanking the 23 columns');
    expect(text).toContain('rebuilding through the cron');
    expect(text).toContain('done:');
    // Written before the cron was called, so a terminal stopped during the call
    // shows the date in flight.
    expect(stderrAtCall[dateOf(A)]).toContain(
      `${dateOf(A)}: blanked; rebuilding through the cron`,
    );
    for (const secret of [CRON_SECRET, APP_URL, 'pw-secret']) {
      expect(text).not.toContain(secret);
    }
  });
});

// ── The paths it prints ─────────────────────────────────────────────────────

describe('the files it names', () => {
  // `--backup-dir plans` and `--plan plans/<file>`, run from `dir`: the files go
  // to <dir>/plans, and every report and error says where, not "plans/...".
  const where = { backupDir: 'plans' };
  const typedPlan = (file: string | null): string =>
    join('plans', basename(file ?? ''));
  const plansDir = (): string => join(dir, 'plans');
  const dryOf = (extra: Partial<RunOptions> = {}): Promise<RunResult> =>
    runRepair(opts({ ...where, ...extra }));
  /**
   * An apply stopped after its blank, as `stopped` leaves one (its restore made
   * to fail), with its backup in the relative --backup-dir. Returns the backup.
   */
  const stoppedHere = async ({
    rebuilt,
  }: {
    rebuilt: boolean;
  }): Promise<string> => {
    const dry = await dryOf({ date: dateOf(A) });
    cron.rebuilds = rebuilt;
    cron.answer = () => json({ ...SUCCESS, status: 'error', featuresBuilt: 0 });
    failWhen = (text) =>
      /jsonb_populate_record/.test(text) ? new Error('the process died') : null;
    const result = await dryOf({ apply: true, planFile: dry.planFile });
    failWhen = null;
    return result.applied?.dates[0]?.backupFile ?? '';
  };

  it('names its plan and backup files by absolute path, a relative --backup-dir and --plan included', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const dry = await dryOf({ date: dateOf(A) });
      const typed = typedPlan(dry.planFile);
      const checked = await dryOf({ planFile: typed });
      const applied = await dryOf({ apply: true, planFile: typed });

      const planFile = dry.planFile ?? '';
      expect(isAbsolute(planFile)).toBe(true);
      expect(planFile).toBe(join(plansDir(), basename(planFile)));
      expect(formatReport(dry)).toContain(`Plan file: ${planFile}`);
      // The check and the apply name the file they read by its absolute path,
      // not as it was typed.
      expect(checked.planFile).toBe(planFile);
      expect(formatReport(checked)).toContain(`Plan file: ${planFile}`);
      expect(applied.planFile).toBe(planFile);
      expect(formatReport(applied)).toContain(`Plan file: ${planFile}`);
      const backup = applied.applied?.dates[0]?.backupFile ?? '';
      expect(isAbsolute(backup)).toBe(true);
      expect(dirname(backup)).toBe(plansDir());
      expect(readdirSync(plansDir()).sort()).toEqual(
        [basename(planFile), basename(backup)].sort(),
      );
      expect(formatApplyReport(applied.applied!)).toContain(
        `Backup: ${backup}`,
      );
      expect(stderrLines.join('')).toContain(`backup written: ${backup}`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names a file by absolute path in every refusal, however it was typed', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const every = await dryOf();
      const one = await dryOf({ date: dateOf(A) });
      const typed = typedPlan(one.planFile);

      await expect(
        dryOf({ apply: true, planFile: typedPlan(every.planFile) }),
      ).rejects.toThrow(`${every.planFile} covers every date.`);

      // A stored value moves, so the plan is stale.
      await db.query(
        `UPDATE training_features SET vix9d = 17.25 WHERE date = $1::date`,
        [dateOf(A)],
      );
      await expect(dryOf({ apply: true, planFile: typed })).rejects.toThrow(
        `A fresh plan is not the plan in ${one.planFile}. Nothing was written.`,
      );

      const bogus = join(dir, 'bogus.json');
      writeFileSync(bogus, '{"rows":[]}');
      await expect(dryOf({ planFile: 'bogus.json' })).rejects.toThrow(
        `${bogus} is not a dry-run plan this script wrote`,
      );
      await expect(
        runUndo({ file: 'bogus.json', apply: true }),
      ).rejects.toThrow(`${bogus} is not a backup this script wrote`);

      process.env.DATABASE_URL = OTHER_DATABASE_URL;
      await expect(dryOf({ apply: true, planFile: typed })).rejects.toThrow(
        `${one.planFile} was written for the database ${DATABASE}`,
      );
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names the folder and the files of an unfinished apply by absolute path in the refusal that follows it, and the undo file in an undo that is refused', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const backup = await stoppedHere({ rebuilt: false });
      expect(isAbsolute(backup)).toBe(true);
      expect(dirname(backup)).toBe(plansDir());
      // The `.tmp` that a run stopped between its two steps leaves.
      writeFileSync(`${backup}.tmp`, 'a finished record');

      const failure = await dryOf().then(
        () => null,
        (err: unknown) => err,
      );

      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toContain(`${dateOf(A)}: ${backup} (${backup}.tmp sits`);
      expect(message).toContain(`move its backup out of ${plansDir()}.`);
      // Every path in it, the file, its `.tmp` and the folder, is absolute.
      const named = message.split(/\s+/).filter((t) => t.includes('plans'));
      expect(named).toHaveLength(3);
      for (const token of named) {
        const path = token.replaceAll('(', '').replace(/\.$/, '');
        expect(isAbsolute(path), path).toBe(true);
      }

      // An undo given the backup as typed, with the database changed.
      const file = JSON.parse(readFileSync(backup, 'utf8')) as object;
      writeFileSync(
        backup,
        JSON.stringify({ ...file, database: 'ep-other.neon.tech/neondb' }),
      );
      await expect(
        runUndo({ file: typedPlan(backup), apply: false }),
      ).rejects.toThrow(`${backup} was written for the database`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names the backup by absolute path when an undo typed relative is refused for a row rebuilt since', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const backup = await stoppedHere({ rebuilt: true });

      await expect(
        runUndo({ file: typedPlan(backup), apply: true }),
      ).rejects.toThrow(`${backup}: the row of ${dateOf(A)} holds neither`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('restores a backup typed relative and closes it where it lives, not where the shell started', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const before = await images();
      const backup = await stoppedHere({ rebuilt: false });

      const undone = await runUndo({ file: typedPlan(backup), apply: true });

      expect(undone.restored).toBe(1);
      expect(undone.closeError).toBeNull();
      expect(await images()).toEqual(before);
      expect(readJson(backup)).toMatchObject({ applied: { rows: [] } });
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });
});

// ── No answer from the cron ─────────────────────────────────────────────────

describe('a call that got no answer', () => {
  const timeout = (): Error =>
    Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'UND_ERR_HEADERS_TIMEOUT' },
    });

  /** Time the faked clock starts at: the apply's first reading of it. */
  const START = new Date('2026-12-02T20:00:00.000Z');

  it('waits until 330 s after the call began, and restores only after it', async () => {
    const before = await images();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    const dry = await dryRunOf(A);
    // The call gets no answer after 300 s (undici's headers timeout). The
    // function has not written yet; it does while the restore waits.
    cron.rebuilds = false;
    cron.takes = 300_000;
    cron.throws = timeout();
    sleepMock.mockImplementation(async (ms: number) => {
      statements.push(`SLEEP ${ms}`);
      vi.setSystemTime(Date.now() + ms);
      await rebuildStandIn(dateOf(A));
    });

    const result = await applyOf(dry);

    expect(sleepMock).toHaveBeenCalledTimes(1);
    // 330 s after the start, and 300 s have passed.
    expect(sleepMock).toHaveBeenCalledWith(30_000);
    expect(Date.now() - START.getTime()).toBe(330_000);
    // Nothing ran between the blank and the wait, and every restore statement
    // came after it.
    const blank = statements.findIndex((s) => /SET vix = NULL/.test(s));
    const wait = statements.indexOf('SLEEP 30000');
    const firstRestore = statements.findIndex((s) =>
      /jsonb_populate_record/.test(s),
    );
    expect(blank).toBeGreaterThan(0);
    expect(wait).toBe(blank + 1);
    expect(firstRestore).toBeGreaterThan(wait);
    // The late write that landed during the wait is undone by the restore.
    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    expect(result.applied!.dates[0]!.note).toContain(
      'no answer from the cron (TypeError); its function may still have been running',
    );
    expect(await images()).toEqual(before);
    expect(stderrLines.join('')).toContain(
      `${dateOf(A)}: no answer from the cron: waiting 30 s`,
    );
  });

  it('waits for the whole 330 s when the call fails at once after it went out', async () => {
    const dry = await dryRunOf(A);
    cron.rebuilds = false;
    cron.throws = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNRESET' },
    });

    await applyOf(dry);

    expect(sleepMock).toHaveBeenCalledTimes(1);
    const [ms] = sleepMock.mock.calls[0] as [number];
    expect(ms).toBeGreaterThan(329_000);
    expect(ms).toBeLessThanOrEqual(330_000);
  });

  it('does not wait when 330 s have already passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    const dry = await dryRunOf(A);
    cron.rebuilds = false;
    cron.takes = 340_000;
    cron.throws = timeout();

    const result = await applyOf(dry);

    expect(sleepMock).not.toHaveBeenCalled();
    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
  });

  it.each([
    ['ECONNREFUSED', { code: 'ECONNREFUSED' }],
    ['ENOTFOUND', { code: 'ENOTFOUND' }],
    [
      'a refusal on every address',
      { errors: [{ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' }] },
    ],
  ])(
    'does not wait for a request that never went out (%s)',
    async (_label, cause) => {
      const before = await images();
      const dry = await dryRunOf(A);
      cron.rebuilds = false;
      cron.throws = Object.assign(new TypeError('fetch failed'), { cause });

      const result = await applyOf(dry);

      expect(sleepMock).not.toHaveBeenCalled();
      const outcome = result.applied!.dates[0]!;
      expect(outcome).toMatchObject({ state: 'failed', restored: true });
      expect(outcome.note).toContain('no answer from the cron (TypeError)');
      expect(outcome.note).not.toContain('may still have been running');
      expect(await images()).toEqual(before);
    },
  );

  it.each(['ENETUNREACH', 'EHOSTUNREACH'])(
    'waits after %s: undici can raise it on a socket that already carried the request',
    async (code) => {
      const dry = await dryRunOf(A);
      cron.rebuilds = false;
      cron.throws = Object.assign(new TypeError('fetch failed'), {
        cause: { code },
      });

      const result = await applyOf(dry);

      expect(sleepMock).toHaveBeenCalledTimes(1);
      expect(result.applied!.dates[0]!.note).toContain(
        'its function may still have been running',
      );
    },
  );

  it('waits when the refusal is only part of the failure', async () => {
    const dry = await dryRunOf(A);
    cron.rebuilds = false;
    cron.throws = Object.assign(new TypeError('fetch failed'), {
      cause: { errors: [{ code: 'ECONNREFUSED' }, { code: 'ETIMEDOUT' }] },
    });

    await applyOf(dry);

    expect(sleepMock).toHaveBeenCalledTimes(1);
  });
});

// ── What a failure puts back ────────────────────────────────────────────────

describe('what a failed date restores', () => {
  /** The later date the recompute moves first, found from the oracle. */
  const FIRST_MOVED = (() => {
    const initial = percentilesOf(INITIAL_VVIX);
    const final = percentilesOf(
      INITIAL_VVIX.map((v, i) => (i === A ? A_NEW_VVIX : v)),
    );
    return nextWithVvix(INITIAL_VVIX, A, 20).find(
      (i) => initial[i] !== final[i],
    )!;
  })();

  /** The apply fails after the recompute wrote: the diff read is refused. */
  const failAfterRecompute = (): void => {
    failWhen = (text) =>
      /jsonb_each/.test(text) ? new Error('diff read failed') : null;
  };

  it('puts back only the percentile of a later date, never the rest of its row', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    failAfterRecompute();
    // Just before the restore writes the percentile, a writer changes another
    // column of the same later row.
    onStatement(/SET vvix_percentile = \(\(\$1::jsonb\)/, async (query) => {
      await query(
        `UPDATE training_features SET realized_vol_5d = 0.777000 WHERE date = $1::date`,
        [dateOf(FIRST_MOVED)],
      );
    });

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome.state).toBe('failed');
    // The writer's column is still the writer's, and the percentile is back.
    expect(
      (
        await db.query<{ r: string }>(
          `SELECT realized_vol_5d::text AS r FROM training_features WHERE date = $1::date`,
          [dateOf(FIRST_MOVED)],
        )
      ).rows[0]!.r,
    ).toBe('0.777000');
    expect(await percentileText(FIRST_MOVED)).toBe(
      percentilesOf(INITIAL_VVIX)[FIRST_MOVED],
    );
    // So the date is not restored, and says which row is not the backup.
    expect(outcome.restored).toBe(false);
    expect(outcome.note).toContain(
      `left these rows other than the backup (changed or deleted since): ${dateOf(FIRST_MOVED)}`,
    );
    expect(exitCodeOf(result)).toBe(1);
    // Every other row of the backup is back.
    const after = await images();
    for (const day of Object.keys(before)) {
      if (day === dateOf(FIRST_MOVED)) continue;
      expect(after[day], day).toBe(before[day]);
    }
  });

  it('does not call a date restored while a row of its backup is gone', async () => {
    const dry = await dryRunOf(A);
    failAfterRecompute();
    onStatement(/jsonb_populate_record/, async (query) => {
      await query(`DELETE FROM training_features WHERE date = $1::date`, [
        dateOf(FIRST_MOVED),
      ]);
    });

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: false });
    expect(outcome.note).toContain(dateOf(FIRST_MOVED));
    expect(formatApplyReport(result.applied!)).toContain('NOT RESTORED');
  });

  it('restores a later date on the rest-of-the-row guard when the recompute’s answer was lost', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    // The recompute's UPDATE commits, but its answer is lost: the run cannot
    // know what it wrote.
    loseAnswerOf = /SET vvix_percentile = v\.pct/;

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    expect(result.applied!.dates[0]!.note).toContain(
      'the vvix_percentile recompute failed: answer lost',
    );
    expect(await images()).toEqual(before);
  });

  it('puts the later rows back only through their own percentile, in statements that name no other column', async () => {
    const dry = await dryRunOf(A);
    failAfterRecompute();

    await applyOf(dry);

    const percentileRestores = statements.filter((s) =>
      /SET vvix_percentile = \(\(\$1::jsonb\)/.test(s),
    );
    expect(percentileRestores.length).toBeGreaterThan(0);
    for (const s of percentileRestores) {
      expect(s).not.toContain('jsonb_populate_record');
    }
    // One full-row restore: the date's own.
    expect(
      statements.filter((s) => /jsonb_populate_record/.test(s)),
    ).toHaveLength(1);
  });
});

// ── A step before the backup ────────────────────────────────────────────────

describe('a step before the first write', () => {
  it('stops the run with its outcome, keeping the report and the undo commands of the dates already done', async () => {
    const dry = await dryRunOf(null);
    // B's first read fails: nothing of B is written, A is already done.
    failWhen = (text, params) =>
      text.includes('AS json') && (params[0] as string[])[0] === dateOf(B)
        ? new Error('read refused')
        : null;

    const result = await applyOf(dry, { all: true });

    expect(result.applied!.dates.map((d) => [d.date, d.state])).toEqual([
      [dateOf(A), 'done'],
      [dateOf(B), 'refused'],
    ]);
    expect(result.applied!.dates[1]!.note).toBe(
      'read refused. Nothing was written.',
    );
    expect(result.applied!.dates[1]!.backupFile).toBeNull();
    expect(exitCodeOf(result)).toBe(1);
    const text = formatApplyReport(result.applied!);
    expect(text).toContain(`${dateOf(B)}: refused. read refused`);
    expect(text).toContain(
      `--undo-file ${result.applied!.dates[0]!.backupFile} --apply`,
    );
  });

  it('refuses the same way when the read of the columns fails, with no backup written', async () => {
    const dry = await dryRunOf(A);
    failWhen = (text) =>
      /information_schema/.test(text) ? new Error('catalog unreadable') : null;

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'refused',
      note: 'catalog unreadable. Nothing was written.',
    });
    expect(backupFiles()).toEqual([]);
    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── The record of the end ───────────────────────────────────────────────────

describe('the record an undo checks', () => {
  it('is written by a rename over the backup, leaving no temporary file', async () => {
    const applied = await applyOf(await dryRunOf(A));

    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(readJson(applied.applied!.dates[0]!.backupFile!)).toMatchObject({
      applied: { rows: expect.any(Array) },
    });
  });

  it('never overwrites the backup in place: a failure to write the record leaves the original rows whole and restores the date', async () => {
    const before = await images();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
    const dry = await dryRunOf(A);
    const file = join(dir, `backup-${dateOf(A)}-2026-12-02T20-00-00.000Z.json`);
    // The temporary file's name is taken (a directory), so the record cannot be
    // written beside the backup.
    mkdirSync(`${file}.tmp`);

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: true });
    expect(outcome.note).toContain('the check of the rebuilt row failed');
    // The backup is as it was first written: the rows, and no record.
    const backup = readJson(file) as {
      applied: unknown;
      rows: Array<{ date: string; md5: string }>;
    };
    expect(backup.applied).toBeNull();
    expect(backup.rows.map((r) => [r.date, r.md5])).toEqual(
      backup.rows.map((r) => [r.date, before[r.date]]),
    );
    expect(await images()).toEqual(before);
  });
});

// ── A blank that missed, or threw ───────────────────────────────────────────

describe('a blank that did not take', () => {
  /** A fake clock, so the backup's name is known and its `.tmp` can be taken. */
  const BACKUP_STAMP = '2026-12-02T20-00-00.000Z';
  const freezeClock = (): string => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
    return join(dir, `backup-${dateOf(A)}-${BACKUP_STAMP}.json`);
  };

  /** A writer changes A in the blank's own transaction, so the blank misses. */
  const writerChangesA = (): void => {
    onStatement(
      /UPDATE training_features t\s+SET vix = NULL/,
      async (query) => {
        await query(
          `UPDATE training_features SET vix9d = 17.75 WHERE date = $1::date`,
          [dateOf(A)],
        );
      },
    );
  };

  it('reports a backup it cannot close, and leaves the row as the other writer left it', async () => {
    const file = freezeClock();
    const dry = await dryRunOf(A);
    // The temporary file's name is a directory: closing the backup fails.
    mkdirSync(`${file}.tmp`);
    writerChangesA();

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    // A stale date, reported with why the backup stays open: never a failure
    // that restores the date over the writer's change.
    expect(outcome.state).toBe('stale');
    expect(outcome.note).toContain('Nothing was blanked.');
    expect(outcome.note).toContain('The backup could not be marked finished');
    expect(exitCodeOf(result)).toBe(1);
    expect(await row(A)).toMatchObject({ vix: '18.50' });
    expect(
      (
        await db.query<{ v: string }>(
          `SELECT vix9d::text AS v FROM training_features WHERE date = $1::date`,
          [dateOf(A)],
        )
      ).rows[0]!.v,
    ).toBe('17.75');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(statements.filter((s) => /jsonb_populate_record/.test(s))).toEqual(
      [],
    );
  });

  it('restores a date after a blank that threw only while it still holds the blank form', async () => {
    const dry = await dryRunOf(A);
    // After the first read, a writer changes the row; then the blank itself
    // throws. The row is no one's blank form, so the restore's guard matches
    // nothing: the date is reported not restored, and holds the writer's value.
    onStatement(/information_schema/, async (query) => {
      await query(
        `UPDATE training_features SET vix9d = 17.75 WHERE date = $1::date`,
        [dateOf(A)],
      );
    });
    failWhen = (text) =>
      /SET vix = NULL/.test(text) ? new Error('blank refused') : null;

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: false });
    expect(outcome.note).toContain('the blank failed: blank refused');
    expect(outcome.note).toContain(dateOf(A));
    expect(
      (
        await db.query<{ v: string }>(
          `SELECT vix9d::text AS v FROM training_features WHERE date = $1::date`,
          [dateOf(A)],
        )
      ).rows[0]!.v,
    ).toBe('17.75');
    // The restore was tried, once, and its guard kept it from writing.
    expect(
      statements.filter((s) => /jsonb_populate_record/.test(s)),
    ).toHaveLength(1);
  });

  it('restores cleanly after a blank that threw when nothing else changed', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    failWhen = (text) =>
      /SET vix = NULL/.test(text) ? new Error('blank refused') : null;

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    expect(await images()).toEqual(before);
  });

  it('restores a blank that committed when its answer was lost, because the row is the blank form the guard expects', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    loseAnswerOf = /SET vix = NULL/;

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: true });
    expect(outcome.note).toContain('the blank failed: answer lost');
    expect(fetchMock).not.toHaveBeenCalled();
    // The blank was committed, so the restore wrote the row back, once.
    expect(
      statements.filter((s) => /jsonb_populate_record/.test(s)),
    ).toHaveLength(1);
    expect(await images()).toEqual(before);
  });
});

// ── The record of the end, on a stale or a locked file ──────────────────────

describe('the file that carries the record of the end', () => {
  const lockError = (code: string): Error =>
    Object.assign(new Error(`${code}: operation not permitted, rename`), {
      code,
    });
  const freezeClock = (): string => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
    return join(dir, `backup-${dateOf(A)}-2026-12-02T20-00-00.000Z.json`);
  };

  it('overwrites a stale temporary file of its own backup instead of failing on it', async () => {
    const file = freezeClock();
    const dry = await dryRunOf(A);
    writeFileSync(`${file}.tmp`, 'left by a run that stopped');

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({ state: 'done' });
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(readJson(file)).toMatchObject({
      applied: { rows: expect.any(Array) },
    });
  });

  it('tries the rename again when a lock refuses it, with a short wait between tries', async () => {
    const dry = await dryRunOf(A);
    const real = renameMock.getMockImplementation()!;
    renameMock
      .mockImplementationOnce(() => {
        throw lockError('EPERM');
      })
      .mockImplementationOnce(() => {
        throw lockError('EBUSY');
      })
      .mockImplementation(real);

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({ state: 'done' });
    expect(renameMock).toHaveBeenCalledTimes(3);
    expect(sleepMock.mock.calls).toEqual([[250], [250]]);
    expect(readJson(result.applied!.dates[0]!.backupFile!)).toMatchObject({
      applied: { rows: expect.any(Array) },
    });
  });

  it('gives up after 5 tries, restores the date, and says the backup stays open', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    renameMock.mockImplementation(() => {
      throw lockError('EACCES');
    });

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: true });
    expect(outcome.note).toContain('the check of the rebuilt row failed');
    expect(outcome.note).toContain('EACCES');
    expect(outcome.note).toContain('could not be marked finished');
    // 5 tries for the record, then 5 for the close that follows the restore.
    expect(renameMock).toHaveBeenCalledTimes(10);
    expect(sleepMock).toHaveBeenCalledTimes(8);
    expect(await images()).toEqual(before);
  });

  it('does not tire a rename that fails for another reason', async () => {
    const dry = await dryRunOf(A);
    renameMock.mockImplementation(() => {
      throw lockError('ENOENT');
    });

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({ state: 'failed' });
    // One try for the record and one for the close: no waits.
    expect(renameMock).toHaveBeenCalledTimes(2);
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it('names a temporary file beside an open backup, which may hold a finished record', async () => {
    const { file } = await stopped();
    writeFileSync(`${file}.tmp`, 'a record written and not yet renamed');

    const failure = dryRunOf(null);

    await expect(failure).rejects.toThrow(`${file}.tmp sits beside it`);
    await failure.catch((err: Error) => {
      expect(err.message).toContain('a finished record may be in it');
    });
  });

  it('prints a backup that could not be marked finished after the undo’s counts, and exits 1', async () => {
    const before = await images();
    const { file } = await stopped();
    // The temporary file's name is a directory: closing the backup fails.
    mkdirSync(`${file}.tmp`);

    const undone = await runUndo({ file, apply: true });

    // The rows are back whatever the close did, and the counts print first.
    expect(await images()).toEqual(before);
    expect(undone.restored).toBe(1);
    expect(undone.changedSince).toEqual([]);
    expect(undone.closeError).toEqual(expect.any(String));
    expect(exitCodeOfUndo(undone)).toBe(1);
    const text = formatUndoReport(undone);
    expect(text).toMatch(/^Restored 1 of \d+ rows/);
    expect(text.indexOf('Restored')).toBeLessThan(
      text.indexOf('could not be marked finished'),
    );
    expect(readJson(file)).toMatchObject({ applied: null });
  });
});

// ── A later date this run did not touch ─────────────────────────────────────

describe('a failure before the recompute', () => {
  it('restores no later date, and does not call the date unrestored for a later row someone else changed', async () => {
    const later = A_LATER_ONE[2]!;
    const dry = await dryRunOf(A);
    // While the call runs, a writer changes a later row. This run never
    // touched it (its recompute has not run), so it is not this run's to put
    // back, or to report.
    cron.answer = async () => {
      await db.query(
        `UPDATE training_features SET realized_vol_5d = 0.777000 WHERE date = $1::date`,
        [later],
      );
      return json({ ...SUCCESS, status: 'error', featuresBuilt: 0 });
    };

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: true });
    expect(
      (
        await db.query<{ r: string }>(
          `SELECT realized_vol_5d::text AS r FROM training_features WHERE date = $1::date`,
          [later],
        )
      ).rows[0]!.r,
    ).toBe('0.777000');
    // No later row was read for a restore, written, or recomputed.
    expect(statements.some((s) => /SET vvix_percentile/.test(s))).toBe(false);
    expect(outcome.note).not.toContain(later);
  });

  it('does the same when the failure is the pick check', async () => {
    const later = A_LATER_ONE[2]!;
    const dry = await dryRunOf(A);
    cron.pick = 'old';
    cron.answer = async () => {
      await db.query(
        `UPDATE training_features SET realized_vol_5d = 0.777000 WHERE date = $1::date`,
        [later],
      );
      return json(SUCCESS);
    };

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    expect(statements.some((s) => /SET vvix_percentile/.test(s))).toBe(false);
  });
});

// ── The rebuild must have taken the new pick ────────────────────────────────

describe('a rebuild that did not take the new pick', () => {
  it('is a failure when a cron deployed before the cut writes the old pick and reports success', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    cron.pick = 'old';

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: true });
    expect(outcome.note).toContain('the rebuild did not take the new pick');
    // The old pick's values (the 10:05 row), and what the new pick holds.
    expect(outcome.note).toContain('vix is 18.50, not 18.00');
    expect(outcome.note).toContain('vix1d is 16.20, not 15.90');
    expect(outcome.note).toContain('sigma is 0.012300, not 0.011900');
    expect(outcome.note).toContain('expected from 9:45 AM CT');
    expect(exitCodeOf(result)).toBe(1);
    // The cron answered, so there is nothing to wait for; the rows are back;
    // and the recompute never ran.
    expect(sleepMock).not.toHaveBeenCalled();
    expect(await images()).toEqual(before);
    expect(statements.some((s) => /SET vvix_percentile = v\.pct/.test(s))).toBe(
      false,
    );
  });

  it('is a failure when a date with no pick is rebuilt with a pick', async () => {
    const before = await images();
    const dry = await dryRunOf(B);
    cron.pick = 'old';

    const result = await applyOf(dry);

    const outcome = result.applied!.dates[0]!;
    expect(outcome).toMatchObject({ state: 'failed', restored: true });
    expect(outcome.note).toContain('the rebuild did not take the new pick');
    expect(outcome.note).toContain('vix is 19.50, not NULL');
    expect(outcome.note).toContain('expected from no pick, so NULL');
    expect(await images()).toEqual(before);
  });

  it('is a failure when a date with a pick is rebuilt with none (the cron left the blank)', async () => {
    const before = await images();
    const dry = await dryRunOf(A);
    // The cron answers success and leaves the date as blanked: no pick taken.
    cron.rebuilds = false;

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      state: 'failed',
      restored: true,
    });
    expect(result.applied!.dates[0]!.note).toContain('vix is NULL, not 18.00');
    expect(await images()).toEqual(before);
  });

  it('passes a rebuild that took the new pick, and a rebuild with no pick that left NULL', async () => {
    const result = await applyOf(await dryRunOf(null), { all: true });

    expect(result.applied!.dates.map((d) => d.state)).toEqual(['done', 'done']);
  });
});

// ── The cron answer is the only thing the rebuild counts ───────────────────

describe('the rebuild call', () => {
  it('sends the date and the bearer in the header, and waits for a bounded time', async () => {
    const dry = await dryRunOf(A);

    await applyOf(dry);

    const init = fetchMock.mock.calls[0]![1] as {
      headers: Record<string, string>;
      signal: AbortSignal;
    };
    expect(init.headers.authorization).toBe(`Bearer ${CRON_SECRET}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // The secret is in the header only: not in the address.
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(CRON_SECRET);
  });

  it('names the database it read only after a query on it succeeded', async () => {
    const result = await dryRunOf(A);

    expect(result.database).toBe(databaseOf(DATABASE_URL));
  });
});

// ── --by-hand: dates the owner names out of the "check by hand" list ────────

/** What a function threw, as its message ('' when it did not throw). */
function thrownBy(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return '';
}

describe('parseArgs --by-hand', () => {
  it('parses a list into sorted dates, with no --date', () => {
    expect(parseArgs(['--by-hand', '2026-11-18,2026-03-10'])).toMatchObject({
      date: null,
      byHand: ['2026-03-10', '2026-11-18'],
      apply: false,
    });
    expect(parseArgs(['--by-hand', '2026-03-10']).byHand).toEqual([
      '2026-03-10',
    ]);
  });

  it('leaves the list unset without the flag', () => {
    expect(parseArgs(['--date', '2026-09-14']).byHand).toBeUndefined();
    expect(parseArgs([]).byHand).toBeUndefined();
  });

  it.each([
    [['--by-hand'], /--by-hand needs a value/],
    [['--by-hand', '--apply'], /--by-hand needs a value/],
    [['--by-hand', ''], /at least one date/],
    [['--by-hand', '2026-3-10'], /--by-hand must be a real date/],
    [['--by-hand', '2026-02-30'], /--by-hand must be a real date/],
    [['--by-hand', '2026-03-10,'], /--by-hand must be a real date/],
    [['--by-hand', '2026-03-10,2026-11-18 '], /--by-hand must be a real date/],
    [['--by-hand', '2026-03-10,2026-11-18,2026-03-10'], /2026-03-10 twice/],
    [
      ['--by-hand', '2026-03-10', '--date', '2026-03-10'],
      /--by-hand names its own dates: it contradicts --date/,
    ],
    [
      ['--by-hand', '2026-03-10', '--plan', 'p.json'],
      /--plan names its own scope.*contradicts --by-hand/,
    ],
    [
      ['--apply', '--plan', 'p.json', '--by-hand', '2026-03-10'],
      /contradicts --by-hand/,
    ],
    [
      ['--by-hand', '2026-03-10', '--undo-file', 'b.json'],
      /--undo-file restores a backup: it contradicts --by-hand/,
    ],
    [['--by-hand', '2026-03-10', '--apply'], /without --plan/],
    [['--by-hand', '2026-03-10', '--all'], /only confirms --apply/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('is in the usage, with the one-date-first rule for a list', () => {
    expect(USAGE).toContain('--by-hand <D[,D...]>');
    expect(USAGE).toMatch(/more than one --by-hand date/);
  });

  it('is in the usage that no pick on a date with no row at all is not completeness 0', () => {
    expect(USAGE).toContain('with feature_completeness 0.');
    expect(USAGE).toContain(
      'A date with no market_snapshots row at all (only --by-hand reaches one) is scored',
    );
    expect(USAGE).toContain('on its other groups instead');
  });
});

describe('a by-hand date in the planner', () => {
  const nine45 = snapshot(1, '9:45 AM CT', { vix: '17.00', vix1d: '15.00' });
  const ten05 = snapshot(2, '10:05 AM CT');
  const NO_VALUES = { vix: null, vix1d: null, spx_open: null, sigma: null };

  it('carries the pick the build’s rule takes now, or none, and the date’s row count, on every kind of by-hand verdict', () => {
    // No trusted slot holds the stored values.
    expect(classifyDate(stored({ vix: '25.55' }), [nine45, ten05])).toEqual({
      kind: 'by-hand',
      reason: expect.stringMatching(/^no trusted snapshot/),
      newPick: { id: 1, entryTime: '9:45 AM CT' },
      snapshotRows: 2,
    });
    // Rows, none trusted by 10:00 CT: the build stores completeness 0.
    expect(classifyDate(stored({ vix: '25.55' }), [ten05])).toMatchObject({
      kind: 'by-hand',
      newPick: null,
      snapshotRows: 1,
    });
    // No row at all: the build leaves the snapshot keys out.
    expect(classifyDate(stored({ vix: '25.55' }), [])).toMatchObject({
      kind: 'by-hand',
      newPick: null,
      snapshotRows: 0,
    });
    // Slots on both sides of 10:00 CT.
    expect(
      classifyDate(stored(), [snapshot(4, '9:50 AM CT'), ten05]),
    ).toMatchObject({
      kind: 'by-hand',
      newPick: { id: 4, entryTime: '9:50 AM CT' },
      snapshotRows: 2,
    });
    // What a stopped apply leaves.
    expect(
      classifyDate(stored({ ...NO_VALUES, feature_completeness: '0.90' }), [
        nine45,
      ]),
    ).toMatchObject({
      kind: 'by-hand',
      newPick: { id: 1, entryTime: '9:45 AM CT' },
      snapshotRows: 1,
    });
  });

  const rows = [
    stored({ date: '2026-09-01', vix: '25.55', rowMd5: '1'.repeat(32) }),
    stored({ date: '2026-09-02', vix: '25.55', rowMd5: '2'.repeat(32) }),
    stored({ date: '2026-09-03', rowMd5: '3'.repeat(32) }),
  ];
  const snapshotsOf = new Map<string, readonly SnapshotRow[]>([
    ['2026-09-01', [nine45, ten05]],
    ['2026-09-02', [ten05]],
    ['2026-09-03', [snapshot(5, '9:50 AM CT'), snapshot(6, '10:05 AM CT')]],
  ]);

  it('plans a forced by-hand date with its reason, no stored slot and its new pick, and lists the other by-hand dates as before', () => {
    const later = new Map([['2026-09-01', ['2026-09-09']]]);

    const plan = buildPlan(
      classifyAll(rows, snapshotsOf),
      later,
      new Set(['2026-09-01']),
    );

    expect(plan.dates).toEqual([
      {
        date: '2026-09-01',
        stored: [],
        newPick: { id: 1, entryTime: '9:45 AM CT' },
        rowMd5: '1'.repeat(32),
        vvixDates: ['2026-09-09'],
        byHandReason: expect.stringMatching(/^no trusted snapshot/),
        snapshotRows: 2,
      },
    ]);
    expect(plan.byHand.map((b) => b.date)).toEqual([
      '2026-09-02',
      '2026-09-03',
    ]);
    // Without the set, the by-hand dates are only listed, as before.
    const plain = buildPlan(classifyAll(rows, snapshotsOf), later);
    expect(plain.dates).toEqual([]);
    expect(plain.byHand.map((b) => b.date)).toEqual([
      '2026-09-01',
      '2026-09-02',
      '2026-09-03',
    ]);
  });

  it('plans a forced date with no pick as no pick, with the number of rows it has, which may be none', () => {
    const noRows = stored({
      date: '2026-09-07',
      vix: '25.55',
      rowMd5: '7'.repeat(32),
    });

    const plan = buildPlan(
      classifyAll([...rows, noRows], snapshotsOf),
      new Map(),
      new Set(['2026-09-02', '2026-09-07']),
    );

    expect(plan.dates).toEqual([
      expect.objectContaining({
        date: '2026-09-02',
        stored: [],
        newPick: null,
        snapshotRows: 1,
      }),
      expect.objectContaining({
        date: '2026-09-07',
        stored: [],
        newPick: null,
        snapshotRows: 0,
      }),
    ]);
  });

  it('gives an affected date neither by-hand field, so a plan file without them is as it was', () => {
    const affected = stored({ date: '2026-09-08', rowMd5: '8'.repeat(32) });

    const plan = buildPlan(
      classifyAll([affected], new Map([['2026-09-08', [nine45, ten05]]])),
      new Map(),
      new Set(['2026-09-01']),
    );

    expect(plan.dates).toEqual([
      {
        date: '2026-09-08',
        stored: [{ id: 2, entryTime: '10:05 AM CT' }],
        newPick: { id: 1, entryTime: '9:45 AM CT' },
        rowMd5: '8'.repeat(32),
        vvixDates: [],
      },
    ]);
    expect(plan.dates[0]).not.toHaveProperty('byHandReason');
    expect(plan.dates[0]).not.toHaveProperty('snapshotRows');
  });

  it('leaves a forced date out of an earlier date’s vvix list, as it does an affected one', () => {
    const later = new Map([
      ['2026-09-01', ['2026-09-02', '2026-09-04']],
      ['2026-09-02', ['2026-09-04']],
    ]);

    const plan = buildPlan(
      classifyAll(rows.slice(0, 2), snapshotsOf),
      later,
      new Set(['2026-09-01', '2026-09-02']),
    );

    expect(plan.dates.map((d) => d.vvixDates)).toEqual([
      ['2026-09-04'],
      ['2026-09-04'],
    ]);
  });

  it('comparePlan names a forced date whose reason moved', () => {
    const plan = buildPlan(
      classifyAll(rows.slice(0, 1), snapshotsOf),
      new Map(),
      new Set(['2026-09-01']),
    );
    const moved = plan.dates.map((d) => ({ ...d, byHandReason: 'another' }));

    expect(comparePlan(plan.dates, moved)).toHaveLength(1);
    expect(comparePlan(plan.dates, plan.dates)).toEqual([]);
  });
});

/**
 * The line a refusal ends with. It reads right on a dry run too, where there is
 * no plan yet, and for the plan whose dates an apply already did.
 */
const REPLAY_HINT =
  'If an earlier apply already repaired some of these dates, dry-run --by-hand again with the remaining dates.';

describe('requireByHandDates', () => {
  const nine45 = snapshot(1, '9:45 AM CT', { vix: '17.00', vix1d: '15.00' });
  const ten05 = snapshot(2, '10:05 AM CT');
  const rows = [
    stored({ date: '2026-09-01', vix: '17.00', vix1d: '15.00' }),
    stored({ date: '2026-09-02' }),
    stored({
      date: '2026-09-03',
      vix: null,
      vix1d: null,
      spx_open: null,
      sigma: null,
      feature_completeness: '0.00',
    }),
    stored({ date: '2026-09-04', vix: '25.55' }),
  ];
  const classified = classifyAll(
    rows,
    new Map(rows.map((r) => [r.date, [nine45, ten05]])),
  );

  it('passes dates that are all check by hand', () => {
    expect(thrownBy(() => requireByHandDates(['2026-09-04'], classified))).toBe(
      '',
    );
  });

  it('names each date that is not, and what it is instead, and nothing about the ones that are', () => {
    const message = thrownBy(() =>
      requireByHandDates(
        ['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-09'],
        classified,
      ),
    );

    expect(message).toContain('2026-09-01: fine');
    expect(message).toContain('2026-09-02: affected');
    expect(message).toContain('2026-09-03: no stored pick');
    expect(message).toContain('2026-09-09: no training_features row');
    expect(message).not.toContain('2026-09-04');
    expect(message).toContain('Nothing was planned or written.');
    expect(message).toContain(REPLAY_HINT);
  });
});

describe('the one-date-first rule for a by-hand plan', () => {
  const named = (n: number): { scope: { date: null; byHand: string[] } } => ({
    scope: {
      date: null,
      byHand: Array.from({ length: n }, (_, i) => `2026-03-${10 + i}`),
    },
  });
  const args = { all: false, planFile: 'p.json' };

  it('needs --all for more than one date, and names the count and the way round it', () => {
    const message = thrownBy(() => checkApplyScope(named(2), args));

    expect(message).toContain('p.json names 2 dates with --by-hand');
    expect(message).toContain('Apply one date first');
    expect(message).toContain('--all');
    expect(message).toContain('Nothing was written.');
    expect(
      thrownBy(() => checkApplyScope(named(2), { ...args, all: true })),
    ).toBe('');
  });

  it('lets a plan of one date through without it', () => {
    expect(thrownBy(() => checkApplyScope(named(1), args))).toBe('');
  });

  it('reads the by-hand dates before the date, so a scope that names both cannot skip the rule', () => {
    const both = {
      scope: { date: '2026-03-10', byHand: ['2026-03-10', '2026-03-11'] },
    };

    expect(thrownBy(() => checkApplyScope(both, args))).toContain(
      'p.json names 2 dates with --by-hand',
    );
    expect(thrownBy(() => checkApplyScope(both, { ...args, all: true }))).toBe(
      '',
    );
  });

  it('leaves the rule for a plan of every date and of one date as it was', () => {
    expect(
      thrownBy(() => checkApplyScope({ scope: { date: null } }, args)),
    ).toContain('p.json covers every date');
    expect(
      thrownBy(() => checkApplyScope({ scope: { date: '2026-09-14' } }, args)),
    ).toBe('');
  });
});

describe('the report of a by-hand plan', () => {
  const plan: RepairPlan = {
    dates: [
      {
        date: '2026-01-05',
        stored: [],
        newPick: null,
        rowMd5: 'b'.repeat(32),
        vvixDates: [],
        byHandReason: 'no trusted snapshot of the date holds the stored values',
        snapshotRows: 0,
      },
      {
        date: '2026-02-02',
        stored: [],
        newPick: null,
        rowMd5: 'c'.repeat(32),
        vvixDates: [],
        byHandReason: 'no trusted snapshot of the date holds the stored values',
        snapshotRows: 2,
      },
      {
        date: '2026-03-10',
        stored: [],
        newPick: { id: 145, entryTime: '9:45 AM CT' },
        rowMd5: 'a'.repeat(32),
        vvixDates: ['2026-03-11'],
        byHandReason: 'no trusted snapshot of the date holds the stored values',
        snapshotRows: 1,
      },
    ],
    byHand: [],
    read: 3,
    fine: 0,
    noStoredPick: 0,
  };
  const scope = {
    date: null,
    byHand: ['2026-01-05', '2026-02-02', '2026-03-10'],
  };
  const lineOf = (text: string, date: string): string =>
    text.split('\n').find((l) => l.startsWith(`${date}:`)) ?? '';

  it('reads a forced date as check by hand with its reason, forced, and the pick', () => {
    const text = formatReport({ plan, scope, planFile: null });

    expect(lineOf(text, '2026-03-10')).toBe(
      '2026-03-10: check by hand (no trusted snapshot of the date holds the stored values), forced by --by-hand -> 9:45 AM CT (id 145)',
    );
    expect(text).toContain(
      'Scope: by hand, 2026-01-05, 2026-02-02, 2026-03-10',
    );
    expect(text).toContain(BLANK_COLUMNS.join(', '));
    expect(text).toContain('vvix_percentile recomputed on 1 later dates');
    // A forced date has no stored slot to name.
    expect(text).not.toContain(': stored pick');
  });

  it('says no pick with rows, none trusted, is completeness 0, and with no row at all is not', () => {
    const text = formatReport({ plan, scope, planFile: null });

    // Rows, none trusted by 10:00 CT: the build stores completeness 0.
    expect(lineOf(text, '2026-02-02')).toBe(
      '2026-02-02: check by hand (no trusted snapshot of the date holds the stored values), forced by --by-hand -> no pick (feature_completeness 0: the date leaves training, and the snapshot features stay NULL, except that spx_open may come back from outcomes)',
    );
    // No row: the cron leaves the snapshot keys out and scores the other groups.
    expect(lineOf(text, '2026-01-05')).toBe(
      '2026-01-05: check by hand (no trusted snapshot of the date holds the stored values), forced by --by-hand -> no pick (no market_snapshots row: the snapshot features stay NULL, except that spx_open may come back from outcomes, and the cron computes feature_completeness from the other groups)',
    );
    expect(lineOf(text, '2026-01-05')).not.toContain('leaves training');
  });

  it('names the plan file for the dates', () => {
    expect(scopeLabel({ date: null })).toBe('all');
    expect(scopeLabel({ date: '2026-09-14' })).toBe('2026-09-14');
    expect(scopeLabel({ date: null, byHand: ['2026-03-10'] })).toBe(
      'by-hand-2026-03-10',
    );
    expect(scopeLabel(scope)).toBe('by-hand-2026-01-05-plus-2');
  });
});

// ── --by-hand on the database ───────────────────────────────────────────────

/** Dates past the world, which a test adds itself: no world date reads them. */
const T = TOTAL;
const J = TOTAL + 1;
/** A date that has no `training_features` row. */
const NO_ROW = TOTAL + 10;
/** A date the world has as fine, and one it has with no stored pick (N). */
const FINE = 3;

/** The dates H and X, which the world lists "check by hand", by hand. */
const H_LATER = nextWithVvix(INITIAL_VVIX, H, 20).map(dateOf);
const X_LATER = nextWithVvix(INITIAL_VVIX, X, 20).map(dateOf);

/** A date past the world, stored from `stored`, with the snapshot rows `slots`. */
async function seedExtra(
  i: number,
  storedValues: SnapValues,
  slots: Array<{ entry: string; clock: string; values: SnapValues }>,
): Promise<void> {
  await insertTf(i, storedValues, '0.5000');
  for (const s of slots) await seedSnapshot(i, s.entry, s.clock, s.values);
}

/** What the cron’s rebuild leaves for a date with a pick: the pick’s values. */
const takesPick =
  (pick: SnapValues) =>
  async (date: string): Promise<void> => {
    await db.query(
      `UPDATE training_features SET vix = $2, vix1d = $3, spx_open = $4,
         sigma = $5, vvix = $6, feature_completeness = 0.85,
         realized_vol_5d = 0.123400
       WHERE date = $1::date`,
      [date, pick.vix, pick.vix1d, pick.spxOpen, pick.sigma, pick.vvix],
    );
  };

/**
 * What the cron’s rebuild leaves for a date that has snapshot rows and none it
 * trusts by 10:00 CT: the snapshot keys empty and completeness 0.
 */
async function takesNoPick(date: string): Promise<void> {
  await db.query(
    `UPDATE training_features SET feature_completeness = 0,
       realized_vol_5d = 0.123400
     WHERE date = $1::date`,
    [date],
  );
}

/**
 * What the cron’s rebuild leaves for a date with no market_snapshots row. It
 * sets no no-pick flag there: the snapshot keys are absent, and completeness is
 * the other groups’ share, not 0. `spx_open` comes back from `outcomes` when
 * that has the day.
 */
const takesNoRows =
  (completeness: string, open: string | null) =>
  async (date: string): Promise<void> => {
    await db.query(
      `UPDATE training_features SET feature_completeness = $2,
         spx_open = $3, realized_vol_5d = 0.123400
       WHERE date = $1::date`,
      [date, completeness, open],
    );
  };

/**
 * The cron’s rebuild of a date, chosen by the market_snapshots rows the date
 * has when it runs, as the cron’s own code chooses. With rows and none trusted
 * (every row a test seeds that way is after 10:00 CT, and the plan’s `newPick`
 * null says the real rule agrees) it flags no pick and stores completeness 0.
 * With no row it flags nothing and stores the other groups’ `share`, with the
 * open from `outcomes` if there is one. The same split the cron makes on its
 * own read.
 */
const rebuildByRows =
  (share: string, outcomesOpen: string | null) =>
  async (date: string): Promise<void> => {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM market_snapshots WHERE date = $1::date`,
      [date],
    );
    if (rows[0]!.n > 0) await takesNoPick(date);
    else await takesNoRows(share, outcomesOpen)(date);
  };

const byHandDry = (...indexes: number[]): Promise<RunResult> =>
  runRepair(opts({ byHand: indexes.map(dateOf) }));

/** The 03-10 shape and the 11-18 shape of the audit, as stored and as picked. */
const PICKED: SnapValues = {
  vix: '18.00',
  vix1d: '16.00',
  spxOpen: '5700.00',
  sigma: '0.012000',
  vvix: '95.00',
};
const JANUARY: SnapValues = {
  vix: '20.10',
  vix1d: '17.40',
  spxOpen: '5600.00',
  sigma: '0.010500',
  vvix: '88.00',
};

describe('the dry run of a by-hand date', () => {
  it.each([
    [
      '03-10: the trusted 9:45 pick has no vix1d, the stored row holds a leftover one',
      '9:45 AM CT',
      '09:45',
      { ...PICKED, vix1d: null },
      { ...PICKED, vix1d: '32.65' },
      { column: 'vix1d', before: '32.65', after: null },
    ],
    [
      '11-18: the stored row equals the 10:00 pick except for a NULL spx_open',
      '10:00 AM CT',
      '10:00',
      PICKED,
      { ...PICKED, spxOpen: null },
      { column: 'spx_open', before: null, after: '5700.00' },
    ],
  ])(
    'plans %s, and the apply blanks it, rebuilds it and passes the pick check',
    async (_label, entry, clock, pick, storedValues, moved) => {
      await seedExtra(T, storedValues, [{ entry, clock, values: pick }]);
      standIns.set(dateOf(T), takesPick(pick));
      const before = await images();
      const id = idOf(T, entry);

      // The plain dry run only lists it, and plans nothing.
      const plain = await dryRunOf(T);
      expect(plain.plan.dates).toEqual([]);
      expect(plain.plan.byHand.map((b) => b.date)).toEqual([dateOf(T)]);

      const dry = await byHandDry(T);
      expect(dry.scope).toEqual({ date: null, byHand: [dateOf(T)] });
      expect(dry.plan.byHand).toEqual([]);
      expect(dry.plan.dates).toEqual([
        {
          date: dateOf(T),
          stored: [],
          newPick: { id, entryTime: entry },
          rowMd5: before[dateOf(T)],
          vvixDates: [],
          byHandReason: expect.stringMatching(/^no trusted snapshot/),
          snapshotRows: 1,
        },
      ]);
      expect(formatReport(dry)).toContain(
        `forced by --by-hand -> ${entry} (id ${id})`,
      );

      const result = await applyOf(dry);

      // The cron found the 23 columns NULL: no leftover reached the rebuild.
      const seen = seenByCron[dateOf(T)]!;
      for (const column of BLANK_COLUMNS) {
        expect(seen[column], column).toBeNull();
      }
      const outcome = result.applied!.dates[0]!;
      expect(outcome).toMatchObject({ date: dateOf(T), state: 'done' });
      expect(outcome.moved).toContainEqual(moved);
      expect(exitCodeOf(result)).toBe(0);
      expect(await row(T)).toMatchObject({
        vix: pick.vix,
        vix1d: pick.vix1d,
        spx_open: pick.spxOpen,
        sigma: pick.sigma,
      });
      const after = await images();
      expect(Object.keys(after).filter((d) => after[d] !== before[d])).toEqual([
        dateOf(T),
      ]);

      // It holds its pick now, so it is fine, and the old plan is refused.
      expect((await dryRunOf(T)).plan.fine).toBe(1);
      statements.length = 0;
      fetchMock.mockClear();
      await expect(applyOf(dry)).rejects.toThrow(`${dateOf(T)}: fine`);
      expect(writes()).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  const ZERO_ROW_TEXT =
    'no pick (no market_snapshots row: the snapshot features stay NULL, except that spx_open may come back from outcomes, and the cron computes feature_completeness from the other groups)';
  const ROWS_TEXT =
    'no pick (feature_completeness 0: the date leaves training, and the snapshot features stay NULL, except that spx_open may come back from outcomes)';
  // The cron's rebuild is read off the rows each date was seeded with (see
  // `rebuildByRows`), so a row below cannot be paired with the wrong stand-in.
  // `share` is what the other groups would score; with rows it must not matter.
  it.each([
    [
      'no market_snapshots row, and no open from outcomes',
      [],
      '0.08',
      null,
      ZERO_ROW_TEXT,
      '0.08',
    ],
    [
      'no market_snapshots row, and the open back from outcomes',
      [],
      '0.09',
      '5605.00',
      ZERO_ROW_TEXT,
      '0.09',
    ],
    [
      'a 10:05 row only, which no pick can come from',
      [
        {
          entry: '10:05 AM CT',
          clock: '10:05',
          values: { ...JANUARY, vix: '99.00' },
        },
      ],
      '0.07',
      null,
      ROWS_TEXT,
      '0.00',
    ],
  ])(
    'plans a date with %s as no pick, and the apply leaves the 23 columns NULL but a re-read open, with the completeness the cron computes',
    async (_label, slots, share, outcomesOpen, text, completeness) => {
      await seedExtra(J, JANUARY, slots);
      standIns.set(dateOf(J), rebuildByRows(share, outcomesOpen));
      const open = slots.length === 0 ? outcomesOpen : null;
      const before = await images();

      expect((await dryRunOf(J)).plan.byHand.map((b) => b.date)).toEqual([
        dateOf(J),
      ]);
      const dry = await byHandDry(J);
      expect(dry.plan.dates).toEqual([
        {
          date: dateOf(J),
          stored: [],
          newPick: null,
          rowMd5: before[dateOf(J)],
          vvixDates: [],
          byHandReason: expect.stringMatching(/^no trusted snapshot/),
          snapshotRows: slots.length,
        },
      ]);
      const line = formatReport(dry)
        .split('\n')
        .find((l) => l.startsWith(`${dateOf(J)}:`))!;
      expect(line).toMatch(/, forced by --by-hand -> no pick \(/);
      expect(line.endsWith(`-> ${text}`)).toBe(true);

      const result = await applyOf(dry);

      expect(result.applied!.dates[0]).toMatchObject({
        date: dateOf(J),
        state: 'done',
      });
      expect(exitCodeOf(result)).toBe(0);
      const after = await row(J);
      for (const column of BLANK_COLUMNS) {
        expect(after[column], column).toBe(column === 'spx_open' ? open : null);
      }
      expect(after.feature_completeness).toBe(completeness);
      // No stored vix, vix1d or sigma, and no pick to repair: not listed, with
      // a completeness of 0 (rows, none trusted) or above it (no row at all).
      expect((await dryRunOf(J)).plan.noStoredPick).toBe(1);
      await expect(applyOf(dry)).rejects.toThrow(
        `${dateOf(J)}: no stored pick`,
      );
    },
  );

  it('lists the dates by hand of the world, forced, with the vvix dates of a plan that repairs them both', async () => {
    const result = await byHandDry(H, X);

    expect(result.plan.dates.map((d) => d.date)).toEqual([
      dateOf(H),
      dateOf(X),
    ]);
    expect(result.plan.byHand).toEqual([]);
    expect(result.plan).toMatchObject({ read: 2, fine: 0, noStoredPick: 0 });
    const [h, x] = result.plan.dates;
    // H's list holds X, which repairs itself at its own turn.
    expect(H_LATER).toContain(dateOf(X));
    expect(h!.vvixDates).toEqual(H_LATER.filter((d) => d !== dateOf(X)));
    expect(x!.vvixDates).toEqual(X_LATER);
    // H: nothing trusted holds its stored vix, the 10:00 row is the pick. X:
    // 9:50 and 10:05 both match, and the 9:50 row is the pick.
    expect(h).toMatchObject({
      stored: [],
      newPick: { id: idOf(H, '10:00 AM CT'), entryTime: '10:00 AM CT' },
      snapshotRows: 1,
    });
    expect(x).toMatchObject({
      stored: [],
      newPick: { id: idOf(X, '9:50 AM CT'), entryTime: '9:50 AM CT' },
      byHandReason: expect.stringContaining('9:50 AM CT, 10:05 AM CT'),
      snapshotRows: 2,
    });
    expect(writes()).toEqual([]);
  });
});

describe('--by-hand refuses a date that is not check by hand', () => {
  it.each([
    ['fine', FINE, 'fine'],
    ['affected', A, 'affected'],
    ['with no stored pick', N, 'no stored pick'],
    ['with no training_features row', NO_ROW, 'no training_features row'],
  ])('a date that is %s', async (_label, index, what) => {
    await expect(byHandDry(index)).rejects.toThrow(`${dateOf(index)}: ${what}`);

    expect(writes()).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names every such date in one message, and not the date that is check by hand', async () => {
    const failure = await byHandDry(FINE, A, N, NO_ROW, H).catch(
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    for (const [index, what] of [
      [FINE, 'fine'],
      [A, 'affected'],
      [N, 'no stored pick'],
      [NO_ROW, 'no training_features row'],
    ] as const) {
      expect(message).toContain(`${dateOf(index)}: ${what}`);
    }
    expect(message).not.toContain(dateOf(H));
    expect(message).toContain('Nothing was planned or written.');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses an apply when a named date stopped being check by hand since the dry run: nothing is written', async () => {
    const dry = await byHandDry(H);
    // The stored vix now equals the 10:00 row's: the date is fine.
    await db.query(
      `UPDATE training_features SET vix = $2 WHERE date = $1::date`,
      [dateOf(H), baseValues(H).vix],
    );
    statements.length = 0;

    const failure = await applyOf(dry).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain(`${dateOf(H)}: fine`);
    // The date may be done by an earlier apply: say what to do.
    expect(message).toContain(REPLAY_HINT);
    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(backupFiles()).toEqual([]);
  });
});

describe('the apply of a by-hand plan of several dates', () => {
  beforeEach(() => {
    standIns.set(dateOf(H), takesPick(baseValues(H)));
    standIns.set(dateOf(X), takesPick(baseValues(X)));
  });

  it('needs --all, and writes nothing without it', async () => {
    const dry = await byHandDry(H, X);
    statements.length = 0;

    await expect(applyOf(dry)).rejects.toThrow(/names 2 dates with --by-hand/);

    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(backupFiles()).toEqual([]);
  });

  it('applies both with --all, oldest first, through the usual blank, rebuild and pick check', async () => {
    const dry = await byHandDry(H, X);

    const result = await applyOf(dry, { all: true });

    expect(result.applied!.dates.map((d) => [d.date, d.state])).toEqual([
      [dateOf(H), 'done'],
      [dateOf(X), 'done'],
    ]);
    expect(
      fetchMock.mock.calls.map((c) =>
        new URL(String(c[0])).searchParams.get('date'),
      ),
    ).toEqual([dateOf(H), dateOf(X)]);
    expect(exitCodeOf(result)).toBe(0);
    // H's stored vix matched no slot; the rebuild gave it the 10:00 row's.
    expect(result.applied!.dates[0]!.moved).toContainEqual({
      column: 'vix',
      before: '19.99',
      after: baseValues(H).vix,
    });
    expect((await row(H)).vix).toBe(baseValues(H).vix);
    // Each date has its own backup and an undo command.
    expect(backupFiles()).toHaveLength(2);
    expect(formatApplyReport(result.applied!)).toContain(
      `--undo-file ${result.applied!.dates[1]!.backupFile!} --apply`,
    );
  });

  it('applies one date of the list alone without --all, when the plan names one', async () => {
    const dry = await byHandDry(H);

    const result = await applyOf(dry);

    expect(result.applied!.dates.map((d) => [d.date, d.state])).toEqual([
      [dateOf(H), 'done'],
    ]);
  });

  it('leaves every date alone when one of them changed since the dry run', async () => {
    const dry = await byHandDry(H, X);
    await db.query(
      `UPDATE training_features SET vix9d = 17.25 WHERE date = $1::date`,
      [dateOf(X)],
    );
    statements.length = 0;

    await expect(applyOf(dry, { all: true })).rejects.toThrow(
      new RegExp(`not the plan in .*\\n.*${dateOf(X)}`),
    );

    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(backupFiles()).toEqual([]);
  });

  it('stops without blanking when the row changes between the read and the blank', async () => {
    const dry = await byHandDry(H);
    onStatement(
      /UPDATE training_features t\s+SET vix = NULL/,
      async (query) => {
        await query(
          `UPDATE training_features SET vix9d = 17.75 WHERE date = $1::date`,
          [dateOf(H)],
        );
      },
    );

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      date: dateOf(H),
      state: 'stale',
    });
    expect(exitCodeOf(result)).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await row(H)).vix).toBe('19.99');
  });
});

describe('the plan file of a by-hand dry run', () => {
  it('records the dates and each date’s reason, is named for them, and --plan re-plans over exactly those', async () => {
    const dry = await byHandDry(H, X);

    expect(dry.planFile).toMatch(
      new RegExp(`dry-run-by-hand-${dateOf(H)}-plus-1-`),
    );
    const file = readJson(dry.planFile!) as {
      note: string;
      scope: unknown;
      summary: string;
      dates: Array<Record<string, unknown>>;
    };
    // Its note says what a by-hand plan needs; the note of any other plan does not.
    expect(file.note).toContain('--by-hand');
    expect(
      readJson((await dryRunOf(A)).planFile!).note as string,
    ).not.toContain('--by-hand');
    expect(file.scope).toEqual({
      date: null,
      byHand: [dateOf(H), dateOf(X)],
    });
    expect(file.summary).toContain(
      'Found 2 dates to repair, 0 to check by hand',
    );
    expect(file.dates.map((d) => d.date)).toEqual([dateOf(H), dateOf(X)]);
    expect(file.dates.map((d) => d.byHandReason)).toEqual([
      expect.stringMatching(/^no trusted snapshot/),
      expect.stringContaining('slots on both sides of 10:00 CT'),
    ]);
    // The rows each date has, which the report needs to say what no pick means.
    expect(file.dates.map((d) => d.snapshotRows)).toEqual([1, 2]);
    const text = readFileSync(dry.planFile!, 'utf8');
    for (const secret of [CRON_SECRET, APP_URL, 'pw-secret', DATABASE_URL]) {
      expect(text).not.toContain(secret);
    }

    // The options name another scope; the file's wins, and nothing is written.
    const checked = await runRepair(
      opts({ planFile: dry.planFile, byHand: [dateOf(J)] }),
    );

    expect(checked.scope).toEqual({
      date: null,
      byHand: [dateOf(H), dateOf(X)],
    });
    expect(checked.plan.dates).toEqual(dry.plan.dates);
    expect(checked.applied).toBeNull();
    expect(writes()).toEqual([]);
  });

  it.each([
    [
      'an empty list',
      (plan: Record<string, unknown>) => ({
        ...plan,
        scope: { date: null, byHand: [] },
      }),
    ],
    [
      'a date that is not one',
      (plan: Record<string, unknown>) => ({
        ...plan,
        scope: { date: null, byHand: ['2026-3-10'] },
      }),
    ],
    [
      'a date and a list together, which would skip the one-date-first rule',
      (plan: Record<string, unknown>) => ({
        ...plan,
        scope: { date: dateOf(H), byHand: [dateOf(H), dateOf(X)] },
      }),
    ],
    [
      'a negative row count',
      (plan: Record<string, unknown>) => ({
        ...plan,
        dates: (plan.dates as object[]).map((d) => ({
          ...d,
          snapshotRows: -1,
        })),
      }),
    ],
  ])('is not a plan this script wrote with %s', async (_label, edit) => {
    const dry = await byHandDry(H);
    const edited = join(dir, 'edited-plan.json');
    writeFileSync(edited, JSON.stringify(edit(readJson(dry.planFile!))));

    await expect(applyOf({ ...dry, planFile: edited })).rejects.toThrow(
      /is not a dry-run plan this script wrote/,
    );

    expect(writes()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(backupFiles()).toEqual([]);
  });

  it('still reads a plan file written before the option, whose scope holds only the date', async () => {
    const dry = await dryRunOf(A);
    expect(readJson(dry.planFile!).scope).toEqual({ date: dateOf(A) });

    const checked = await runRepair(opts({ planFile: dry.planFile }));

    expect(checked.scope).toEqual({ date: dateOf(A) });
    expect(checked.plan.dates.map((d) => d.date)).toEqual([dateOf(A)]);
  });
});

describe('the options of a by-hand run', () => {
  it('refuses an empty list, before any query, and writes no plan file', async () => {
    getDbSpy.mockClear();

    await expect(runRepair(opts({ byHand: [] }))).rejects.toThrow(
      /--by-hand needs at least one date.*Nothing was read or written/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a date given with the list, rather than dropping the date', async () => {
    getDbSpy.mockClear();

    await expect(
      runRepair(opts({ date: dateOf(H), byHand: [dateOf(H)] })),
    ).rejects.toThrow(/--by-hand names its own dates.*contradicts a date/);

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('a by-hand date whose rebuild fails', () => {
  it('is restored from its backup, leftover values and all, and exits 1', async () => {
    await seedExtra(J, JANUARY, []);
    standIns.set(dateOf(J), takesNoRows('0.08', null));
    const before = await images();
    const dry = await byHandDry(J);
    cron.answer = () =>
      json({ ...SUCCESS, status: 'error', featuresBuilt: 0, errors: 1 });

    const result = await applyOf(dry);

    expect(result.applied!.dates[0]).toMatchObject({
      date: dateOf(J),
      state: 'failed',
      restored: true,
    });
    expect(result.applied!.dates[0]!.note).toContain('status error');
    expect(exitCodeOf(result)).toBe(1);
    expect(await images()).toEqual(before);
    expect((await row(J)).vix).toBe(JANUARY.vix);
  });
});
