// @vitest-environment node

/**
 * scripts/_lib/strike-iv-half-day.ts, run for real against pglite (Postgres in
 * WASM): strike_iv_snapshots comes from the real migration (#83) plus its unique
 * key, the page query, the UPDATE ... FROM unnest and the DELETE run as SQL, and
 * the rows are read back. A mocked sql could only match their text. The session
 * runs in Asia/Tokyo, not Neon's UTC: nothing may depend on the session zone.
 *
 * The fixtures price real options and store the IV the old cron would have (see
 * strike-iv-half-day-test-helpers.ts), so a corrected row is checked against
 * what the fixed cron stores for the same quote.
 */

import { PGlite } from '@electric-sql/pglite';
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
  type MockInstance,
} from 'vitest';

const h = vi.hoisted(() => ({
  getDb: vi.fn(),
  // Runs `fn` once, with no backoff: the retry itself is db.ts's, and tested
  // there. The calls are recorded so a read that skips the wrapper shows.
  withDbRetry: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => fn()),
}));

vi.mock('../../api/_lib/db.js', () => ({
  getDb: h.getDb,
  withDbRetry: h.withDbRetry,
}));

import { applyMigration } from '../../api/__tests__/pglite-migrations';
import {
  STRIKE_IV_MIN_T_MS,
  STRIKE_IV_YEAR_MS,
} from '../../api/_lib/strike-iv-time.js';
import { impliedVolatility } from '../../src/utils/black-scholes.js';
import {
  CHRISTMAS_EVE,
  HALF_DAY,
  at1127,
  expiringRun,
  seedRun,
  type RunOptions,
  type SeedRow,
} from './strike-iv-half-day-test-helpers.js';
import { runStrikeIvHalfDay } from './strike-iv-half-day.js';

let pg: PGlite;
let dir: string;
let rollback: string;
let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;
const originalDatabaseUrl = process.env.DATABASE_URL;

/** A Saturday 08:00 CT: outside the guard's window, after both half days. */
const SATURDAY = new Date('2026-12-26T14:00:00Z');
/** A Wednesday 12:00 CT: inside it. */
const INSIDE_WINDOW = new Date('2026-12-16T18:00:00Z');

// ── What the fake connection sees and does ──────────────────────────────────

interface Hooks {
  /** Runs before write statement `n` (1-based) is sent. */
  beforeWrite?: (n: number) => Promise<void> | void;
  /** Runs after write statement `n` ran. */
  afterWrite?: (n: number) => Promise<void> | void;
  /** Write statement `n` rejects instead of running. */
  failWrite?: number;
  /** A page read for this ticker rejects. */
  failPageFor?: string;
}

let hooks: Hooks;
/** The write statements that ran, in order. */
let writes: Array<{ kind: 'UPDATE' | 'DELETE'; rows: number }>;
/** The ticker of every page read, in order. */
let pageReads: string[];

beforeAll(async () => {
  pg = await PGlite.create();
  await applyMigration(pg, 83); // strike_iv_snapshots and its two indexes
  await pg.exec(`
    CREATE UNIQUE INDEX uniq_strike_iv_snapshots_key
      ON strike_iv_snapshots (ticker, strike, side, expiry, ts)
  `);
  await pg.query(`SET TIME ZONE 'Asia/Tokyo'`);
}, 60_000);

afterAll(async () => {
  await pg.close();
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

beforeEach(async () => {
  await pg.exec('TRUNCATE strike_iv_snapshots RESTART IDENTITY');
  dir = mkdtempSync(join(tmpdir(), 'strike-iv-half-day-'));
  rollback = join(dir, 'rollback.jsonl');
  process.env.DATABASE_URL = 'postgres://test.invalid/db';
  hooks = {};
  writes = [];
  pageReads = [];
  h.getDb.mockReset();
  h.getDb.mockReturnValue({
    query: async (text: string, params: unknown[] = []) => {
      const write = /^\s*(UPDATE|DELETE)\b/.exec(text)?.[1] as
        'UPDATE' | 'DELETE' | undefined;
      if (write == null) {
        if (hooks.failPageFor === params[0]) throw new Error('connection lost');
        pageReads.push(String(params[0]));
        return (await pg.query(text, params)).rows;
      }
      const n = writes.length + 1;
      await hooks.beforeWrite?.(n);
      if (hooks.failWrite === n) throw new Error('connection reset');
      const rows = (await pg.query(text, params)).rows;
      writes.push({ kind: write, rows: rows.length });
      await hooks.afterWrite?.(n);
      return rows;
    },
  });
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(SATURDAY);
});

afterEach(() => {
  vi.useRealTimers();
  log.mockRestore();
  error.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const dryRun = (...flags: string[]): Promise<number> =>
  runStrikeIvHalfDay(flags);
const apply = (...flags: string[]): Promise<number> =>
  runStrikeIvHalfDay(['--apply', '--rollback-file', rollback, ...flags]);

const lines = (spy: MockInstance): string =>
  spy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');

// ── The table ───────────────────────────────────────────────────────────────

async function seed(rows: SeedRow[]): Promise<void> {
  await pg.query(
    `INSERT INTO strike_iv_snapshots
       (ticker, strike, side, expiry, spot, iv_mid, iv_bid, iv_ask, mid_price, oi, volume, ts)
     SELECT * FROM unnest(
       $1::text[], $2::numeric[], $3::text[], $4::date[], $5::numeric[],
       $6::numeric[], $7::numeric[], $8::numeric[], $9::numeric[],
       $10::int[], $11::int[], $12::timestamptz[])`,
    [
      rows.map((r) => r.ticker),
      rows.map((r) => r.strike),
      rows.map((r) => r.side),
      rows.map((r) => r.expiry),
      rows.map((r) => r.spot),
      rows.map((r) => r.ivMid),
      rows.map((r) => r.ivBid),
      rows.map((r) => r.ivAsk),
      rows.map((r) => r.midPrice),
      rows.map((r) => r.oi),
      rows.map((r) => r.volume),
      rows.map((r) => r.ts),
    ],
  );
}

interface Stored {
  id: string;
  ticker: string;
  strike: string;
  side: string;
  expiry: string;
  iv_mid: string | null;
  iv_bid: string | null;
  iv_ask: string | null;
  ts: string;
}

const table = async (): Promise<Stored[]> =>
  (
    await pg.query<Stored>(
      `SELECT id::text AS id, ticker, strike::text AS strike, side,
              expiry::text AS expiry, iv_mid::text AS iv_mid,
              iv_bid::text AS iv_bid, iv_ask::text AS iv_ask,
              to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts
         FROM strike_iv_snapshots ORDER BY id`,
    )
  ).rows;

/** Every row of a run the old code wrote, and what the fixed code stores for it. */
interface OldRun {
  rows: SeedRow[];
  /** `strike|side` to the mid IV the fixed cron stores for the same quote. */
  fixedIvMid: Map<string, string | null>;
}

function oldRun(options: Omit<RunOptions, 'code'>): OldRun {
  const rows = seedRun({ ...options, code: 'old' });
  const fixedIvMid = new Map(
    seedRun({ ...options, code: 'fixed' }).map((r) => [
      `${r.strike}|${r.side}`,
      r.ivMid,
    ]),
  );
  return { rows, fixedIvMid };
}

/** The mid IV is within a twentieth of a percent of what the fixed cron stores. */
function expectFixed(stored: Stored, run: OldRun): void {
  const want = Number(run.fixedIvMid.get(`${stored.strike}|${stored.side}`));
  expect(Math.abs(Number(stored.iv_mid) - want) / want).toBeLessThan(5e-4);
}

/** A row of the half day's expiry for `ticker` stamped `tsPrefix...`. */
const inGroup = (row: Stored, ticker: string, tsPrefix: string): boolean =>
  row.ticker === ticker &&
  row.expiry === HALF_DAY &&
  row.ts.startsWith(tsPrefix);

// The scene, in id order (a group's rows are ten, five calls and five puts).
//
//   SPY   old run 08:30 CT                          corrected  (spot 600, 0.5 steps)
//   SPXW  old run 08:30 CT, 09:30 CT, 11:58 CT      corrected  (11:58 CT = 17:58Z)
//   SPXW  old run 12:00:00.4 CT, inserted 12:00:06  deleted    (the close minute, 18:00Z)
//   SPXW  expiry 11-30, written on 11-27            not the half day's expiry
//   SPXW  expiry 11-27, written on 11-26            not written on the half day
//   SPXW  expiry 12-24, fixed run on 12-24          already right
const A = at1127('14:30:00');
const B = at1127('15:30:00');
const D = at1127('17:58:00');
const C = at1127('18:00:00') + 400;
const SPXW_A = oldRun({ nowMs: A });
const SPXW_B = oldRun({ nowMs: B });
const SPXW_D = oldRun({ nowMs: D, step: 0.5 });
const SPXW_C = oldRun({ nowMs: C, tsMs: C + 6000, step: 0.5 });
const SPY_A = oldRun({ nowMs: A, ticker: 'SPY', spot: 600, step: 0.5 });
const OTHER_EXPIRY = seedRun({
  nowMs: A,
  code: 'old',
  expiry: '2026-11-30',
});
const WRITTEN_EARLIER = seedRun({
  nowMs: Date.parse('2026-11-26T15:00:00Z'),
  code: 'old',
});
const CHRISTMAS = seedRun({
  nowMs: Date.parse('2026-12-24T15:10:00Z'),
  code: 'fixed',
  expiry: CHRISTMAS_EVE,
});

const scene = async (): Promise<void> => {
  await seed([
    ...SPY_A.rows,
    ...SPXW_A.rows,
    ...SPXW_B.rows,
    ...SPXW_D.rows,
    ...SPXW_C.rows,
    ...OTHER_EXPIRY,
    ...WRITTEN_EARLIER,
    ...CHRISTMAS,
  ]);
};

// ── The dry run ─────────────────────────────────────────────────────────────

describe('the dry run', () => {
  it('writes nothing and says what --apply would do', async () => {
    await scene();
    const before = await table();

    expect(await dryRun()).toBe(0);

    expect(await table()).toEqual(before);
    expect(writes).toEqual([]);
    expect(existsSync(rollback)).toBe(false);

    const out = lines(log);
    expect(out).toMatch(/mode=DRY-RUN/);
    expect(out).toMatch(/half days read: 2026-11-27, 2026-12-24/);
    // groups and rows per ticker, expiry and class
    expect(out).toMatch(
      /SPY 2026-11-27\s+corrected\s+groups\s+1\s+rows\s+10\b/,
    );
    expect(out).toMatch(
      /SPXW 2026-11-27\s+corrected\s+groups\s+3\s+rows\s+30\b/,
    );
    expect(out).toMatch(/SPXW 2026-11-27\s+deleted\s+groups\s+1\s+rows\s+10\b/);
    expect(out).toMatch(
      /SPXW 2026-12-24\s+already right\s+groups\s+1\s+rows\s+10\b/,
    );
    // four corrected groups in one UPDATE, one deleted group in one DELETE
    expect(out).toMatch(/--apply would send 1 UPDATE and 1 DELETE statements/);
    expect(out).toMatch(/anomalies: none/);
    expect(out).toMatch(/estimated runtime of --apply: about \d+ min/);
    expect(out).toMatch(/DRY-RUN: nothing written/);
  });

  it('shows two hand-check rows per class: ts, recovered and clamped start, old and new IVs, factor', async () => {
    await scene();
    await dryRun();
    const out = lines(log);

    const corrected = out.split('\n').filter((l) => l.includes('[corrected]'));
    expect(corrected).toHaveLength(2);
    // the first group of the day: 08:30:01 CT stamp, both starts 08:30:00 CT
    expect(corrected[0]).toMatch(
      /SPY 2026-11-27 ts 08:30:01 CT recovered start 08:30:0\d CT, clamped start 08:30:0\d CT, id \d+ (call|put) [\d.]+: iv_mid 0\.\d{5} -> 0\.\d{5}, iv_bid 0\.\d{5} -> 0\.\d{5}, iv_ask 0\.\d{5} -> 0\.\d{5}, factor 1\.3\d{3}/,
    );
    // the last: the 11:58 CT run
    expect(corrected[1]).toMatch(/SPXW 2026-11-27 ts 11:58:01 CT/);

    expect(out).toMatch(
      /\[deleted\] SPXW 2026-11-27 ts 12:00:06 CT .*-> deleted/,
    );
    expect(out).toMatch(
      /\[already right\] SPXW 2026-12-24 ts 09:10:01 CT .*\(left as it is\)/,
    );
    // every clock time is Central
    expect(out).not.toMatch(/T\d\d:\d\d:\d\d/);
  });

  it('reads only the rows of a half-day expiry written on the half day', async () => {
    await scene();
    await dryRun();
    const out = lines(log);
    // 10 rows each of SPY and four SPXW runs of 11-27, plus 10 of 12-24: the
    // 11-30 expiry and the 11-26 writes are not in any count.
    const rows = [...out.matchAll(/rows\s+(\d+)\b/g)].map((m) => Number(m[1]));
    expect(rows).toEqual(expect.arrayContaining([10, 30]));
    expect(out).not.toMatch(/2026-11-30/);
    expect(out).not.toMatch(/ts 09:00:0\d CT/); // 11-26 15:00Z is 09:00 CT
  });

  it('lists the groups stamped within 2 minutes of the close, in every class, with both starts and the decision', async () => {
    const start = at1127('17:59:00') + 400;
    await seed([
      // corrected: the 12:59 run, inserted 5 s later
      ...expiringRun({ nowMs: start, tsMs: start + 5000, ticker: 'SPXW' }),
      // deleted: the 13:00 run
      ...expiringRun({
        nowMs: start + 60_000,
        tsMs: start + 65_000,
        ticker: 'SPY',
      }),
      // already right: the fixed code's 12:59 run
      ...seedRun({
        nowMs: start,
        code: 'fixed',
        tsMs: start + 5000,
        step: 0.5,
        ticker: 'QQQ',
      }),
      // neither: priced for a 12:30 start, stamped 29 minutes later
      ...seedRun({
        nowMs: at1127('17:30:00'),
        code: 'old',
        tsMs: start + 6000,
        ticker: 'IWM',
      }),
      // ambiguous: a 13:00 run stamped 50 s into its minute
      ...expiringRun({
        nowMs: at1127('18:00:44'),
        tsMs: at1127('18:00:50'),
        ticker: 'NVDA',
      }),
      // 117 s before the close: in the list; 125 s before it: not
      ...seedRun({
        nowMs: at1127('17:58:01'),
        code: 'old',
        tsMs: at1127('17:58:03'),
        step: 0.5,
        ticker: 'TSLA',
      }),
      ...seedRun({
        nowMs: at1127('17:57:53'),
        code: 'old',
        tsMs: at1127('17:57:55'),
        step: 0.5,
        ticker: 'META',
      }),
      // far from the close: not in the list
      ...seedRun({ nowMs: A, code: 'old', ticker: 'MU' }),
    ]);

    expect(await dryRun()).toBe(0);
    const out = lines(log);

    expect(out).toMatch(/groups stamped within 2 minutes of the close \(6\):/);
    const near = out
      .split('\n')
      .filter((l) => /, \d+ rows, recovered start .* -> /.test(l));
    expect(near).toHaveLength(6);
    expect(near.some((l) => l.includes('TSLA'))).toBe(true);
    expect(near.some((l) => l.includes('META'))).toBe(false);
    // ts to a tenth of a second, row count, both starts, then the decision
    expect(near.find((l) => l.includes('SPXW'))).toMatch(
      /SPXW 2026-11-27 ts 11:59:05\.4 CT, 10 rows, recovered start 11:58:5\d\.\d CT, clamped start 11:59:00\.0 CT -> corrected$/,
    );
    expect(near.find((l) => l.includes('SPY'))).toMatch(
      /SPY 2026-11-27 ts 12:00:05\.4 CT, 10 rows, recovered start 12:00:0\d\.\d CT, clamped start 12:00:0\d\.\d CT -> deleted$/,
    );
    expect(near.find((l) => l.includes('QQQ'))).toMatch(
      /QQQ 2026-11-27 ts 11:59:05\.4 CT, \d+ rows, recovered start 11:5[89]:\d\d\.\d CT, clamped start 11:59:0\d\.\d CT -> left alone \(already right\)$/,
    );
    expect(near.find((l) => l.includes('IWM'))).toMatch(
      /IWM 2026-11-27 ts 11:59:06\.4 CT, \d+ rows, recovered start none, clamped start none -> left alone \(neither\)$/,
    );
    expect(near.find((l) => l.includes('NVDA'))).toMatch(
      /NVDA 2026-11-27 ts 12:00:50\.0 CT, 10 rows, recovered start 12:00:\d\d\.\d CT, clamped start 12:00:\d\d\.\d CT -> left alone \(ambiguous minute\)$/,
    );
    // the 08:30 CT group is far from the close
    expect(near.some((l) => l.includes('MU'))).toBe(false);
  });

  it('prints the largest number of seconds a ts lands past its minute, per half day', async () => {
    await scene();
    await dryRun();
    const out = lines(log);
    // the scene stamps its runs 1.5 s after the start, except the close-minute
    // run, inserted 6.4 s past its minute (12:00:06.4 CT)
    expect(out).toMatch(
      /largest seconds past the minute of any ts, 2026-11-27: 6\.4 s \(SPXW ts 12:00:06 CT\)/,
    );
    expect(out).toMatch(
      /largest seconds past the minute of any ts, 2026-12-24: 1\.5 s \(SPXW ts 09:10:01 CT\)/,
    );
  });

  describe('the groups the clamp moved', () => {
    const CLAMP_LINE =
      /groups whose clamped start differs from the recovered start by more than 1 s: .*$/m;

    it('prints 0 when every recovered start is inside its insert minute and stamp', async () => {
      // as in production: a run starts about :04 past its minute and inserts a few seconds later
      const morning = A + 4000;
      const nearClose = at1127('17:59:04');
      await seed([
        ...seedRun({ nowMs: morning, tsMs: morning + 5000, code: 'old' }),
        ...expiringRun({
          nowMs: nearClose,
          tsMs: nearClose + 5000,
          ticker: 'SPY',
        }),
      ]);

      expect(await dryRun()).toBe(0);

      const line = lines(log).match(CLAMP_LINE)?.[0];
      expect(line).toMatch(/ 1 s: 0$/);
    });

    it('counts the groups it moved by more than 1 s and names the largest move', async () => {
      const nearClose = at1127('17:59:00') + 400;
      await seed([
        // moved 0.7 s: not counted, the move has to exceed 1 s
        ...seedRun({
          nowMs: A + 400,
          tsMs: A + 1500,
          code: 'old',
          ticker: 'IWM',
        }),
        // moved about 21 s: recovered a 20 s earlier start than the minute
        ...seedRun({
          nowMs: A - 20_000,
          tsMs: A + 1500,
          code: 'old',
          ticker: 'SPY',
        }),
        // moved about 39 s: IVs 0.2% high put the recovered start after the stamp
        ...expiringRun({
          nowMs: nearClose,
          tsMs: nearClose + 5000,
          ticker: 'QQQ',
          ivBias: 0.002,
        }),
      ]);

      expect(await dryRun()).toBe(0);

      expect(lines(log).match(CLAMP_LINE)?.[0]).toMatch(
        / 1 s: 2, largest move 3\d\.\d s \(QQQ ts 11:59:05 CT\)$/,
      );
    });

    it('prints the line when the run applies', async () => {
      await scene();
      expect(await apply()).toBe(0);
      expect(lines(log)).toMatch(CLAMP_LINE);
    });
  });
});

// ── The apply ───────────────────────────────────────────────────────────────

describe('--apply', () => {
  it('corrects the half day, deletes the close-minute run, and touches nothing else', async () => {
    await scene();
    const before = await table();

    expect(await apply()).toBe(0);
    const after = await table();

    // one UPDATE for the four corrected groups, one DELETE for the fifth
    expect(writes).toEqual([
      { kind: 'UPDATE', rows: 40 },
      { kind: 'DELETE', rows: 10 },
    ]);

    // the corrected rows equal what the fixed cron stores for the same quotes
    for (const [ticker, prefix, run] of [
      ['SPY', '2026-11-27T14:30:01', SPY_A],
      ['SPXW', '2026-11-27T14:30:01', SPXW_A],
      ['SPXW', '2026-11-27T15:30:01', SPXW_B],
    ] as const) {
      const group = after.filter((r) => inGroup(r, ticker, prefix));
      expect(group).toHaveLength(10);
      for (const row of group) {
        expectFixed(row, run);
        const old = before.find((b) => b.id === row.id) as Stored;
        expect(row.iv_mid).not.toBe(old.iv_mid);
        // bid and ask scaled by the same factor as the mid
        const factor = Number(row.iv_mid) / Number(old.iv_mid);
        expect(Number(row.iv_bid) / Number(old.iv_bid)).toBeCloseTo(factor, 2);
        expect(Number(row.iv_ask) / Number(old.iv_ask)).toBeCloseTo(factor, 2);
      }
    }
    // the 11:58 CT run is corrected too (T is two minutes there, so no tolerance)
    const eleven58 = after.filter((r) =>
      inGroup(r, 'SPXW', '2026-11-27T17:58:01'),
    );
    expect(eleven58).toHaveLength(10);
    for (const row of eleven58) {
      const old = before.find((b) => b.id === row.id) as Stored;
      expect(row.iv_mid).not.toBe(old.iv_mid);
    }

    // the close-minute run (inserted 12:00:06 CT) is gone
    expect(
      after.filter((r) => inGroup(r, 'SPXW', '2026-11-27T18:00:06')),
    ).toEqual([]);

    // everything else is bit for bit what it was
    const touched = (r: Stored): boolean =>
      r.expiry === HALF_DAY && r.ts.startsWith('2026-11-27');
    expect(after.filter((r) => !touched(r))).toEqual(
      before.filter((r) => !touched(r)),
    );
    expect(after).toHaveLength(before.length - 10);

    const out = lines(log);
    expect(out).toMatch(/statement 1: update 40 rows in 4 groups, changed 40/);
    expect(out).toMatch(/statement 2: delete 10 rows in 1 groups, changed 10/);
    expect(out).toMatch(/rows sent 50, rows changed 50, statements 2/);
    expect(out).toMatch(/APPLIED/);
  });

  it('appends the rows to the rollback file before the statements change them', async () => {
    await scene();
    const before = await table();
    let sawFileBeforeFirstWrite = false;
    hooks.beforeWrite = (n) => {
      if (n === 1) sawFileBeforeFirstWrite = existsSync(rollback);
    };

    await apply();

    expect(sawFileBeforeFirstWrite).toBe(true);
    const records = readFileSync(rollback, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const updates = records.filter((r) => r.op === 'update');
    const deletes = records.filter((r) => r.op === 'delete');
    expect(updates).toHaveLength(40);
    expect(deletes).toHaveLength(10);

    // an update record restores the three IVs
    const first = updates[0] as Record<string, unknown>;
    const old = before.find((b) => b.id === first.id) as Stored;
    expect(first).toEqual({
      op: 'update',
      statement: 1,
      id: old.id,
      iv_mid: old.iv_mid,
      iv_bid: old.iv_bid,
      iv_ask: old.iv_ask,
    });
    // a delete record is the full row, enough to put it back
    const gone = deletes[0] as Record<string, unknown>;
    expect(Object.keys(gone).sort()).toEqual(
      [
        'op',
        'statement',
        'id',
        'ticker',
        'strike',
        'side',
        'expiry',
        'spot',
        'iv_mid',
        'iv_bid',
        'iv_ask',
        'mid_price',
        'oi',
        'volume',
        'ts',
      ].sort(),
    );
    expect(gone.statement).toBe(2);
    expect(gone.ticker).toBe('SPXW');
    expect(gone.expiry).toBe(HALF_DAY);
  });

  it('prints the rollback file path before the first statement runs', async () => {
    await scene();
    let printedBeforeFirstWrite = false;
    hooks.beforeWrite = (n) => {
      if (n === 1) {
        printedBeforeFirstWrite = lines(log)
          .split('\n')
          .includes(`rollback file: ${rollback}`);
      }
    };

    await apply();

    expect(printedBeforeFirstWrite).toBe(true);
  });

  it('with realistic expiring quotes, corrects the 12:59 run within the clamped bound and deletes the 13:00 run', async () => {
    // mid 0.075-0.175 on a 0.05 tick, IV stored to 5 places: the recovered
    // start of the 12:59 run falls before its minute, so only the clamp keeps
    // T at the 60 s the live cron would have used.
    const start = at1127('17:59:00') + 400;
    const first = expiringRun({ nowMs: start, tsMs: start + 5000 });
    const second = expiringRun({ nowMs: start + 60_000, tsMs: start + 70_000 });
    await seed([...first, ...second]);

    expect(await apply()).toBe(0);

    expect(writes).toEqual([
      { kind: 'UPDATE', rows: 10 },
      { kind: 'DELETE', rows: 10 },
    ]);
    const after = await table();
    expect(after).toHaveLength(10);
    const mids = new Map(
      first.map((r) => [`${r.strike}|${r.side}`, r.midPrice]),
    );
    for (const row of after) {
      const want = impliedVolatility(
        Number(mids.get(`${row.strike}|${row.side}`)),
        6800,
        Number(row.strike),
        STRIKE_IV_MIN_T_MS / STRIKE_IV_YEAR_MS,
        row.side as 'call' | 'put',
      );
      expect(row.iv_mid).toBe((want as number).toFixed(5));
      expect(row.ts.startsWith('2026-11-27T17:59:05')).toBe(true);
    }
  });

  it('is a no-op the second time: the corrected rows classify as already right', async () => {
    await scene();
    await apply();
    const after = await table();
    writes = [];
    log.mockClear();

    expect(await apply()).toBe(0);

    expect(writes).toEqual([]);
    expect(await table()).toEqual(after);
    expect(lines(log)).toMatch(/rows sent 0, rows changed 0, statements 0/);
  });

  it('leaves 12-24 rows written on 12-24 alone: they classify as already right', async () => {
    await seed(CHRISTMAS);
    const before = await table();

    expect(await dryRun()).toBe(0);
    expect(lines(log)).toMatch(
      /SPXW 2026-12-24\s+already right\s+groups\s+1\s+rows\s+10\b/,
    );
    expect(lines(log)).toMatch(/--apply would send 0 UPDATE and 0 DELETE/);

    expect(await apply()).toBe(0);
    expect(writes).toEqual([]);
    expect(await table()).toEqual(before);
    expect(existsSync(rollback)).toBe(false);
  });

  it('reports a statement that matched fewer rows than it sent, and goes on', async () => {
    await scene();
    const [target] = await table();
    hooks.beforeWrite = async (n) => {
      // another writer changes a row between the read and the write
      if (n === 1) {
        await pg.query(
          `UPDATE strike_iv_snapshots SET iv_mid = 0.99999 WHERE id = $1`,
          [(target as Stored).id],
        );
      }
    };

    // a short match is reported, not a failure
    expect(await apply()).toBe(0);

    expect(writes).toEqual([
      { kind: 'UPDATE', rows: 39 },
      { kind: 'DELETE', rows: 10 },
    ]);
    const out = lines(log);
    expect(out).toMatch(
      /statement 1: update 40 rows in 4 groups, changed 39 SHORT: 1 rows no longer matched/,
    );
    expect(out).toMatch(/rows sent 50, rows changed 49/);
    // the row that moved was not overwritten with a stale value
    const stored = (await table()).find((r) => r.id === (target as Stored).id);
    expect(stored?.iv_mid).toBe('0.99999');
  });

  it('does not delete a row whose mid IV changed since the read', async () => {
    await scene();
    const victim = (await table()).find((r) =>
      inGroup(r, 'SPXW', '2026-11-27T18:00:06'),
    ) as Stored;
    hooks.beforeWrite = async (n) => {
      if (n === 2) {
        await pg.query(
          `UPDATE strike_iv_snapshots SET iv_mid = 0.99999 WHERE id = $1`,
          [victim.id],
        );
      }
    };

    expect(await apply()).toBe(0);

    expect(writes.at(-1)).toEqual({ kind: 'DELETE', rows: 9 });
    expect((await table()).filter((r) => r.id === victim.id)).toHaveLength(1);
    expect(lines(log)).toMatch(/rows sent 50, rows changed 49/);
  });
});

// ── Anomalies ───────────────────────────────────────────────────────────────

describe('anomalies', () => {
  it('lists a group it cannot classify and leaves it alone', async () => {
    // stamped 20 minutes after the run that priced it: neither old nor right
    const odd = seedRun({
      nowMs: A,
      code: 'old',
      tsMs: A + 20 * 60_000,
    });
    await seed(odd);
    const before = await table();

    expect(await dryRun()).toBe(0);
    const out = lines(log);
    expect(out).toMatch(
      /SPXW 2026-11-27\s+neither \(anomaly\)\s+groups\s+1\s+rows\s+10\b/,
    );
    expect(out).toMatch(/group anomalies \(1\), whole group left alone:/);
    expect(out).toMatch(
      /SPXW 2026-11-27 ts 08:50:00 CT: 10 rows, run start not recovered, left alone/,
    );

    expect(await apply()).toBe(0);
    expect(writes).toEqual([]);
    expect(await table()).toEqual(before);
  });

  it('lists a row of a corrected group that is left unchanged', async () => {
    const run = seedRun({ nowMs: A, code: 'old' });
    // one of ten rows has a price no solver inverts: 10 percent, still corrected
    run[4] = { ...(run[4] as SeedRow), midPrice: '0.0000' };
    await seed(run);

    expect(await apply()).toBe(0);

    expect(writes).toEqual([{ kind: 'UPDATE', rows: 9 }]);
    const out = lines(log);
    expect(out).toMatch(
      /unchanged rows in corrected groups \(1\), left as they are:/,
    );
    expect(out).not.toMatch(/group anomalies/);
    expect(out).toMatch(/left unchanged \(the new mid IV is null or above 5\)/);
    const stored = await table();
    expect(
      stored.filter((r) => r.iv_mid === (run[4] as SeedRow).ivMid),
    ).toHaveLength(1);
  });

  it('lists an insert long past its minute near the close, and leaves it alone', async () => {
    // a 12:59 run stamped 12:59:50: its minute is not safe to read
    const odd = expiringRun({
      nowMs: at1127('17:59:44'),
      tsMs: at1127('17:59:50'),
    });
    await seed(odd);
    const before = await table();

    expect(await dryRun()).toBe(0);
    const out = lines(log);
    expect(out).toMatch(
      /SPXW 2026-11-27\s+old, ambiguous minute \(anomaly\)\s+groups\s+1\s+rows\s+10\b/,
    );
    expect(out).toMatch(/group anomalies \(1\), whole group left alone:/);
    expect(out).toMatch(
      /SPXW 2026-11-27 ts 11:59:50 CT: 10 rows, stamped 50\.0 s past its minute within 10 minutes of the close, left alone/,
    );
    expect(out).toMatch(/--apply would send 0 UPDATE and 0 DELETE/);

    expect(await apply()).toBe(0);
    expect(writes).toEqual([]);
    expect(await table()).toEqual(before);
  });

  it('prints every group-level anomaly and caps only the per-row lines', async () => {
    // 45 groups priced for a run 20 minutes before their stamp: neither
    const neither = Array.from({ length: 45 }, (_, i) =>
      seedRun({
        nowMs: A,
        code: 'old',
        tsMs: A + 20 * 60_000 + i * 1000,
        ticker: 'SPXW',
      }),
    ).flat();
    // 45 corrected groups, each with one row that stays unchanged
    const corrected = Array.from({ length: 45 }, (_, i) => {
      const run = seedRun({
        nowMs: B + i * 30_000,
        code: 'old',
        ticker: 'SPY',
        spot: 600,
        step: 0.5,
      });
      run[4] = { ...(run[4] as SeedRow), midPrice: '0.0000' };
      return run;
    }).flat();
    await seed([...neither, ...corrected]);

    expect(await dryRun()).toBe(0);
    const out = lines(log);

    expect(out).toMatch(/group anomalies \(45\), whole group left alone:/);
    const groupLines = out
      .split('\n')
      .filter((l) =>
        /^ {2}SPXW 2026-11-27 ts .*run start not recovered/.test(l),
      );
    expect(groupLines).toHaveLength(45);
    // no "and N more" under the group-level list
    const groupSection = out.slice(
      out.indexOf('group anomalies'),
      out.indexOf('unchanged rows in corrected groups'),
    );
    expect(groupSection).not.toMatch(/and \d+ more/);

    expect(out).toMatch(
      /unchanged rows in corrected groups \(45\), left as they are:/,
    );
    const rowLines = out
      .split('\n')
      .filter((l) => /^ {2}SPY 2026-11-27 ts .*left unchanged/.test(l));
    expect(rowLines).toHaveLength(40);
    expect(out).toMatch(/ {2}and 5 more/);
  });
});

// ── Paging, one group across a page boundary ────────────────────────────────

/** 320 old runs of 16 rows: 5,120 rows, so the 5,000-row page ends inside a group. */
function bigDay(): OldRun[] {
  return Array.from({ length: 320 }, (_, i) =>
    oldRun({ nowMs: A + i * 30_000, step: 2.5, perSide: 8 }),
  );
}

describe('paging', () => {
  it('reads past a page boundary that falls inside a (ticker, ts) group', async () => {
    const runs = bigDay();
    const rows = runs.flatMap((r) => r.rows);
    expect(rows).toHaveLength(5120);
    // The first page ends 8 rows into a group (a run is one group).
    expect(5000 % runs[0]!.rows.length).toBe(8);
    await seed(rows);

    expect(await dryRun()).toBe(0);

    // two pages for SPXW on 11-27 (5,000 then 120 rows), one for it on 12-24
    expect(pageReads.filter((t) => t === 'SPXW')).toHaveLength(3);
    const out = lines(log);
    // every group whole: 320 groups of 16 rows, none split across the boundary
    expect(out).toMatch(
      /SPXW 2026-11-27\s+corrected\s+groups\s+320\s+rows\s+5120\b/,
    );
    expect(out).not.toMatch(/neither/);
  });

  it('packs whole groups: no statement holds a part of one', async () => {
    const rows = bigDay().flatMap((r) => r.rows);
    await seed(rows);

    expect(await apply()).toBe(0);

    // 31 groups of 16 rows fit in 500; 320 groups make eleven statements
    expect(writes.map((w) => w.rows)).toEqual([
      ...Array.from({ length: 10 }, () => 496),
      160,
    ]);
    expect(writes.every((w) => w.rows % 16 === 0)).toBe(true);
    expect(writes.reduce((sum, w) => sum + w.rows, 0)).toBe(5120);
  });
});

// ── Failures ────────────────────────────────────────────────────────────────

describe('failures', () => {
  it('exits 1 when a statement fails, and reports nothing after it as done', async () => {
    const runs = bigDay();
    await seed(runs.flatMap((r) => r.rows));
    hooks.failWrite = 2;

    expect(await apply()).toBe(1);

    expect(writes).toHaveLength(1);
    const out = lines(log);
    expect(out).toMatch(/statement 1: update 496 rows/);
    expect(out).not.toMatch(/statement 2:/);
    expect(out).not.toMatch(/statement 3:/);
    expect(out).not.toMatch(/APPLIED/);
    const err = lines(error);
    expect(err).toMatch(/strike-iv half-day repair failed/);
    expect(err).toMatch(
      /statement 2 \(update, 496 rows\) failed: connection reset/,
    );
    expect(err).toMatch(
      /1 statements before it were applied \(496 rows changed\); none after it ran/,
    );
    // the failed run's error says where the rollback file is
    expect(err).toContain(`Rollback file: ${rollback}`);
    // only the first statement's rows were corrected
    const stored = await table();
    const corrected = stored.filter(
      (r) => r.iv_mid !== (rowsOf(runs).get(r.id) ?? r.iv_mid),
    );
    expect(corrected).toHaveLength(496);
  });

  it('finishes a run that stopped, correcting every row exactly once', async () => {
    const runs = bigDay();
    await seed(runs.flatMap((r) => r.rows));
    hooks.failWrite = 3;

    expect(await apply()).toBe(1);
    const sentFirst = writes.reduce((sum, w) => sum + w.rows, 0);
    expect(sentFirst).toBe(992); // two statements of 496
    hooks = {};
    writes = [];
    log.mockClear();

    expect(await apply()).toBe(0);

    // the second run sends only the rest
    expect(writes.reduce((sum, w) => sum + w.rows, 0)).toBe(5120 - 992);
    expect(lines(log)).toMatch(/rows sent 4128, rows changed 4128/);
    // every row now holds the value the fixed cron stores: corrected once, not
    // twice (a second pass would scale it by the factor again)
    const stored = await table();
    expect(stored).toHaveLength(5120);
    runs.forEach((run, i) => {
      for (const row of stored.slice(i * 16, i * 16 + 16)) {
        expectFixed(row, run);
      }
    });
  });

  it('exits 1 when a page read fails, before it writes anything', async () => {
    await scene();
    const before = await table();
    hooks.failPageFor = 'SPXW';

    expect(await apply()).toBe(1);

    expect(writes).toEqual([]);
    expect(await table()).toEqual(before);
    expect(existsSync(rollback)).toBe(false);
    expect(lines(error)).toMatch(
      /reading SPXW 2026-11-27 failed: connection lost/,
    );
    expect(lines(log)).not.toMatch(/APPLIED/);
  });

  it.each([
    {
      name: 'its folder cannot be made',
      // a path under a regular file cannot be created
      path: (): string => {
        const blocker = join(dir, 'blocker');
        writeFileSync(blocker, 'x');
        return join(blocker, 'rollback.jsonl');
      },
    },
    {
      name: 'it cannot be appended to',
      // a directory cannot be appended to
      path: (): string => dir,
    },
  ])(
    'sends no statement when the rollback file cannot be written: $name',
    async ({ path }) => {
      await scene();
      const before = await table();

      const code = await runStrikeIvHalfDay([
        '--apply',
        '--rollback-file',
        path(),
      ]);

      expect(code).toBe(1);
      expect(writes).toEqual([]);
      expect(await table()).toEqual(before);
      expect(lines(error)).toMatch(/strike-iv half-day repair failed/);
    },
  );
});

// ── The market-hours guard ──────────────────────────────────────────────────

describe('the market-hours guard', () => {
  it.each([[[]], [['--apply']]])(
    'refuses to run in 08:15-15:30 CT on a weekday, before it reads, with %j',
    async (flags) => {
      await scene();
      vi.setSystemTime(INSIDE_WINDOW);

      expect(await runStrikeIvHalfDay(flags)).toBe(3);

      expect(h.getDb).not.toHaveBeenCalled();
      expect(lines(error)).toMatch(
        /Refusing to run 08:15-15:30 CT on a weekday/,
      );
      expect(writes).toEqual([]);
    },
  );

  it('runs a minute after the window ends and on a weekend', async () => {
    await scene();
    vi.setSystemTime(new Date('2026-12-16T21:31:00Z')); // Wed 15:31 CT
    expect(await dryRun()).toBe(0);
    vi.setSystemTime(SATURDAY);
    expect(await dryRun()).toBe(0);
  });

  it('stops cleanly before the next statement when the window begins mid-run', async () => {
    const runs = bigDay();
    await seed(runs.flatMap((r) => r.rows));
    // the clock reaches 08:15 CT on a weekday after the first statement
    hooks.afterWrite = (n) => {
      if (n === 1) vi.setSystemTime(INSIDE_WINDOW);
    };

    expect(await apply()).toBe(3);

    expect(writes).toHaveLength(1);
    const out = lines(log);
    expect(out).toMatch(/STOPPED before statement 2/);
    expect(out).toMatch(/rows sent 496, rows changed 496, statements 1/);
    expect(out).not.toMatch(/APPLIED/);
    // the statement that ran was whole groups
    expect(writes[0]?.rows).toBe(496);

    // run it again after the close: it picks up where it stopped
    vi.setSystemTime(SATURDAY);
    hooks = {};
    writes = [];
    log.mockClear();
    expect(await apply()).toBe(0);
    expect(writes.reduce((sum, w) => sum + w.rows, 0)).toBe(5120 - 496);
    const stored = await table();
    runs.forEach((run, i) => {
      for (const row of stored.slice(i * 16, i * 16 + 16)) {
        expectFixed(row, run);
      }
    });
  });
});

// ── Flags and setup ─────────────────────────────────────────────────────────

describe('flags and setup', () => {
  it('exits 2 on a bad flag, before any SQL', async () => {
    expect(await runStrikeIvHalfDay(['--nope'])).toBe(2);
    expect(h.getDb).not.toHaveBeenCalled();
    expect(lines(error)).toMatch(/unknown argument --nope[\s\S]*usage:/);
  });

  it('exits 1 with no DATABASE_URL, before any SQL', async () => {
    delete process.env.DATABASE_URL;
    expect(await dryRun()).toBe(1);
    expect(h.getDb).not.toHaveBeenCalled();
    expect(lines(error)).toMatch(/DATABASE_URL not set/);
  });
});

/** id to the mid IV text the old code stored, for the rows of `runs` seeded in order. */
function rowsOf(runs: OldRun[]): Map<string, string | null> {
  const map = new Map<string, string | null>();
  let id = 1;
  for (const run of runs) {
    for (const row of run.rows) {
      map.set(String(id), row.ivMid);
      id += 1;
    }
  }
  return map;
}
