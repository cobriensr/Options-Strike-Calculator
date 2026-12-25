// @vitest-environment node

/**
 * The `source` classification of the index-candle history tools
 * (index-candle-classify.ts): a regular (`r`) bar stored before migration #216
 * has a NULL `source`, and once H1 and H2 have rewritten the days they cover,
 * what is left is labelled `etf_fit` (a row a committed repair or refit
 * manifest inserted, or the 11-06 summer backfill wrote) or `etf_live` (every
 * other: the old live cron's own bar), so H4 can pick the `etf_fit` rows. No
 * price changes, and nothing is logged in the revision log.
 *
 * `classifyRows` is pure. The command and the undo run in pglite (real
 * Postgres in WASM) on index_candles_1m and its revision log as the real
 * migrations (#52, #54, #112-#114, #216) build them, so the NULL fence, the
 * CHECK on `source` and the unique key are real. The session time zone is not
 * New York's, so no read can lean on it.
 *
 * Mocked at the module boundary: `node:child_process` (the main checkout's
 * folder is found without git: `spawnSync` answers with a temp folder's
 * `.git`), the Neon retry wrapper (a passthrough), `@upstash/redis` (the H2
 * module, which this one takes `insertedIdsOf` from, imports it), and
 * `node:fs/promises`, which is real except where a test asks a write to go
 * wrong or to run a hook (the only way to make a backup or a commit fail, or
 * to move the clock between two days). Files go to a temp folder per test. No
 * UW, Schwab, Redis or Neon call is made: the command calls none of them.
 *
 * The default clock is a Saturday, where the market-hours guard does not apply.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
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

import {
  applyMigration,
  neonOverPglite,
} from '../../api/__tests__/pglite-migrations';

const mocks = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  // A write to refuse, by path. Null: none.
  failWrite: null as RegExp | null,
  // Called with the path before every write: lets a test move the clock.
  onWrite: null as ((file: string) => void) | null,
  // Every readdir and readFile, in order: lets a test count the manifest reads.
  reads: [] as { call: 'readdir' | 'readFile'; path: string }[],
}));

vi.mock('node:child_process', () => ({ spawnSync: mocks.spawnSync }));

vi.mock('../../api/_lib/db.js', () => ({
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('@upstash/redis', () => ({ Redis: class {} }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (dir: string, ...rest: unknown[]) => {
      mocks.reads.push({ call: 'readdir', path: String(dir) });
      return (actual.readdir as (...args: unknown[]) => Promise<unknown>)(
        dir,
        ...rest,
      );
    }) as typeof actual.readdir,
    readFile: (async (file: string, ...rest: unknown[]) => {
      mocks.reads.push({ call: 'readFile', path: String(file) });
      return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(
        file,
        ...rest,
      );
    }) as typeof actual.readFile,
    writeFile: (async (file: string, data: unknown, ...rest: unknown[]) => {
      mocks.onWrite?.(String(file));
      if (mocks.failWrite?.test(String(file))) {
        throw Object.assign(
          new Error('ENOSPC: no space left on device, write'),
          { code: 'ENOSPC' },
        );
      }
      await (actual.writeFile as (...args: unknown[]) => Promise<void>)(
        file,
        data,
        ...rest,
      );
    }) as typeof actual.writeFile,
  };
});

import type { NeonQueryFunction } from '@neondatabase/serverless';

import { LIVE_WRITER } from '../../api/_lib/index-candles-write.js';
import { classifyRows, runClassify } from './index-candle-classify.js';
import {
  backupIndexDay,
  changedDays,
  runUndo,
  undoHistory,
} from './index-candle-history.js';
import { SUMMER_BACKFILL_WINDOW } from './index-candle-refit.mjs';

type Sql = NeonQueryFunction<false, false>;

let pg: PGlite;
let sql: Sql;
let tmp: string;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 216]) {
    await applyMigration(pg, id);
  }
  await pg.query(`SET TimeZone = 'America/Los_Angeles'`);
  sql = neonOverPglite(pg) as unknown as Sql;
}, 60_000);

afterAll(async () => {
  await pg.close();
});

const SATURDAY = '2026-12-12T16:00:00Z';
const WED_MARKET = '2026-12-09T15:00:00Z'; // 09:00 CT, Wednesday

const DAY = '2026-09-15'; // Tuesday, EDT
const DAY2 = '2026-09-16';
const DAY3 = '2026-09-17';
const FLOOR = '2026-12-09';
/** The unique key on (symbol, date, timestamp), migration #112: the index a day's read must use. */
const DAY_KEY = 'index_candles_1m_symbol_date_timestamp_key';

const at = (iso: string): void => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
};

beforeEach(async () => {
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions RESTART IDENTITY',
  );
  await setFloor(FLOOR);
  tmp = mkdtempSync(path.join(tmpdir(), 'index-candle-classify-'));
  mkdirSync(repairDir(), { recursive: true });
  // `git rev-parse --git-common-dir` from a worktree names the main checkout's
  // .git: here, the temp folder's.
  mocks.spawnSync.mockReset().mockReturnValue({
    status: 0,
    stdout: `${path.join(tmp, '.git')}\n`,
    stderr: '',
  });
  mocks.failWrite = null;
  mocks.onWrite = null;
  mocks.reads.length = 0;
  at(SATURDAY);
});

afterEach(async () => {
  vi.useRealTimers();
  await pg.query(
    'ALTER TABLE index_candles_1m DROP CONSTRAINT IF EXISTS reject_label',
  );
  rmSync(tmp, { recursive: true, force: true });
});

// ── Fixtures ───────────────────────────────────────────────

const repairDir = (): string =>
  path.join(tmp, 'docs', 'tmp', 'spx-candle-repair');
const historyDir = (): string => path.join(repairDir(), 'history');

const openZ = (day: string): string => `${day}T13:30:00.000Z`;

/**
 * Store `count` regular rows from minute `from` of `day`, all alike, as an
 * earlier writer left them. `source` NULL is a row from before migration #216.
 */
async function seedStored(
  day: string,
  {
    from = 0,
    count,
    source = null,
    marketTime = 'r',
    symbol = 'SPX',
    startIso = openZ(day),
    createdAt = '2026-05-03T23:30:00Z',
  }: {
    from?: number;
    count: number;
    source?: string | null;
    marketTime?: string;
    symbol?: string;
    startIso?: string;
    createdAt?: string;
  },
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time,
        source, created_at)
     SELECT $1::text, $2::date, $3::timestamptz + (g + $4::int) * interval '1 minute',
            5000, 5001, 4999, 5000.5, 7, $5::text, $6::text, $7::timestamptz
     FROM generate_series(0, $8::int - 1) AS g`,
    [symbol, day, startIso, from, marketTime, source, createdAt, count],
  );
}

/** The ids of `symbol`'s regular rows on `day`, oldest first. */
async function idsOf(day: string, symbol = 'SPX'): Promise<number[]> {
  const { rows } = await pg.query<{ id: number }>(
    `SELECT id FROM index_candles_1m
     WHERE symbol = $1 AND date = $2::date AND market_time = 'r'
     ORDER BY timestamp`,
    [symbol, day],
  );
  return rows.map((r) => r.id);
}

/** Every stored row as one JSON object, by id: what "nothing else changed" is compared on. */
async function table(): Promise<Record<string, unknown>[]> {
  const { rows } = await pg.query<{ r: Record<string, unknown> }>(
    'SELECT to_jsonb(t) AS r FROM index_candles_1m t ORDER BY id',
  );
  return rows.map((row) => row.r);
}

/** The `source` of each row of `ids`, in the order given. */
async function sourcesOf(ids: readonly number[]): Promise<(string | null)[]> {
  const { rows } = await pg.query<{ id: number; source: string | null }>(
    'SELECT id, source FROM index_candles_1m WHERE id = ANY($1::int[])',
    [ids],
  );
  const byId = new Map(rows.map((r) => [r.id, r.source]));
  return ids.map((id) => byId.get(id) ?? null);
}

/** The live cron wrote from `date` on: the switch floor. */
async function setFloor(date: string): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m_revisions
       (symbol, date, timestamp, open, high, low, close, volume,
        market_time, source, writer, is_first)
     VALUES ('SPX', $1, $2, 1, 1, 1, 1, 1, 'r', 'schwab', $3, true)`,
    [date, `${date}T14:30:00.000Z`, LIVE_WRITER],
  );
}

const manifests = (): string[] =>
  existsSync(historyDir())
    ? readdirSync(historyDir())
        .filter((n) => n.endsWith('.manifest.json'))
        .sort()
    : [];

const manifestPath = (name: string): string => path.join(historyDir(), name);

function readManifest(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(manifestPath(name), 'utf8')) as Record<
    string,
    unknown
  >;
}

/** The one manifest of `date` (of `kind`) in the history folder. */
function manifestOf(
  date: string,
  kind = 'classify',
): { name: string; file: string } {
  const name = manifests().find((n) => {
    const manifest = readManifest(n);
    return manifest.date === date && manifest.kind === kind;
  });
  if (name === undefined) throw new Error(`no ${kind} manifest for ${date}`);
  return { name, file: manifestPath(name) };
}

/** Everything the run printed, one string. */
const text = (out: { lines: string[] }): string => out.lines.join('\n');

/** An old repair or refit manifest in the main checkout's folder (`kind` set for a refit). */
function writeOldManifest(
  name: string,
  fields: Record<string, unknown>,
): string {
  const file = path.join(repairDir(), `${name}.manifest.json`);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      symbol: 'SPX',
      date: DAY,
      backup: path.join(repairDir(), `${name}.jsonl`),
      backedUpIds: [],
      insertedIds: [],
      marker: '2026-11-25T00:00:00.000Z',
      committed: true,
      ...fields,
    }),
  );
  return file;
}

/** What a run leaves behind: the history folder and the log rows no live cron wrote. */
async function footprint(): Promise<{ history: string[]; revisions: number }> {
  const { rows } = await pg.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM index_candles_1m_revisions WHERE writer <> $1`,
    [LIVE_WRITER],
  );
  return {
    history: existsSync(historyDir()) ? readdirSync(historyDir()).sort() : [],
    revisions: rows[0]?.n ?? 0,
  };
}

const run = (
  over: Partial<{ symbol: 'SPX' | 'NDX'; apply: boolean }> = {},
): { symbol: 'SPX' | 'NDX'; apply: boolean } => ({
  symbol: 'SPX',
  apply: true,
  ...over,
});

type Driver = {
  query: (statement: string, params: unknown[]) => Promise<unknown>;
  transaction: (queries: unknown[]) => Promise<unknown>;
};

/**
 * `sql` with a hook before every tagged-template statement (a promise it
 * returns stands in for the statement), before every `query` and before every
 * `transaction` (which runs the real one after it).
 */
function wrapped({
  template,
  transaction,
}: {
  template?: (text: string) => Promise<unknown> | undefined;
  transaction?: (queries: unknown[]) => Promise<void> | void;
}): Sql {
  const tag = (strings: TemplateStringsArray, ...params: unknown[]) =>
    template?.(strings.join('?')) ??
    (sql as unknown as (...a: unknown[]) => unknown)(strings, ...params);
  return Object.assign(tag, sql, {
    transaction: async (queries: unknown[]) => {
      await transaction?.(queries);
      return (sql as unknown as Driver).transaction(queries);
    },
  }) as unknown as Sql;
}

/**
 * `sql` that also keeps the text and the params of every tagged-template
 * statement sent through it, so a test can count them and EXPLAIN one.
 */
function recording(): {
  db: Sql;
  sent: { text: string; params: unknown[] }[];
} {
  const sent: { text: string; params: unknown[] }[] = [];
  const tag = (strings: TemplateStringsArray, ...params: unknown[]) => {
    const query = (
      sql as unknown as (...a: unknown[]) => { text: string; params: unknown[] }
    )(strings, ...params);
    sent.push({ text: query.text, params: query.params });
    return query;
  };
  return { db: Object.assign(tag, sql) as unknown as Sql, sent };
}

/** One node of an `EXPLAIN (FORMAT JSON)` plan, with the fields this file reads. */
interface PlanNode {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

const planNodes = (node: PlanNode): PlanNode[] => [
  node,
  ...(node.Plans ?? []).flatMap(planNodes),
];

/** The statements that label rows: one per batch. */
const isLabel = (statement: string): boolean =>
  statement.includes('SET source = v.source');

// ── classifyRows ───────────────────────────────────────────

describe('classifyRows', () => {
  const LIVE_AT = '2026-05-03T23:30:00.000000Z';

  it('classifies a manifest-inserted row as etf_fit', () => {
    const classes = classifyRows(
      [{ id: 7, createdAt: LIVE_AT }],
      new Set([7, 8]),
    );

    expect(classes.get(7)).toBe('etf_fit');
  });

  it('classifies a summer-backfill row as etf_fit', () => {
    const classes = classifyRows(
      [{ id: 7, createdAt: '2026-11-06T22:19:30.123456Z' }],
      new Set(),
    );

    expect(classes.get(7)).toBe('etf_fit');
  });

  it('classifies any other row as etf_live', () => {
    const classes = classifyRows(
      [{ id: 7, createdAt: LIVE_AT }],
      new Set([8, 9]),
    );

    expect(classes.get(7)).toBe('etf_live');
  });

  it.each([
    ['a microsecond before the window', '2026-11-06T22:18:59.999999Z', 'live'],
    ['the window start', '2026-11-06T22:19:00.000000Z', 'fit'],
    ['the window start, with no fraction', '2026-11-06T22:19:00Z', 'fit'],
    [
      'a microsecond before the window end',
      '2026-11-06T22:19:59.999999Z',
      'fit',
    ],
    ['the window end', '2026-11-06T22:20:00.000000Z', 'live'],
    ['the same minute a day later', '2026-11-07T22:19:30.000000Z', 'live'],
  ])(
    'reads the summer window as half-open: %s',
    (_name, createdAt, expected) => {
      // `from` is in the window and `to` is not, as SUMMER_BACKFILL_WINDOW says.
      expect(SUMMER_BACKFILL_WINDOW).toEqual({
        from: '2026-11-06T22:19:00Z',
        to: '2026-11-06T22:20:00Z',
      });

      const classes = classifyRows([{ id: 1, createdAt }], new Set());

      expect(classes.get(1)).toBe(expected === 'fit' ? 'etf_fit' : 'etf_live');
    },
  );

  it('classifies a list in one pass, each row by its own id and time', () => {
    const rows = [
      { id: 1, createdAt: LIVE_AT },
      { id: 2, createdAt: LIVE_AT },
      { id: 3, createdAt: '2026-11-06T22:19:01.000000Z' },
      { id: 4, createdAt: '2026-11-06T22:19:02.000000Z' },
      { id: 5, createdAt: LIVE_AT },
    ];

    const classes = classifyRows(rows, new Set([2, 4]));

    expect([...classes]).toEqual([
      [1, 'etf_live'],
      [2, 'etf_fit'],
      [3, 'etf_fit'],
      [4, 'etf_fit'],
      [5, 'etf_live'],
    ]);
  });

  it('gives an empty map for no rows', () => {
    expect(classifyRows([], new Set([1])).size).toBe(0);
  });

  it('throws, naming the row, on a created_at that is not a time: a guess would label it', () => {
    expect(() =>
      classifyRows([{ id: 9, createdAt: 'not a time' }], new Set()),
    ).toThrow(/row 9 has created_at "not a time", not a time/);
  });
});

// ── runClassify: what it labels ────────────────────────────

describe('runClassify, what it labels', () => {
  it('labels a manifest-inserted row etf_fit, a summer-backfill row etf_fit and every other row etf_live', async () => {
    await seedStored(DAY, { count: 3 }); // ids 1-3
    await seedStored(DAY, {
      from: 3,
      count: 1,
      createdAt: SUMMER_BACKFILL_WINDOW.from,
    }); // id 4
    await seedStored(DAY, { from: 4, count: 2 }); // ids 5-6
    // A refit's rows and a repair's: both manifests count.
    writeOldManifest('refit', { kind: 'refit', insertedIds: [1, 2] });
    writeOldManifest('repair', { insertedIds: [3] });

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(0);
    expect(await sourcesOf([1, 2, 3, 4, 5, 6])).toEqual([
      'etf_fit',
      'etf_fit',
      'etf_fit',
      'etf_fit',
      'etf_live',
      'etf_live',
    ]);
  });

  it('uses only the committed manifests of the symbol it classifies', async () => {
    await seedStored(DAY, { count: 3 }); // SPX ids 1-3
    await seedStored(DAY, { count: 3, symbol: 'NDX' }); // NDX ids 4-6
    writeOldManifest('never-committed', {
      committed: false,
      insertedIds: [1],
    });
    // An SPX manifest naming rows that are, here, NDX's.
    writeOldManifest('spx-refit', { kind: 'refit', insertedIds: [4, 5] });
    writeOldManifest('lottery', {
      kind: 'lottery-spots',
      symbol: undefined,
      insertedIds: [2],
    });

    await runClassify(sql, run({ symbol: 'SPX' }));
    await runClassify(sql, run({ symbol: 'NDX' }));

    expect(await sourcesOf([1, 2, 3])).toEqual([
      'etf_live',
      'etf_live',
      'etf_live',
    ]);
    expect(await sourcesOf([4, 5, 6])).toEqual([
      'etf_live',
      'etf_live',
      'etf_live',
    ]);
  });

  it('touches only the NULL regular rows of the symbol before the floor', async () => {
    await seedStored(DAY, { count: 4 }); // NULL, ids 1-4
    await seedStored(DAY, { from: 4, count: 2, source: 'schwab' });
    await seedStored(DAY, { from: 6, count: 2, source: 'etf_fit' });
    await seedStored(DAY, { from: 8, count: 2, source: 'etf_live' });
    await seedStored(DAY, {
      count: 1,
      marketTime: 'pr',
      startIso: `${DAY}T13:00:00.000Z`,
    });
    await seedStored(DAY, {
      count: 1,
      marketTime: 'po',
      startIso: `${DAY}T20:30:00.000Z`,
    });
    await seedStored(DAY, { count: 3, symbol: 'NDX' });
    // From the floor on is the live cron's, even with a NULL source.
    await seedStored(FLOOR, { count: 2 });
    await seedStored('2026-12-10', { count: 2 });
    const before = await table();
    const labelled = [1, 2, 3, 4];

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(0);
    expect(await table()).toEqual(
      before.map((row) =>
        labelled.includes(row.id as number)
          ? { ...row, source: 'etf_live' }
          : row,
      ),
    );
    // Not a price, so not in the revision log.
    expect((await footprint()).revisions).toBe(0);
  });

  it('classifies day by day, oldest first, one backup and one manifest each, none for a day with nothing to label', async () => {
    await seedStored(DAY2, { count: 3 });
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY3, { count: 2, source: 'etf_fit' }); // nothing to label

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(0);
    expect(manifests().map((n) => readManifest(n).date)).toEqual([DAY, DAY2]);
    expect(
      readdirSync(historyDir()).filter((n) => n.endsWith('.jsonl')),
    ).toHaveLength(2);
    expect(text(out)).toMatch(
      /SPX 2026-09-15: labelled 2 row\(s\)[\s\S]*SPX 2026-09-16: labelled 3 row\(s\)/,
    );
  });

  it('writes a day in batches of 500, in one transaction, so a rejected batch leaves the whole day as it was', async () => {
    // 1,200 rows from midnight ET on, all in the day. All but the last are a
    // refit's (etf_fit); the last is live and the database refuses it.
    await seedStored(DAY, { count: 1_200, startIso: `${DAY}T04:00:00.000Z` });
    const ids = await idsOf(DAY);
    writeOldManifest('refit', { kind: 'refit', insertedIds: ids.slice(0, -1) });
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_label
         CHECK (NOT (source = 'etf_live' AND date = '${DAY}'))`,
    );
    const statements: string[] = [];
    const watching = wrapped({
      template: (statement) => {
        if (isLabel(statement)) statements.push(statement);
        return undefined;
      },
    });

    const out = await runClassify(watching, run());

    expect(out.exitCode).toBe(1);
    expect(statements).toHaveLength(3);
    expect(text(out)).toContain('reject_label');
    // Batches 1 and 2 were fine, and rolled back with the third.
    expect((await sourcesOf(ids)).every((s) => s === null)).toBe(true);
  });

  it('writes 1,200 rows as three statements of at most 500, and the undo puts them back the same way', async () => {
    await seedStored(DAY, { count: 1_200, startIso: `${DAY}T04:00:00.000Z` });
    const ids = await idsOf(DAY);
    const labelling: string[] = [];
    const watching = wrapped({
      template: (statement) => {
        if (isLabel(statement)) labelling.push('label');
        if (statement.includes('SET source = NULL')) labelling.push('clear');
        return undefined;
      },
    });

    const out = await runClassify(watching, run());

    expect(out.exitCode).toBe(0);
    expect(labelling).toEqual(['label', 'label', 'label']);
    expect((await sourcesOf(ids)).every((s) => s === 'etf_live')).toBe(true);

    const undone = await undoHistory(watching, manifestOf(DAY).file, {
      apply: true,
    });

    expect(undone.restored).toBe(1_200);
    expect(labelling.slice(3)).toEqual(['clear', 'clear', 'clear']);
    expect((await sourcesOf(ids)).every((s) => s === null)).toBe(true);
  });

  it('counts what the database wrote: a row another writer made schwab after the plan is kept, and the day is not failed', async () => {
    await seedStored(DAY, { count: 5 });
    const racing = wrapped({
      transaction: async () => {
        await pg.query(
          `UPDATE index_candles_1m SET source = 'schwab' WHERE id = 2`,
        );
      },
    });

    const out = await runClassify(racing, run());

    expect(out.exitCode).toBe(0);
    expect(await sourcesOf([1, 2, 3, 4, 5])).toEqual([
      'etf_live',
      'schwab',
      'etf_live',
      'etf_live',
      'etf_live',
    ]);
    expect(text(out)).toContain(
      'SPX 2026-09-15: labelled 4 row(s): etf_fit 0, etf_live 4, the plan had 5',
    );
    // The summary does not pass the day off as complete: it says how far short.
    expect(out.lines.slice(-3)).toEqual([
      'SPX classify 2026-09-15 to 2026-09-15: 1 day(s): 1 labelled, 0 unchanged, 0 failed',
      '  rows labelled: etf_fit 0, etf_live 4',
      '  short of the plan: 1 of 5 planned row(s), in 1 day(s) (a row that got a source after the day was read is kept as it is)',
    ]);
  });

  it('adds up the shortfall over the days that have one, and leaves a clean day out of it', async () => {
    await seedStored(DAY, { count: 3 });
    await seedStored(DAY2, { count: 2 });
    await seedStored(DAY3, { count: 4 });
    let writes = 0;
    const racing = wrapped({
      transaction: async () => {
        // Rows 1 (day one) and 6 (day three) are given a source as each day is written.
        const id = [1, 0, 6][writes++];
        if (id) {
          await pg.query(
            `UPDATE index_candles_1m SET source = 'schwab' WHERE id = ${id}`,
          );
        }
      },
    });

    const out = await runClassify(racing, run());

    expect(out.exitCode).toBe(0);
    expect(out.lines.slice(-3)).toEqual([
      'SPX classify 2026-09-15 to 2026-09-17: 3 day(s): 3 labelled, 0 unchanged, 0 failed',
      '  rows labelled: etf_fit 0, etf_live 7',
      '  short of the plan: 2 of 9 planned row(s), in 2 day(s) (a row that got a source after the day was read is kept as it is)',
    ]);
  });

  it('says a day is unchanged, with no backup and no manifest, when its rows were labelled between the list and the day', async () => {
    await seedStored(DAY, { count: 3 });
    const gone = wrapped({
      template: (statement) =>
        statement.includes('source IS NULL') &&
        statement.includes('ORDER BY timestamp')
          ? Promise.resolve([])
          : undefined,
    });

    const out = await runClassify(gone, run());

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPX 2026-09-15: nothing to label (no regular row with a NULL source)',
    );
    expect(text(out)).toContain('1 day(s): 0 labelled, 1 unchanged, 0 failed');
    expect(manifests()).toEqual([]);
  });

  it('classifies 137,280 stored rows over a day per query: a dry run reads each day through the unique key, and the manifests once, at real size', async () => {
    // Not timed. A day's read that cannot use the unique key (a cast or a
    // function on a column, a dropped constraint) scans the whole table per day:
    // about 12 s here, against about 1.4 s as written. A busy machine takes
    // 10.5 s over the code as written, so no limit separates the two. The plan
    // and the counts of what was read do not move with the load. The table has
    // no statistics here and the plan is still an Index Scan on the key: if a
    // change ever makes it a seq scan on this fixture, `ANALYZE index_candles_1m`
    // after the insert is the fix, never `SET enable_seqscan = off`, which would
    // hide the very regression this guards.
    const DAYS = 352;
    // 352 days from 2025-12-20: the last is 2026-12-06, before the floor.
    await pg.query(
      `INSERT INTO index_candles_1m
         (symbol, date, timestamp, open, high, low, close, volume, market_time, created_at)
       SELECT 'SPX', '2025-12-20'::date + (g / 390),
              '2025-12-20T14:30:00Z'::timestamptz + (g / 390) * interval '1 day'
                + (g % 390) * interval '1 minute',
              5000, 5000, 5000, 5000, 7, 'r', '2026-05-03T23:30:00Z'
       FROM generate_series(0, $1::int - 1) AS g`,
      [DAYS * 390],
    );
    // The first day's rows are a refit's; the rest of the 137,330 ids are ones
    // no row has.
    const known = Array.from({ length: 390 }, (_, i) => i + 1);
    const others = Array.from(
      { length: 137_330 - 390 },
      (_, i) => 100_000_000 + i,
    );
    writeOldManifest('big-refit', {
      kind: 'refit',
      insertedIds: [...known, ...others],
    });

    const { db, sent } = recording();
    const out = await runClassify(db, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(`${DAYS} day(s): ${DAYS} would label`);
    expect(text(out)).toContain(
      'SPX 2025-12-20: would label 390 row(s): etf_fit 390',
    );

    // One read per day. The match is the one the other tests use, which leaves
    // out the list of days (`classifyDays`). The count also fails on a read sent
    // once per row, and on a recorder that caught nothing.
    const dayReads = sent.filter(
      (q) =>
        q.text.includes('source IS NULL') &&
        q.text.includes('ORDER BY timestamp'),
    );
    expect(dayReads).toHaveLength(DAYS);

    // The plan of one of them, run for real at this size.
    const { text: readText, params } = dayReads[0] as {
      text: string;
      params: unknown[];
    };
    const { rows } = await pg.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${readText}`,
      params,
    );
    const nodes = planNodes(
      (rows[0]?.['QUERY PLAN'] ?? [])[0]?.Plan as PlanNode,
    );
    // It goes through the unique key: an Index Scan, or the Bitmap Index Scan
    // under a Bitmap Heap Scan (which names the index but not the table).
    expect(nodes.map((n) => n['Index Name'])).toContain(DAY_KEY);
    // No Seq Scan of the table.
    expect(
      nodes.filter(
        (n) =>
          n['Node Type'] === 'Seq Scan' &&
          n['Relation Name'] === 'index_candles_1m',
      ),
    ).toEqual([]);
    // It reads about one day, not the table: a day holds 390 rows, the table
    // 137,280. The node that names the table is the one that reads its rows.
    const [tableScan, ...otherScans] = nodes.filter(
      (n) => n['Relation Name'] === 'index_candles_1m',
    );
    expect(otherScans).toEqual([]);
    expect(
      (tableScan?.['Actual Rows'] ?? Infinity) +
        (tableScan?.['Rows Removed by Filter'] ?? 0),
    ).toBeLessThanOrEqual(400);

    // The manifests are read once for the whole run, not once per day: the
    // folder once, and its one manifest (137,330 ids) once.
    // (The history folder under it is read too, for the stranded runs: not one
    // of these.)
    const manifestReads = mocks.reads.filter((r) =>
      r.call === 'readdir'
        ? r.path === repairDir()
        : path.dirname(r.path) === repairDir(),
    );
    expect(manifestReads).toEqual([
      { call: 'readdir', path: repairDir() },
      {
        call: 'readFile',
        path: path.join(repairDir(), 'big-refit.manifest.json'),
      },
    ]);
  }, 300_000);
});

// ── runClassify: what it prints ────────────────────────────

describe('runClassify, what it prints', () => {
  it('prints the counts per day and class with two sample ids each, writes nothing, and does so in market hours: a dry run has no clock guard', async () => {
    await seedStored(DAY, { count: 5 }); // ids 1-5
    await seedStored(DAY2, { count: 3 }); // ids 6-8
    writeOldManifest('refit', { kind: 'refit', insertedIds: [1, 2, 3, 6] });
    const before = await table();
    const left = await footprint();
    at(WED_MARKET);

    const out = await runClassify(sql, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      'SPX 2026-09-15: would label 5 row(s): etf_fit 3 (sample ids 1, 2), etf_live 2 (sample ids 4, 5)',
      'SPX 2026-09-16: would label 3 row(s): etf_fit 1 (sample ids 6), etf_live 2 (sample ids 7, 8)',
      'SPX classify 2026-09-15 to 2026-09-16: 2 day(s): 2 would label, 0 unchanged, 0 failed',
      '  rows that would be labelled: etf_fit 4, etf_live 4',
      'DRY RUN: nothing written. Re-run with --apply to write.',
    ]);
    expect(await table()).toEqual(before);
    expect(await footprint()).toEqual(left);
  });

  it('lists ids smallest first, in the sample and in the manifest, whatever order the minutes come in', async () => {
    // Ids 1 and 2 are the later minutes, 3 and 4 the earlier: a day is read by minute.
    await seedStored(DAY, { from: 5, count: 2 });
    await seedStored(DAY, { from: 0, count: 2 });

    const dry = await runClassify(sql, run({ apply: false }));
    await runClassify(sql, run());

    expect(text(dry)).toContain('etf_live 4 (sample ids 1, 2)');
    expect(readManifest(manifestOf(DAY).name)).toMatchObject({
      etfFitIds: [],
      etfLiveIds: [1, 2, 3, 4],
    });
  });

  it('shows a class with no row as 0, with no sample', async () => {
    await seedStored(DAY, { count: 2 });
    writeOldManifest('refit', { kind: 'refit', insertedIds: [1, 2] });

    const out = await runClassify(sql, run({ apply: false }));

    expect(out.lines[0]).toBe(
      'SPX 2026-09-15: would label 2 row(s): etf_fit 2 (sample ids 1, 2), etf_live 0',
    );
  });

  it('prints what the write labelled and the manifest of each day', async () => {
    await seedStored(DAY, { count: 5 });
    writeOldManifest('refit', { kind: 'refit', insertedIds: [1, 2, 3] });

    const out = await runClassify(sql, run());

    const { file } = manifestOf(DAY);
    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      'SPX 2026-09-15: labelled 5 row(s): etf_fit 3, etf_live 2',
      `  manifest ${file}`,
      'SPX classify 2026-09-15 to 2026-09-15: 1 day(s): 1 labelled, 0 unchanged, 0 failed',
      '  rows labelled: etf_fit 3, etf_live 2',
    ]);
  });

  it('says there is nothing to do when no regular row before the floor has a NULL source, with exit 0', async () => {
    await seedStored(DAY, { count: 3, source: 'etf_fit' });
    await seedStored(FLOOR, { count: 3 });

    const out = await runClassify(sql, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      'SPX classify: no regular row before the switch floor has a NULL source, nothing to do',
    ]);
  });
});

// ── runClassify: the manifest and the order ────────────────

describe('runClassify, the manifest and the order', () => {
  it('writes a history manifest of kind classify that lists what it labelled, committed after the rows, and that changed-days does not count as a price change', async () => {
    await seedStored(DAY, { count: 5 });
    await seedStored(DAY, { from: 5, count: 1, source: 'schwab' });
    writeOldManifest('refit', { kind: 'refit', insertedIds: [3, 1] });

    await runClassify(sql, run());

    const { name } = manifestOf(DAY);
    const manifest = readManifest(name);
    expect(manifest).toMatchObject({
      version: 1,
      kind: 'classify',
      symbol: 'SPX',
      date: DAY,
      committed: true,
      insertedMinutes: [],
      etfFitIds: [1, 3],
      etfLiveIds: [2, 4, 5],
    });
    // The backup is the day's regular rows, the schwab one too.
    expect(manifest.backedUpMinutes).toHaveLength(6);
    const backup = readFileSync(manifest.backup as string, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(backup.map((r) => [r.id, r.source])).toEqual([
      ['1', null],
      ['2', null],
      ['3', null],
      ['4', null],
      ['5', null],
      ['6', 'schwab'],
    ]);
    // It parses as a history manifest: changed-days reads the folder.
    const price = await changedDays(historyDir(), ['h1', 'h2', 'h4', 'h5']);
    expect(price.days).toEqual(new Map());
    const asked = await changedDays(historyDir(), ['classify']);
    expect(asked.days.get('SPX')?.get(DAY)).toEqual(['classify']);
  });

  it('backs up, then writes the manifest uncommitted, and only then writes the rows', async () => {
    await seedStored(DAY, { count: 4 });
    const seen: {
      files: string[];
      manifest: unknown;
      labelled: number;
    }[] = [];
    const watching = wrapped({
      transaction: async () => {
        const names = existsSync(historyDir()) ? readdirSync(historyDir()) : [];
        const manifestName = names.find((n) => n.endsWith('.manifest.json'));
        const { rows } = await pg.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM index_candles_1m WHERE source IS NOT NULL',
        );
        seen.push({
          files: names.sort(),
          manifest:
            manifestName === undefined ? null : readManifest(manifestName),
          labelled: rows[0]?.n ?? 0,
        });
      },
    });

    await runClassify(watching, run());

    expect(seen).toHaveLength(1);
    expect(seen[0]?.files.map((n) => n.replace(/^.*\./, ''))).toEqual([
      'jsonl',
      'json',
    ]);
    expect(seen[0]?.manifest).toMatchObject({
      kind: 'classify',
      committed: false,
    });
    expect(seen[0]?.labelled).toBe(0);
    expect(readManifest(manifests()[0] as string).committed).toBe(true);
  });

  it('writes nothing on a re-run: no backup, no manifest, no row changed', async () => {
    await seedStored(DAY, { count: 4 });
    await runClassify(sql, run());
    const left = await footprint();
    const before = await table();
    // A backup is named by the millisecond it is made in: a second run is later.
    at('2026-12-12T16:05:00Z');

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      'SPX classify: no regular row before the switch floor has a NULL source, nothing to do',
    ]);
    expect(await footprint()).toEqual(left);
    expect(await table()).toEqual(before);
  });

  it('labels only what is still NULL when a day is run again after part of it was labelled by another step', async () => {
    await seedStored(DAY, { count: 4 });
    await pg.query(
      `UPDATE index_candles_1m SET source = 'schwab' WHERE id IN (1, 2)`,
    );
    at('2026-12-12T16:05:00Z');

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(0);
    expect(await sourcesOf([1, 2, 3, 4])).toEqual([
      'schwab',
      'schwab',
      'etf_live',
      'etf_live',
    ]);
    expect(readManifest(manifestOf(DAY).name)).toMatchObject({
      etfFitIds: [],
      etfLiveIds: [3, 4],
    });
  });
});

// ── runClassify: failures ──────────────────────────────────

describe('runClassify, failures', () => {
  it('fails a day whose backup cannot be written before any write, lists it, and goes on: exit 1', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    await seedStored(DAY3, { count: 2 });
    mocks.failWrite = /SPX-2026-09-16-classify.*\.jsonl$/;

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'SPX 2026-09-16: FAILED, nothing was written: ENOSPC',
    );
    expect(await sourcesOf(await idsOf(DAY2))).toEqual([null, null]);
    expect(manifests().map((n) => readManifest(n).date)).toEqual([DAY, DAY3]);
    expect(text(out)).toContain('2 labelled, 0 unchanged, 1 failed');
    expect(await sourcesOf(await idsOf(DAY3))).toEqual([
      'etf_live',
      'etf_live',
    ]);
  });

  it('fails a day whose manifest cannot be written, before any write', async () => {
    await seedStored(DAY, { count: 2 });
    mocks.failWrite = /\.manifest\.json$/;

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: ENOSPC');
    expect(await sourcesOf([1, 2])).toEqual([null, null]);
  });

  it('leaves the manifest uncommitted, fails the day and goes on when the database rejects the write; the undo then has nothing to put back', async () => {
    await seedStored(DAY, { count: 3 });
    await seedStored(DAY2, { count: 3 });
    await seedStored(DAY3, { count: 3 });
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_label
         CHECK (NOT (source = 'etf_live' AND date = '${DAY2}'))`,
    );

    const out = await runClassify(sql, run());

    const failed = manifestOf(DAY2);
    expect(out.exitCode).toBe(1);
    expect(readManifest(failed.name)).toMatchObject({
      kind: 'classify',
      committed: false,
    });
    expect(text(out)).toContain('FAILED, the day may be partly written');
    expect(text(out)).toContain('reject_label');
    expect(text(out)).toContain(
      `manifest ${failed.file} is not committed. Undo the day with: undo ${failed.file} --apply`,
    );
    // The run goes on, and the day is untouched.
    expect(await sourcesOf(await idsOf(DAY2))).toEqual([null, null, null]);
    expect(await sourcesOf(await idsOf(DAY3))).toEqual([
      'etf_live',
      'etf_live',
      'etf_live',
    ]);
    expect(readManifest(manifestOf(DAY3).name).committed).toBe(true);
    expect(text(out)).toContain('2 labelled, 0 unchanged, 1 failed');

    const undone = await undoHistory(sql, failed.file, { apply: true });

    expect(undone).toMatchObject({ backedUp: 3, restored: 0 });
    expect(readManifest(failed.name).undone).toBe(true);
  });

  it('fails the day, naming the manifest, when the commit cannot be written after the rows landed, and the undo puts the rows back', async () => {
    await seedStored(DAY, { count: 3 });
    const before = await table();
    mocks.failWrite = /\.manifest\.json\.tmp$/;

    const out = await runClassify(sql, run());

    const { name, file } = manifestOf(DAY);
    expect(out.exitCode).toBe(1);
    // The rows are in, and the manifest says the run never finished.
    expect(await sourcesOf([1, 2, 3])).toEqual([
      'etf_live',
      'etf_live',
      'etf_live',
    ]);
    expect(readManifest(name).committed).toBe(false);
    expect(text(out)).toContain(
      'FAILED, the day may be partly written: ENOSPC',
    );
    expect(text(out)).toContain(`undo ${file} --apply`);

    mocks.failWrite = null;
    const undone = await undoHistory(sql, file, { apply: true });

    expect(undone).toMatchObject({ backedUp: 3, restored: 3 });
    expect(await table()).toEqual(before);
  });

  it('fails the day, with nothing written, when its rows cannot be read, and goes on', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    let reads = 0;
    const failing = wrapped({
      template: (statement) =>
        statement.includes('source IS NULL') &&
        statement.includes('ORDER BY timestamp') &&
        ++reads === 1
          ? Promise.reject(new Error('read refused'))
          : undefined,
    });

    const out = await runClassify(failing, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'SPX 2026-09-15: FAILED, nothing was written: read refused',
    );
    expect(await sourcesOf(await idsOf(DAY))).toEqual([null, null]);
    expect(text(out)).toContain('SPX 2026-09-16: labelled 2 row(s)');
    expect(manifests().map((n) => readManifest(n).date)).toEqual([DAY2]);
  });

  it('fails a day whose rows include one misdated, naming it, and writes nothing', async () => {
    await seedStored(DAY, { count: 2 });
    // A regular row stored under DAY at a minute of another ET day.
    await seedStored(DAY, {
      count: 1,
      startIso: `${DAY2}T15:00:00.000Z`,
    });

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toMatch(
      /FAILED, nothing was written: planned minute .* is not on 2026-09-15/,
    );
    expect((await sourcesOf([1, 2, 3])).every((s) => s === null)).toBe(true);
  });

  it('fails that day the same way in a dry run, so it never promises a day --apply fails', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY, {
      count: 1,
      startIso: `${DAY2}T15:00:00.000Z`,
    });
    await seedStored(DAY2, { count: 2 }); // ids 4, 5: a good day after it

    const dry = await runClassify(sql, run({ apply: false }));
    const applied = await runClassify(sql, run());

    const failure =
      /SPX 2026-09-15: FAILED, nothing was written: planned minute \S+ is not on 2026-09-15 \(ET\)/;
    expect(dry.exitCode).toBe(1);
    expect(text(dry)).toMatch(failure);
    expect(text(dry)).not.toContain('would label 3');
    expect(text(dry)).toContain(
      '2 day(s): 1 would label, 0 unchanged, 1 failed',
    );
    expect(applied.exitCode).toBe(1);
    expect(text(applied)).toMatch(failure);
    // The dry run and --apply name the same fault, and the good day is kept.
    expect(text(dry).match(failure)?.[0]).toBe(
      text(applied).match(failure)?.[0],
    );
  });

  it('rejects, with nothing done, when the repair manifest folder cannot be read', async () => {
    await seedStored(DAY, { count: 2 });
    rmSync(repairDir(), { recursive: true });

    await expect(runClassify(sql, run())).rejects.toThrow(
      /cannot read the repair manifest folder/,
    );
    expect(await sourcesOf([1, 2])).toEqual([null, null]);
  });

  it('rejects, naming the file, on a manifest it cannot read: a row it hides would be labelled live', async () => {
    await seedStored(DAY, { count: 2 });
    writeFileSync(
      path.join(repairDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    await expect(runClassify(sql, run())).rejects.toThrow(
      /torn\.manifest\.json is not valid JSON/,
    );
    expect(await sourcesOf([1, 2])).toEqual([null, null]);
    expect(manifests()).toEqual([]);
  });
});

// ── runClassify: a run that never committed ────────────────

describe('runClassify, a run killed before its commit', () => {
  /** A first run whose labels land and whose commit cannot be written. Returns its manifest's path. */
  async function strandTheDay(day = DAY): Promise<string> {
    await seedStored(day, { count: 3 });
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    const first = await runClassify(sql, run());
    mocks.failWrite = null;
    expect(first.exitCode).toBe(1);
    return manifestOf(day).file;
  }

  it.each([true, false])(
    'names the stranded day and its undo, exit 1, and writes nothing, though no day is left to label (apply %s)',
    async (apply) => {
      const file = await strandTheDay();
      const left = await footprint();
      const rows = await table();
      at('2026-12-12T16:05:00Z');

      const out = await runClassify(sql, run({ apply }));

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain(
        'SPX 2026-09-15: STRANDED: a run of this day never committed and was not undone, so it may have written',
      );
      expect(text(out)).toContain(
        `manifest ${file} is not committed. Undo the day with: undo ${file} --apply`,
      );
      expect(text(out)).toContain(
        'SPX classify: no regular row before the switch floor has a NULL source, nothing to do',
      );
      expect(await footprint()).toEqual(left);
      expect(await table()).toEqual(rows);
    },
  );

  it('names the stranded day beside the days it labels, ends with exit 1, and still labels them', async () => {
    const file = await strandTheDay(DAY);
    await seedStored(DAY2, { count: 2 });
    at('2026-12-12T16:05:00Z');

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-09-15: STRANDED');
    expect(text(out)).toContain(`undo ${file} --apply`);
    expect(text(out)).toContain('SPX 2026-09-16: labelled 2 row(s)');
    expect(text(out)).toContain(
      'SPX classify 2026-09-16 to 2026-09-16: 1 day(s): 1 labelled, 0 unchanged, 0 failed',
    );
    expect(text(out)).toContain(
      "  stranded: 1 day(s) outside this run's plan hold a run that never committed (named above)",
    );
    // The stranded lines come before the days'.
    expect(text(out).indexOf('STRANDED')).toBeLessThan(
      text(out).indexOf('SPX 2026-09-16: labelled'),
    );
  });

  it('is clean after the manifest is undone, and the day labelled again and committed', async () => {
    const file = await strandTheDay();
    expect((await runUndo(sql, file, { apply: true })).exitCode).toBe(0);
    at('2026-12-12T16:05:00Z');

    const again = await runClassify(sql, run());
    expect(again.exitCode).toBe(0);
    expect(text(again)).toContain('SPX 2026-09-15: labelled 3 row(s)');
    expect(text(again)).not.toContain('STRANDED');

    at('2026-12-12T16:10:00Z');
    const third = await runClassify(sql, run());
    expect(third.exitCode).toBe(0);
    expect(text(third)).toContain('nothing to do');
    expect(text(third)).not.toContain('STRANDED');
    expect(manifests()).toHaveLength(2);
  });

  it('does not call a day stranded when its first run was rejected and a re-run labelled it', async () => {
    await seedStored(DAY, { count: 3 });
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_label
       CHECK (source IS DISTINCT FROM 'etf_live') NOT VALID`,
    );
    expect((await runClassify(sql, run())).exitCode).toBe(1);
    await pg.query('ALTER TABLE index_candles_1m DROP CONSTRAINT reject_label');
    at('2026-12-12T16:05:00Z');

    // The rejected run's manifest never committed, but its day is still to label.
    const dry = await runClassify(sql, run({ apply: false }));
    expect(dry.exitCode).toBe(0);
    expect(text(dry)).not.toContain('STRANDED');

    const second = await runClassify(sql, run());
    expect(second.exitCode).toBe(0);
    expect(text(second)).toContain('SPX 2026-09-15: labelled 3 row(s)');

    // The first manifest still never committed, but the second came after it.
    at('2026-12-12T16:10:00Z');
    const third = await runClassify(sql, run());
    expect(third.exitCode).toBe(0);
    expect(text(third)).not.toContain('STRANDED');
    expect(manifests()).toHaveLength(2);
  });

  it('does not call a day stranded for the run of another symbol on it', async () => {
    await seedStored(DAY, { count: 3, symbol: 'NDX' });
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    expect((await runClassify(sql, run({ symbol: 'NDX' }))).exitCode).toBe(1);
    mocks.failWrite = null;
    at('2026-12-12T16:05:00Z');

    const spx = await runClassify(sql, run({ symbol: 'SPX' }));
    expect(spx.exitCode).toBe(0);
    expect(text(spx)).not.toContain('STRANDED');
    const ndx = await runClassify(sql, run({ symbol: 'NDX' }));
    expect(ndx.exitCode).toBe(1);
    expect(text(ndx)).toContain('NDX 2026-09-15: STRANDED');
  });

  it('rejects, naming the file, on a history manifest it cannot read: it may be the run that stranded', async () => {
    await seedStored(DAY, { count: 2 });
    mkdirSync(historyDir(), { recursive: true });
    writeFileSync(
      path.join(historyDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    await expect(runClassify(sql, run())).rejects.toThrow(
      /torn\.manifest\.json is not valid JSON/,
    );
    expect(await sourcesOf([1, 2])).toEqual([null, null]);
  });

  it('stops with exit 1, not 3, when a guard ends the run and a day was stranded: the stop does not hide it', async () => {
    const file = await strandTheDay(DAY);
    await seedStored(DAY2, { count: 2 });
    at('2026-12-09T12:30:00Z'); // 06:30 CT, Wednesday
    mocks.onWrite = (f) => {
      if (/SPX-2026-09-16-classify.*\.manifest\.json\.tmp$/.test(f)) {
        vi.setSystemTime(new Date(WED_MARKET));
      }
    };
    await seedStored(DAY3, { count: 2 });

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(`undo ${file} --apply`);
    expect(text(out)).toMatch(/Stopped before 2026-09-17: .*08:15.15:30 CT/);
  });
});

describe('runClassify, printing as it goes', () => {
  it('hands every line of a finished run to emit once, in the order of the result', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    const emitted: string[] = [];

    const out = await runClassify(sql, {
      ...run(),
      emit: (batch) => emitted.push(...batch),
    });

    expect(out.exitCode).toBe(0);
    expect(emitted).toEqual(out.lines);
  });

  it('emits the nothing-to-do line when no day is left', async () => {
    const emitted: string[] = [];

    const out = await runClassify(sql, {
      ...run(),
      emit: (batch) => emitted.push(...batch),
    });

    expect(out.exitCode).toBe(0);
    expect(emitted).toEqual(out.lines);
    expect(emitted).toHaveLength(1);
  });

  it('has printed day 1 when a guard stops the run before day 2, and leaves the stop to the result', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    const emitted: string[] = [];
    at('2026-12-09T12:30:00Z');
    mocks.onWrite = (file) => {
      if (/SPX-2026-09-15-classify.*\.manifest\.json\.tmp$/.test(file)) {
        vi.setSystemTime(new Date(WED_MARKET));
      }
    };

    const out = await runClassify(sql, {
      ...run(),
      emit: (batch) => emitted.push(...batch),
    });

    expect(out.exitCode).toBe(3);
    expect(emitted.join('\n')).toContain('SPX 2026-09-15: labelled 2 row(s)');
    expect(out.lines.slice(0, emitted.length)).toEqual(emitted);
    expect(emitted.join('\n')).not.toContain('Stopped before');
    expect(out.lines.slice(emitted.length).join('\n')).toContain(
      'Stopped before 2026-09-16',
    );
  });
});

// ── runClassify: the guards ────────────────────────────────

describe('runClassify, the guards', () => {
  it('refuses --apply 08:15-15:30 CT on a weekday, before it reads anything: exit 3', async () => {
    await seedStored(DAY, { count: 2 });
    at(WED_MARKET);
    const statements: string[] = [];
    const watching = wrapped({
      template: (statement) => {
        statements.push(statement);
        return undefined;
      },
    });

    const out = await runClassify(watching, run());

    expect(out.exitCode).toBe(3);
    expect(text(out)).toMatch(/Refusing to run 08:15.15:30 CT on a weekday/);
    expect(text(out)).not.toMatch(/--allow/);
    expect(statements).toEqual([]);
    expect(mocks.spawnSync).not.toHaveBeenCalled();
    expect(await sourcesOf([1, 2])).toEqual([null, null]);
  });

  it('runs --apply on a weekday after the live crons are done, 15:31 CT', async () => {
    await seedStored(DAY, { count: 2 });
    at('2026-12-09T21:31:00Z'); // 15:31 CT, Wednesday

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(0);
    expect(await sourcesOf([1, 2])).toEqual(['etf_live', 'etf_live']);
  });

  it('refuses every date when there is no switch floor, a dry run too: exit 3', async () => {
    await seedStored(DAY, { count: 2 });
    await pg.query('TRUNCATE index_candles_1m_revisions');

    for (const apply of [false, true]) {
      const out = await runClassify(sql, run({ apply }));

      expect(out.exitCode).toBe(3);
      expect(text(out)).toContain('there is no switch floor');
    }
    expect(await sourcesOf([1, 2])).toEqual([null, null]);
    expect(manifests()).toEqual([]);
  });

  it('leaves a row on or after the switch floor alone and out of the list: the days before it are all it does', async () => {
    await seedStored(FLOOR, { count: 2 });
    await seedStored('2026-12-10', { count: 2 });
    await seedStored(DAY, { count: 1 });

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(0);
    expect(text(out)).not.toContain(FLOOR);
    expect(await sourcesOf([1, 2, 3, 4])).toEqual([null, null, null, null]);
    expect(await sourcesOf([5])).toEqual(['etf_live']);
  });

  it('checks the clock again before each day: a run that reaches 08:15 CT stops, keeping the day done and listing the rest', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    at('2026-12-09T12:30:00Z'); // 06:30 CT, Wednesday: before the window
    // The first day's commit is its last write: after it, it is 09:00 CT.
    mocks.onWrite = (file) => {
      if (/SPX-2026-09-15-classify.*\.manifest\.json\.tmp$/.test(file)) {
        vi.setSystemTime(new Date(WED_MARKET));
      }
    };

    const out = await runClassify(sql, run());

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPX 2026-09-15: labelled 2 row(s)');
    expect(text(out)).toMatch(/Stopped before 2026-09-16: .*08:15.15:30 CT/);
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect(await sourcesOf([1, 2])).toEqual(['etf_live', 'etf_live']);
    expect(await sourcesOf([3, 4])).toEqual([null, null]);
  });

  it('does not check the clock before a day of a dry run', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    at('2026-12-09T12:30:00Z');
    let reads = 0;
    const moving = wrapped({
      template: (statement) => {
        // After the first day's read the clock is in market hours.
        if (statement.includes('source IS NULL') && ++reads === 2) {
          vi.setSystemTime(new Date(WED_MARKET));
        }
        return undefined;
      },
    });

    const out = await runClassify(moving, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('SPX 2026-09-16: would label 2 row(s)');
  });

  it('reads the switch floor again before each day: a floor that appears mid-run stops it', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    // Floor reads: before the run, before day 1, before day 2.
    let reads = 0;
    const moving = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.resolve([{ floor: DAY2 }])
          : undefined,
    });

    const out = await runClassify(moving, run());

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPX 2026-09-15: labelled 2 row(s)');
    expect(text(out)).toMatch(/Stopped before 2026-09-16: Refusing 2026-09-16/);
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect(await sourcesOf([3, 4])).toEqual([null, null]);
  });

  it('ends with exit 1, not 3, when a guard stops the run after a day failed: the stop does not hide the failure', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_label
         CHECK (NOT (source = 'etf_live' AND date = '${DAY}'))`,
    );
    // Floor reads: before the run, before day 1, before day 2.
    let reads = 0;
    const moving = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.resolve([{ floor: DAY2 }])
          : undefined,
    });

    const out = await runClassify(moving, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-09-15: FAILED');
    expect(text(out)).toMatch(/Stopped before 2026-09-16: Refusing 2026-09-16/);
    expect(text(out)).toContain('Not run: 2026-09-16');
  });

  it('stops with exit 1 and the lines so far when the floor read before a day is rejected', async () => {
    await seedStored(DAY, { count: 2 });
    await seedStored(DAY2, { count: 2 });
    let reads = 0;
    const failing = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.reject(new Error('connection reset'))
          : undefined,
    });

    const out = await runClassify(failing, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-09-15: labelled 2 row(s)');
    expect(text(out)).toMatch(/ manifest .*\.manifest\.json/);
    expect(text(out)).toContain(
      'Stopped before 2026-09-16: could not read the switch floor: connection reset',
    );
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect(await sourcesOf([3, 4])).toEqual([null, null]);
  });

  it('rejects, with nothing done, when the floor cannot be read before the run starts', async () => {
    await seedStored(DAY, { count: 2 });
    const failing = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)')
          ? Promise.reject(new Error('connection reset'))
          : undefined,
    });

    await expect(runClassify(failing, run())).rejects.toThrow(
      'connection reset',
    );
    expect(await sourcesOf([1, 2])).toEqual([null, null]);
  });
});

// ── undo ───────────────────────────────────────────────────

/** Classify DAY's rows and return its manifest: two refit rows and three live ones. */
async function classifiedDay(): Promise<{ file: string; name: string }> {
  await seedStored(DAY, { count: 5 });
  writeOldManifest('refit', { kind: 'refit', insertedIds: [1, 2] });
  await runClassify(sql, run());
  return manifestOf(DAY);
}

describe('undo of a classify run', () => {
  it('restores NULL: the table is as it was before the run, and the manifest says undone', async () => {
    await seedStored(DAY, { count: 5 });
    await seedStored(DAY, { from: 5, count: 2, source: 'schwab' });
    writeOldManifest('refit', { kind: 'refit', insertedIds: [1, 2] });
    const before = await table();
    await runClassify(sql, run());
    const { name, file } = manifestOf(DAY);
    expect(await table()).not.toEqual(before);

    const report = await undoHistory(sql, file, { apply: true });

    expect(report).toMatchObject({
      kind: 'classify',
      backedUp: 5,
      restored: 5,
    });
    expect(await table()).toEqual(before);
    expect(readManifest(name).undone).toBe(true);
    expect((await footprint()).revisions).toBe(0);
  });

  it("puts back only a row that still holds the class the run gave it: a later step's source is not wiped", async () => {
    const { file } = await classifiedDay();
    // A later H1 made row 1 (etf_fit) schwab, and a later H2 made row 3
    // (etf_live) etf_fit: neither holds the class the run gave it.
    await pg.query(
      `UPDATE index_candles_1m SET source = 'schwab' WHERE id = 1`,
    );
    await pg.query(
      `UPDATE index_candles_1m SET source = 'etf_fit' WHERE id = 3`,
    );

    const report = await undoHistory(sql, file, { apply: true });

    expect(report).toMatchObject({ backedUp: 5, restored: 3 });
    expect(await sourcesOf([1, 2, 3, 4, 5])).toEqual([
      'schwab',
      null,
      'etf_fit',
      null,
      null,
    ]);
  });

  it('prints how many it set back out of how many were backed up, and writes nothing in a dry run', async () => {
    const { name, file } = await classifiedDay();
    await pg.query(
      `UPDATE index_candles_1m SET source = 'schwab' WHERE id = 1`,
    );
    const moved = await table();

    const dry = await runUndo(sql, file, { apply: false });

    expect(dry.exitCode).toBe(0);
    expect(dry.lines).toEqual([
      'SPX 2026-09-15: undo of a committed classify run (DRY RUN: nothing written)',
      '  would set back up to 5 labelled row(s) (backed up with a NULL source) to NULL, each only while it still holds the class the run gave it',
      'DRY RUN: nothing written. Re-run with --apply to undo.',
    ]);
    expect(await table()).toEqual(moved);
    expect(readManifest(name).undone).toBeUndefined();

    const done = await runUndo(sql, file, { apply: true });

    expect(done.exitCode).toBe(0);
    expect(done.lines).toEqual([
      'SPX 2026-09-15: undo of a committed classify run',
      '  set back 4 of 5 labelled row(s) (backed up with a NULL source) to NULL; a row that no longer holds the class the run gave it is left',
    ]);
    expect(await sourcesOf([1, 2, 3, 4, 5])).toEqual([
      'schwab',
      null,
      null,
      null,
      null,
    ]);
  });

  it('works on a run that never committed', async () => {
    await seedStored(DAY, { count: 3 });
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    await runClassify(sql, run());
    mocks.failWrite = null;
    const { file } = manifestOf(DAY);

    const out = await runUndo(sql, file, { apply: true });

    expect(out.lines[0]).toBe(
      'SPX 2026-09-15: undo of a not committed classify run',
    );
    expect(await sourcesOf([1, 2, 3])).toEqual([null, null, null]);
  });

  it('refuses to undo a run twice, like every other kind', async () => {
    const { file } = await classifiedDay();
    await runUndo(sql, file, { apply: true });

    const again = await runUndo(sql, file, { apply: true });

    expect(again.exitCode).toBe(3);
    expect(text(again)).toContain('was already undone');
  });

  it("stands in the way of an older step's undo until it is undone itself: H2, then the classify, undone newest first", async () => {
    // H2's run on the day (its backup is the day, NULL sources), then the classify.
    await seedStored(DAY, { count: 3 });
    const older = await backupIndexDay(sql, {
      kind: 'h2',
      symbol: 'SPX',
      date: DAY,
      plannedMinutes: [openZ(DAY)],
    });
    at('2026-12-12T17:00:00Z');
    await runClassify(sql, run());
    const newer = manifestOf(DAY);

    const refused = await runUndo(sql, older.manifestFile, { apply: true });

    expect(refused.exitCode).toBe(3);
    expect(text(refused)).toContain(newer.file);
    expect(text(refused)).toContain('classify, committed');

    await runUndo(sql, newer.file, { apply: true });
    const allowed = await runUndo(sql, older.manifestFile, { apply: true });

    expect(allowed.exitCode).toBe(0);
  });

  it('refuses a manifest that names a row its backup does not hold, before any write, a dry run too', async () => {
    await seedStored(DAY, { count: 3 });
    await runClassify(sql, run());
    const { name, file } = manifestOf(DAY);
    const manifest = readManifest(name);
    writeFileSync(
      file,
      JSON.stringify({ ...manifest, etfFitIds: [99], etfLiveIds: [1, 2, 3] }),
    );
    const before = await table();

    for (const apply of [false, true]) {
      await expect(undoHistory(sql, file, { apply })).rejects.toThrow(
        /lists row 99 as etf_fit, but its backup holds no row 99/,
      );
    }
    expect(await table()).toEqual(before);
  });

  it('skips a listed row its backup holds with a source: the run never labelled it, and the row stays as it is', async () => {
    await seedStored(DAY, { count: 3 });
    await seedStored(DAY, { from: 3, count: 1, source: 'schwab' }); // id 4
    await runClassify(sql, run());
    const { name, file } = manifestOf(DAY);
    writeFileSync(
      file,
      JSON.stringify({
        ...readManifest(name),
        etfFitIds: [4],
        etfLiveIds: [1, 2, 3],
      }),
    );

    const dry = await undoHistory(sql, file, { apply: false });
    const report = await undoHistory(sql, file, { apply: true });

    expect(dry).toMatchObject({ backedUp: 3, restored: 0 });
    expect(report).toMatchObject({ backedUp: 3, restored: 3 });
    expect(await sourcesOf([1, 2, 3, 4])).toEqual([null, null, null, 'schwab']);
    expect(readManifest(name).undone).toBe(true);
  });

  it('is not left with a manifest no undo accepts when a row is given a source between the read and the backup', async () => {
    await seedStored(DAY, { count: 5 });
    // After the day was read and before the backup read it: another writer's schwab bar.
    const racing = wrapped({
      template: (statement) =>
        statement.includes('AS marker')
          ? pg
              .query(
                `UPDATE index_candles_1m SET source = 'schwab' WHERE id = 2`,
              )
              .then(async () => {
                const { rows } = await pg.query(
                  `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS marker`,
                );
                return rows;
              })
          : undefined,
    });

    const out = await runClassify(racing, run());
    const { name, file } = manifestOf(DAY);

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('labelled 4 row(s)');
    expect(readManifest(name)).toMatchObject({ etfLiveIds: [1, 2, 3, 4, 5] });
    expect(await sourcesOf([1, 2, 3, 4, 5])).toEqual([
      'etf_live',
      'schwab',
      'etf_live',
      'etf_live',
      'etf_live',
    ]);

    const undone = await undoHistory(sql, file, { apply: true });

    expect(undone).toMatchObject({ backedUp: 4, restored: 4 });
    expect(await sourcesOf([1, 2, 3, 4, 5])).toEqual([
      null,
      'schwab',
      null,
      null,
      null,
    ]);
  });

  it('refuses a manifest that lists a row twice even when its backup holds that row with a source, which is skipped once', async () => {
    await seedStored(DAY, { count: 3 });
    await seedStored(DAY, { from: 3, count: 1, source: 'schwab' }); // id 4
    await runClassify(sql, run());
    const { name, file } = manifestOf(DAY);
    writeFileSync(
      file,
      JSON.stringify({
        ...readManifest(name),
        etfFitIds: [4],
        etfLiveIds: [4, 1, 2, 3],
      }),
    );

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /lists row 4 twice/,
    );
    expect(await sourcesOf([1, 2, 3, 4])).toEqual([
      'etf_live',
      'etf_live',
      'etf_live',
      'schwab',
    ]);
  });

  it('refuses a manifest that lists a row twice', async () => {
    const { name, file } = await classifiedDay();
    writeFileSync(
      file,
      JSON.stringify({
        ...readManifest(name),
        etfFitIds: [1, 2],
        etfLiveIds: [2, 3, 4, 5],
      }),
    );

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /lists row 2 twice/,
    );
  });

  it.each([
    ['no etfFitIds', { etfFitIds: undefined }],
    ['no etfLiveIds', { etfLiveIds: undefined }],
    ['ids that are not whole numbers', { etfFitIds: [1.5, 'x'] }],
  ])('refuses a classify manifest with %s', async (_name, over) => {
    const { name, file } = await classifiedDay();
    writeFileSync(file, JSON.stringify({ ...readManifest(name), ...over }));
    const before = await table();

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /has no (etfFitIds|etfLiveIds) list/,
    );
    expect(await table()).toEqual(before);
  });

  it('refuses a backup that does not match its manifest, before any write', async () => {
    const { name, file } = await classifiedDay();
    const manifest = readManifest(name);
    const lines = readFileSync(manifest.backup as string, 'utf8').split('\n');
    writeFileSync(manifest.backup as string, lines.slice(1).join('\n'));
    const before = await table();

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /does not match its manifest/,
    );
    expect(await table()).toEqual(before);
  });

  it('finishes with a second undo when the manifest could not be marked: the rows are back, and the error says so', async () => {
    const { name, file } = await classifiedDay();
    mocks.failWrite = /\.manifest\.json\.tmp$/;

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /the sources are set back, but the manifest is not marked undone .*ENOSPC.*Run the undo again to mark it/,
    );
    expect(await sourcesOf([1, 2, 3, 4, 5])).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(readManifest(name).undone).toBeUndefined();

    mocks.failWrite = null;
    const again = await undoHistory(sql, file, { apply: true });

    expect(again).toMatchObject({ backedUp: 5, restored: 0 });
    expect(readManifest(name).undone).toBe(true);
  });

  it('sets a day back in one transaction too: a rejected batch leaves every row as the run labelled it', async () => {
    await seedStored(DAY, { count: 1_200, startIso: `${DAY}T04:00:00.000Z` });
    const ids = await idsOf(DAY);
    await runClassify(sql, run());
    const { name, file } = manifestOf(DAY);
    // The database refuses to give the last row its NULL back.
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_label
         CHECK (NOT (source IS NULL AND id = ${Math.max(...ids)}))`,
    );

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /reject_label/,
    );

    // Batches 1 and 2 were fine, and rolled back with the third.
    expect((await sourcesOf(ids)).every((s) => s === 'etf_live')).toBe(true);
    expect(readManifest(name).undone).not.toBe(true);
  });

  it('has nothing to put back for a manifest that labelled no row, and marks it undone without a query', async () => {
    await seedStored(DAY, { count: 2 });
    const { manifestFile } = await backupIndexDay(sql, {
      kind: 'classify',
      symbol: 'SPX',
      date: DAY,
      plannedMinutes: [],
      extra: { etfFitIds: [], etfLiveIds: [] },
    });
    const statements: string[] = [];
    const transactions: number[] = [];
    const watching = wrapped({
      template: (statement) => {
        statements.push(statement);
        return undefined;
      },
      transaction: (queries) => {
        transactions.push(queries.length);
      },
    });

    const report = await undoHistory(watching, manifestFile, { apply: true });

    expect(report).toMatchObject({ backedUp: 0, restored: 0 });
    expect(statements).toEqual([]);
    expect(transactions).toEqual([]);
    expect(JSON.parse(readFileSync(manifestFile, 'utf8')).undone).toBe(true);
  });

  it('refuses a manifest that names a row of another day, even one holding the class it names', async () => {
    const { name, file } = await classifiedDay();
    await seedStored(DAY2, { count: 1, source: 'etf_live' }); // id 6
    writeFileSync(
      file,
      JSON.stringify({ ...readManifest(name), etfLiveIds: [3, 4, 5, 6] }),
    );

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /lists row 6 as etf_live/,
    );
    expect(await sourcesOf([6])).toEqual(['etf_live']);
  });
});
