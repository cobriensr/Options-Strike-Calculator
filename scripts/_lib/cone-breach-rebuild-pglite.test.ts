// @vitest-environment node

/**
 * REAL-SQL test for the cone breach rebuild (scripts/rebuild-cone-breaches.ts ->
 * ./cone-breach-rebuild.ts).
 *
 * cone-breach-rebuild.test.ts covers the pure plan. This runs every read and
 * write on pglite (Postgres in WASM): `cone_levels` (migration #138) and
 * `cone_breach_events` (#139) come from the real migrations, so the column types
 * and UNIQUE (date, direction) are production's; `index_candles_1m` is a table
 * with the columns the rebuild reads. One module boundary is replaced: `getDb()`
 * returns a neon-shaped client over pglite, whose `transaction` runs its queries
 * in one pglite transaction. No database or network is reached; the plan and
 * backup files go to a temp directory. The clock is pinned to Saturday
 * 2026-12-05 10:00 UTC (today is 2026-12-05), outside the live cron's window.
 *
 * The stored tables (every cone below is the repaired full-width one, except
 * where it says so):
 *
 *   2026-08-10  no stored event; an upper breach in the bars (the candle outage)
 *   2026-08-25  stale marks (parity error 26.07): skipped, its event stays
 *   2026-10-01  the half-width cone, not repaired yet: skipped, its event stays
 *   2026-11-13  calc_time is `infinity`: the rule throws, the date is an error
 *   2026-11-23  a lower event from a pre-market bar: the rebuild deletes it
 *   2026-11-24  an upper event against the half-width bound: deleted
 *   2026-11-27  no stored event; the 08:32 bar breaches up, 11:10 down: both inserted
 *   2026-11-30  the upper event stamped with the bar START: restamped to the close
 *   2026-12-01  already the rebuilt event: no write
 *   2026-12-05  today, with a breach in its bars: never rebuilt
 *   2026-12-07  a later date, the same: never rebuilt
 * Five dates are written (3 stored events deleted, 4 rebuilt inserted), one is
 * right, three are skipped or failed, two are never touched.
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
  runRebuild,
  runUndo,
  type RunOptions,
} from './cone-breach-rebuild.js';
import { exitCodeOfUndo } from './repair-files.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_DATABASE = 'ep-other.neon.tech/neondb';
/** Saturday: today is 2026-12-05 in New York, and the live cron is idle. */
const SATURDAY = '2026-12-05T10:00:00Z';
/** Tuesday 14:00 UTC, inside the live cron's window. */
const LIVE = '2026-12-01T14:00:00Z';

/** A query a hook may run: inside the transaction when the statement is in one. */
type Query = (text: string, params?: unknown[]) => Promise<unknown>;
interface LazyQuery {
  text: string;
  params: unknown[];
}

let db: PGlite;
let dir: string;
const env = { ...process.env };
let failWhen: ((text: string, n: number) => Error | null) | null = null;
let hooks: Array<{ match: RegExp; run: (query: Query) => Promise<void> }> = [];
const statements: string[] = [];
/** The row count of each INSERT, from its first array. */
const insertSizes: number[] = [];
const transactionSizes: number[] = [];

beforeAll(async () => {
  db = await PGlite.create();
  // Not UTC and not New York: every stored instant prints with an offset the
  // rebuild has to read as an instant (-08 in winter, -07 in summer).
  await db.exec(`SET TIME ZONE 'America/Los_Angeles'`);
  await applyMigration(db, 138);
  await applyMigration(db, 139);
  await db.exec(`
    CREATE TABLE index_candles_1m (
      id          SERIAL PRIMARY KEY,
      symbol      TEXT NOT NULL DEFAULT 'SPX',
      date        DATE NOT NULL,
      timestamp   TIMESTAMPTZ NOT NULL,
      close       NUMERIC NOT NULL,
      market_time TEXT NOT NULL CHECK (market_time IN ('pr','r','po')),
      UNIQUE (symbol, date, timestamp)
    )`);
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
          if (/INSERT INTO cone_breach_events/.test(q.text)) {
            insertSizes.push((q.params[0] as unknown[]).length);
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
  await db.exec('TRUNCATE cone_levels, cone_breach_events, index_candles_1m');
  dir = mkdtempSync(join(tmpdir(), 'cone-breach-rebuild-pglite-'));
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  hooks = [];
  statements.length = 0;
  insertSizes.length = 0;
  transactionSizes.length = 0;
  getDbSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(SATURDAY));
});

afterEach(() => {
  vi.useRealTimers();
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

// ── The stored tables ───────────────────────────────────────────────────────

interface ConeSeed {
  date: string;
  calc: string;
  atm: number;
  call: string;
  put: string;
  spot: string;
  upper: string;
  lower: string;
}

/** The full-width cone of K, C, P: K +/- (C + P). */
async function addCone(c: ConeSeed): Promise<void> {
  const width = (Number(c.upper) - Number(c.lower)).toFixed(2);
  const asym = (Number(c.put) - Number(c.call)).toFixed(2);
  await db.query(
    `INSERT INTO cone_levels (date, calc_time, spot_at_calc, atm_strike, call_premium,
                              put_premium, cone_upper, cone_lower, cone_width, asymmetry_pts)
     VALUES ($1::date, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      c.date,
      c.calc,
      c.spot,
      c.atm,
      c.call,
      c.put,
      c.upper,
      c.lower,
      width,
      asym,
    ],
  );
}

async function addBar(
  date: string,
  start: string,
  close: string,
  market = 'r',
): Promise<void> {
  await db.query(
    `INSERT INTO index_candles_1m (date, timestamp, close, market_time)
     VALUES ($1::date, $2::timestamptz, $3, $4)`,
    [date, start, close, market],
  );
}

async function addEvent(
  id: number,
  date: string,
  direction: 'upper' | 'lower',
  time: string,
  spot: string,
  bound: string,
  pts: string,
): Promise<void> {
  await db.query(
    `INSERT INTO cone_breach_events (id, date, direction, breach_time, spot_at_breach,
                                     cone_bound_at_breach, pts_past_bound, inserted_at)
     VALUES ($1, $2::date, $3, $4::timestamptz, $5, $6, $7, $8::timestamptz)`,
    [id, date, direction, time, spot, bound, pts, `${date} 20:00:00.654321+00`],
  );
}

async function seed(): Promise<void> {
  // 08-10: the candle-feed outage left it with no events.
  await addCone({
    date: '2026-08-10',
    calc: '2026-08-10 13:32:10+00',
    atm: 6400,
    call: '20.0000',
    put: '20.0000',
    spot: '6400.10',
    upper: '6440.00',
    lower: '6360.00',
  });
  await addBar('2026-08-10', '2026-08-10 13:40:00+00', '6401.00');
  await addBar('2026-08-10', '2026-08-10 14:00:00+00', '6441.00');
  // 08-25: stale marks. Repaired-looking bounds, but the parity says no.
  await addCone({
    date: '2026-08-25',
    calc: '2026-08-25 13:32:10+00',
    atm: 6450,
    call: '12.0000',
    put: '38.0000',
    spot: '6450.07',
    upper: '6500.00',
    lower: '6400.00',
  });
  await addBar('2026-08-25', '2026-08-25 15:00:00+00', '6510.00');
  await addEvent(
    51,
    '2026-08-25',
    'upper',
    '2026-08-25 15:01:00+00',
    '6510.00',
    '6462.00',
    '48.00',
  );
  // 10-01: the half-width cone, not repaired yet.
  await addCone({
    date: '2026-10-01',
    calc: '2026-10-01 13:32:10+00',
    atm: 7000,
    call: '20.0000',
    put: '20.0000',
    spot: '7000.00',
    upper: '7020.00',
    lower: '6980.00',
  });
  await addBar('2026-10-01', '2026-10-01 15:00:00+00', '7030.00');
  await addEvent(
    52,
    '2026-10-01',
    'upper',
    '2026-10-01 15:00:00+00',
    '7030.00',
    '7020.00',
    '10.00',
  );
  // 11-13: an unreadable calc_time.
  await addCone({
    date: '2026-11-13',
    calc: 'infinity',
    atm: 7240,
    call: '30.0000',
    put: '28.5000',
    spot: '7241.60',
    upper: '7298.50',
    lower: '7181.50',
  });
  await addBar('2026-11-13', '2026-11-13 15:00:00+00', '7300.00');
  await addEvent(
    53,
    '2026-11-13',
    'upper',
    '2026-11-13 15:00:00+00',
    '7300.00',
    '7290.00',
    '10.00',
  );
  // 11-23: the pre-market bar made a "270 pts past" lower breach.
  await addCone({
    date: '2026-11-23',
    calc: '2026-11-23 14:32:21+00',
    atm: 7250,
    call: '35.0000',
    put: '35.2500',
    spot: '7249.80',
    upper: '7320.25',
    lower: '7179.75',
  });
  await addBar('2026-11-23', '2026-11-23 14:25:00+00', '6909.91', 'pr');
  await addBar('2026-11-23', '2026-11-23 15:00:00+00', '7300.00');
  await addEvent(
    61,
    '2026-11-23',
    'lower',
    '2026-11-23 14:25:00+00',
    '6909.91',
    '7179.75',
    '269.84',
  );
  // 11-24: an upper event against the half-width bound 7215.25.
  await addCone({
    date: '2026-11-24',
    calc: '2026-11-24 14:32:18.5+00',
    atm: 7195,
    call: '20.2500',
    put: '21.0000',
    spot: '7194.40',
    upper: '7236.25',
    lower: '7153.75',
  });
  await addBar('2026-11-24', '2026-11-24 17:01:00+00', '7218.00');
  await addEvent(
    62,
    '2026-11-24',
    'upper',
    '2026-11-24 17:01:00+00',
    '7218.00',
    '7215.25',
    '2.75',
  );
  // 11-27: the 08:32 bar breaches up, 11:10 down; a post-market bar is ignored.
  await addCone({
    date: '2026-11-27',
    calc: '2026-11-27 14:32:03.123456+00',
    atm: 7265,
    call: '24.9000',
    put: '25.7500',
    spot: '7264.40',
    upper: '7315.65',
    lower: '7214.35',
  });
  await addBar('2026-11-27', '2026-11-27 14:31:00+00', '7270.00');
  await addBar('2026-11-27', '2026-11-27 14:32:00+00', '7316.40');
  await addBar('2026-11-27', '2026-11-27 15:00:00+00', '7290.00');
  await addBar('2026-11-27', '2026-11-27 17:10:00+00', '7210.00');
  await addBar('2026-11-27', '2026-11-27 21:00:00+00', '7500.00', 'po');
  // 11-30: stored with the bar START: the same breach, one minute early.
  await addCone({
    date: '2026-11-30',
    calc: '2026-11-30 14:32:05+00',
    atm: 7300,
    call: '30.0000',
    put: '30.0000',
    spot: '7300.20',
    upper: '7360.00',
    lower: '7240.00',
  });
  await addBar('2026-11-30', '2026-11-30 16:05:00+00', '7361.00');
  await addEvent(
    63,
    '2026-11-30',
    'upper',
    '2026-11-30 16:05:00+00',
    '7361.00',
    '7360.00',
    '1.00',
  );
  // 12-01: already the rebuilt event, stamped with the close.
  await addCone({
    date: '2026-12-01',
    calc: '2026-12-01 14:32:05+00',
    atm: 7300,
    call: '30.0000',
    put: '30.0000',
    spot: '7300.20',
    upper: '7360.00',
    lower: '7240.00',
  });
  await addBar('2026-12-01', '2026-12-01 16:05:00+00', '7361.00');
  await addEvent(
    64,
    '2026-12-01',
    'upper',
    '2026-12-01 16:06:00+00',
    '7361.00',
    '7360.00',
    '1.00',
  );
  // Today and a later date: breaches in their bars, never rebuilt.
  for (const date of ['2026-12-05', '2026-12-07']) {
    await addCone({
      date,
      calc: `${date} 14:32:05+00`,
      atm: 7300,
      call: '30.0000',
      put: '30.0000',
      spot: '7300.20',
      upper: '7360.00',
      lower: '7240.00',
    });
    await addBar(date, `${date} 16:05:00+00`, '7361.00');
  }
}

/**
 * The events as text, every column. `breach_time::text` is in the session's
 * zone (see beforeAll), so a comparison with a literal uses `breach_utc`.
 */
async function events(): Promise<Array<Record<string, string>>> {
  const { rows } = await db.query<Record<string, string>>(
    `SELECT id::text AS id, to_char(date, 'YYYY-MM-DD') AS date, direction,
            breach_time::text AS breach_time,
            to_char(breach_time AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS breach_utc,
            spot_at_breach::text AS spot_at_breach,
            cone_bound_at_breach::text AS cone_bound_at_breach,
            pts_past_bound::text AS pts_past_bound, inserted_at::text AS inserted_at
       FROM cone_breach_events ORDER BY date, direction`,
  );
  return rows;
}

/** An event without its id and inserted_at, which the database gives. */
const shape = (e: Record<string, string>): string[] => [
  e.date ?? '',
  e.direction ?? '',
  e.breach_utc ?? '',
  e.spot_at_breach ?? '',
  e.cone_bound_at_breach ?? '',
  e.pts_past_bound ?? '',
];

/** What the table holds once every date is rebuilt, the time in UTC. */
const REBUILT = [
  ['2026-08-10', 'upper', '2026-08-10 14:01:00', '6441.00', '6440.00', '1.00'],
  ['2026-08-25', 'upper', '2026-08-25 15:01:00', '6510.00', '6462.00', '48.00'],
  ['2026-10-01', 'upper', '2026-10-01 15:00:00', '7030.00', '7020.00', '10.00'],
  ['2026-11-13', 'upper', '2026-11-13 15:00:00', '7300.00', '7290.00', '10.00'],
  ['2026-11-27', 'lower', '2026-11-27 17:11:00', '7210.00', '7214.35', '4.35'],
  ['2026-11-27', 'upper', '2026-11-27 14:33:00', '7316.40', '7315.65', '0.75'],
  ['2026-11-30', 'upper', '2026-11-30 16:06:00', '7361.00', '7360.00', '1.00'],
  ['2026-12-01', 'upper', '2026-12-01 16:06:00', '7361.00', '7360.00', '1.00'],
];

const CHANGED = [
  '2026-08-10',
  '2026-11-23',
  '2026-11-24',
  '2026-11-27',
  '2026-11-30',
];

function options(over: Partial<RunOptions> = {}): RunOptions {
  return {
    date: null,
    since: null,
    until: null,
    apply: false,
    planFile: null,
    all: false,
    backupDir: dir,
    ...over,
  };
}

/**
 * A dry run: its plan file, and the result. The clock is frozen, so each run
 * starts a second later: a plan file's name carries the time, and an existing
 * file is never overwritten.
 */
async function dryRun(over: Partial<RunOptions> = {}) {
  vi.setSystemTime(Date.now() + 1000);
  const result = await runRebuild(options(over));
  return { result, planFile: result.planFile as string };
}

const files = (prefix: string): string[] =>
  readdirSync(dir).filter((f) => f.startsWith(prefix));
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

// ── The dry run ─────────────────────────────────────────────────────────────

describe('a dry run', () => {
  it('plans five dates, finds one right, skips three, leaves today and the future, and writes only the plan file', async () => {
    await seed();
    const before = await events();

    const { result, planFile } = await dryRun();

    expect(await events()).toEqual(before);
    expect(result.database).toBe(DATABASE);
    expect(result.plan.dates.map((d) => [d.date, d.status])).toEqual([
      ['2026-08-10', 'change'],
      ['2026-08-25', 'stale'],
      ['2026-10-01', 'unrepaired'],
      ['2026-11-13', 'error'],
      ['2026-11-23', 'change'],
      ['2026-11-24', 'change'],
      ['2026-11-27', 'change'],
      ['2026-11-30', 'change'],
      ['2026-12-01', 'same'],
    ]);
    expect(result.plan.excluded).toEqual(['2026-12-05', '2026-12-07']);
    expect(readdirSync(dir)).toEqual([planFile.split(/[\\/]/).at(-1)]);
    const plan = json(planFile);
    expect(plan.database).toBe(DATABASE);
    expect(plan.dates.map((d: { date: string }) => d.date)).toEqual(CHANGED);
    expect(statements.every((s) => /^\s*SELECT/.test(s))).toBe(true);
  });

  it('rebuilds each date from the rule: the close time, the pre-market bar dropped, the half-width event gone', async () => {
    await seed();

    const { result } = await dryRun();

    const by = Object.fromEntries(
      result.plan.dates.map((d) => [d.date, d.after]),
    );
    expect(by['2026-11-27']).toEqual([
      {
        date: '2026-11-27',
        direction: 'upper',
        breach_time: '2026-11-27T14:33:00.000Z',
        spot_at_breach: '7316.40',
        cone_bound_at_breach: '7315.65',
        pts_past_bound: '0.75',
      },
      {
        date: '2026-11-27',
        direction: 'lower',
        breach_time: '2026-11-27T17:11:00.000Z',
        spot_at_breach: '7210.00',
        cone_bound_at_breach: '7214.35',
        pts_past_bound: '4.35',
      },
    ]);
    expect(by['2026-11-23']).toEqual([]);
    expect(by['2026-11-24']).toEqual([]);
    expect(by['2026-11-30']?.[0]?.breach_time).toBe('2026-11-30T16:06:00.000Z');
    expect(by['2026-08-10']?.[0]).toMatchObject({
      direction: 'upper',
      pts_past_bound: '1.00',
    });
  });

  it('prints the stored and rebuilt counts, every change in CT, and what it skipped', async () => {
    await seed();

    const { result } = await dryRun();

    const text = formatReport(result);
    expect(text).toContain(
      'cone_levels dates read: 11 (2 today or later, never rebuilt)',
    );
    expect(text).toContain(
      'Planned: 5 dates to rewrite, 1 already right, 1 stale and 1 unrepaired skipped, 1 errors',
    );
    expect(text).toContain(
      'Over the 6 dates the rule judged: stored 4 events on 4 days (3 up, 1 down); rebuilt 5 on 4 days (4 up, 1 down)',
    );
    // 14:33Z is 08:33 CT in November; the stored 11-30 event was stamped at the bar start, 10:05.
    expect(text).toContain(
      '  2026-11-27  change  stored [none] -> rebuilt [upper 08:33 CT spot 7316.40; lower 11:11 CT spot 7210.00]  (3 regular bars after the calc)',
    );
    expect(text).toContain(
      '  2026-11-30  change  stored [upper 10:05 CT spot 7361.00] -> rebuilt [upper 10:06 CT spot 7361.00]  (1 regular bar after the calc)',
    );
    expect(text).toContain('  2026-08-25: stale, parity error 26.07, over 10');
    expect(text).toContain(
      '  2026-10-01: unrepaired, stored 6980.00 to 7020.00',
    );
    expect(text).toContain(
      '  2026-11-13: firstConeBreaches: calcTime is not a valid date',
    );
  });

  it('is refused for no hour of the day: only a write is', async () => {
    await seed();
    vi.setSystemTime(new Date(LIVE));

    const { result } = await dryRun();

    // Tuesday 2026-12-01 is today then: 12-01 and later are never rebuilt.
    expect(result.plan.excluded).toEqual([
      '2026-12-01',
      '2026-12-05',
      '2026-12-07',
    ]);
    expect(files('dry-run')).toHaveLength(1);
  });

  it('names its plan and backup files by absolute path, a relative --backup-dir included', async () => {
    await seed();
    // `--backup-dir plans`, run from `dir`: the files go to <dir>/plans, and
    // every report and error says where, not "plans/...".
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const { result, planFile } = await dryRun({
        backupDir: 'plans',
        date: '2026-11-27',
      });
      // `--plan plans/<file>` as typed: relative to the working directory.
      const typed = join('plans', planFile.split(/[\\/]/).at(-1) ?? '');
      const checked = await runRebuild(
        options({ backupDir: 'plans', planFile: typed }),
      );
      const applied = await runRebuild(
        options({ backupDir: 'plans', apply: true, planFile: typed }),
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

  it('prints an absolute path in a refusal that names a plan file, however it was given', async () => {
    await seed();
    const { planFile } = await dryRun();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const relative = planFile.slice(dir.length + 1);

      await expect(
        runRebuild(options({ apply: true, planFile: relative })),
      ).rejects.toThrow(`${planFile} covers more than one date (all)`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('narrows to one date, and says so when there is no row in the range', async () => {
    await seed();

    const one = await dryRun({ date: '2026-11-27' });

    expect(one.result.plan.dates.map((d) => d.date)).toEqual(['2026-11-27']);
    expect(one.planFile).toContain('dry-run-2026-11-27-');
    await expect(dryRun({ date: '2026-12-02' })).rejects.toThrow(
      /no cone_levels rows in that range/,
    );
  });

  it('never rebuilds today: a dry run of today plans nothing, and an apply of it writes nothing', async () => {
    await seed();

    const { result, planFile } = await dryRun({ date: '2026-12-05' });
    const applied = await runRebuild(options({ apply: true, planFile }));

    expect(result.plan.dates).toEqual([]);
    expect(result.plan.excluded).toEqual(['2026-12-05']);
    expect(applied.applied).toEqual({
      backupFile: null,
      planned: 0,
      written: 0,
      changedSinceRead: [],
      skipped: 0,
    });
    expect((await events()).some((e) => e.date === '2026-12-05')).toBe(false);
  });

  it('reads the bars ten dates at a time', async () => {
    await seed();

    await dryRun();

    // Six dates have bars to read (08-10, 11-13 errors only in the rule, 11-23, 11-24, 11-27, 11-30, 12-01):
    // 8 dates, so 1 read; the stale, unrepaired and excluded dates are not read.
    const reads = statements.filter((s) => /FROM index_candles_1m/.test(s));
    expect(reads).toHaveLength(1);
  });
});

// ── Applying ────────────────────────────────────────────────────────────────

describe('an apply', () => {
  it('refuses a plan of every date without --all, before it reads the database', async () => {
    await seed();
    const { planFile } = await dryRun();
    getDbSpy.mockClear();
    const before = await events();

    await expect(
      runRebuild(options({ apply: true, planFile })),
    ).rejects.toThrow(
      /covers more than one date \(all\)\. Apply one date first/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(await events()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('writes one date without --all, only that date, with a backup', async () => {
    await seed();
    const before = await events();
    const { planFile } = await dryRun({ date: '2026-11-27' });

    const result = await runRebuild(options({ apply: true, planFile }));

    expect(result.applied).toMatchObject({
      planned: 2,
      written: 2,
      changedSinceRead: [],
    });
    expect(exitCodeOf(result)).toBe(0);
    const after = await events();
    expect(after.filter((e) => e.date === '2026-11-27').map(shape)).toEqual([
      REBUILT[4],
      REBUILT[5],
    ]);
    expect(after.filter((e) => e.date !== '2026-11-27')).toEqual(before);
    expect(files('backup-2026-11-27')).toHaveLength(1);
  });

  it('writes every changed date, deletes before it inserts, and leaves the skipped and failed dates alone', async () => {
    await seed();
    const before = await events();
    const { planFile } = await dryRun();

    const result = await runRebuild(
      options({ apply: true, planFile, all: true }),
    );

    // 3 stored events deleted, 4 rebuilt inserted.
    expect(result.applied).toMatchObject({
      planned: 7,
      written: 7,
      changedSinceRead: [],
    });
    // The 11-13 error makes the run exit 1 whatever it wrote.
    expect(exitCodeOf(result)).toBe(1);
    const after = await events();
    expect(after.map(shape)).toEqual(REBUILT);
    // Untouched rows keep their ids and timestamps.
    for (const id of ['51', '52', '53', '64']) {
      expect(after.find((e) => e.id === id)).toEqual(
        before.find((e) => e.id === id),
      );
    }
    const [backup] = files('backup-all');
    const saved = json(join(dir, backup as string));
    expect(saved.database).toBe(DATABASE);
    expect(saved.dates.map((d: { date: string }) => d.date)).toEqual(CHANGED);
    // The backup holds the stored row as read, without the test's UTC column.
    const stored61 = Object.fromEntries(
      Object.entries(before.find((e) => e.id === '61') ?? {}).filter(
        ([name]) => name !== 'breach_utc',
      ),
    );
    expect(saved.dates[1].before[0]).toEqual(stored61);
    expect(formatApplyReport(result.applied!)).toContain(
      'Wrote 7 of 7 planned writes.',
    );
    // The deletes and the inserts: two statements, one transaction.
    expect(transactionSizes).toEqual([2]);
    expect(insertSizes).toEqual([4]);
  });

  it('exits 0 when every date it covers is fine', async () => {
    await seed();
    const { planFile } = await dryRun({
      since: '2026-11-23',
      until: '2026-11-30',
    });

    const result = await runRebuild(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied).toMatchObject({ planned: 6, written: 6 });
    expect(exitCodeOf(result)).toBe(0);
  });

  it('writes nothing the second time: the same plan, and a fresh dry run, both plan 0', async () => {
    await seed();
    const { planFile } = await dryRun();
    await runRebuild(options({ apply: true, planFile, all: true }));
    const written = await events();
    const backups = files('backup').length;

    const again = await runRebuild(
      options({ apply: true, planFile, all: true }),
    );
    expect(again.applied).toEqual({
      backupFile: null,
      planned: 0,
      written: 0,
      changedSinceRead: [],
      // 08-25 stale, 10-01 unrepaired, 11-13 an error: left alone, not "right".
      skipped: 3,
    });
    expect(formatApplyReport(again.applied!)).toBe(
      'Nothing to write; 3 dates skipped (listed above).',
    );

    // What a failed apply's message tells the reader to run: the same command
    // without --apply and --all. Once the apply has committed it plans nothing.
    const checked = await runRebuild(options({ planFile }));
    expect(checked.apply).toBe(false);
    expect(checked.plan.dates.filter((d) => d.status === 'change')).toEqual([]);

    const fresh = await dryRun();
    expect(
      fresh.result.plan.dates.filter((d) => d.status === 'change'),
    ).toEqual([]);
    expect(json(fresh.planFile).dates).toEqual([]);
    expect(await events()).toEqual(written);
    expect(files('backup')).toHaveLength(backups);
  });

  it('only checks the plan without --apply, and writes nothing', async () => {
    await seed();
    const { planFile } = await dryRun();
    const before = await events();

    const checked = await runRebuild(options({ planFile }));

    expect(checked.apply).toBe(false);
    expect(checked.applied).toBeNull();
    expect(await events()).toEqual(before);
  });

  it('writes in statements of 500 rows, all in one transaction, and reads the bars ten dates at a time', async () => {
    await db.query(
      `INSERT INTO cone_levels (date, calc_time, spot_at_calc, atm_strike, call_premium,
                                put_premium, cone_upper, cone_lower, cone_width, asymmetry_pts)
       SELECT d::date, d::timestamptz + interval '13 hours 32 minutes', 5800, 5800, 10, 10,
              5820, 5780, 40, 0
         FROM unnest($1::text[]) AS d`,
      [manyDates(501)],
    );
    await db.query(
      `INSERT INTO index_candles_1m (date, timestamp, close, market_time)
       SELECT d::date, d::timestamptz + interval '15 hours', 5830, 'r'
         FROM unnest($1::text[]) AS d`,
      [manyDates(501)],
    );
    const { planFile } = await dryRun();

    const result = await runRebuild(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied).toMatchObject({ planned: 501, written: 501 });
    expect(insertSizes).toEqual([500, 1]);
    expect(transactionSizes).toEqual([2]);
    // 51 reads of up to 10 dates, in each of the two plans (the dry run and the apply).
    expect(
      statements.filter((s) => /FROM index_candles_1m/.test(s)),
    ).toHaveLength(102);
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM cone_breach_events WHERE direction = 'upper'`,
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

// ── The live window ─────────────────────────────────────────────────────────

describe('the window the live cron writes in', () => {
  it('refuses an apply on a weekday 13:00 to 22:59 UTC before it reads the database, and writes nothing', async () => {
    await seed();
    const { planFile } = await dryRun({ date: '2026-11-27' });
    vi.setSystemTime(new Date(LIVE));
    getDbSpy.mockClear();
    const before = await events();

    await expect(
      runRebuild(options({ apply: true, planFile })),
    ).rejects.toThrow(
      /Refusing to write on a weekday 13:00–22:59 UTC: the live check-cone-breach cron inserts into cone_breach_events then/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(await events()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('allows the same apply the moment the window ends, and on a weekend', async () => {
    await seed();
    const { planFile } = await dryRun({ date: '2026-11-27' });

    vi.setSystemTime(new Date('2026-12-04T23:00:00Z')); // Friday 23:00 UTC
    const result = await runRebuild(options({ apply: true, planFile }));

    expect(result.applied).toMatchObject({ planned: 2, written: 2 });
  });

  it('refuses an undo --apply in the window too, and counts a backup in it', async () => {
    await seed();
    const { planFile } = await dryRun({ date: '2026-11-27' });
    const applied = await runRebuild(options({ apply: true, planFile }));
    vi.setSystemTime(new Date(LIVE));
    getDbSpy.mockClear();
    const written = await events();

    await expect(
      runUndo({ file: applied.backupFile as string, apply: true }),
    ).rejects.toThrow(/Refusing to write on a weekday 13:00–22:59 UTC/);
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(await events()).toEqual(written);

    const counted = await runUndo({
      file: applied.backupFile as string,
      apply: false,
    });
    expect(counted).toMatchObject({ apply: false, rows: 2, restored: 0 });
  });
});

// ── A date that fails ───────────────────────────────────────────────────────

describe('a date whose stored data cannot be read', () => {
  it('is listed, left alone, and does not stop the dates after it', async () => {
    await seed();
    const { result, planFile } = await dryRun({
      since: '2026-11-13',
      until: '2026-11-27',
    });

    const applied = await runRebuild(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.plan.dates.map((d) => [d.date, d.status])).toEqual([
      ['2026-11-13', 'error'],
      ['2026-11-23', 'change'],
      ['2026-11-24', 'change'],
      ['2026-11-27', 'change'],
    ]);
    expect(result.plan.dates[0]?.note).toBe(
      'firstConeBreaches: calcTime is not a valid date',
    );
    // 11-23 and 11-24 deleted, 11-27 inserted (2): 4 writes; 11-13 never touched.
    expect(applied.applied).toMatchObject({ planned: 4, written: 4 });
    expect(exitCodeOf(applied)).toBe(1);
    const after = await events();
    expect(after.some((e) => e.id === '53')).toBe(true);
    expect(after.some((e) => e.date === '2026-11-27')).toBe(true);
    expect(after.some((e) => e.date === '2026-11-23')).toBe(false);
  });

  it('keeps the events of a date with no bars at all, lists it, and exits 1', async () => {
    // A session the candle feed never filled. The rule finds no breach in no
    // bars, and used to plan the stored event deleted; it must stay.
    await seed();
    await addCone({
      date: '2026-11-18',
      calc: '2026-11-18 14:32:10+00',
      atm: 7240,
      call: '30.0000',
      put: '28.5000',
      spot: '7241.60',
      upper: '7298.50',
      lower: '7181.50',
    });
    await addEvent(
      70,
      '2026-11-18',
      'upper',
      '2026-11-18 15:01:00+00',
      '7299.00',
      '7298.50',
      '0.50',
    );
    const { result, planFile } = await dryRun({
      since: '2026-11-18',
      until: '2026-11-27',
    });

    const applied = await runRebuild(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.plan.dates.map((d) => [d.date, d.status])).toEqual([
      ['2026-11-18', 'error'],
      ['2026-11-23', 'change'],
      ['2026-11-24', 'change'],
      ['2026-11-27', 'change'],
    ]);
    expect(result.plan.dates[0]?.note).toBe(
      'no regular-session SPX bar after calc_time',
    );
    expect(formatReport(result)).toContain(
      '  2026-11-18: no regular-session SPX bar after calc_time',
    );
    // The other three are written (2 deleted, 2 inserted); the empty date is not.
    expect(applied.applied).toMatchObject({ planned: 4, written: 4 });
    expect(exitCodeOf(applied)).toBe(1);
    const after = await events();
    expect(after.filter((e) => e.date === '2026-11-18')).toHaveLength(1);
    expect(after.some((e) => e.id === '70')).toBe(true);
  });

  it('is an error when a bar’s close is not a number, and the others still plan', async () => {
    await seed();
    await db.query(
      `UPDATE index_candles_1m SET close = 'NaN' WHERE date = '2026-11-24'`,
    );

    const { result } = await dryRun({
      since: '2026-11-24',
      until: '2026-11-27',
    });

    expect(result.plan.dates.map((d) => [d.date, d.status])).toEqual([
      ['2026-11-24', 'error'],
      ['2026-11-27', 'change'],
    ]);
    expect(result.plan.dates[0]?.note).toContain(
      'has no readable start or close',
    );
  });
});

// ── The guards ──────────────────────────────────────────────────────────────

describe('what an apply refuses, and what it leaves alone', () => {
  it('refuses a plan when a stored event has changed since the dry run, and writes nothing', async () => {
    await seed();
    const { planFile } = await dryRun();
    await db.query(
      `UPDATE cone_breach_events SET spot_at_breach = 7219.00 WHERE id = 62`,
    );
    const before = await events();

    await expect(
      runRebuild(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(
      /A fresh plan is not the plan in .*\n {2}2026-11-24: the stored events changed since the dry run/,
    );

    expect(await events()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('refuses a plan when a date’s bars changed since the dry run, so the rebuilt events differ', async () => {
    await seed();
    const { planFile } = await dryRun();
    await db.query(
      `UPDATE index_candles_1m SET close = 7400 WHERE date = '2026-11-24'`,
    );

    await expect(
      runRebuild(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(/2026-11-24: the rebuilt events differ from the file's/);
  });

  it('writes no stored event that changes between the read and the write, and says so', async () => {
    await seed();
    const { planFile } = await dryRun({
      since: '2026-11-23',
      until: '2026-11-24',
    });
    hooks.push({
      match: /DELETE FROM cone_breach_events/,
      run: async (query) => {
        await query(
          `UPDATE cone_breach_events SET pts_past_bound = 3.00 WHERE id = 62`,
        );
      },
    });

    const result = await runRebuild(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied).toMatchObject({
      planned: 2,
      written: 1,
      changedSinceRead: ['2026-11-24 upper event 62'],
    });
    expect(exitCodeOf(result)).toBe(1);
    expect(formatApplyReport(result.applied!)).toContain(
      'Changed since the read, not written (1): 2026-11-24 upper event 62',
    );
    const after = await events();
    expect(
      after.some((e) => e.id === '62' && e.pts_past_bound === '3.00'),
    ).toBe(true);
    expect(after.some((e) => e.id === '61')).toBe(false);
  });

  it('refuses a plan written for another database, naming only the one the file recorded', async () => {
    await seed();
    const { planFile } = await dryRun();
    writeFileSync(
      planFile,
      JSON.stringify({ ...json(planFile), database: OTHER_DATABASE }),
    );
    getDbSpy.mockClear();

    const attempt = runRebuild(options({ apply: true, planFile, all: true }));

    await expect(attempt).rejects.toThrow(
      `was written for the database ${OTHER_DATABASE}, and DATABASE_URL names a different database`,
    );
    await expect(attempt).rejects.not.toThrow(/ep-test|pw-secret|owner/);
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses to apply without a plan, a plan that is not one, and a dry run when DATABASE_URL names none', async () => {
    await expect(runRebuild(options({ apply: true }))).rejects.toThrow(
      /Refusing to apply without --plan/,
    );
    const bogus = join(dir, 'bogus.json');
    writeFileSync(bogus, '{"dates":[]}');
    await expect(runRebuild(options({ planFile: bogus }))).rejects.toThrow(
      /is not a dry-run plan this script wrote/,
    );

    delete process.env.DATABASE_URL;
    getDbSpy.mockClear();
    await expect(dryRun()).rejects.toThrow(
      'DATABASE_URL is missing or is not a usable database URL. Nothing was read or written.',
    );
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses to write over an existing backup, before it writes to the database', async () => {
    await seed();
    const { planFile } = await dryRun({ date: '2026-11-27' });
    // The apply runs at the frozen clock's time, so its backup's name is known.
    const stamp = new Date().toISOString().replaceAll(':', '-');
    writeFileSync(join(dir, `backup-2026-11-27-${stamp}.json`), 'earlier run');
    const before = await events();

    await expect(
      runRebuild(options({ apply: true, planFile })),
    ).rejects.toThrow(
      /Refusing to overwrite .*backup-2026-11-27-.*Nothing was written to the database/,
    );

    expect(await events()).toEqual(before);
  });
});

describe('a database error', () => {
  it('rolls the deletes back too when the insert is rejected, and names the backup and the undo command', async () => {
    await seed();
    const before = await events();
    const { planFile } = await dryRun();
    failWhen = (text) =>
      /INSERT INTO cone_breach_events/.test(text)
        ? new Error('connection reset by peer')
        : null;

    await expect(
      runRebuild(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(
      /connection reset by peer\. The apply's outcome is not known: its 7 planned writes are one transaction, which commits all of them or none, and this error does not say which/,
    );

    expect(await events()).toEqual(before);
    expect(files('backup-all')).toHaveLength(1);
  });

  it('does not claim none was written when the outcome of the commit is unknown, and names an absolute backup path and the undo command', async () => {
    await seed();
    const { planFile } = await dryRun();
    failWhen = (text) =>
      /INSERT INTO cone_breach_events/.test(text)
        ? new Error('connection reset by peer')
        : null;

    const failure = await runRebuild(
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

  it('reports a failure in a read as it is, and writes nothing', async () => {
    await seed();
    failWhen = (text) =>
      /^\s*SELECT/.test(text)
        ? new Error('permission denied for table index_candles_1m')
        : null;

    await expect(dryRun()).rejects.toThrow(
      'permission denied for table index_candles_1m',
    );
    expect(files('dry-run')).toEqual([]);
  });

  it('is named by no run whose read failed: the error is the driver’s, with nothing added', async () => {
    await seed();
    failWhen = (text) =>
      /^\s*SELECT/.test(text) ? new Error('connection refused') : null;

    const failure = await dryRun().catch((err: unknown) => err);

    expect((failure as Error).message).toBe('connection refused');
    expect(String(failure)).not.toMatch(/ep-test|neondb|pw-secret|owner/);
  });
});

// ── Undo ────────────────────────────────────────────────────────────────────

describe('an undo', () => {
  async function applied() {
    await seed();
    const { planFile } = await dryRun();
    return runRebuild(options({ apply: true, planFile, all: true }));
  }

  it('puts every stored event back exactly, and deletes the rebuilt ones', async () => {
    await seed();
    const before = await events();
    const { planFile } = await dryRun();
    const result = await runRebuild(
      options({ apply: true, planFile, all: true }),
    );

    const undone = await runUndo({
      file: result.backupFile as string,
      apply: true,
    });

    expect(undone).toMatchObject({
      rows: 7,
      restored: 7,
      changedSince: [],
      database: DATABASE,
    });
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(formatUndoReport(undone)).toBe('Restored 7 of 7 writes.');
    // Every row back with its id and its timestamps.
    expect(await events()).toEqual(before);
  });

  it('counts what the backup holds without --apply, and writes nothing', async () => {
    const result = await applied();
    const written = await events();

    const counted = await runUndo({
      file: result.backupFile as string,
      apply: false,
    });

    expect(counted).toMatchObject({ apply: false, rows: 7, restored: 0 });
    expect(formatUndoReport(counted)).toMatch(/The backup holds 7 writes/);
    expect(await events()).toEqual(written);
  });

  it('restores nothing the second time, and exits 1', async () => {
    const result = await applied();
    await runUndo({ file: result.backupFile as string, apply: true });

    const twice = await runUndo({
      file: result.backupFile as string,
      apply: true,
    });

    expect(twice.restored).toBe(0);
    expect(twice.changedSince).toHaveLength(7);
    expect(exitCodeOfUndo(twice)).toBe(1);
  });

  it('deletes no rebuilt event that changed since, and puts the stored ones back anyway', async () => {
    const result = await applied();
    await db.query(
      `UPDATE cone_breach_events SET pts_past_bound = 9.99
        WHERE date = '2026-11-27' AND direction = 'lower'`,
    );

    const undone = await runUndo({
      file: result.backupFile as string,
      apply: true,
    });

    expect(undone).toMatchObject({
      restored: 6,
      changedSince: ['2026-11-27 lower (rebuilt)'],
    });
    expect(exitCodeOfUndo(undone)).toBe(1);
    const after = await events();
    expect(
      after.some((e) => e.date === '2026-11-27' && e.direction === 'lower'),
    ).toBe(true);
    expect(after.some((e) => e.id === '61')).toBe(true);
  });

  it('says the outcome of an undo is not known, and to run it again, when its write is rejected', async () => {
    const result = await applied();
    const written = await events();
    failWhen = (text) =>
      /DELETE FROM cone_breach_events/.test(text)
        ? new Error('connection reset by peer')
        : null;

    await expect(
      runUndo({ file: result.backupFile as string, apply: true }),
    ).rejects.toThrow(
      /connection reset by peer\. The undo's outcome is not known: its writes are one transaction, which commits all of them or none, and this error does not say which\. Run the same command again: each restore is guarded, so one that already happened is not repeated \(if the first run committed, this one restores 0\)\./,
    );

    expect(await events()).toEqual(written);
  });

  it('refuses a backup written for another database, before it connects, and a file that is not a backup', async () => {
    const result = await applied();
    writeFileSync(
      result.backupFile as string,
      JSON.stringify({
        ...json(result.backupFile as string),
        database: OTHER_DATABASE,
      }),
    );
    getDbSpy.mockClear();

    await expect(
      runUndo({ file: result.backupFile as string, apply: true }),
    ).rejects.toThrow(`was written for the database ${OTHER_DATABASE}`);
    expect(getDbSpy).not.toHaveBeenCalled();

    const bogus = join(dir, 'bogus.json');
    writeFileSync(bogus, '{"dates":[]}');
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
});
