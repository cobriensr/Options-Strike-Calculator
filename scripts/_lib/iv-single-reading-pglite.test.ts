// @vitest-environment node

/**
 * REAL-SQL tests of the one-reading IV repair (scripts/_lib/iv-single-reading.ts
 * and scripts/repair-iv-single-reading.ts) on pglite (Postgres in WASM), with
 * training_features and iv_monitor built by their production migrations (#9,
 * #25, #26, #33). Every value here is made up.
 *
 * `getDb` hands out a Neon-shaped client over pglite, which records each
 * statement and can fail one that a test names. The CLI cases import the script
 * fresh and run it in a temp folder, where its plan and backup files land.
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
import { join } from 'node:path';

import type { NeonQueryFunction } from '@neondatabase/serverless';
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

import {
  applyMigration,
  neonOverPglite,
  resetPublicSchema,
} from '../../api/__tests__/pglite-migrations.js';
import { warmCliImport } from './cli-warm-import.js';

const { holder, getDbSpy, config, resolveEnvFile } = vi.hoisted(() => ({
  holder: { sql: null as unknown },
  getDbSpy: vi.fn(),
  config: vi.fn(),
  resolveEnvFile: vi.fn(),
}));

vi.mock('dotenv', () => ({ config }));
vi.mock('./anchor-backfill.js', () => ({ resolveEnvFile }));
vi.mock('../../api/_lib/db.js', () => ({
  getDb: () => {
    getDbSpy();
    return holder.sql;
  },
}));
// `coversSession` pulls in the Sentry client, which adds a process listener on
// every fresh import of the CLI. Nothing here reaches it.
vi.mock('../../api/_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
}));

import {
  clearIvDays,
  findOneReadingDays,
  parseArgs,
} from './iv-single-reading.js';

/** The nine columns the repair clears. Named here, not read from the library. */
const COLUMNS = [
  'iv_open',
  'iv_max',
  'iv_range',
  'iv_crush_rate',
  'iv_spike_count',
  'iv_at_t2',
  'iv_ts_spread',
  'iv_ts_contango',
  'iv_ts_slope_0d_30d',
] as const;
type Column = (typeof COLUMNS)[number];
type Iv = Partial<Record<Column, string>>;

const PLAN_DB = 'postgres://owner:pw@ep-plan.neon.tech/neondb';
const OTHER_DB = 'postgres://owner:pw@ep-other.neon.tech/neondb';
const DIR = 'docs/tmp/iv-single-reading';

// Made-up dates, all weekdays. The first two have one reading each.
const ONE_EST = '2026-02-10';
const ONE_EDT = '2026-03-16';
const NO_READINGS = '2026-02-11';
const CLEAR = '2026-02-12';
const NO_FEATURES = '2026-02-13';
const FULL_DAY = '2026-04-07';
const GAP_DAY = '2026-04-08';

/** What a rebuild stored for a day with one reading: no crush rate, no T2. */
const BACKFILLED = {
  iv_open: '0.1523',
  iv_max: '0.1523',
  iv_range: '0.0000',
  iv_spike_count: '0',
  iv_ts_spread: '-0.0312',
  iv_ts_contango: 'true',
  iv_ts_slope_0d_30d: '-0.1701',
} as const satisfies Iv;

/** All nine set. */
const ALL_NINE: Record<Column, string> = {
  ...BACKFILLED,
  iv_crush_rate: '-0.0250',
  iv_at_t2: '0.1498',
};

/** A value of each column's type that no fixture above holds. */
const CHANGED: Record<Column, string> = {
  iv_open: '0.9991',
  iv_max: '0.9992',
  iv_range: '0.0007',
  iv_crush_rate: '0.0008',
  iv_spike_count: '7',
  iv_at_t2: '0.9993',
  iv_ts_spread: '0.9994',
  iv_ts_contango: 'false',
  iv_ts_slope_0d_30d: '0.9995',
};

const NINE_NULL = Object.fromEntries(COLUMNS.map((c) => [c, null]));

/** One date a column, and one that stays as seeded. */
const EACH_COLUMN = COLUMNS.map((column, i) => ({
  column,
  date: `2026-03-${String(2 + i).padStart(2, '0')}`,
}));
const UNTOUCHED = ONE_EDT;

let pg: PGlite;
/** The text of every statement the code under test ran. */
let statements: string[] = [];
/** Fails a statement whose text it matches. */
let failWhen: RegExp | null = null;

/** A Neon-shaped client over pglite that records and can fail a statement. */
function instrumented() {
  const base = neonOverPglite(pg);
  const check = (text: string): void => {
    statements.push(text);
    if (failWhen?.test(text)) throw new Error('connection lost');
  };
  const tag = async (strings: TemplateStringsArray, ...params: unknown[]) => {
    check(strings.join('?'));
    return base(strings, ...params);
  };
  return Object.assign(tag, {
    query: async (text: string, params?: unknown[]) => {
      check(text);
      return base.query(text, params);
    },
  });
}

const asSql = () => holder.sql as NeonQueryFunction<false, false>;

const updates = () => statements.filter((text) => /^\s*UPDATE/.test(text));

/** A training_features row with the columns named, the rest NULL. */
async function features(
  date: string,
  values: Iv & { pcr_max?: string; iv_rank?: string },
): Promise<void> {
  const row = { date, ...values };
  const names = Object.keys(row);
  const slots = names.map((_, i) => `$${i + 1}`).join(', ');
  await pg.query(
    `INSERT INTO training_features (${names.join(', ')}) VALUES (${slots})`,
    Object.values(row),
  );
}

/** `count` readings, one a minute from `start`, in iv_monitor. */
async function readings(date: string, start: string, count = 1) {
  await pg.query(
    `INSERT INTO iv_monitor (date, timestamp, volatility)
     SELECT $1::date, $2::timestamptz + make_interval(mins => n), 0.15
       FROM generate_series(0, $3::int - 1) AS n`,
    [date, start, count],
  );
}

/** A day with the one 9:31 ET reading of the backfill (14:31Z in EST). */
async function oneReadingDay(date: string, values: Iv = BACKFILLED) {
  await features(date, values);
  await readings(date, `${date}T14:31:00Z`);
}

/** The nine columns of a date, with pcr_max and iv_rank, as text. */
async function stored(date: string): Promise<Record<string, string | null>> {
  const { rows } = await pg.query<Record<string, string | null>>(
    `SELECT ${[...COLUMNS, 'pcr_max', 'iv_rank']
      .map((c) => `${c}::text AS ${c}`)
      .join(', ')}
       FROM training_features WHERE date = $1`,
    [date],
  );
  return rows[0]!;
}

/** The nine columns of a date alone. */
const nineOf = async (date: string) => {
  const row = await stored(date);
  return Object.fromEntries(COLUMNS.map((c) => [c, row[c]]));
};

async function setColumn(date: string, column: Column, value: string) {
  await pg.query(
    `UPDATE training_features SET ${column} = $2 WHERE date = $1`,
    [date, value],
  );
}

beforeAll(async () => {
  pg = await PGlite.create();
}, 60_000);

beforeEach(async () => {
  await resetPublicSchema(pg);
  for (const id of [9, 25, 26, 33]) await applyMigration(pg, id);
  statements = [];
  failWhen = null;
  getDbSpy.mockReset();
  holder.sql = instrumented();
});

afterAll(async () => {
  await pg.close();
});

describe('findOneReadingDays and clearIvDays', () => {
  it('finds a one-reading day and skips a full day, a day with no readings and an already-clear day', async () => {
    await oneReadingDay(ONE_EST);
    await features(FULL_DAY, ALL_NINE);
    await readings(FULL_DAY, `${FULL_DAY}T13:30:00Z`, 390);
    await features(NO_READINGS, ALL_NINE);
    // One reading, and nothing left to clear.
    await oneReadingDay(CLEAR, {});
    // One reading, and no training_features row.
    await readings(NO_FEATURES, `${NO_FEATURES}T14:31:00Z`);

    expect(await findOneReadingDays(asSql())).toEqual({
      oneReading: [
        {
          date: ONE_EST,
          readings: 1,
          ...BACKFILLED,
          iv_crush_rate: null,
          iv_at_t2: null,
        },
      ],
      partial: [],
    });
  });

  it('lists a live day with a gap as partial and never clears it', async () => {
    await oneReadingDay(ONE_EST);
    // 9:30 to 11:10 ET: far short of the close.
    await features(GAP_DAY, ALL_NINE);
    await readings(GAP_DAY, `${GAP_DAY}T13:30:00Z`, 101);

    const found = await findOneReadingDays(asSql());

    expect(found.oneReading.map((d) => d.date)).toEqual([ONE_EST]);
    expect(found.partial).toEqual([
      { date: GAP_DAY, readings: 101, ...ALL_NINE },
    ]);
    // Handed to the clear anyway, the day is left as it is.
    expect(await clearIvDays(asSql(), found.partial)).toEqual({
      cleared: [],
      changed: [GAP_DAY],
    });
    expect(await nineOf(GAP_DAY)).toEqual(ALL_NINE);
  });

  it.each(['iv_max', 'iv_range', 'iv_crush_rate', 'iv_spike_count'] as const)(
    'counts a day of two readings with only %s stored as partial',
    async (column) => {
      await features(GAP_DAY, { [column]: ALL_NINE[column] });
      await readings(GAP_DAY, `${GAP_DAY}T13:30:00Z`, 2);

      const found = await findOneReadingDays(asSql());

      expect(found.oneReading).toEqual([]);
      expect(found.partial.map((d) => d.date)).toEqual([GAP_DAY]);
    },
  );

  it('lists no partial day when none of the four whole-day values is stored', async () => {
    await features(GAP_DAY, {
      iv_open: '0.1523',
      iv_at_t2: '0.1498',
      iv_ts_spread: '-0.0312',
      iv_ts_contango: 'true',
      iv_ts_slope_0d_30d: '-0.1701',
    });
    await readings(GAP_DAY, `${GAP_DAY}T13:30:00Z`, 2);

    expect(await findOneReadingDays(asSql())).toEqual({
      oneReading: [],
      partial: [],
    });
  });

  it('clears only the nine IV columns', async () => {
    await oneReadingDay(ONE_EST, ALL_NINE);
    await setColumn(ONE_EST, 'iv_open', '0.1523');
    await pg.query(
      `UPDATE training_features SET pcr_max = 1.25, iv_rank = 42.5 WHERE date = $1`,
      [ONE_EST],
    );
    await features(FULL_DAY, ALL_NINE);
    await readings(FULL_DAY, `${FULL_DAY}T13:30:00Z`, 390);

    const { oneReading } = await findOneReadingDays(asSql());

    expect(await clearIvDays(asSql(), oneReading)).toEqual({
      cleared: [ONE_EST],
      changed: [],
    });
    expect(await stored(ONE_EST)).toEqual({
      ...NINE_NULL,
      pcr_max: '1.2500',
      iv_rank: '42.50',
    });
    // A day that was not handed to the clear keeps its values.
    expect(await nineOf(FULL_DAY)).toEqual(ALL_NINE);
  });

  it('leaves a day alone when its values changed since the dry run', async () => {
    for (const { date } of EACH_COLUMN) await oneReadingDay(date);
    await oneReadingDay(UNTOUCHED);
    const { oneReading } = await findOneReadingDays(asSql());
    // Each date gets one column changed, two of them from NULL.
    for (const { date, column } of EACH_COLUMN) {
      await setColumn(date, column, CHANGED[column]);
    }

    const result = await clearIvDays(asSql(), oneReading);

    expect(result).toEqual({
      cleared: [UNTOUCHED],
      changed: EACH_COLUMN.map(({ date }) => date),
    });
    for (const { date, column } of EACH_COLUMN) {
      expect((await stored(date))[column]).toBe(CHANGED[column]);
      expect((await stored(date)).iv_open).not.toBeNull();
    }
  });

  it('leaves a day alone when iv_monitor has a second reading since the dry run', async () => {
    await oneReadingDay(ONE_EST);
    const { oneReading } = await findOneReadingDays(asSql());
    await readings(ONE_EST, `${ONE_EST}T14:32:00Z`);

    expect(await clearIvDays(asSql(), oneReading)).toEqual({
      cleared: [],
      changed: [ONE_EST],
    });
    expect((await stored(ONE_EST)).iv_open).toBe('0.1523');
  });
});

describe('parseArgs', () => {
  it('is a dry run with no arguments', () => {
    expect(parseArgs([])).toEqual({
      apply: false,
      planFile: null,
      undoFile: null,
      envFile: null,
      help: false,
    });
  });

  it.each([
    [['--apply'], '--apply needs --plan or --undo-file'],
    [['--plan'], '--plan needs a value'],
    [['--undo-file', '--apply'], '--undo-file needs a value'],
    [['--env-file'], '--env-file needs a value'],
    [['--plan', 'a.json', '--undo-file', 'b.json'], 'contradicts --plan'],
    [['--date', '2026-02-10'], 'unknown argument --date'],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe('repair-iv-single-reading CLI', () => {
  const startDir = process.cwd();
  const originalArgv = process.argv;
  const originalEnv = { ...process.env };
  let workDir: string;
  let log: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeAll(async () => {
    await warmCliImport(() => import('../repair-iv-single-reading.js'));
  }, 60_000);

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'iv-single-reading-'));
    process.chdir(workDir);
    process.env.DATABASE_URL = PLAN_DB;
    config.mockReset();
    resolveEnvFile.mockReset().mockReturnValue('/resolved/.env.local');
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    process.chdir(startDir);
    rmSync(workDir, { recursive: true, force: true });
    // A leftover exit code would end the vitest worker with it.
    process.exitCode = undefined;
    process.argv = originalArgv;
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  /** Run the CLI with these arguments and return the exit code it set. */
  async function runCli(...args: string[]): Promise<unknown> {
    log.mockClear();
    error.mockClear();
    vi.resetModules();
    process.exitCode = undefined;
    process.argv = ['node', 'repair-iv-single-reading.ts', ...args];
    await import('../repair-iv-single-reading.js');
    await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
    const code = process.exitCode;
    process.exitCode = undefined;
    return code;
  }

  const printed = (spy: MockInstance<typeof console.log>): string =>
    spy.mock.calls.map((call) => String(call[0])).join('\n');

  /** The path on the report line that starts with `label`. */
  function pathAfter(label: string): string {
    const line = printed(log)
      .split('\n')
      .find((l) => l.startsWith(`${label}: `));
    expect(line).toBeDefined();
    return line!.slice(label.length + 2);
  }

  const written = (): string[] =>
    existsSync(DIR) ? readdirSync(DIR).sort() : [];

  const backups = () => written().filter((f) => f.startsWith('backup-'));

  /** A dry run over what is seeded; returns its plan file. */
  async function plan(): Promise<string> {
    expect(await runCli()).toBe(0);
    return pathAfter('Plan file');
  }

  /** A dry run and its apply; returns the backup file. */
  async function applied(): Promise<string> {
    const file = await plan();
    expect(await runCli('--apply', '--plan', file)).toBe(0);
    return pathAfter('Backup');
  }

  it('is a dry run by default: writes a plan file with the values as text and changes nothing', async () => {
    await oneReadingDay(ONE_EST);
    await features(GAP_DAY, ALL_NINE);
    await readings(GAP_DAY, `${GAP_DAY}T13:30:00Z`, 2);

    const file = await plan();

    expect(resolveEnvFile).toHaveBeenCalledWith(null, '.');
    expect(config).toHaveBeenCalledWith({
      path: '/resolved/.env.local',
      quiet: true,
    });
    expect(written()).toEqual([expect.stringMatching(/^dry-run-all-.*json$/)]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      database: 'ep-plan.neon.tech/neondb',
      oneReading: [
        {
          date: ONE_EST,
          readings: 1,
          ...BACKFILLED,
          iv_crush_rate: null,
          iv_at_t2: null,
        },
      ],
      partial: [{ date: GAP_DAY, readings: 2, ...ALL_NINE }],
    });
    const out = printed(log);
    expect(out).toContain('Database: ep-plan.neon.tech/neondb');
    expect(out).toContain('IV values to clear: 1');
    expect(out).toContain(`  ${ONE_EST}: iv_open 0.1523, iv_max 0.1523`);
    expect(out).toContain('with a whole-day value stored; never changed): 1');
    expect(out).toContain(`  ${GAP_DAY} (2 readings): iv_open`);
    expect(out).toContain(`--apply --plan "${file}"`);
    expect(out).not.toContain('pw@');
    expect(updates()).toEqual([]);
    expect(await nineOf(ONE_EST)).toEqual({
      ...BACKFILLED,
      iv_crush_rate: null,
      iv_at_t2: null,
    });
  });

  it('loads the env file that --env-file names', async () => {
    await runCli('--env-file', 'other/.env.local');

    expect(resolveEnvFile).toHaveBeenCalledWith('other/.env.local', '.');
  });

  it('prints the usage for --help and reads nothing', async () => {
    expect(await runCli('--help')).toBe(0);

    expect(printed(log)).toContain('Usage: npx tsx');
    expect(resolveEnvFile).not.toHaveBeenCalled();
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('prints the error and the usage for a bad argument, with exit 1', async () => {
    expect(await runCli('--apply')).toBe(1);

    expect(printed(error)).toContain('--apply needs --plan or --undo-file');
    expect(printed(error)).toContain('Usage: npx tsx');
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('applies and undoes back to the exact stored values, and a second dry run lists 0 dates', async () => {
    await oneReadingDay(ONE_EST, ALL_NINE);
    await oneReadingDay(ONE_EDT, {
      iv_open: '9999.9999',
      iv_max: '0.0001',
      iv_crush_rate: '-9999.9999',
      iv_ts_spread: '-0.0001',
      iv_ts_contango: 'false',
    });
    const before = [await stored(ONE_EST), await stored(ONE_EDT)];

    const file = await plan();
    expect(await runCli('--apply', '--plan', file)).toBe(0);

    const backup = pathAfter('Backup');
    expect(printed(log)).toContain('Cleared 2 of 2 dates.');
    expect(printed(log)).toContain(`--undo-file "${backup}" --apply`);
    expect(await nineOf(ONE_EST)).toEqual(NINE_NULL);
    expect(await nineOf(ONE_EDT)).toEqual(NINE_NULL);
    expect(await runCli()).toBe(0);
    expect(printed(log)).toContain('IV values to clear: 0');

    expect(await runCli('--undo-file', backup, '--apply')).toBe(0);

    expect(printed(log)).toContain('Restored 2 of 2 dates.');
    expect([await stored(ONE_EST), await stored(ONE_EDT)]).toEqual(before);
  });

  it('exits 1 and names the dates the apply left alone', async () => {
    await oneReadingDay(ONE_EST);
    await oneReadingDay(ONE_EDT);
    const file = await plan();
    await setColumn(ONE_EDT, 'iv_max', CHANGED.iv_max);

    expect(await runCli('--apply', '--plan', file)).toBe(1);

    expect(printed(log)).toContain('Cleared 1 of 2 dates.');
    expect(printed(log)).toContain(
      `Left alone, changed since the dry run: ${ONE_EDT}`,
    );
  });

  it('checks a plan without --apply and writes nothing', async () => {
    await oneReadingDay(ONE_EST);
    const file = await plan();
    getDbSpy.mockClear();

    expect(await runCli('--plan', file)).toBe(0);

    expect(printed(log)).toContain('Add --apply to clear them.');
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(backups()).toEqual([]);
    expect((await stored(ONE_EST)).iv_open).toBe('0.1523');
  });

  it('writes no backup for a plan that lists no date', async () => {
    const file = await plan();
    getDbSpy.mockClear();

    expect(await runCli('--apply', '--plan', file)).toBe(0);

    expect(printed(log)).toContain('no date to clear');
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(backups()).toEqual([]);
  });

  it('applies a plan of 35 one-reading dates and refuses one of 36', async () => {
    const day = (i: number) =>
      new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    for (let i = 0; i < 35; i += 1) await oneReadingDay(day(i));
    const file = await plan();
    expect(await runCli('--apply', '--plan', file)).toBe(0);
    expect(printed(log)).toContain('Cleared 35 of 35 dates.');

    for (let i = 35; i < 71; i += 1) await oneReadingDay(day(i));
    const tooMany = await plan();
    expect(printed(log)).toContain('More than 35');
    statements = [];
    getDbSpy.mockClear();
    const before = backups();

    expect(await runCli('--apply', '--plan', tooMany)).toBe(1);

    expect(printed(error)).toContain('36 one-reading dates, more than 35');
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(backups()).toEqual(before);
    expect((await stored(day(35))).iv_open).toBe('0.1523');
  });

  it('refuses a plan and a backup written for another database, before it connects', async () => {
    await oneReadingDay(ONE_EST);
    await oneReadingDay(ONE_EDT);
    const file = await plan();
    process.env.DATABASE_URL = OTHER_DB;
    getDbSpy.mockClear();

    expect(await runCli('--apply', '--plan', file)).toBe(1);

    expect(printed(error)).toContain(
      'was written for the database ep-plan.neon.tech/neondb',
    );
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(backups()).toEqual([]);

    process.env.DATABASE_URL = PLAN_DB;
    const backup = await applied();
    process.env.DATABASE_URL = OTHER_DB;
    getDbSpy.mockClear();

    expect(await runCli('--undo-file', backup, '--apply')).toBe(1);

    expect(printed(error)).toContain(
      'was written for the database ep-plan.neon.tech/neondb',
    );
    expect(getDbSpy).not.toHaveBeenCalled();
    expect((await stored(ONE_EST)).iv_open).toBeNull();
  });

  it('refuses a plan file given to --undo-file and a backup given to --plan', async () => {
    await oneReadingDay(ONE_EST);
    const file = await plan();

    expect(await runCli('--undo-file', file, '--apply')).toBe(1);
    expect(printed(error)).toContain('is not a backup this script wrote');

    expect(await runCli('--apply', '--plan', file)).toBe(0);
    const backup = pathAfter('Backup');

    expect(await runCli('--apply', '--plan', backup)).toBe(1);
    expect(printed(error)).toContain('is not a plan this script wrote');
  });

  it('reports a DATABASE_URL it cannot name before it connects', async () => {
    process.env.DATABASE_URL = 'not a url';

    expect(await runCli()).toBe(1);

    expect(printed(error)).toContain('DATABASE_URL is missing or is not');
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['the stored values', /JOIN \(SELECT date, count/],
    [
      'the readings of the partial days',
      /AS date, timestamp\s+FROM iv_monitor/,
    ],
  ])(
    'reports a failed read of %s, writes no plan file and names no database',
    async (_name, text) => {
      await features(GAP_DAY, ALL_NINE);
      await readings(GAP_DAY, `${GAP_DAY}T13:30:00Z`, 2);
      failWhen = text;

      expect(await runCli()).toBe(1);

      expect(printed(error)).toContain('connection lost');
      expect(printed(log)).not.toContain('Database:');
      expect(written()).toEqual([]);
    },
  );

  it('runs no UPDATE when the backup file cannot be written', async () => {
    await oneReadingDay(ONE_EST);
    const file = await plan();
    // A second folder, where docs/tmp is a file and no folder can be made.
    const blocked = join(workDir, 'blocked');
    mkdirSync(join(blocked, 'docs'), { recursive: true });
    writeFileSync(join(blocked, 'docs', 'tmp'), 'not a folder');
    process.chdir(blocked);
    statements = [];

    expect(await runCli('--apply', '--plan', file)).toBe(1);

    expect(printed(error)).toContain(
      'The backup could not be written, so nothing was cleared',
    );
    expect(updates()).toEqual([]);
    expect((await stored(ONE_EST)).iv_open).toBe('0.1523');
  });

  it('names the backup on stderr before the UPDATE runs', async () => {
    await oneReadingDay(ONE_EST);
    const file = await plan();
    statements = [];
    // The line joins the list of statements, so the list holds their order.
    stderr.mockImplementation((chunk) => {
      const text = String(chunk);
      if (text.startsWith('backup written: ')) statements.push(text);
      return true;
    });

    expect(await runCli('--apply', '--plan', file)).toBe(0);

    expect(statements).toEqual([
      `backup written: ${pathAfter('Backup')}\n`,
      expect.stringMatching(/^\s*UPDATE/),
    ]);
  });

  it('says that nothing or everything was cleared when the UPDATE fails part way, and names the backup', async () => {
    await oneReadingDay(ONE_EST);
    await oneReadingDay(ONE_EDT);
    const file = await plan();
    // The statement fails at its second row, with its first already written.
    await pg.exec(`
      CREATE SEQUENCE rows_updated;
      CREATE FUNCTION fail_second_row() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('rows_updated') = 2 THEN
          RAISE EXCEPTION 'connection lost';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_second_row BEFORE UPDATE ON training_features
        FOR EACH ROW EXECUTE FUNCTION fail_second_row();
    `);

    expect(await runCli('--apply', '--plan', file)).toBe(1);

    const [backup] = backups();
    expect(printed(error)).toContain('The UPDATE failed: connection lost');
    expect(printed(error)).toContain('cleared every date or none');
    expect(printed(error)).toContain(backup);
    expect(printed(log)).not.toContain('Cleared');
    const { rows } = await pg.query(`SELECT last_value FROM rows_updated`);
    expect(rows).toEqual([{ last_value: 2 }]);
    expect((await stored(ONE_EST)).iv_open).toBe('0.1523');
    expect((await stored(ONE_EDT)).iv_open).toBe('0.1523');
    expect(
      JSON.parse(readFileSync(join(DIR, backup!), 'utf8')).days,
    ).toHaveLength(2);
  });

  it('restores only where all nine columns are still NULL, and names the dates left alone', async () => {
    for (const { date } of EACH_COLUMN) await oneReadingDay(date);
    await oneReadingDay(UNTOUCHED);
    const backup = await applied();
    for (const { date, column } of EACH_COLUMN) {
      await setColumn(date, column, CHANGED[column]);
    }

    expect(await runCli('--undo-file', backup, '--apply')).toBe(1);

    expect(printed(log)).toContain('Restored 1 of 10 dates.');
    expect(printed(log)).toContain(
      `Left alone, no longer blank: ${EACH_COLUMN.map((d) => d.date).join(', ')}`,
    );
    expect((await stored(UNTOUCHED)).iv_open).toBe('0.1523');
    for (const { date, column } of EACH_COLUMN) {
      expect(await nineOf(date)).toEqual({
        ...NINE_NULL,
        [column]: CHANGED[column],
      });
    }
  });

  it('counts an undo without --apply and writes nothing', async () => {
    await oneReadingDay(ONE_EST);
    const backup = await applied();
    getDbSpy.mockClear();

    expect(await runCli('--undo-file', backup)).toBe(0);

    expect(printed(log)).toContain('The backup holds 1 date');
    expect(getDbSpy).not.toHaveBeenCalled();
    expect((await stored(ONE_EST)).iv_open).toBeNull();
  });

  it('reports a failed UPDATE of an undo with exit 1', async () => {
    await oneReadingDay(ONE_EST);
    const backup = await applied();
    failWhen = /^\s*UPDATE/;

    expect(await runCli('--undo-file', backup, '--apply')).toBe(1);

    expect(printed(error)).toContain('The UPDATE failed: connection lost');
    expect(printed(error)).toContain('Run the same command again');
    expect((await stored(ONE_EST)).iv_open).toBeNull();
  });
});
