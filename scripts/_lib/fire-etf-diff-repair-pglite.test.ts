// @vitest-environment node

/**
 * REAL-SQL test for the fire ETF diff repair
 * (scripts/repair-fire-etf-diffs.ts -> ./fire-etf-diff-repair.ts).
 *
 * fire-etf-diff-repair.test.ts covers the pure rule. This runs every read and
 * write on pglite (Postgres in WASM): `flow_data` and `lottery_finder_fires`
 * come from the real migrations #4 and #110, so the column types are the
 * production ones (DECIMAL(14,2) premiums, unconstrained NUMERIC diffs). One
 * module boundary is replaced: `getDb()` returns a neon-shaped client over
 * pglite. No database or network is reached; the plan and backup files go to a
 * temp directory.
 *
 * The clock is pinned (a faked `Date`) to Wednesday 2026-12-16 16:00 CST, so the
 * market-hours and overnight guards pass whatever hour the gate runs at.
 *
 * The world. ETF rows are (label: spy ncp/npp -> diff; qqq ncp/npp -> diff).
 *
 *   2026-03-10 (before 04-07, CDT)
 *     14:00Z  spy 30000000.15/5308643.13 -> 24691357.02;  qqq 100.00/40.00 -> 60.00
 *     14:05Z  spy 200.00/50.00 -> 150.00;                 qqq 10.00/20.00 -> -10.00
 *     14:10Z  spy NULL/7.25 -> -7.25;                     qqq 1.00/NULL -> 1.00
 *     fire 101  14:12:30Z  spy 24691357.019999996 -> -7.25, qqq NULL -> 1.00 (14:10)
 *     fire 102  14:01:00Z  spy 5.5 -> NULL, qqq 0 -> NULL (no row 120 s before)
 *     fire 103  14:07:30Z  spy 150 = 150.00, qqq -10.00 = -10.00: unchanged
 *     fire 104  14:02:00Z  spy 24691357.019999996 -> 24691357.02 (14:00, exactly 120 s;
 *               a real change: live's float of 14:00 is 24691357.02 itself), qqq 60 = 60.00
 *   2026-05-12 (the zero grid, CDT)
 *     15:20Z  spy 1234567.89/-98765.43 -> 1333333.32;     qqq 5.00/5.00 -> 0.00
 *     15:25Z  spy 10.00/2.50 -> 7.50;                     qqq 3.00/1.00 -> 2.00
 *     fire 201  15:27:30Z  spy 0 -> 7.50, qqq 0 -> 2.00
 *     fire 202  15:28:00Z  a fallback fire (every macro diff NULL): stays NULL
 *     fire 203  15:22:10Z  spy 0 -> 1333333.32, qqq 0 = 0.00: keeps its "0"
 *   2026-12-10 (after the cutoff, CST: the parity; never written)
 *     16:00Z written 16:01:30  spy 1234567.89/-98765.43;  qqq 2.00/1.00
 *     16:05Z written 16:07:00  spy 20.00/5.00 -> 15;      qqq 4.00/1.00 -> 3
 *     16:10Z written 16:12:10  spy 30.00/5.00 -> 25;      qqq 6.00/1.00 -> 5
 *     16:15Z written 16:16:40  spy 40.00/5.00 -> 35;      qqq 8.00/1.00 -> 7
 *     fire 301  16:05:20Z, inserted 16:06:05: live stored 16:00's float
 *               1333333.3199999998 and 1 (16:05 was written after the insert)
 *     fire 302  16:09:00Z, inserted 16:12:30: live stored 16:05's 15 and 3 (16:10
 *               was written before the insert but is labelled after the trigger)
 *     fire 303  a fallback fire
 *     fire 304  16:12:05Z, inserted 16:12:08: live stored 16:05's (16:10 was
 *               written 2 s after the insert); the history rule picks 16:10
 *     fire 305  16:16:50Z, inserted 16:22:00: live stored 16:15's 35 and 7; the
 *               history rule picks 16:10 (live saw a newer row)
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

vi.mock('../../api/_lib/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/_lib/db.js')>()),
  getDb: () => holder.sql,
}));

import { getDb } from '../../api/_lib/db.js';
import {
  WRITE_CHUNK,
  applyBatch,
  exitCodeOfApply,
  exitCodeOfDryRun,
  exitCodeOfUndo,
  runApply,
  runDryRun,
  runUndo,
  type PlanFile,
} from './fire-etf-diff-repair.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_URL = 'postgres://owner:pw-secret@ep-other.neon.tech/neondb';

/** Wednesday 2026-12-16 16:00 CST: after the crons, before Neon sleeps. */
const FOUR_PM_CT = '2026-12-16T22:00:00Z';

let db: PGlite;
let dir: string;
let counter = 0;
const env = { ...process.env };
/** Rejects a statement whose SQL text it matches, before it runs. */
let failWhen: ((text: string) => Error | null) | null = null;
/** Runs a matching statement, then rejects once, as an answer lost after a commit. */
let failAfter: ((text: string) => Error | null) | null = null;
/** The text of each query, in order. */
const queries: string[] = [];

beforeAll(async () => {
  db = await PGlite.create();
  await applyMigration(db, 4); // flow_data
  await applyMigration(db, 110); // lottery_finder_fires
  holder.sql = {
    query: async (text: string, params: unknown[] = []) => {
      queries.push(text);
      const before = failWhen?.(text) ?? null;
      if (before) throw before;
      const rows = (await db.query(text, params)).rows;
      const lost = failAfter?.(text) ?? null;
      if (lost) {
        failAfter = null;
        throw lost;
      }
      return rows;
    },
  };
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec('TRUNCATE flow_data RESTART IDENTITY');
  await db.exec('TRUNCATE lottery_finder_fires');
  await db.exec(
    'ALTER TABLE lottery_finder_fires DROP CONSTRAINT IF EXISTS stop_mid_apply',
  );
  dir = mkdtempSync(join(tmpdir(), 'fire-etf-diff-repair-pglite-'));
  counter = 0;
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  failAfter = null;
  queries.length = 0;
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

interface FlowSeed {
  ts: string;
  source: string;
  ncp: string | null;
  npp: string | null;
  /** created_at; the label when not given. */
  written?: string;
}

async function seedFlow(rows: readonly FlowSeed[]): Promise<void> {
  await db.query(
    `INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at)
     SELECT (t.ts::timestamptz AT TIME ZONE 'America/New_York')::date, t.ts::timestamptz,
            t.src, t.ncp::numeric, t.npp::numeric, 100, t.written::timestamptz
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
         AS t(ts, src, ncp, npp, written)`,
    [
      rows.map((r) => r.ts),
      rows.map((r) => r.source),
      rows.map((r) => r.ncp),
      rows.map((r) => r.npp),
      rows.map((r) => r.written ?? r.ts),
    ],
  );
}

/** Both ETF sources at one label. */
const etf = (
  ts: string,
  spy: [string | null, string | null],
  qqq: [string | null, string | null],
  written?: string,
): FlowSeed[] => [
  { ts, source: SPY, ncp: spy[0], npp: spy[1], written },
  { ts, source: QQQ, ncp: qqq[0], npp: qqq[1], written },
];

/** The four macro diffs besides the two ETF ones. */
type MacroColumn =
  'mkt_tide_diff' | 'mkt_tide_otm_diff' | 'spx_flow_diff' | 'zero_dte_diff';

interface FireSeed {
  id: number;
  date: string;
  trigger: string;
  /** inserted_at; a replay's time (2026-12-01) when not given. */
  inserted?: string;
  spy: string | null;
  qqq: string | null;
  /** Every macro diff NULL, as EMPTY_MACRO stores. */
  fallback?: boolean;
  /** One macro diff's value, over what `fallback` gives it. */
  macro?: Partial<Record<MacroColumn, string | null>>;
}

/**
 * A fire's macro diff: as given, else NULL on a fallback fire and on
 * mkt_tide_otm_diff (live leaves it NULL on most fires), else 1.25.
 */
function macroOf(f: FireSeed, column: MacroColumn): string | null {
  const given = f.macro?.[column];
  if (given !== undefined) return given;
  return f.fallback === true || column === 'mkt_tide_otm_diff' ? null : '1.25';
}

async function seedFires(fires: readonly FireSeed[]): Promise<void> {
  await db.query(
    `INSERT INTO lottery_finder_fires (
       id, date, trigger_time_ct, entry_time_ct, option_chain_id,
       underlying_symbol, option_type, strike, expiry, dte,
       trigger_vol_to_oi_window, trigger_vol_to_oi_cum, trigger_iv,
       trigger_delta, trigger_ask_pct, trigger_window_size,
       trigger_window_prints, entry_price, open_interest, spot_at_first,
       alert_seq, flow_quad, tod, mode, reload_tagged, cheap_call_pm_tagged,
       inserted_at, spy_etf_diff, qqq_etf_diff, mkt_tide_diff,
       mkt_tide_otm_diff, spx_flow_diff, zero_dte_diff, realized_eod_pct)
     SELECT t.id::bigint, t.d::date, t.trig::timestamptz, t.trig::timestamptz,
            'LF' || t.id, 'SPY', 'C', 600, t.d::date, 0, 1, 1, 0.2, 0.3, 0.9,
            10, 3, 1.5, 100, 600, 1, 'call_ask', 'MID', 'A_intraday_0DTE',
            false, false, t.ins::timestamptz, t.spy::numeric, t.qqq::numeric,
            t.mkt::numeric, t.otm::numeric, t.spx::numeric, t.zero::numeric, 12.5
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
                   $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
         AS t(id, d, trig, ins, spy, qqq, mkt, otm, spx, zero)`,
    [
      fires.map((f) => String(f.id)),
      fires.map((f) => f.date),
      fires.map((f) => f.trigger),
      fires.map((f) => f.inserted ?? '2026-12-01T12:00:00Z'),
      fires.map((f) => f.spy),
      fires.map((f) => f.qqq),
      fires.map((f) => macroOf(f, 'mkt_tide_diff')),
      fires.map((f) => macroOf(f, 'mkt_tide_otm_diff')),
      fires.map((f) => macroOf(f, 'spx_flow_diff')),
      fires.map((f) => macroOf(f, 'zero_dte_diff')),
    ],
  );
}

/** What each seeded fire holds before any repair, as text. */
const ORIGINAL: Record<number, [string | null, string | null]> = {
  101: ['24691357.019999996', null],
  102: ['5.5', '0'],
  103: ['150', '-10.00'],
  104: ['24691357.019999996', '60'],
  201: ['0', '0'],
  202: [null, null],
  203: ['0', '0'],
  301: ['1333333.3199999998', '1'],
  302: ['15', '3'],
  303: [null, null],
  304: ['15', '3'],
  305: ['35', '7'],
};

/** What they hold after the apply: fires after the cutoff never change. */
const REPAIRED: Record<number, [string | null, string | null]> = {
  ...ORIGINAL,
  101: ['-7.25', '1.00'],
  102: [null, null],
  104: ['24691357.02', '60'],
  201: ['7.50', '2.00'],
  203: ['1333333.32', '0'],
};

async function seedWorld(): Promise<void> {
  await seedFlow([
    ...etf(
      '2026-03-10T14:00:00Z',
      ['30000000.15', '5308643.13'],
      ['100.00', '40.00'],
    ),
    ...etf('2026-03-10T14:05:00Z', ['200.00', '50.00'], ['10.00', '20.00']),
    ...etf('2026-03-10T14:10:00Z', [null, '7.25'], ['1.00', null]),
    ...etf(
      '2026-05-12T15:20:00Z',
      ['1234567.89', '-98765.43'],
      ['5.00', '5.00'],
    ),
    ...etf('2026-05-12T15:25:00Z', ['10.00', '2.50'], ['3.00', '1.00']),
    // Another source in the window: never read.
    {
      ts: '2026-05-12T15:25:00Z',
      source: 'market_tide',
      ncp: '555.00',
      npp: '1.00',
    },
    ...etf(
      '2026-12-10T16:00:00Z',
      ['1234567.89', '-98765.43'],
      ['2.00', '1.00'],
      '2026-12-10T16:01:30Z',
    ),
    ...etf(
      '2026-12-10T16:05:00Z',
      ['20.00', '5.00'],
      ['4.00', '1.00'],
      '2026-12-10T16:07:00Z',
    ),
    ...etf(
      '2026-12-10T16:10:00Z',
      ['30.00', '5.00'],
      ['6.00', '1.00'],
      '2026-12-10T16:12:10Z',
    ),
    ...etf(
      '2026-12-10T16:15:00Z',
      ['40.00', '5.00'],
      ['8.00', '1.00'],
      '2026-12-10T16:16:40Z',
    ),
  ]);
  const at = (id: number) => ORIGINAL[id] ?? [null, null];
  const fire = (
    id: number,
    date: string,
    trigger: string,
    more: Partial<FireSeed> = {},
  ): FireSeed => ({
    id,
    date,
    trigger,
    spy: at(id)[0],
    qqq: at(id)[1],
    ...more,
  });
  await seedFires([
    fire(101, '2026-03-10', '2026-03-10T14:12:30Z'),
    fire(102, '2026-03-10', '2026-03-10T14:01:00Z'),
    fire(103, '2026-03-10', '2026-03-10T14:07:30Z'),
    fire(104, '2026-03-10', '2026-03-10T14:02:00Z'),
    fire(201, '2026-05-12', '2026-05-12T15:27:30Z'),
    fire(202, '2026-05-12', '2026-05-12T15:28:00Z', { fallback: true }),
    fire(203, '2026-05-12', '2026-05-12T15:22:10Z'),
    fire(301, '2026-12-10', '2026-12-10T16:05:20Z', {
      inserted: '2026-12-10T16:06:05Z',
    }),
    fire(302, '2026-12-10', '2026-12-10T16:09:00Z', {
      inserted: '2026-12-10T16:12:30Z',
    }),
    fire(303, '2026-12-10', '2026-12-10T16:11:00Z', {
      inserted: '2026-12-10T16:11:40Z',
      fallback: true,
    }),
    fire(304, '2026-12-10', '2026-12-10T16:12:05Z', {
      inserted: '2026-12-10T16:12:08Z',
    }),
    fire(305, '2026-12-10', '2026-12-10T16:16:50Z', {
      inserted: '2026-12-10T16:22:00Z',
    }),
  ]);
}

/** Every fire's two ETF diffs, as the database's text. */
async function diffs(): Promise<
  Record<number, [string | null, string | null]>
> {
  const rows = (
    await db.query<{ id: string; spy: string | null; qqq: string | null }>(
      `SELECT id::text AS id, spy_etf_diff::text AS spy, qqq_etf_diff::text AS qqq
         FROM lottery_finder_fires ORDER BY id`,
    )
  ).rows;
  return Object.fromEntries(rows.map((r) => [Number(r.id), [r.spy, r.qqq]]));
}

/** A hash of every other column of every fire: the repair must not move one. */
async function otherColumns(): Promise<string[]> {
  return (
    await db.query<{ h: string }>(
      `SELECT id || ':' || md5((to_jsonb(f) - 'spy_etf_diff' - 'qqq_etf_diff')::text) AS h
         FROM lottery_finder_fires f ORDER BY id`,
    )
  ).rows.map((r) => r.h);
}

const file = (name: string): string => join(dir, `${name}-${++counter}.json`);
const readPlan = (path: string): PlanFile =>
  JSON.parse(readFileSync(path, 'utf8')) as PlanFile;

async function dryRunAll(): Promise<{ planFile: string; plan: PlanFile }> {
  const done = await runDryRun({
    since: null,
    until: null,
    planOut: file('plan'),
    allowNight: false,
  });
  return { planFile: done.planFile, plan: done.plan };
}

// ── The dry run ─────────────────────────────────────────────────────────────

describe('the dry run', () => {
  it('plans every fire through the cutoff by the rule for history, exact to the NUMERIC text, and writes nothing to the database', async () => {
    await seedWorld();
    const before = await diffs();

    const result = await runDryRun({
      since: null,
      until: null,
      planOut: file('plan'),
      allowNight: false,
    });

    expect(result.database).toBe(DATABASE);
    expect(result.plan.rows).toEqual([
      {
        id: 101,
        date: '2026-03-10',
        spyOld: '24691357.019999996',
        spyNew: '-7.25',
        qqqOld: null,
        qqqNew: '1.00',
      },
      {
        id: 102,
        date: '2026-03-10',
        spyOld: '5.5',
        spyNew: null,
        qqqOld: '0',
        qqqNew: null,
      },
      {
        id: 104,
        date: '2026-03-10',
        spyOld: '24691357.019999996',
        spyNew: '24691357.02',
        qqqOld: '60',
        qqqNew: '60',
      },
      {
        id: 201,
        date: '2026-05-12',
        spyOld: '0',
        spyNew: '7.50',
        qqqOld: '0',
        qqqNew: '2.00',
      },
      {
        id: 203,
        date: '2026-05-12',
        spyOld: '0',
        spyNew: '1333333.32',
        qqqOld: '0',
        qqqNew: '0',
      },
    ]);
    expect(result.plan).toMatchObject({
      database: DATABASE,
      scope: { date: null, since: null, until: null },
      historyLagSeconds: 120,
      read: 7,
      fallback: 1,
      changed: 5,
      // No old value here is live's float of its own new row.
      floatTailOnly: 0,
      // 2026-03-10's six rows and 2026-05-12's four; market_tide is not read.
      etfRowsRead: 10,
      etfRowsWithNull: 2,
      firesWithTwin: 0,
    });
    expect(result.plan.ranges).toEqual([
      {
        label: 'before 2026-04-07',
        first: '2026-03-10',
        last: '2026-03-10',
        fires: 4,
        fallback: 0,
        // 104 too is a real change: 24691357.019999996 is not live's float
        // of 14:00 (30000000.15 - 5308643.13 is 24691357.02 in a float).
        spy: {
          unchanged: 1,
          zeroToValue: 0,
          zeroToNull: 0,
          nullToValue: 0,
          valueToOther: 2,
          valueToNull: 1,
          floatTail: 0,
        },
        qqq: {
          unchanged: 2,
          zeroToValue: 0,
          zeroToNull: 1,
          nullToValue: 1,
          valueToOther: 0,
          valueToNull: 0,
          floatTail: 0,
        },
      },
      {
        label: '2026-04-07 to 2026-11-06',
        first: '2026-05-12',
        last: '2026-05-12',
        fires: 3,
        fallback: 1,
        spy: {
          unchanged: 1,
          zeroToValue: 2,
          zeroToNull: 0,
          nullToValue: 0,
          valueToOther: 0,
          valueToNull: 0,
          floatTail: 0,
        },
        qqq: {
          unchanged: 2,
          zeroToValue: 1,
          zeroToNull: 0,
          nullToValue: 0,
          valueToOther: 0,
          valueToNull: 0,
          floatTail: 0,
        },
      },
    ]);
    // The samples, with the row each value came from.
    expect(result.samples).toContainEqual({
      range: 'before 2026-04-07',
      column: 'spy_etf_diff',
      kind: 'valueToOther',
      id: 104,
      date: '2026-03-10',
      triggerUs: Date.parse('2026-03-10T14:02:00Z') * 1000,
      old: '24691357.019999996',
      new: '24691357.02',
      labelUs: Date.parse('2026-03-10T14:00:00Z') * 1000,
    });
    expect(
      result.samples
        .filter((s) => s.column === 'spy_etf_diff' && s.kind === 'valueToOther')
        .map((s) => s.id),
    ).toEqual([101, 104]);
    // The file is the plan, and the database is untouched.
    expect(readPlan(result.planFile)).toEqual(result.plan);
    expect(await diffs()).toEqual(before);
    expect(queries.every((q) => !/^\s*(UPDATE|INSERT|DELETE)/i.test(q))).toBe(
      true,
    );
  });

  it('reports parity on the fires after the cutoff: the write-time rule reproduces live, and the rule for history misses by kind', async () => {
    await seedWorld();

    const { plan } = await dryRunAll();

    // 301: 16:05 was written after the insert, and live's float diff
    //      1333333.3199999998 is matched. 302: 16:10 was written before the
    //      insert but is labelled after the trigger. 303: fallback. 304: the
    //      rule picks 16:10, newer than live's 16:05. 305: live saw 16:15, newer
    //      than the rule's 16:10. Only 301's spy matches by live's float, under
    //      both rules; every other match is exact NUMERIC.
    const misses = { liveNewer: 1, historyNewer: 1, other: 0 };
    expect(plan.parity).toEqual({
      first: '2026-12-10',
      last: '2026-12-10',
      fires: 5,
      fallback: 1,
      spy: {
        writeTime: { match: 4, floatMatch: 1, unexplained: 0 },
        history: { match: 2, floatMatch: 1, ...misses },
      },
      qqq: {
        writeTime: { match: 4, floatMatch: 0, unexplained: 0 },
        history: { match: 2, floatMatch: 0, ...misses },
      },
      gate: 'pass',
    });
    expect(exitCodeOfDryRun({ plan })).toBe(0);
  });

  it('fails the gate on an unexplained miss, names the fire, and an apply of that plan refuses', async () => {
    await seedWorld();
    // A live fire whose stored value no row gives.
    await seedFires([
      {
        id: 306,
        date: '2026-12-10',
        trigger: '2026-12-10T16:17:00Z',
        inserted: '2026-12-10T16:17:30Z',
        spy: '42',
        qqq: '7',
      },
    ]);

    const result = await runDryRun({
      since: null,
      until: null,
      planOut: file('plan'),
      allowNight: false,
    });

    expect(result.plan.parity.spy.writeTime).toEqual({
      match: 4,
      floatMatch: 1,
      unexplained: 1,
    });
    expect(result.plan.parity.qqq.writeTime).toEqual({
      match: 5,
      floatMatch: 0,
      unexplained: 0,
    });
    expect(result.plan.parity.gate).toBe('fail');
    expect(exitCodeOfDryRun(result)).toBe(1);
    expect(result.unexplained).toEqual([
      {
        column: 'spy_etf_diff',
        id: 306,
        date: '2026-12-10',
        triggerUs: Date.parse('2026-12-10T16:17:00Z') * 1000,
        insertedUs: Date.parse('2026-12-10T16:17:30Z') * 1000,
        stored: '42',
        picked: {
          diff: '35.00',
          labelUs: Date.parse('2026-12-10T16:15:00Z') * 1000,
          writtenUs: Date.parse('2026-12-10T16:16:40Z') * 1000,
        },
      },
    ]);
    const before = await diffs();
    await expect(
      runApply({
        planFile: result.planFile,
        backupOut: file('backup'),
        all: true,
        allowNight: false,
      }),
    ).rejects.toThrow(/failed its parity gate.*Nothing was written/);
    expect(await diffs()).toEqual(before);
  });

  it('reads a NULL ncp or npp as 0, as live’s Number(null) does', async () => {
    await seedWorld();

    const { plan } = await dryRunAll();

    // 14:10's spy row has ncp NULL (0 - 7.25) and its qqq row npp NULL (1.00 - 0).
    expect(plan.rows.find((r) => r.id === 101)).toMatchObject({
      spyNew: '-7.25',
      qqqNew: '1.00',
    });
  });

  it('takes the newest flow_data id when two rows share a label, and counts the fire', async () => {
    await seedWorld();
    // A second spy row labelled 15:25 under another date (a wrong-day copy, as
    // the unique key allows), inserted after the world: the higher id.
    await db.query(
      `INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at)
       VALUES ('2026-05-11', '2026-05-12T15:25:00Z', $1, 12.00, 2.50, 100, '2026-05-12T15:25:00Z')`,
      [SPY],
    );

    const { plan } = await runDryRun({
      since: '2026-05-12',
      until: '2026-05-12',
      planOut: file('plan'),
      allowNight: false,
    });

    // 201 picks 15:25 (9.50 from the newer row, not 7.50); 203 picks 15:20.
    expect(plan.rows.find((r) => r.id === 201)).toMatchObject({
      spyNew: '9.50',
      qqqNew: '2.00',
    });
    expect(plan.firesWithTwin).toBe(1);
  });

  it('counts an old value that is live’s float of its new row as a dropped float tail, apart from real changes, and still writes it', async () => {
    await seedWorld();
    // 15:20's spy diff is 1333333.32; live's float of it, 1333333.3199999998.
    await seedFires([
      {
        id: 204,
        date: '2026-05-12',
        trigger: '2026-05-12T15:22:10Z',
        spy: '1333333.3199999998',
        qqq: '0',
      },
      {
        id: 205,
        date: '2026-05-12',
        trigger: '2026-05-12T15:22:10Z',
        spy: '1333333.3199999998',
        qqq: '9',
      },
    ]);

    const { plan, planFile, samples } = await runDryRun({
      since: '2026-05-12',
      until: '2026-05-12',
      planOut: file('plan'),
      allowNight: false,
    });

    expect(plan.rows.filter((r) => r.id > 203)).toEqual([
      {
        id: 204,
        date: '2026-05-12',
        spyOld: '1333333.3199999998',
        spyNew: '1333333.32',
        qqqOld: '0',
        qqqNew: '0',
      },
      {
        id: 205,
        date: '2026-05-12',
        spyOld: '1333333.3199999998',
        spyNew: '1333333.32',
        qqqOld: '9',
        qqqNew: '0.00',
      },
    ]);
    // 204 changes nothing but the tail; 205's qqq is a real change.
    expect(plan.floatTailOnly).toBe(1);
    expect(plan.ranges[0]?.spy).toMatchObject({
      floatTail: 2,
      valueToOther: 0,
    });
    expect(plan.ranges[0]?.qqq).toMatchObject({
      floatTail: 0,
      valueToOther: 1,
    });
    expect(
      samples.filter((s) => s.kind === 'floatTail').map((s) => s.id),
    ).toEqual([204, 205]);

    await runApply({
      planFile,
      backupOut: file('backup'),
      all: false,
      allowNight: false,
    });
    const now = await diffs();
    expect(now[204]).toEqual(['1333333.32', '0']);
    expect(now[205]).toEqual(['1333333.32', '0.00']);
  });

  it('matches a stored value that is its row’s exact NUMERIC diff, which live’s float would not give', async () => {
    await seedWorld();
    // 16:00's spy diff is 1333333.32 in NUMERIC, 1333333.3199999998 in float.
    await seedFires([
      {
        id: 307,
        date: '2026-12-10',
        trigger: '2026-12-10T16:03:00Z',
        inserted: '2026-12-10T16:03:30Z',
        spy: '1333333.32',
        qqq: '1',
      },
    ]);

    const { plan } = await dryRunAll();

    expect(plan.parity.fires).toBe(6);
    // 307 matches exactly under both rules; 301 is still the one float match.
    expect(plan.parity.spy).toEqual({
      writeTime: { match: 5, floatMatch: 1, unexplained: 0 },
      history: {
        match: 3,
        floatMatch: 1,
        liveNewer: 1,
        historyNewer: 1,
        other: 0,
      },
    });
    expect(plan.parity.gate).toBe('pass');
  });

  it('gives the gate no pass when no live fire after the cutoff was there to check, and an apply of that plan refuses', async () => {
    await seedFlow(etf('2026-03-10T14:10:00Z', [null, '7.25'], ['1.00', null]));
    await seedFires([
      {
        id: 101,
        date: '2026-03-10',
        trigger: '2026-03-10T14:12:30Z',
        spy: '24691357.019999996',
        qqq: null,
      },
      // After the cutoff, only a fallback fire: nothing to check live against.
      {
        id: 303,
        date: '2026-12-10',
        trigger: '2026-12-10T16:11:00Z',
        inserted: '2026-12-10T16:11:40Z',
        spy: null,
        qqq: null,
        fallback: true,
      },
    ]);

    const result = await runDryRun({
      since: null,
      until: null,
      planOut: file('plan'),
      allowNight: false,
    });

    expect(result.plan.parity).toMatchObject({
      fires: 1,
      fallback: 1,
      gate: 'none',
    });
    expect(exitCodeOfDryRun(result)).toBe(1);
    const before = await diffs();
    await expect(
      runApply({
        planFile: result.planFile,
        backupOut: file('backup'),
        all: true,
        allowNight: false,
      }),
    ).rejects.toThrow(
      /checked no live fire dated after 2026-11-06.*Nothing was written/,
    );
    expect(await diffs()).toEqual(before);
  });

  it('counts a fire as a fallback only when all six macro diffs are NULL', async () => {
    await seedWorld();
    const columns: MacroColumn[] = [
      'mkt_tide_diff',
      'mkt_tide_otm_diff',
      'spx_flow_diff',
      'zero_dte_diff',
    ];
    // Six fires at 101's trigger (the rule gives 14:10: -7.25 and 1.00), each
    // with exactly one of the six macro diffs set.
    const at = (id: number, more: Partial<FireSeed>): FireSeed => ({
      id,
      date: '2026-03-10',
      trigger: '2026-03-10T14:12:30Z',
      spy: null,
      qqq: null,
      fallback: true,
      ...more,
    });
    await seedFires([
      ...columns.map((column, i) =>
        at(111 + i, { macro: { [column]: '1.25' } }),
      ),
      at(115, { spy: '5' }),
      at(116, { qqq: '5' }),
    ]);

    const { plan } = await runDryRun({
      since: '2026-03-10',
      until: '2026-03-10',
      planOut: file('plan'),
      allowNight: false,
    });

    expect(plan.fallback).toBe(0);
    expect(plan.rows.filter((r) => r.id > 110)).toEqual(
      [111, 112, 113, 114, 115, 116].map((id) => ({
        id,
        date: '2026-03-10',
        spyOld: id === 115 ? '5' : null,
        spyNew: '-7.25',
        qqqOld: id === 116 ? '5' : null,
        qqqNew: '1.00',
      })),
    );
  });

  it('samples each date range on its own: two a range, kind and column', async () => {
    await seedWorld();
    // Three more 0 -> value fires before 04-07, ahead of 201 and 203 by date.
    await seedFires(
      [121, 122, 123].map((id) => ({
        id,
        date: '2026-03-10',
        trigger: '2026-03-10T14:12:30Z',
        spy: '0',
        qqq: '0',
      })),
    );

    const { samples } = await runDryRun({
      since: null,
      until: null,
      planOut: file('plan'),
      allowNight: false,
    });

    expect(
      samples
        .filter((s) => s.column === 'spy_etf_diff' && s.kind === 'zeroToValue')
        .map((s) => [s.range, s.id]),
    ).toEqual([
      ['before 2026-04-07', 121],
      ['before 2026-04-07', 122],
      ['2026-04-07 to 2026-11-06', 201],
      ['2026-04-07 to 2026-11-06', 203],
    ]);
  });

  it('never plans a fire dated after the cutoff: an --until past it is refused before any read', async () => {
    await seedWorld();
    const planOut = file('plan');

    await expect(
      runDryRun({
        since: null,
        until: '2026-12-10',
        planOut,
        allowNight: false,
      }),
    ).rejects.toThrow(/--until 2026-12-10 is after 2026-11-06/);
    expect(queries).toEqual([]);
    expect(existsSync(planOut)).toBe(false);

    const { plan } = await dryRunAll();
    expect(plan.rows.every((r) => r.date <= '2026-11-06')).toBe(true);
  });

  it('covers one date with --since and --until on it', async () => {
    await seedWorld();

    const result = await runDryRun({
      since: '2026-05-12',
      until: '2026-05-12',
      planOut: file('plan'),
      allowNight: false,
    });

    expect(result.plan.rows.map((r) => r.id)).toEqual([201, 203]);
    expect(result.plan.read).toBe(3);
  });

  it('refuses an existing plan file before reading anything', async () => {
    await seedWorld();
    const planOut = file('plan');
    writeFileSync(planOut, 'keep me');

    await expect(
      runDryRun({ since: null, until: null, planOut, allowNight: false }),
    ).rejects.toThrow(/Refusing to overwrite .*Nothing was read or written/);
    expect(queries).toEqual([]);
    expect(readFileSync(planOut, 'utf8')).toBe('keep me');
  });

  it('refuses the guarded windows before any read: the crons’ hours always, the night without --allow-night', async () => {
    await seedWorld();
    const { planFile } = await dryRunAll();
    queries.length = 0;

    vi.setSystemTime(new Date('2026-12-16T16:00:00Z')); // Wednesday 10:00 CST
    await expect(
      runDryRun({
        since: null,
        until: null,
        planOut: file('plan'),
        allowNight: true,
      }),
    ).rejects.toThrow(/Refusing to run 08:15–15:30 CT on a weekday/);
    await expect(
      runApply({
        planFile,
        backupOut: file('backup'),
        all: true,
        allowNight: true,
      }),
    ).rejects.toThrow(/Refusing to run 08:15–15:30 CT on a weekday/);

    vi.setSystemTime(new Date('2026-12-17T04:00:00Z')); // Wednesday 22:00 CST
    await expect(
      runUndo({ file: planFile, apply: true, allowNight: false }),
    ).rejects.toThrow(/between 18:00 and 05:00 CT.*--allow-night/);
    await expect(
      runDryRun({
        since: null,
        until: null,
        planOut: file('plan'),
        allowNight: false,
      }),
    ).rejects.toThrow(/between 18:00 and 05:00 CT/);

    expect(queries).toEqual([]);
  });

  it('surfaces a failed read and writes no plan', async () => {
    await seedWorld();
    const planOut = file('plan');
    failWhen = (text) =>
      /WITH ORDINALITY AS t\(so/.test(text) ? new Error('relation lost') : null;

    await expect(
      runDryRun({ since: null, until: null, planOut, allowNight: false }),
    ).rejects.toThrow('relation lost');
    expect(existsSync(planOut)).toBe(false);
  });
});

// ── Apply and undo ──────────────────────────────────────────────────────────

describe('apply and undo', () => {
  it('applies the plan, a second dry run finds nothing, and the undo restores every old value byte for byte', async () => {
    await seedWorld();
    const before = await otherColumns();
    const { planFile } = await dryRunAll();
    const backupOut = file('backup');

    const applied = await runApply({
      planFile,
      backupOut,
      all: true,
      allowNight: false,
    });

    expect(applied).toMatchObject({
      database: DATABASE,
      planned: 5,
      alreadyDone: 0,
      written: 5,
      alreadyNew: 0,
      changedBySomeoneElse: [],
      batches: 1,
    });
    expect(exitCodeOfApply(applied)).toBe(0);
    // The backup is the plan, byte for byte.
    expect(readFileSync(applied.backupFile)).toEqual(readFileSync(planFile));
    expect(await diffs()).toEqual(REPAIRED);
    // No other column of any fire moved (takeit inputs, scores, outcomes...).
    expect(await otherColumns()).toEqual(before);

    const again = await dryRunAll();
    expect(again.plan.changed).toBe(0);
    expect(again.plan.rows).toEqual([]);

    const undone = await runUndo({
      file: applied.backupFile,
      apply: true,
      allowNight: false,
    });

    expect(undone).toEqual({
      apply: true,
      rows: 5,
      restored: 5,
      already: 0,
      changedSince: [],
      database: DATABASE,
    });
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(await diffs()).toEqual(ORIGINAL);
    expect(await otherColumns()).toEqual(before);
  });

  it('keeps a fallback fire NULL though ETF rows exist in its window', async () => {
    await seedWorld();
    const { planFile, plan } = await dryRunAll();

    await runApply({
      planFile,
      backupOut: file('backup'),
      all: true,
      allowNight: false,
    });

    expect(plan.rows.map((r) => r.id)).not.toContain(202);
    expect((await diffs())[202]).toEqual([null, null]);
  });

  it('never writes a fire dated after the cutoff: not from a plan, nor from a batch', async () => {
    await seedWorld();
    const { planFile, plan } = await dryRunAll();
    const after = (await diffs())[304];

    // A plan edited to list a fire after the cutoff is not a plan this tool wrote.
    const edited = file('edited');
    writeFileSync(
      edited,
      JSON.stringify({
        ...plan,
        changed: plan.changed + 1,
        rows: [
          ...plan.rows,
          {
            id: 304,
            date: '2026-12-10',
            spyOld: '15',
            spyNew: '25.00',
            qqqOld: '3',
            qqqNew: '5.00',
          },
        ],
      }),
    );
    await expect(
      runApply({
        planFile: edited,
        backupOut: file('backup'),
        all: true,
        allowNight: false,
      }),
    ).rejects.toThrow(/is not a dry-run plan this script wrote/);

    // The batch itself refuses it, under its own date or a false one.
    const sql = getDb();
    for (const date of ['2026-12-10', '2026-05-12']) {
      const outcome = await applyBatch(sql, [
        {
          id: 304,
          date,
          spyOld: '15',
          spyNew: '25.00',
          qqqOld: '3',
          qqqNew: '5.00',
        },
      ]);
      expect(outcome).toEqual({ moved: [], already: [], changed: [304] });
    }
    expect((await diffs())[304]).toEqual(after);

    await runApply({
      planFile,
      backupOut: file('backup'),
      all: true,
      allowNight: false,
    });
    const now = await diffs();
    for (const id of [301, 302, 303, 304, 305])
      expect(now[id]).toEqual(ORIGINAL[id]);
  });

  it.each<[string, (p: PlanFile) => unknown, RegExp]>([
    [
      'a fire in two rows',
      (p) => ({ ...p, changed: p.changed + 1, rows: [...p.rows, p.rows[0]] }),
      /a fire appears in two rows/,
    ],
    [
      'a header count that is not the rows',
      (p) => ({ ...p, changed: p.changed + 1 }),
      /a different number of rows than its header says/,
    ],
    [
      'a row that changes nothing',
      (p) => ({
        ...p,
        rows: p.rows.map((r, i) =>
          i === 0 ? { ...r, spyNew: r.spyOld, qqqNew: r.qqqOld } : r,
        ),
      }),
      /old and new text are the same is no change/,
    ],
    [
      'a scope past the cutoff',
      (p) => ({ ...p, scope: { ...p.scope, until: '2026-12-10' } }),
      /its scope ends after 2026-11-06/,
    ],
  ])(
    'refuses an edited plan, %s, in an apply and an undo before any read',
    async (_what, edit, message) => {
      await seedWorld();
      const { plan } = await dryRunAll();
      const before = await diffs();
      const edited = file('edited');
      writeFileSync(edited, JSON.stringify(edit(plan)));
      queries.length = 0;

      await expect(
        runApply({
          planFile: edited,
          backupOut: file('backup'),
          all: true,
          allowNight: false,
        }),
      ).rejects.toThrow(message);
      await expect(
        runUndo({ file: edited, apply: true, allowNight: false }),
      ).rejects.toThrow(message);

      expect(queries).toEqual([]);
      expect(await diffs()).toEqual(before);
    },
  );

  it('refuses before any write when a planned row holds a third value', async () => {
    await seedWorld();
    const { planFile } = await dryRunAll();
    await db.query(
      `UPDATE lottery_finder_fires SET spy_etf_diff = 99 WHERE id = 201`,
    );
    const before = await diffs();

    await expect(
      runApply({
        planFile,
        backupOut: file('backup'),
        all: true,
        allowNight: false,
      }),
    ).rejects.toThrow(
      /1 planned rows hold neither their old nor their new values.*Nothing was written[\s\S]*fire 201 \(2026-05-12\) holds spy 99, qqq 0/,
    );
    expect(await diffs()).toEqual(before);
    expect(queries.some((q) => /^\s*UPDATE/.test(q))).toBe(false);
  });

  it('moves no row of a batch that no longer holds its old values, and reports each', async () => {
    await seedWorld();
    const { plan } = await dryRunAll();
    const rows = plan.rows;
    await db.query(
      `UPDATE lottery_finder_fires SET spy_etf_diff = -1 WHERE id = ANY($1::bigint[])`,
      [rows.map((r) => r.id)],
    );
    const before = await diffs();

    const outcome = await applyBatch(getDb(), rows);

    expect(outcome).toEqual({
      moved: [],
      already: [],
      changed: rows.map((r) => r.id),
    });
    expect(await diffs()).toEqual(before);

    // In a mixed batch only the changed rows are left, and a row already
    // holding its new values reads as already new.
    await db.query(
      `UPDATE lottery_finder_fires SET spy_etf_diff = qqq_etf_diff WHERE id = 104`,
    );
    await db.query(
      `UPDATE lottery_finder_fires SET spy_etf_diff = 0 WHERE id IN (201, 203)`,
    );
    await db.query(
      `UPDATE lottery_finder_fires SET spy_etf_diff = 1333333.32 WHERE id = 203`,
    );
    const mixed = await applyBatch(getDb(), rows);
    expect(mixed).toEqual({
      moved: [201],
      already: [203],
      changed: [101, 102, 104],
    });
  });

  it('counts a row a retried batch finds already new: the first try committed and its answer was lost', async () => {
    await seedWorld();
    const { planFile } = await dryRunAll();
    failAfter = (text) =>
      /^UPDATE lottery_finder_fires/.test(text)
        ? new Error('fetch failed')
        : null;

    const applied = await runApply({
      planFile,
      backupOut: file('backup'),
      all: true,
      allowNight: false,
    });

    expect(applied).toMatchObject({
      written: 0,
      alreadyNew: 5,
      changedBySomeoneElse: [],
    });
    expect(exitCodeOfApply(applied)).toBe(0);
    expect(await diffs()).toEqual(REPAIRED);
  });

  it('stops on an error that comes after its batch committed, says the batch may have committed whole, and the same command counts it as done', async () => {
    await seedWorld();
    const { planFile } = await dryRunAll();
    const backupOut = file('backup');
    // Not a retryable error: withDbRetry gives it straight back.
    failAfter = (text) =>
      /^UPDATE lottery_finder_fires/.test(text)
        ? new Error('answer lost')
        : null;

    await expect(
      runApply({ planFile, backupOut, all: true, allowNight: false }),
    ).rejects.toThrow(
      /answer lost.*stopped at batch 1 of 1.*either wrote nothing or committed whole.*counts whatever was committed as already done/s,
    );
    // It committed whole.
    expect(await diffs()).toEqual(REPAIRED);

    const resumed = await runApply({
      planFile,
      backupOut,
      all: true,
      allowNight: false,
    });
    expect(resumed).toMatchObject({
      planned: 5,
      alreadyDone: 5,
      written: 0,
      batches: 0,
      changedBySomeoneElse: [],
    });
  });

  it('refuses a plan over many dates without --all, a plan for another database, and a backup path holding another file', async () => {
    await seedWorld();
    const { planFile } = await dryRunAll();
    const before = await diffs();

    await expect(
      runApply({
        planFile,
        backupOut: file('backup'),
        all: false,
        allowNight: false,
      }),
    ).rejects.toThrow(/covers more than one date \(all\).*add --all/);

    const taken = file('backup');
    writeFileSync(taken, 'another file');
    await expect(
      runApply({ planFile, backupOut: taken, all: true, allowNight: false }),
    ).rejects.toThrow(/Refusing to overwrite .*it is not a copy of/);
    expect(readFileSync(taken, 'utf8')).toBe('another file');

    process.env.DATABASE_URL = OTHER_URL;
    await expect(
      runApply({
        planFile,
        backupOut: file('backup'),
        all: true,
        allowNight: false,
      }),
    ).rejects.toThrow(
      /was written for the database ep-test\.neon\.tech\/neondb/,
    );
    await expect(
      runUndo({ file: planFile, apply: true, allowNight: false }),
    ).rejects.toThrow(
      /was written for the database ep-test\.neon\.tech\/neondb/,
    );

    expect(await diffs()).toEqual(before);
    expect(queries.some((q) => /^\s*UPDATE/.test(q))).toBe(false);
  });

  it('applies a one-date plan without --all', async () => {
    await seedWorld();
    const { planFile } = await runDryRun({
      since: '2026-05-12',
      until: '2026-05-12',
      planOut: file('plan'),
      allowNight: false,
    });

    const applied = await runApply({
      planFile,
      backupOut: file('backup'),
      all: false,
      allowNight: false,
    });

    expect(applied.written).toBe(2);
  });

  it('counts an undo without --apply, and leaves a row holding a third value alone with exit 1', async () => {
    await seedWorld();
    const { planFile } = await dryRunAll();
    const applied = await runApply({
      planFile,
      backupOut: file('backup'),
      all: true,
      allowNight: false,
    });

    expect(
      await runUndo({
        file: applied.backupFile,
        apply: false,
        allowNight: false,
      }),
    ).toEqual({
      apply: false,
      rows: 5,
      restored: 0,
      already: 0,
      changedSince: [],
      database: DATABASE,
    });
    expect(await diffs()).toEqual(REPAIRED);

    await db.query(
      `UPDATE lottery_finder_fires SET qqq_etf_diff = 8 WHERE id = 201`,
    );
    const undone = await runUndo({
      file: applied.backupFile,
      apply: true,
      allowNight: false,
    });

    expect(undone).toMatchObject({
      restored: 4,
      already: 0,
      changedSince: [201],
    });
    expect(exitCodeOfUndo(undone)).toBe(1);
    expect((await diffs())[201]).toEqual(['7.50', '8']);
  });
});

// ── An apply stopped part-way ───────────────────────────────────────────────

describe('an apply stopped part-way', () => {
  const DATE = '2026-06-02';
  const FIRST_ID = 1001;
  const FIRES = 2 * WRITE_CHUNK + 200;
  /** The fire whose write breaks the CHECK: in the third batch. */
  const STOPPER = FIRST_ID + 2 * WRITE_CHUNK + 149;

  async function seedBulk(): Promise<string> {
    await seedFlow([
      ...etf(`${DATE}T14:00:00Z`, ['10.00', '0.00'], ['20.00', '0.00']),
      ...etf('2026-12-11T14:00:00Z', ['10.00', '0.00'], ['20.00', '0.00']),
    ]);
    await seedFires([
      ...Array.from({ length: FIRES }, (_, i) => ({
        id: FIRST_ID + i,
        date: DATE,
        trigger: `${DATE}T14:05:00Z`,
        spy: '0',
        qqq: '0',
      })),
      // One live fire after the cutoff, so the parity gate has one to pass on.
      {
        id: 9001,
        date: '2026-12-11',
        trigger: '2026-12-11T14:05:00Z',
        inserted: '2026-12-11T14:05:30Z',
        spy: '10',
        qqq: '20',
      },
    ]);
    await db.exec(
      `ALTER TABLE lottery_finder_fires ADD CONSTRAINT stop_mid_apply CHECK (id <> ${STOPPER} OR spy_etf_diff = 0)`,
    );
    const { planFile, plan } = await runDryRun({
      since: DATE,
      until: DATE,
      planOut: file('plan'),
      allowNight: false,
    });
    expect(plan.rows).toHaveLength(FIRES);
    return planFile;
  }

  async function counts(): Promise<{ old: number; new: number }> {
    const row = (
      await db.query<{ old: number; new: number }>(
        `SELECT count(*) FILTER (WHERE spy_etf_diff = 0 AND qqq_etf_diff = 0)::int AS old,
                count(*) FILTER (WHERE spy_etf_diff = 10 AND qqq_etf_diff = 20)::int AS new
           FROM lottery_finder_fires WHERE date = $1::date`,
        [DATE],
      )
    ).rows[0];
    return { old: row?.old ?? -1, new: row?.new ?? -1 };
  }

  it('stops after its committed batches with an error, and the same command resumes, counting them as done', async () => {
    const planFile = await seedBulk();
    const backupOut = file('backup');

    await expect(
      runApply({ planFile, backupOut, all: false, allowNight: false }),
    ).rejects.toThrow(
      /stop_mid_apply.*stopped at batch 3 of 3, and the batches before it committed: 1000 rows.*Run the same command again to resume/s,
    );
    expect(await counts()).toEqual({ old: 200, new: 1000 });

    await db.exec(
      'ALTER TABLE lottery_finder_fires DROP CONSTRAINT stop_mid_apply',
    );
    const resumed = await runApply({
      planFile,
      backupOut,
      all: false,
      allowNight: false,
    });

    expect(resumed).toMatchObject({
      planned: FIRES,
      alreadyDone: 1000,
      written: 200,
      batches: 1,
      changedBySomeoneElse: [],
    });
    expect(await counts()).toEqual({ old: 0, new: FIRES });
  });

  it('undoes a stopped apply that was never resumed with exit 0: the untouched rows count as restored', async () => {
    const planFile = await seedBulk();
    const backupOut = file('backup');
    await expect(
      runApply({ planFile, backupOut, all: false, allowNight: false }),
    ).rejects.toThrow(/stopped at batch 3 of 3/);

    const undone = await runUndo({
      file: backupOut,
      apply: true,
      allowNight: false,
    });

    expect(undone).toMatchObject({
      rows: FIRES,
      restored: 1000,
      already: 200,
      changedSince: [],
    });
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(await counts()).toEqual({ old: FIRES, new: 0 });
  });

  it('stops an undo on a database error after its committed batches, and the same command finishes it', async () => {
    const planFile = await seedBulk();
    await db.exec(
      'ALTER TABLE lottery_finder_fires DROP CONSTRAINT stop_mid_apply',
    );
    const applied = await runApply({
      planFile,
      backupOut: file('backup'),
      all: false,
      allowNight: false,
    });
    expect(applied.written).toBe(FIRES);
    let updates = 0;
    failWhen = (text) =>
      /^UPDATE lottery_finder_fires/.test(text) && ++updates === 2
        ? new Error('constraint lost')
        : null;

    await expect(
      runUndo({ file: applied.backupFile, apply: true, allowNight: false }),
    ).rejects.toThrow(
      /constraint lost.*undo stopped at batch 2 of 3, and the batches before it committed: 500 rows restored/s,
    );

    failWhen = null;
    const finished = await runUndo({
      file: applied.backupFile,
      apply: true,
      allowNight: false,
    });
    expect(finished).toMatchObject({
      restored: 700,
      already: 500,
      changedSince: [],
    });
    expect(await counts()).toEqual({ old: FIRES, new: 0 });
  });
});
