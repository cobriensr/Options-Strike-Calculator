// @vitest-environment node

/**
 * REAL-SQL test of the refill of the stored futures volume ratio
 * (scripts/refill-futures-volume-ratio.ts -> ./futures-volume-ratio-refill.ts;
 * spec: docs/superpowers/specs/2026-12-31-futures-volume-ratio-refill-design.md).
 *
 * Every read and write runs on pglite (Postgres in WASM), on tables built by
 * the real migrations #12, #42, #193 and #204 (futures_bars), #45
 * (futures_snapshots) and #205 (futures_front_month). One module boundary is
 * replaced: `getDb()` returns a neon-shaped client over pglite, which the tool
 * and the app's own `computeSnapshot` both query. No database or network is
 * reached; the plan files go to a temp directory.
 *
 * The clock is pinned (a faked `Date`) to Thursday 2026-12-31 16:00 CST, when
 * the tool is allowed to run. Every price and volume is made up. Times of day
 * in the seeded tables are Eastern, as the rule is.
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

import {
  applyMigration,
  neonOverPglite,
} from '../../api/__tests__/pglite-migrations.js';

const holder = vi.hoisted(() => ({ sql: null as unknown }));
const { getDbSpy } = vi.hoisted(() => ({ getDbSpy: vi.fn() }));

vi.mock('../../api/_lib/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/_lib/db.js')>()),
  getDb: () => {
    getDbSpy();
    return holder.sql;
  },
}));

vi.mock('../../api/_lib/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  computeSnapshot,
  type FuturesSymbol,
} from '../../api/_lib/futures-derive.js';
import {
  asStored,
  formatDryRun,
  formatWrite,
  runApply,
  runDryRun,
  runUndo,
  type DryRunResult,
  type Plan,
} from './futures-volume-ratio-refill.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_URL = 'postgres://owner:pw-secret@ep-other.neon.tech/neondb';

/** Thursday 2026-12-31 16:00 CST: after the session, before Neon sleeps. */
const FOUR_PM_CT = '2026-12-31T22:00:00Z';
const BEFORE = '2026-12-31T20:00:00.000Z';

let db: PGlite;
let dir: string;
let counter = 0;
const env = { ...process.env };
/** Rejects a statement whose text it matches. */
let failWhen: ((text: string) => Error | null) | null = null;
/** Runs once, just before the first statement whose text it matches. */
let hook: { match: string; run: () => Promise<unknown> } | null = null;

beforeAll(async () => {
  db = await PGlite.create();
  // #42 creates futures_bars and copies es_bars, which #12 creates.
  for (const id of [12, 42, 193, 204, 45, 205]) await applyMigration(db, id);
  await db.exec(`SET TimeZone = 'UTC'`);
  const sql = neonOverPglite(db);
  holder.sql = async (strings: TemplateStringsArray, ...params: unknown[]) => {
    const text = strings.join('?');
    const error = failWhen?.(text) ?? null;
    if (error) throw error;
    if (hook && text.includes(hook.match)) {
      const { run } = hook;
      hook = null;
      await run();
    }
    return sql(strings, ...params);
  };
}, 60_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(
    'TRUNCATE futures_bars, futures_snapshots, futures_front_month RESTART IDENTITY',
  );
  dir = mkdtempSync(join(tmpdir(), 'futures-ratio-refill-pglite-'));
  counter = 0;
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  hook = null;
  getDbSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(FOUR_PM_CT));
});

afterEach(() => {
  vi.useRealTimers();
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

// ── The seeded tables ───────────────────────────────────────

/** The instant of an ET wall-clock time: EDT until the 2026-11-01 change. */
function et(date: string, clock: string): number {
  const time = clock.length === 5 ? `${clock}:00` : clock;
  const offset = date < '2026-11-01' ? '-04:00' : '-05:00';
  return Date.parse(`${date}T${time}${offset}`);
}

const iso = (ms: number): string => new Date(ms).toISOString();

const pad = (n: number): string => String(n).padStart(2, '0');

/** Bars as [minutes after the 9:30 ET open, volume]. */
type Bars = Array<[number, number]>;

const minutes = (
  from: number,
  to: number,
  volume: number | ((minute: number) => number),
): Bars =>
  Array.from({ length: to - from + 1 }, (_, i) => [
    from + i,
    typeof volume === 'number' ? volume : volume(from + i),
  ]);

async function addBars(
  symbol: string,
  date: string,
  bars: Bars,
): Promise<void> {
  const open = et(date, '09:30');
  await db.query(
    `INSERT INTO futures_bars (symbol, ts, open, high, low, close, volume)
     SELECT $1, t.ts, 100, 100, 100, 100, t.volume
       FROM unnest($2::timestamptz[], $3::bigint[]) AS t(ts, volume)`,
    [
      symbol,
      bars.map(([minute]) => iso(open + minute * 60_000)),
      bars.map(([, volume]) => volume),
    ],
  );
}

interface Row {
  id: number;
  symbol: string;
  date: string;
  at: number;
}

/** One snapshot row a clock of `date`, all holding `ratio`. */
async function addRows(
  symbol: string,
  date: string,
  clocks: string[],
  ratio: string | null,
  tradeDate = date,
): Promise<Row[]> {
  const ats = clocks.map((clock) => et(date, clock));
  const rows = await db.query<{ id: number }>(
    `INSERT INTO futures_snapshots
       (trade_date, ts, symbol, price, change_1h_pct, change_day_pct, volume_ratio)
     SELECT $1::date, t.ts, $2, 100, 0.5, -0.25, $4::numeric
       FROM unnest($3::timestamptz[]) AS t(ts)
     RETURNING id`,
    [tradeDate, symbol, ats.map(iso), ratio],
  );
  return rows.rows.map((r, i) => ({ id: r.id, symbol, date, at: ats[i]! }));
}

/** The one row of a clock. */
async function addRow(
  symbol: string,
  date: string,
  clock: string,
  ratio: string | null,
  tradeDate = date,
): Promise<number> {
  const [row] = await addRows(symbol, date, [clock], ratio, tradeDate);
  return row!.id;
}

async function addFrontMonth(
  product: string,
  rows: Array<[string, string]>,
): Promise<void> {
  for (const [date, contract] of rows) {
    await db.query(
      `INSERT INTO futures_front_month (product, trade_date, contract, source)
       VALUES ($1, $2::date, $3, 'live')`,
      [product, date, contract],
    );
  }
}

/** The table as text, id order: every column. */
async function table(): Promise<Array<Record<string, unknown>>> {
  return (
    await db.query<Record<string, unknown>>(
      `SELECT id, trade_date::text AS trade_date, ts::text AS ts, symbol,
              price::text AS price, change_1h_pct::text AS change_1h_pct,
              change_day_pct::text AS change_day_pct,
              volume_ratio::text AS volume_ratio
         FROM futures_snapshots ORDER BY id`,
    )
  ).rows;
}

/** `volume_ratio` by row id. */
async function ratios(): Promise<Map<number, string | null>> {
  return new Map(
    (await table()).map((r) => [
      r.id as number,
      r.volume_ratio as string | null,
    ]),
  );
}

/** The sessions of the tool's first base and the days after it. */
const SINCE_JULY_28 = [
  '2026-07-28',
  '2026-07-29',
  '2026-07-30',
  '2026-07-31',
  '2026-08-03',
  '2026-08-04',
  '2026-08-05',
  '2026-08-06',
  '2026-08-07',
  '2026-08-10',
  '2026-08-11',
  '2026-08-12',
  '2026-08-13',
  '2026-08-14',
  '2026-08-17',
  '2026-08-18',
  '2026-08-19',
  '2026-08-20',
  '2026-08-21',
  '2026-08-24',
  '2026-08-25',
  '2026-08-26',
  '2026-08-27',
  '2026-08-28',
  '2026-08-31',
  '2026-09-01',
  '2026-09-02',
  '2026-09-03',
  '2026-09-04',
  '2026-09-08',
  '2026-09-09',
  '2026-09-10',
  '2026-09-11',
  '2026-09-14',
  '2026-09-15',
  '2026-09-16',
  '2026-09-17',
  '2026-09-18',
];

const through = (last: string): string[] =>
  SINCE_JULY_28.filter((date) => date <= last);

/** A flat cash session of 100 a minute on each date. */
async function flatSessions(
  symbol: string,
  dates: string[],
  odd: Record<string, Bars> = {},
): Promise<void> {
  for (const date of dates) {
    await addBars(symbol, date, odd[date] ?? minutes(0, 389, 100));
  }
}

// ── Running the tool ────────────────────────────────────────

const path = (name: string): string => {
  counter += 1;
  return join(dir, `${counter}-${name}`);
};

const dryRun = (before = BEFORE): Promise<DryRunResult> =>
  runDryRun({ before, planOut: path('plan.json') });

const planned = (plan: Plan): Map<number, string | null> =>
  new Map(
    Object.values(plan.roots)
      .flat()
      .map(([id, , after]) => [id, after]),
  );

const rootOf = (result: DryRunResult, symbol: FuturesSymbol) =>
  result.roots.find((r) => r.symbol === symbol)!;

/** What the app itself answers for a row's moment. */
async function appRatio(row: Row): Promise<number | null> {
  const got = await computeSnapshot(
    row.symbol as FuturesSymbol,
    row.date,
    new Date(row.at),
  );
  return got.kind === 'fresh' ? got.snapshot.volumeRatio : null;
}

// ── Parity with the app ─────────────────────────────────────

/** 32 sessions over a holiday (11-26), an early close and a clock change. */
const PARITY = [
  '2026-10-19',
  '2026-10-20',
  '2026-10-21',
  '2026-10-22',
  '2026-10-23',
  '2026-10-26',
  '2026-10-27',
  '2026-10-28',
  '2026-10-29',
  '2026-10-30',
  '2026-11-02',
  '2026-11-03',
  '2026-11-04',
  '2026-11-05',
  '2026-11-06',
  '2026-11-09',
  '2026-11-10',
  '2026-11-11',
  '2026-11-12',
  '2026-11-13',
  '2026-11-16',
  '2026-11-17',
  '2026-11-18',
  '2026-11-19',
  '2026-11-20',
  '2026-11-23',
  '2026-11-24',
  '2026-11-25',
  '2026-11-27',
  '2026-11-30',
  '2026-12-01',
  '2026-12-02',
];

/** Minutes after the open with no bar, both ends included. */
const HOLES: Record<string, [number, number]> = {
  // A quiet minute.
  'ES 2026-11-16': [100, 100],
  // A hole in a session that is later part of the base.
  'ES 2026-11-17': [200, 260],
  // The feed down from the open.
  'ES 2026-11-18': [0, 149],
  // A stale stretch.
  'ES 2026-11-19': [120, 159],
  'NQ 2026-11-24': [60, 64],
  // Ten and eleven minutes: 90% and 89% of the first hundred have a bar.
  'ES 2026-11-20': [40, 49],
  'NQ 2026-11-20': [40, 50],
};

/** The edges of two of the app's limits, as [symbol, date, ET clock]. */
const EDGES: Array<[string, string, string]> = [
  // The newest bar is minute 119: exactly 15 minutes old, then 1 s older.
  ['ES', '2026-11-19', '11:44:00'],
  ['ES', '2026-11-19', '11:44:01'],
  // 100 minutes so far: 90 of them with a bar, then 89.
  ['ES', '2026-11-20', '11:10'],
  ['NQ', '2026-11-20', '11:10'],
];

/** Volumes that differ by day and minute. NQ's opening minute is empty. */
const VOLUME: Record<string, (day: number, minute: number) => number> = {
  ES: (day, minute) => 100 + ((minute * 7 + day * 13) % 50),
  NQ: (day, minute) => (minute === 0 ? 0 : 60 + ((minute * 11 + day * 3) % 40)),
};

async function seedParity(): Promise<void> {
  for (const symbol of ['ES', 'NQ']) {
    for (const [day, date] of PARITY.entries()) {
      const hole = HOLES[`${symbol} ${date}`];
      const last = date === '2026-11-27' ? 254 : 389;
      const cash = minutes(0, last, (m) => VOLUME[symbol]!(day, m)).filter(
        ([m]) => !hole || m < hole[0] || m > hole[1],
      );
      // A pre-market bar, and an hour of bars from 18:00 ET.
      await addBars(symbol, date, [
        [-30, 5000],
        ...cash,
        ...minutes(510, 569, 40),
      ]);
    }
  }
}

const CLOCKS = [
  '00:30',
  '08:00',
  '09:10',
  '09:30:30',
  '09:31',
  '09:45:30',
  '10:00',
  '11:31',
  '12:00',
  '12:20',
  '12:30',
  '13:00',
  '13:30',
  '15:00',
  '15:59:30',
  '16:00',
  '16:10',
  '16:20',
  '18:30',
  '19:05',
  '23:30',
];

const MOMENT_DATES = [
  // 4 sessions before it, then 9, then 10.
  '2026-10-23',
  '2026-10-30',
  '2026-11-02',
  '2026-11-06',
  '2026-11-16',
  '2026-11-18',
  '2026-11-19',
  '2026-11-20',
  '2026-11-27',
  '2026-12-02',
];

describe('parity with computeSnapshot', () => {
  it("gives the app's value for every moment, and each NULL for a reason", async () => {
    await seedParity();
    const rows: Row[] = [];
    for (const symbol of ['ES', 'NQ']) {
      // No stored value is 99, so every row is planned.
      for (const date of MOMENT_DATES) {
        rows.push(...(await addRows(symbol, date, CLOCKS, '99.0000')));
      }
      // A holiday, a Saturday and a Sunday evening.
      rows.push(
        ...(await addRows(symbol, '2026-11-26', ['12:00'], '99.0000')),
        ...(await addRows(symbol, '2026-11-28', ['12:00'], '99.0000')),
        ...(await addRows(symbol, '2026-11-29', ['19:00'], '99.0000')),
      );
    }
    const edges: Row[] = [];
    for (const [symbol, date, clock] of EDGES) {
      edges.push(...(await addRows(symbol, date, [clock], '99.0000')));
    }
    rows.push(...edges);

    const result = await dryRun();

    const after = planned(result.plan);
    expect(after.size).toBe(rows.length);
    // Each edge is on the side its note says.
    expect(edges.map((row) => after.get(row.id) !== null)).toEqual([
      true,
      false,
      true,
      false,
    ]);
    let compared = 0;
    for (const row of rows) {
      const app = await appRatio(row);
      const label = `${row.symbol} ${iso(row.at)}`;
      const mine = after.get(row.id);
      if (app === null) expect(mine, label).toBeNull();
      else {
        expect(Number(mine), label).toBeCloseTo(app, 4);
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(100);
    const es = rootOf(result, 'ES').toNull;
    const nq = rootOf(result, 'NQ').toNull;
    for (const reason of [
      'not a trading day',
      'no bar yet',
      'stale bar',
      'fewer than 10 sessions',
      'an average of 0',
      "under 90% of today's bars",
    ] as const) {
      expect(es[reason] + nq[reason], reason).toBeGreaterThan(0);
    }
  });

  it('rounds to four decimals as Postgres does', async () => {
    const values = [
      1.00005,
      0.12345,
      2.5,
      1 / 3,
      2 / 3,
      10 / 11,
      1e-7,
      123.456789,
      0.99995,
      1.23455,
      // Binary just under the half: toFixed would differ from the column.
      2.00005,
      0.50005,
      8.00005,
    ];
    for (const value of values) {
      const stored = await db.query<{ ratio: string }>(
        `SELECT ($1::text)::numeric(8,4)::text AS ratio`,
        [String(value)],
      );
      expect(asStored(value), String(value)).toBe(stored.rows[0]!.ratio);
    }
  });
});

// ── The cut-off ─────────────────────────────────────────────

describe('the cut-off at trade date 2026-08-25', () => {
  it('blanks the last row of 08-24 though its bars give a ratio, and fills 08-25 from 9:31 ET', async () => {
    const rows: Record<string, Row[]> = {};
    for (const symbol of ['ES', 'NQ']) {
      await flatSessions(symbol, through('2026-08-25'), {
        '2026-08-25': minutes(0, 389, 250),
      });
      rows[symbol] = [
        ...(await addRows(
          symbol,
          '2026-08-24',
          ['10:00', '15:59:30'],
          '0.5000',
        )),
        ...(await addRows(
          symbol,
          '2026-08-25',
          ['09:30:59', '09:31'],
          '0.5000',
        )),
      ];
    }

    const result = await dryRun();

    const after = planned(result.plan);
    for (const symbol of ['ES', 'NQ'] as const) {
      const [, last24, early25, first25] = rows[symbol]!;
      expect(rows[symbol]!.map((r) => after.get(r.id))).toEqual([
        null,
        null,
        null,
        '2.5000',
      ]);
      expect(await appRatio(last24!)).toBe(1);
      expect(await appRatio(early25!)).toBeNull();
      expect(await appRatio(first25!)).toBe(2.5);
      expect(rootOf(result, symbol).toNull).toMatchObject({
        'before 08-25': 2,
        'no bar yet': 1,
      });
    }
  });
});

// ── The dry run ─────────────────────────────────────────────

/** Bars to 08-27 and a row of each kind of change. */
async function seedSmall() {
  await flatSessions('ES', through('2026-08-27'));
  const ids = {
    before: await addRow('ES', '2026-08-10', '10:00', '0.5000'),
    changed: await addRow('ES', '2026-08-27', '10:00', '0.2500'),
    preOpen: await addRow('ES', '2026-08-27', '08:00', '0.1000'),
    filled: await addRow('ES', '2026-08-27', '12:00', null),
    right: await addRow('ES', '2026-08-27', '13:00', '1.0000'),
    saturday: await addRow('ES', '2026-08-29', '12:00', '0.3000'),
  };
  return ids;
}

describe('the dry run', () => {
  it('writes the changed rows to the plan and nothing to the table', async () => {
    const ids = await seedSmall();
    const stored = await table();

    const result = await dryRun();

    expect(await table()).toEqual(stored);
    const plan = {
      database: DATABASE,
      before: BEFORE,
      roots: {
        ES: [
          [ids.before, '0.5000', null],
          [ids.changed, '0.2500', '1.0000'],
          [ids.preOpen, '0.1000', null],
          [ids.filled, null, '1.0000'],
          [ids.saturday, '0.3000', null],
        ],
        NQ: [],
        ZN: [],
        RTY: [],
        CL: [],
        GC: [],
      },
    };
    expect(result.plan).toEqual(plan);
    const onDisk = readFileSync(result.planFile, 'utf8');
    expect(JSON.parse(onDisk)).toEqual(plan);
    expect(onDisk).not.toContain('pw-secret');
    expect(result.database).toBe(DATABASE);
    expect(rootOf(result, 'ES')).toMatchObject({
      read: 6,
      changed: 1,
      fromNull: 1,
      unchanged: 1,
      toNull: {
        'before 08-25': 1,
        'no bar yet': 1,
        'not a trading day': 1,
      },
    });
  });

  it('refuses to overwrite a plan file', async () => {
    await seedSmall();
    const planOut = path('plan.json');
    writeFileSync(planOut, '{"keep":"me"}');

    await expect(runDryRun({ before: BEFORE, planOut })).rejects.toThrow(
      /Refusing to overwrite/,
    );

    expect(readFileSync(planOut, 'utf8')).toBe('{"keep":"me"}');
  });

  it('fails on a sampled row that differs from the app, and leaves no plan file', async () => {
    const ids = await seedSmall();
    // The bars change between the tool's read and the app's.
    hook = {
      match: 'ORDER BY ts DESC LIMIT 1',
      run: () =>
        db.query(`UPDATE futures_bars SET volume = volume * 3 WHERE ts >= $1`, [
          iso(et('2026-08-27', '09:30')),
        ]),
    };
    const planOut = path('plan.json');

    await expect(runDryRun({ before: BEFORE, planOut })).rejects.toThrow(
      new RegExp(
        `check against computeSnapshot failed[\\s\\S]*id ${ids.changed} ES .*the tool gives 1.0000, the app 3.0000`,
      ),
    );

    expect(existsSync(planOut)).toBe(false);
  });

  it('checks the ratios it gives and the NULLs after the open, 15 and 5 a root', async () => {
    await flatSessions('ES', through('2026-08-27'));
    const forty = Array.from({ length: 40 }, (_, i) => `10:${pad(i)}`);
    await addRows('ES', '2026-08-27', forty, null);
    // An hour and more after the last bar: NULL after the open.
    await addRows(
      'ES',
      '2026-08-27',
      Array.from({ length: 10 }, (_, i) => `17:${pad(i)}`),
      '1.0000',
    );

    const result = await dryRun();

    expect(result.checked).toBe(20);
  });

  it('samples a NULL only from the open of a day with a session', async () => {
    await flatSessions('ES', through('2026-08-27'));
    const forty = Array.from({ length: 40 }, (_, i) => `10:${pad(i)}`);
    await addRows('ES', '2026-08-27', forty, null);
    // 00:30 ET is 23:30 CT the evening before: late in the day on a CT clock.
    await addRows('ES', '2026-08-27', ['00:30', '08:00'], '1.0000');
    await addRows('ES', '2026-08-29', ['12:00'], '1.0000');

    expect((await dryRun()).checked).toBe(15);

    // At the open itself there is no bar yet, and that NULL is a sample.
    await addRows('ES', '2026-08-27', ['09:30'], '1.0000');
    expect((await dryRun()).checked).toBe(16);
  });

  it('rejects when a query of the check does, and leaves no plan file', async () => {
    await seedSmall();
    const lost = new Error('connection lost');
    // Only `computeSnapshot` asks for the newest bar this way.
    failWhen = (text) =>
      text.includes('ORDER BY ts DESC LIMIT 1') ? lost : null;
    const planOut = path('plan.json');

    await expect(runDryRun({ before: BEFORE, planOut })).rejects.toBe(lost);

    expect(existsSync(planOut)).toBe(false);
  });

  it('runs with --before ahead of the first trade date', async () => {
    // Thin on both sides of --before.
    await flatSessions('ES', through('2026-08-24'), {
      '2026-07-29': minutes(0, 389, 40),
      '2026-08-06': minutes(0, 389, 40),
    });
    const id = await addRow('ES', '2026-08-03', '10:00', '0.5000');

    const result = await dryRun(iso(et('2026-08-04', '16:00')));

    expect([...planned(result.plan)]).toEqual([[id, null]]);
    // Only sessions before its date are listed, set against all 20.
    expect(rootOf(result, 'ES').baseSessions).toEqual([
      { date: '2026-07-29', bars: 390, share: 0.4 },
    ]);
  });

  it('stops on a bar that is not on a whole minute, with no plan file', async () => {
    await seedSmall();
    await db.query(
      `INSERT INTO futures_bars (symbol, ts, open, high, low, close, volume)
       VALUES ('ES', $1, 100, 100, 100, 100, 1)`,
      [iso(et('2026-08-27', '10:00:30'))],
    );
    const planOut = path('plan.json');

    await expect(runDryRun({ before: BEFORE, planOut })).rejects.toThrow(
      'futures_bars ES 2026-08-27T14:00:30.000Z is not on a whole minute',
    );

    expect(existsSync(planOut)).toBe(false);
  });

  it('leaves out rows at or after --before and rows of other symbols, and counts those', async () => {
    await flatSessions('ES', through('2026-08-27'));
    const inside = await addRow('ES', '2026-08-27', '11:00', '0.5000');
    await addRows('ES', '2026-08-27', ['12:00', '13:00'], '0.5000');
    await addRow('DX', '2026-08-27', '11:00', '0.5000');
    await addRow('DX', '2026-08-27', '11:05', null);
    await addRow('VX1', '2026-08-27', '11:00', null);
    await addRow('DX', '2026-08-27', '12:00', '0.5000');

    const result = await dryRun(iso(et('2026-08-27', '12:00')));

    expect([...planned(result.plan).keys()]).toEqual([inside]);
    expect(rootOf(result, 'ES').read).toBe(1);
    expect(result.others).toEqual([
      { symbol: 'DX', rows: 2, withRatio: 1 },
      { symbol: 'VX1', rows: 1, withRatio: 0 },
    ]);
  });

  it('reads every row, past one page of 10,000', async () => {
    await db.exec(
      `INSERT INTO futures_snapshots (trade_date, ts, symbol, price, volume_ratio)
       SELECT '2026-08-10',
              '2026-08-10T14:00:00Z'::timestamptz + n * interval '1 second',
              'ES', 100, 0.5
         FROM generate_series(1, 10001) AS n`,
    );

    const result = await dryRun();

    expect(rootOf(result, 'ES').read).toBe(10_001);
    expect(planned(result.plan).size).toBe(10_001);
  });

  it('lists the base sessions with a hole or thin volume, and the roll days', async () => {
    await flatSessions('ES', through('2026-09-18'), {
      // The first base session of all, with thin volume.
      '2026-07-28': minutes(0, 389, 40),
      // Bars in exactly 90% of the minutes: not a hole.
      '2026-08-05': minutes(0, 350, 100),
      // One minute fewer, and no thin volume.
      '2026-09-01': minutes(0, 349, 200),
      // Exactly half the median: not thin.
      '2026-09-02': minutes(0, 389, 50),
      // Under half, whatever its evening traded.
      '2026-09-03': [...minutes(0, 389, 49), ...minutes(510, 569, 9000)],
      // The session before the contract changes.
      '2026-09-14': minutes(0, 389, 20),
    });
    await addFrontMonth('ES', [
      // Before 08-25: not read.
      ['2026-08-21', 'ESM6'],
      ['2026-08-24', 'ESU6'],
      ['2026-09-04', 'ESU6'],
      // A holiday's row is no session.
      ['2026-09-07', 'ESM6'],
      ['2026-09-08', 'ESU6'],
      ['2026-09-14', 'ESU6'],
      ['2026-09-15', 'ESZ6'],
      // A change after --before is not listed.
      ['2026-09-21', 'ESZ6'],
      ['2026-09-22', 'ESH7'],
    ]);
    // A root with no bars: the roll is listed, with no share.
    await addFrontMonth('ZN', [
      ['2026-08-27', 'ZNU6'],
      ['2026-08-28', 'ZNZ6'],
    ]);
    const wrong = await addRow('ES', '2026-08-27', '10:00', null, '2026-08-26');

    const result = await dryRun('2026-09-18T22:00:00.000Z');

    const es = rootOf(result, 'ES');
    expect(es.baseSessions).toEqual([
      { date: '2026-07-28', bars: 390, share: 0.4 },
      { date: '2026-09-01', bars: 350, share: (350 * 200) / 39_000 },
      { date: '2026-09-03', bars: 390, share: 0.49 },
      { date: '2026-09-14', bars: 390, share: 0.2 },
    ]);
    expect(es.rolls).toEqual([
      { date: '2026-09-14', from: 'ESU6', to: 'ESZ6', share: 0.2 },
    ]);
    expect(es.wrongDates).toEqual({
      rows: 1,
      first: [`id ${wrong}: trade_date 2026-08-26, ts on ET date 2026-08-27`],
    });
    expect(rootOf(result, 'ZN').rolls).toEqual([
      { date: '2026-08-27', from: 'ZNU6', to: 'ZNZ6', share: null },
    ]);
  });

  it('gives the monthly median of the 08:45 to 15:00 CT rows and the three largest ratios', async () => {
    await flatSessions('ES', through('2026-09-01'), {
      // A busy opening minute: high ratios early, near 1 by the close.
      '2026-08-27': [[0, 1000], ...minutes(1, 389, 100)],
    });
    // Seeded out of size order, with the smallest ratios first.
    // 15:01 CT is outside the median's window; 15:00, 08:45 and 09:00 CT are
    // inside it.
    await addRows('ES', '2026-08-27', ['16:01'], null);
    await addRows('ES', '2026-08-27', ['16:00', '09:45', '10:00'], null);
    // 08:31 CT: the largest, and outside the window.
    await addRows('ES', '2026-08-27', ['09:31'], null);
    await addRows('ES', '2026-09-01', ['11:00', '12:00'], null);

    const result = await dryRun();

    const es = rootOf(result, 'ES');
    expect(es.months).toEqual([
      { month: '2026-08', rows: 3, median: 3900 / 3000 },
      // An even count: halfway between the two.
      { month: '2026-09', rows: 2, median: (9000 / 9045 + 15000 / 15045) / 2 },
    ]);
    expect(es.largest).toEqual([
      { ratio: 10, at: et('2026-08-27', '09:31') },
      { ratio: 2400 / 1500, at: et('2026-08-27', '09:45') },
      { ratio: 3900 / 3000, at: et('2026-08-27', '10:00') },
    ]);
  });

  it('prints the counts, the lists and the check', async () => {
    await seedSmall();
    await addRow('DX', '2026-08-27', '11:00', '0.5000');

    const text = formatDryRun(await dryRun());

    expect(text).toContain('Plan file: ');
    expect(text).toContain(
      '5 rows would change (rows before 2026-12-31T20:00:00.000Z).',
    );
    expect(text).toContain('ES: 6 rows read');
    expect(text).toContain('value changed 1; NULL to value 1; unchanged 1');
    expect(text).toContain(
      'value to NULL 3: before 08-25 1, not a trading day 1, no bar yet 1,',
    );
    expect(text).toContain(
      'Rows of other symbols, left alone: DX 1 (1 with a ratio)',
    );
    expect(text).toContain(
      'Checked against computeSnapshot: 3 rows, all agree.',
    );
    expect(text).toContain('2026-08 1.00 (3 rows)');
    expect(text).toContain('1.0000 at 2026-08-27 09:00 CT');
  });

  it('refuses a plan path inside a worktree, before any query', async () => {
    await seedSmall();
    const planOut = join(dir, '.worktrees', 'topic', 'plan.json');

    await expect(runDryRun({ before: BEFORE, planOut })).rejects.toThrow(
      /\.worktrees/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(existsSync(planOut)).toBe(false);
  });
});

// ── Apply and undo ──────────────────────────────────────────

describe('apply', () => {
  it('writes the planned values to volume_ratio and nothing else', async () => {
    await seedSmall();
    const stored = await table();
    const { planFile, plan } = await dryRun();

    const result = await runApply(planFile);

    expect(result).toEqual({
      database: DATABASE,
      mode: 'apply',
      planned: 5,
      atTarget: 5,
      atSource: 0,
      neither: 0,
      named: [],
    });
    const after = planned(plan);
    expect(await table()).toEqual(
      stored.map((row) =>
        after.has(row.id as number)
          ? { ...row, volume_ratio: after.get(row.id as number) }
          : row,
      ),
    );
    expect(formatWrite(result)).toContain('now at the new value: 5');
  });

  it('leaves a row changed or deleted since the plan, and says so', async () => {
    const ids = await seedSmall();
    const { planFile } = await dryRun();
    await db.query(
      `UPDATE futures_snapshots SET volume_ratio = 7 WHERE id = $1`,
      [ids.changed],
    );
    await db.query(`DELETE FROM futures_snapshots WHERE id = $1`, [ids.before]);

    const result = await runApply(planFile);

    expect(result).toMatchObject({
      planned: 5,
      atTarget: 3,
      atSource: 0,
      neither: 2,
      named: [
        `id ${ids.before} (no such row)`,
        `id ${ids.changed} (holds 7.0000)`,
      ],
    });
    expect((await ratios()).get(ids.changed)).toBe('7.0000');
  });

  it('counts a row still at its old value as not applied', async () => {
    const ids = await seedSmall();
    const { planFile } = await dryRun();
    // Reverted between the write and the read-back.
    hook = {
      match: 'SELECT id, volume_ratio::text',
      run: () =>
        db.query(
          `UPDATE futures_snapshots SET volume_ratio = 0.25 WHERE id = $1`,
          [ids.changed],
        ),
    };

    const result = await runApply(planFile);

    expect(result).toMatchObject({ atTarget: 4, atSource: 1, neither: 0 });
    expect(result.named).toEqual([`id ${ids.changed} (holds 0.2500)`]);
  });

  it('changes nothing on a second run', async () => {
    await seedSmall();
    const { planFile } = await dryRun();
    await runApply(planFile);
    const once = await table();

    const again = await runApply(planFile);

    expect(again).toMatchObject({ planned: 5, atTarget: 5, neither: 0 });
    expect(await table()).toEqual(once);
  });

  it('stops at a failed batch, and the next run finishes the rest', async () => {
    const clocks = Array.from(
      { length: 600 },
      (_, i) => `10:${pad(Math.floor(i / 60))}:${pad(i % 60)}`,
    );
    for (const symbol of ['ES', 'NQ']) {
      await addRows(symbol, '2026-08-10', clocks, '0.5000');
    }
    const { planFile } = await dryRun();
    let writes = 0;
    failWhen = (text) => {
      if (!text.includes('UPDATE futures_snapshots')) return null;
      writes += 1;
      return writes === 2 ? new Error('connection lost') : null;
    };

    await expect(runApply(planFile)).rejects.toThrow(
      /connection lost\. Stopped at batch 2 of 3.*Run --apply again/,
    );

    const held = [...(await ratios()).values()];
    expect(held.filter((v) => v === null)).toHaveLength(500);
    expect(held.filter((v) => v === '0.5000')).toHaveLength(700);

    failWhen = null;
    const rest = await runApply(planFile);

    expect(rest).toMatchObject({ planned: 1200, atTarget: 1200 });
    expect([...(await ratios()).values()].every((v) => v === null)).toBe(true);
  });

  it.each([
    ['apply', runApply],
    ['undo', runUndo],
  ])(
    'says so when the read-back of --%s fails after every batch',
    async (mode, run) => {
      await seedSmall();
      const { planFile } = await dryRun();
      if (mode === 'undo') await runApply(planFile);
      const lost = new Error('connection lost');
      failWhen = (text) =>
        text.includes('SELECT id, volume_ratio::text') ? lost : null;

      const failed = run(planFile);

      await expect(failed).rejects.toThrow(
        `connection lost. Every batch was written, but reading the rows back failed. Run --${mode} again`,
      );
      await expect(failed).rejects.toHaveProperty('cause', lost);
      failWhen = null;
      await expect(run(planFile)).resolves.toMatchObject({
        planned: 5,
        atTarget: 5,
      });
    },
  );

  it('is followed by a dry run that plans nothing', async () => {
    await seedSmall();
    const { planFile } = await dryRun();
    await runApply(planFile);

    const again = await dryRun();

    expect(planned(again.plan).size).toBe(0);
  });
});

describe('undo', () => {
  it('puts every value back, NULLs included', async () => {
    await seedSmall();
    const stored = await table();
    const { planFile } = await dryRun();
    await runApply(planFile);
    expect(await table()).not.toEqual(stored);

    const result = await runUndo(planFile);

    expect(result).toMatchObject({ mode: 'undo', planned: 5, atTarget: 5 });
    expect(await table()).toEqual(stored);
    expect(formatWrite(result)).toContain('now back at the old value: 5');
  });
});

// ── Refusals ────────────────────────────────────────────────

describe('refusals, in every mode, before any query', () => {
  /** A plan file of the small table, written while the tool may run. */
  async function planFileOfSmall(): Promise<string> {
    await seedSmall();
    const { planFile } = await dryRun();
    getDbSpy.mockClear();
    return planFile;
  }

  /** `allowNight` unset is passed on as unset: the modes' own default rules. */
  async function allRefuse(
    planFile: string,
    why: RegExp,
    allowNight?: boolean,
  ): Promise<void> {
    const stored = await table();
    const planOut = path('plan.json');
    await expect(
      runDryRun({ before: BEFORE, planOut, allowNight }),
    ).rejects.toThrow(why);
    await expect(runApply(planFile, allowNight)).rejects.toThrow(why);
    await expect(runUndo(planFile, allowNight)).rejects.toThrow(why);
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(existsSync(planOut)).toBe(false);
    expect(await table()).toEqual(stored);
  }

  it.each([
    ['04:59 CT', '2026-12-31T10:59:00Z', /18:00 and 05:00 CT/],
    ['18:00 CT', '2027-01-01T00:00:00Z', /18:00 and 05:00 CT/],
    ['10:00 CT on a trading day', '2026-12-31T16:00:00Z', /08:15–15:30 CT/],
  ])('refuses at %s', async (_when, instant, why) => {
    const planFile = await planFileOfSmall();
    vi.setSystemTime(new Date(instant));

    await allRefuse(planFile, why);
  });

  it('runs each mode at 02:00 CT with --allow-night, and none without it', async () => {
    const planFile = await planFileOfSmall();
    // Thursday 2026-12-31 02:00 CST.
    vi.setSystemTime(new Date('2026-12-31T08:00:00Z'));
    await allRefuse(planFile, /pass --allow-night/);

    const night = await runDryRun({
      before: BEFORE,
      planOut: path('plan.json'),
      allowNight: true,
    });

    expect(planned(night.plan).size).toBe(5);
    await expect(runApply(night.planFile, true)).resolves.toMatchObject({
      atTarget: 5,
    });
    await expect(runUndo(night.planFile, true)).resolves.toMatchObject({
      atTarget: 5,
    });
  });

  it('refuses at 10:00 CT on a trading day with --allow-night too', async () => {
    const planFile = await planFileOfSmall();
    vi.setSystemTime(new Date('2026-12-31T16:00:00Z'));

    await allRefuse(planFile, /08:15–15:30 CT/, true);
  });

  it('refuses a DATABASE_URL that names no database', async () => {
    const planFile = await planFileOfSmall();
    delete process.env.DATABASE_URL;

    await allRefuse(planFile, /DATABASE_URL is missing/);
  });

  it('refuses a plan written for another database', async () => {
    const planFile = await planFileOfSmall();
    process.env.DATABASE_URL = OTHER_URL;

    await expect(runApply(planFile)).rejects.toThrow(
      /was written for the database ep-test.neon.tech\/neondb/,
    );
    await expect(runUndo(planFile)).rejects.toThrow(
      /was written for the database ep-test.neon.tech\/neondb/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses a file that is not a plan', async () => {
    const planFile = path('plan.json');
    writeFileSync(planFile, '{"database":"x","roots":{}}');

    await expect(runApply(planFile)).rejects.toThrow(
      /is not a dry-run plan this script wrote/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('runs on a Saturday morning, when no session is on', async () => {
    const planFile = await planFileOfSmall();
    vi.setSystemTime(new Date('2026-12-26T16:00:00Z'));

    await expect(runApply(planFile)).resolves.toMatchObject({ atTarget: 5 });
  });
});
