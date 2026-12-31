// @vitest-environment node

/**
 * REAL-SQL test of the vega spike history rebuild
 * (scripts/repair-vega-spikes.ts -> ./vega-spike-repair.ts).
 *
 * Every read and write runs on pglite (Postgres in WASM), on tables built by
 * the real migrations #92 and #129 (vega_flow_etf), #93 and #96
 * (vega_spike_events) and #94 (etf_candles_1m). One module boundary is
 * replaced: `getDb()` returns a neon-shaped client over pglite, whose
 * `transaction` runs its queries in one pglite transaction, so a rolled-back
 * transaction is really rolled back. No database or network is reached; the
 * plan and backup files go to a temp directory.
 *
 * The clock is pinned (a faked `Date`) to Thursday 2026-12-31 16:00 CST: the
 * guards pass and every range date has closed. Every flow and price is made
 * up, and every time is Central (CT).
 *
 * The bars of a seeded session: minute i from the 08:30 open holds a quiet
 * value of ((i % 30) + 1) * 1,000, signs alternating. A spike of -700,000 at
 * 09:30 (minute 60) then has, by hand: prior max 30,000, median 15,500, MAD
 * 7,500, z score 700,000 / 7,500, ratio 700,000 / 30,000 and 60 bars before it.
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
const { getDbSpy } = vi.hoisted(() => ({ getDbSpy: vi.fn() }));

vi.mock('../../api/_lib/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/_lib/db.js')>()),
  getDb: () => {
    getDbSpy();
    return holder.sql;
  },
}));

import {
  exitCodeOfApply,
  exitCodeOfCheck,
  formatApply,
  formatCheck,
  formatDryRun,
  formatUndo,
  refuseWindow,
  runApply,
  runCheck,
  runDryRun,
  runUndo,
  type DryRunResult,
} from './vega-spike-repair.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_URL = 'postgres://owner:pw-secret@ep-other.neon.tech/neondb';

/** Thursday 2026-12-31 16:00 CST: after the crons, before Neon sleeps. */
const FOUR_PM_CT = '2026-12-31T22:00:00Z';

type Query = (text: string, params?: unknown[]) => Promise<unknown>;
interface LazyQuery {
  text: string;
  params: unknown[];
}

let db: PGlite;
let dir: string;
let counter = 0;
const env = { ...process.env };
/** Rejects a statement whose text and parameters it matches. */
let failWhen: ((text: string, params: unknown[]) => Error | null) | null = null;
/** Runs once, outside any transaction, just before the first statement (or transaction) it matches. */
let hooks: Array<{ match: RegExp; run: (query: Query) => Promise<void> }> = [];
/** The statements of each `transaction` call. */
const transactions: string[][] = [];
/** The statements that ran inside a transaction, rolled back or not. */
const ran: string[] = [];

beforeAll(async () => {
  db = await PGlite.create();
  for (const id of [92, 129, 93, 94, 96]) await applyMigration(db, id);
  await db.exec(`SET TimeZone = 'UTC'`);
  const check = (text: string, params: unknown[]): void => {
    const error = failWhen?.(text, params) ?? null;
    if (error) throw error;
  };
  const trigger = async (text: string): Promise<void> => {
    const at = hooks.findIndex((h) => h.match.test(text));
    if (at < 0) return;
    const [hook] = hooks.splice(at, 1);
    await hook?.run((t, p) => db.query(t, p));
  };
  const run = async (text: string, params: unknown[] = []) => {
    check(text, params);
    await trigger(text);
    return (await db.query(text, params)).rows;
  };
  const tag = (strings: TemplateStringsArray, ...params: unknown[]) =>
    run(
      strings.reduce((acc, part, i) => `${acc}$${i}${part}`),
      params,
    );
  const txn = {
    query: (text: string, params: unknown[] = []): LazyQuery => ({
      text,
      params,
    }),
  };
  holder.sql = Object.assign(tag, {
    query: run,
    transaction: async (queries: (t: typeof txn) => LazyQuery[]) => {
      const list = queries(txn);
      transactions.push(list.map((q) => q.text));
      // A hook writes on its own connection, so it runs before this one opens.
      for (const q of list) await trigger(q.text);
      return db.transaction(async (tx) => {
        const out: unknown[][] = [];
        for (const q of list) {
          // Inside, so that a failure here has earlier statements to undo.
          check(q.text, q.params);
          out.push((await tx.query(q.text, q.params)).rows);
          ran.push(q.text);
        }
        return out;
      });
    },
  });
}, 60_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(
    'TRUNCATE vega_flow_etf, vega_spike_events, etf_candles_1m RESTART IDENTITY',
  );
  dir = mkdtempSync(join(tmpdir(), 'vega-spike-repair-pglite-'));
  counter = 0;
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  hooks = [];
  transactions.length = 0;
  ran.length = 0;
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

/** The instant of a CT wall-clock time on a date of the range. */
function at(date: string, clock: string): string {
  const offset = date < '2026-11-01' ? '-05:00' : '-06:00';
  return new Date(`${date}T${clock}:00${offset}`).toISOString();
}

interface SessionBars {
  /** CT times the bars run over, `to` not included. */
  from?: string;
  to?: string;
  /** Minutes to leave out, by CT time. */
  without?: string[];
  /** Flows that replace the quiet one, by CT time. */
  spikes?: Record<string, number>;
}

/** One all-expiries bar a minute, quiet unless the spikes say otherwise. */
async function addBars(
  date: string,
  ticker: string,
  { from = '08:30', to = '15:00', without = [], spikes = {} }: SessionBars = {},
): Promise<void> {
  const open = Date.parse(at(date, '08:30'));
  const skip = new Set(without.map((c) => at(date, c)));
  const bySpike = new Map(
    Object.entries(spikes).map(([clock, flow]) => [at(date, clock), flow]),
  );
  const timestamps: string[] = [];
  const flows: number[] = [];
  const end = Date.parse(at(date, to));
  for (let ms = Date.parse(at(date, from)); ms < end; ms += 60_000) {
    const iso = new Date(ms).toISOString();
    if (skip.has(iso)) continue;
    const i = Math.round((ms - open) / 60_000);
    const quiet =
      (i % 2 === 0 ? 1 : -1) * (((((i % 30) + 30) % 30) + 1) * 1000);
    timestamps.push(iso);
    flows.push(bySpike.get(iso) ?? quiet);
  }
  await db.query(
    `INSERT INTO vega_flow_etf
       (ticker, date, timestamp, dir_vega_flow, otm_dir_vega_flow,
        total_vega_flow, otm_total_vega_flow, dir_delta_flow,
        otm_dir_delta_flow, total_delta_flow, otm_total_delta_flow,
        transactions, volume)
     SELECT $1, $2::date, t.ts, t.flow, 0, 0, 0, 0, 0, 0, 0, 1, 1
       FROM unnest($3::timestamptz[], $4::numeric[]) AS t(ts, flow)`,
    [ticker, date, timestamps, flows],
  );
}

/** Both tickers' whole session, spikes by ticker. */
async function addSession(
  date: string,
  {
    spy = {},
    qqq = {},
    to,
  }: {
    spy?: Record<string, number>;
    qqq?: Record<string, number>;
    to?: string;
  } = {},
): Promise<void> {
  await addBars(date, 'SPY', { spikes: spy, ...(to ? { to } : {}) });
  await addBars(date, 'QQQ', { spikes: qqq, ...(to ? { to } : {}) });
}

interface Stored {
  flow?: string;
  z?: string;
  vs?: string;
  priorMax?: string;
  mad?: string;
  bars?: number;
  confluence?: boolean;
  returns?: [string | null, string | null, string | null, string | null];
}

/** The standard spike's figures, as the cron writes them. */
const Z = String(700_000 / 7_500);
const VS = String(700_000 / 30_000);
const INSERTED = '2026-05-01T14:31:48.123456Z';

async function addRow(
  ticker: string,
  date: string,
  clock: string,
  {
    flow = '-700000',
    z = Z,
    vs = VS,
    priorMax = '30000',
    mad = '7500',
    bars = 60,
    confluence = false,
    returns = [null, null, null, null],
  }: Stored = {},
): Promise<number> {
  const rows = await db.query<{ id: number }>(
    `INSERT INTO vega_spike_events
       (ticker, date, timestamp, dir_vega_flow, z_score, vs_prior_max,
        prior_max, baseline_mad, bars_elapsed, confluence, fwd_return_5m,
        fwd_return_15m, fwd_return_30m, fwd_return_eod, inserted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     RETURNING id`,
    [
      ticker,
      date,
      at(date, clock),
      flow,
      z,
      vs,
      priorMax,
      mad,
      bars,
      confluence,
      ...returns,
      INSERTED,
    ],
  );
  return Number(rows.rows[0]?.id);
}

/** Candles at CT times, one price each (a rise of 1 a candle). */
async function addCandles(
  ticker: string,
  date: string,
  closes: Record<string, number>,
): Promise<void> {
  const entries = Object.entries(closes);
  await db.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, open, high, low, close, volume)
     SELECT $1, t.ts, t.px, t.px, t.px, t.px, 1
       FROM unnest($2::timestamptz[], $3::numeric[]) AS t(ts, px)`,
    [ticker, entries.map(([c]) => at(date, c)), entries.map(([, px]) => px)],
  );
}

/** Every candle the returns of a 09:30 spike need. */
const CANDLES_0930 = {
  '09:30': 100,
  '09:35': 101,
  '09:45': 102,
  '10:00': 103,
  '14:59': 104,
};

// The five dates of the standard table.
/** SPY and QQQ spikes a minute apart, nothing stored: both added, confluent. */
const A = '2026-05-01';
/** No spike; a stored SPY row at 10:00: dropped. */
const B = '2026-05-04';
/** SPY spike; stored with a wrong z score and confluence: corrected. */
const C = '2026-05-05';
/** SPY spike; stored right but confluent with nothing: kept, flag off. */
const D = '2026-05-06';
/** SPY spike; stored right, returns set: kept, not changed. */
const E = '2026-05-07';

async function seedStandard(): Promise<void> {
  await addSession(A, {
    spy: { '09:30': -700_000 },
    qqq: { '09:31': -700_000 },
  });
  await addSession(B);
  await addSession(C, { spy: { '09:30': -700_000 } });
  await addSession(D, { spy: { '09:30': -700_000 } });
  await addSession(E, { spy: { '09:30': -700_000 } });
  await addRow('SPY', B, '10:00', { confluence: true });
  await addRow('SPY', C, '09:30', {
    z: '50',
    confluence: true,
    returns: ['0.5', '0.5', '0.5', '0.5'],
  });
  await addRow('SPY', D, '09:30', { confluence: true });
  await addRow('SPY', E, '09:30', { returns: ['0.5', '0.5', '0.5', '0.5'] });
}

/** The table as text, id order: every column, so a byte-level comparison. */
async function snapshot(): Promise<Array<Record<string, unknown>>> {
  return (
    await db.query<Record<string, unknown>>(
      `SELECT id, ticker, date::text AS date, timestamp::text AS timestamp,
              dir_vega_flow::text AS dir_vega_flow, z_score::text AS z_score,
              vs_prior_max::text AS vs_prior_max, prior_max::text AS prior_max,
              baseline_mad::text AS baseline_mad, bars_elapsed, confluence,
              fwd_return_5m::text AS fwd_return_5m,
              fwd_return_15m::text AS fwd_return_15m,
              fwd_return_30m::text AS fwd_return_30m,
              fwd_return_eod::text AS fwd_return_eod,
              inserted_at::text AS inserted_at
         FROM vega_spike_events ORDER BY id`,
    )
  ).rows;
}

/** The rows of one date, `ticker HH:MM confluence`, in time order. */
async function rowsOf(date: string): Promise<string[]> {
  const rows = await db.query<{ key: string }>(
    `SELECT ticker || ' ' || to_char(timestamp AT TIME ZONE 'America/Chicago', 'HH24:MI')
            || ' ' || confluence::text AS key
       FROM vega_spike_events WHERE date = $1 ORDER BY timestamp, ticker`,
    [date],
  );
  return rows.rows.map((r) => r.key);
}

// ── Running the tool ────────────────────────────────────────

/** A new file name in the temp folder. */
function path(name: string): string {
  counter += 1;
  return join(dir, `${counter}-${name}`);
}

const dryRun = (): Promise<DryRunResult> =>
  runDryRun({ planOut: path('plan.json') });

const apply = (planFile: string, backupOut = path('backup.json')) =>
  runApply({ planFile, backupOut });

const readJson = (file: string) =>
  JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
    rows: Array<Record<string, string | null>>;
    days: Array<Record<string, unknown> & { date: string }>;
  };

/** The changed dates of a plan. */
const datesOf = (result: DryRunResult): string[] =>
  result.plan.days.map((d) => d.date);

const leftOn = (result: DryRunResult, date: string) =>
  result.plan.leftAlone.find((l) => l.date === date);

// ── The dry run ─────────────────────────────────────────────

describe('dry run', () => {
  it('plans every change, counts them, and writes nothing to the database', async () => {
    await seedStandard();
    const before = await snapshot();

    const result = await dryRun();

    expect(await snapshot()).toEqual(before);
    expect(transactions).toEqual([]);
    expect(result.database).toBe(DATABASE);
    const { plan } = result;
    expect(plan).toMatchObject({
      database: DATABASE,
      first: '2026-04-29',
      last: '2026-12-30',
      totals: { kept: 2, corrected: 1, dropped: 1, added: 2, pairs: 1 },
    });
    // E needs no change.
    expect(datesOf(result)).toEqual([A, B, C, D]);
    const [dayA, dayB, dayC, dayD] = plan.days;
    expect(dayA?.insert.map((h) => [h.ticker, h.timestamp])).toEqual([
      ['SPY', '2026-05-01T14:30:00.000000Z'],
      ['QQQ', '2026-05-01T14:31:00.000000Z'],
    ]);
    expect(dayA?.insert[0]).toMatchObject({
      dir_vega_flow: '-700000',
      z_score: Z,
      vs_prior_max: VS,
      prior_max: '30000',
      baseline_mad: '7500',
      bars_elapsed: '60',
    });
    expect(dayA?.confluence.map((c) => c.confluence)).toEqual([true, true]);
    // The dropped row as it is now, every column.
    expect(dayB?.delete).toEqual([
      {
        id: '1',
        ticker: 'SPY',
        date: B,
        timestamp: '2026-05-04T15:00:00.000000Z',
        dir_vega_flow: '-700000',
        z_score: Z,
        vs_prior_max: VS,
        prior_max: '30000',
        baseline_mad: '7500',
        bars_elapsed: '60',
        confluence: 'true',
        fwd_return_5m: null,
        fwd_return_15m: null,
        fwd_return_30m: null,
        fwd_return_eod: null,
        inserted_at: INSERTED,
      },
    ]);
    expect(dayC?.correct[0]?.row.z_score).toBe('50');
    expect(dayC?.correct[0]?.figures.z_score).toBe(Z);
    expect(dayC?.confluence).toEqual([
      expect.objectContaining({ ticker: 'SPY', confluence: false }),
    ]);
    expect(dayD?.keep).toHaveLength(1);
    expect(dayD?.confluence[0]?.confluence).toBe(false);
    // The file on disk is the plan, and never holds the credentials.
    const onDisk = readFileSync(result.planFile, 'utf8');
    expect(JSON.parse(onDisk)).toEqual(plan);
    expect(onDisk).not.toContain('pw-secret');
    expect(onDisk).not.toContain('owner');
  });

  it('keeps a stored figure that differs only by how it prints, and corrects one that really differs', async () => {
    await addSession(A, { spy: { '09:30': -700_000 } });
    await addSession(B, { spy: { '09:30': -700_000 } });
    await addSession(C, { spy: { '09:30': -700_000 } });
    // Ten digits of each quotient: within 1e-9 of what the rule works out.
    await addRow('SPY', A, '09:30', {
      z: '93.33333333',
      vs: '23.33333333',
    });
    await addRow('SPY', B, '09:30', { z: '93.34' });
    await addRow('SPY', C, '09:30', { bars: 59 });

    const result = await dryRun();

    expect(datesOf(result)).toEqual([B, C]);
    expect(result.plan.totals).toMatchObject({ kept: 1, corrected: 2 });
  });

  it('leaves a session alone whole when either ticker lacks more than 5 of its minutes', async () => {
    const last6 = ['14:54', '14:55', '14:56', '14:57', '14:58', '14:59'];
    // QQQ lacks 6 minutes: left alone, its stored row and all.
    await addBars(A, 'SPY', { spikes: { '09:30': -700_000 } });
    await addBars(A, 'QQQ', { without: last6 });
    await addRow('SPY', A, '10:00');
    // QQQ lacks 5: rebuilt.
    await addBars(B, 'SPY', { spikes: { '09:30': -700_000 } });
    await addBars(B, 'QQQ', { without: last6.slice(1) });
    // Half a session of SPY bars.
    await addBars(C, 'SPY', { to: '11:45' });
    await addBars(C, 'QQQ');
    await addRow('SPY', C, '10:00');
    // No bars at all.
    await addRow('SPY', D, '10:00');

    const result = await dryRun();

    expect(datesOf(result)).toEqual([B]);
    expect(leftOn(result, A)).toEqual({
      date: A,
      rows: 1,
      short: [{ ticker: 'QQQ', bars: 384, minutes: 390 }],
    });
    expect(leftOn(result, B)).toBeUndefined();
    expect(leftOn(result, C)).toEqual({
      date: C,
      rows: 1,
      short: [{ ticker: 'SPY', bars: 195, minutes: 390 }],
    });
    expect(leftOn(result, D)).toEqual({
      date: D,
      rows: 1,
      short: [
        { ticker: 'SPY', bars: 0, minutes: 390 },
        { ticker: 'QQQ', bars: 0, minutes: 390 },
      ],
    });
    // Nothing is counted for a session left alone.
    expect(result.plan.totals).toMatchObject({ added: 1, dropped: 0 });
  });

  it('judges a half day by its own 210 minutes, to 11:59 CT', async () => {
    const half = '2026-11-27';
    await addBars(half, 'SPY', {
      to: '12:00',
      spikes: { '09:30': -700_000 },
    });
    // A bar at the close that would be a hit: it is no session minute.
    await addBars(half, 'SPY', {
      from: '12:00',
      to: '12:01',
      spikes: { '12:00': -5_000_000 },
    });
    await addBars(half, 'QQQ', { to: '12:00' });

    const result = await dryRun();

    expect(leftOn(result, half)).toBeUndefined();
    expect(result.plan.days.find((d) => d.date === half)?.insert).toHaveLength(
      1,
    );
    expect(result.plan.totals.added).toBe(1);
  });

  it('judges the open to before the close only: a pre-market bar and the close’s bar count for nothing', async () => {
    // Pre-market bars with a hit at 08:29 by the rule, if it were read.
    await addBars(A, 'SPY', {
      from: '06:30',
      to: '08:30',
      spikes: { '08:29': -5_000_000 },
    });
    await addBars(A, 'SPY', { spikes: { '09:30': -700_000 } });
    // And one at the close, 15:00.
    await addBars(A, 'SPY', {
      from: '15:00',
      to: '15:01',
      spikes: { '15:00': -5_000_000 },
    });
    await addBars(A, 'QQQ');

    const result = await dryRun();

    const day = result.plan.days.find((d) => d.date === A);
    expect(day?.insert.map((h) => [h.timestamp, h.bars_elapsed])).toEqual([
      ['2026-05-01T14:30:00.000000Z', '60'],
    ]);
  });

  it('does not pair SPY and QQQ two minutes apart', async () => {
    await addSession(A, {
      spy: { '09:30': -700_000 },
      qqq: { '09:32': -700_000 },
    });

    const result = await dryRun();

    expect(result.plan.totals).toMatchObject({ added: 2, pairs: 0 });
    await apply(result.planFile);
    expect(await rowsOf(A)).toEqual(['SPY 09:30 false', 'QQQ 09:32 false']);
  });

  it('never calls an infinite figure equal to a finite one', async () => {
    // Every bar before the spike at zero: no earlier peak to divide by.
    const zeros = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => {
        const minute = 8 * 60 + 30 + i;
        const hh = String(Math.floor(minute / 60)).padStart(2, '0');
        return [`${hh}:${String(minute % 60).padStart(2, '0')}`, 0];
      }),
    );
    await addSession(A, { spy: { ...zeros, '09:30': -700_000 } });
    await addSession(B, { spy: { ...zeros, '09:30': -700_000 } });
    const stored = { z: '700000', priorMax: '0', mad: '1' };
    await addRow('SPY', A, '09:30', { ...stored, vs: '5' });
    await addRow('SPY', B, '09:30', { ...stored, vs: 'Infinity' });

    const result = await dryRun();

    expect(datesOf(result)).toEqual([A]);
    expect(result.plan.days[0]?.correct[0]?.figures.vs_prior_max).toBe(
      'Infinity',
    );
    expect(result.plan.totals).toMatchObject({ kept: 1, corrected: 1 });
  });

  it('reads the all-expiries bars only: a per-expiry bar counts for nothing', async () => {
    await addSession(A);
    // The same minute as a quiet all-expiries bar, under the 0DTE expiry.
    await db.query(
      `INSERT INTO vega_flow_etf
         (ticker, date, timestamp, expiry, dir_vega_flow, otm_dir_vega_flow,
          total_vega_flow, otm_total_vega_flow, dir_delta_flow,
          otm_dir_delta_flow, total_delta_flow, otm_total_delta_flow,
          transactions, volume)
       VALUES ('SPY', $1::date, $2, $1::date, -5000000, 0, 0, 0, 0, 0, 0, 0, 1, 1)`,
      [A, at(A, '10:00')],
    );

    const result = await dryRun();

    expect(leftOn(result, A)).toBeUndefined();
    expect(result.plan.totals.added).toBe(0);
  });

  it('names a stored row dated on a day with no session, and leaves it', async () => {
    const saturday = '2026-05-02';
    await addRow('SPY', saturday, '10:00');

    const result = await dryRun();

    expect(result.plan.days).toEqual([]);
    expect(leftOn(result, saturday)).toEqual({
      date: saturday,
      rows: 1,
      short: [],
    });
  });

  it('writes no plan file when a read fails, and says which error', async () => {
    await seedStandard();
    failWhen = (text) =>
      text.includes('FROM vega_flow_etf') ? new Error('connection lost') : null;
    const planOut = path('plan.json');

    await expect(runDryRun({ planOut })).rejects.toThrow('connection lost');

    expect(existsSync(planOut)).toBe(false);
  });
});

// ── Apply ───────────────────────────────────────────────────

describe('apply', () => {
  it('deletes, corrects in place, inserts and sets confluence both ways', async () => {
    await seedStandard();
    const before = await snapshot();
    const { planFile } = await dryRun();

    const result = await apply(planFile);

    expect(result).toMatchObject({
      database: DATABASE,
      changed: [A, B, C, D],
      passedOver: [],
      counts: { deleted: 1, inserted: 2, corrected: 1 },
    });
    expect(await rowsOf(A)).toEqual(['SPY 09:30 true', 'QQQ 09:31 true']);
    expect(await rowsOf(B)).toEqual([]);
    expect(await rowsOf(C)).toEqual(['SPY 09:30 false']);
    expect(await rowsOf(D)).toEqual(['SPY 09:30 false']);
    expect(await rowsOf(E)).toEqual(['SPY 09:30 false']);
    const after = await snapshot();
    const byId = (rows: typeof after, id: number) =>
      rows.find((r) => r.id === id);
    // C was corrected in place: same id and inserted_at, the returns kept.
    expect(byId(after, 2)).toMatchObject({
      z_score: Z,
      inserted_at: byId(before, 2)?.inserted_at,
      fwd_return_5m: '0.5',
    });
    // D and E keep theirs.
    expect(byId(after, 3)?.inserted_at).toBe(byId(before, 3)?.inserted_at);
    expect(byId(after, 4)).toEqual(byId(before, 4));
  });

  it('writes the backup first: every column of every row of the range', async () => {
    await seedStandard();
    const before = await snapshot();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');

    const result = await apply(planFile, backupOut);

    expect(result.backupFile).toBe(backupOut);
    const backup = readJson(backupOut);
    expect(backup).toMatchObject({ database: DATABASE, total: 4 });
    expect(backup.rows).toHaveLength(4);
    expect(backup.rows.map((r) => [r.id, r.date, r.z_score])).toEqual(
      before.map((r) => [String(r.id), r.date, r.z_score]),
    );
    expect(backup.rows[0]?.inserted_at).toBe(INSERTED);
    expect(JSON.stringify(backup)).not.toContain('pw-secret');
  });

  it('writes nothing when the backup path exists', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');
    writeFileSync(backupOut, '{"keep":"me"}');
    const before = await snapshot();

    await expect(apply(planFile, backupOut)).rejects.toThrow(
      `Refusing to overwrite ${backupOut}`,
    );

    expect(await snapshot()).toEqual(before);
    expect(transactions).toEqual([]);
  });

  it('changes nothing on a second run with the same plan', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    await apply(planFile);
    const once = await snapshot();
    transactions.length = 0;

    const again = await apply(planFile);

    expect(again).toMatchObject({
      changed: [],
      passedOver: [A, B, C, D],
      counts: { deleted: 0, inserted: 0, corrected: 0 },
    });
    expect(await snapshot()).toEqual(once);
    expect(transactions).toEqual([]);
  });

  it('is finished by the next run after stopping at the third date', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    let guards = 0;
    failWhen = (text) => {
      if (!text.startsWith('DO $vega$')) return null;
      guards += 1;
      return guards === 3 ? new Error('connection lost') : null;
    };

    await expect(apply(planFile)).rejects.toThrow(
      /connection lost\. Stopped at 2026-05-05\. .*done before it \(2\)/,
    );

    expect(await rowsOf(A)).toHaveLength(2);
    expect(await rowsOf(B)).toEqual([]);
    expect(await rowsOf(C)).toEqual(['SPY 09:30 true']);
    expect(await rowsOf(D)).toEqual(['SPY 09:30 true']);

    failWhen = null;
    const rest = await apply(planFile);

    expect(rest).toMatchObject({ changed: [C, D], passedOver: [A, B] });
    expect(await rowsOf(C)).toEqual(['SPY 09:30 false']);
    expect(await rowsOf(D)).toEqual(['SPY 09:30 false']);
    expect(await rowsOf(A)).toEqual(['SPY 09:30 true', 'QQQ 09:31 true']);
  });

  it('stops at a date whose rows changed since the dry run, naming it, and leaves it as it was', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    await db.query(
      `UPDATE vega_spike_events SET fwd_return_5m = 0.25 WHERE date = $1`,
      [C],
    );
    const before = await snapshot();

    await expect(apply(planFile)).rejects.toThrow(
      /vega spikes of 2026-05-05: the stored rows are not the ones the dry run read/,
    );

    // The dates before it are done; C and D are as they were.
    expect(await rowsOf(A)).toHaveLength(2);
    expect(await rowsOf(C)).toEqual(['SPY 09:30 true']);
    expect(await rowsOf(D)).toEqual(['SPY 09:30 true']);
    const changed = (await snapshot()).filter((r) => r.date === C);
    expect(changed).toEqual(before.filter((r) => r.date === C));
  });

  it('catches inside the database a row that changes after the run read the table', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    // The third transaction is C's: the row moves just before it.
    let guards = 0;
    hooks.push({
      match: /^DO \$vega\$.*2026-05-05/s,
      run: async (query) => {
        guards += 1;
        await query(
          `UPDATE vega_spike_events SET z_score = 12 WHERE date = '${C}'`,
        );
      },
    });

    await expect(apply(planFile)).rejects.toThrow(
      /vega spikes of 2026-05-05: the stored rows are not the ones the dry run read/,
    );

    expect(guards).toBe(1);
    const row = (await snapshot()).find((r) => r.date === C);
    expect(row).toMatchObject({ z_score: '12', confluence: true });
  });

  it('leaves a date as it was when a later statement of its transaction fails', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    // B's insert, after B's delete has run inside the same transaction.
    failWhen = (text, params) =>
      text.startsWith('INSERT INTO vega_spike_events') && params[0] === B
        ? new Error('permission denied for table vega_spike_events')
        : null;

    await expect(apply(planFile)).rejects.toThrow(
      /permission denied for table vega_spike_events\. Stopped at 2026-05-04\. .*done before it \(1\)/,
    );

    // A's delete and B's both ran; B's was rolled back with its transaction.
    expect(ran.filter((t) => t.startsWith('DELETE'))).toHaveLength(2);
    expect(await rowsOf(B)).toEqual(['SPY 10:00 true']);
    expect(await rowsOf(A)).toHaveLength(2);
  });

  it('stops at a date that gained a row since the dry run, and leaves it as it was', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    await addRow('QQQ', C, '10:00');
    const onC = async () => (await snapshot()).filter((r) => r.date === C);
    const before = await onC();

    await expect(apply(planFile)).rejects.toThrow(
      /vega spikes of 2026-05-05: the stored rows are not the ones the dry run read/,
    );

    expect(before).toHaveLength(2);
    expect(await onC()).toEqual(before);
  });

  it('stops before any write when a row of the range would not read back from the backup', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    // On a date the plan doesn't write, and the database takes it.
    await addRow('QQQ', E, '10:00', { bars: -1 });
    const before = await snapshot();
    const backupOut = path('backup.json');

    await expect(apply(planFile, backupOut)).rejects.toThrow(
      /Nothing was written to the database: the backup could not be read back by an undo \(row id \d+, bars_elapsed/,
    );

    expect(existsSync(backupOut)).toBe(false);
    expect(transactions).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a plan written for another database, before any query', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    const before = await snapshot();
    const calls = getDbSpy.mock.calls.length;
    process.env.DATABASE_URL = OTHER_URL;

    await expect(apply(planFile)).rejects.toThrow(
      /was written for the database ep-test.neon.tech\/neondb/,
    );

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a plan that names a date outside the range, before any query', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    const plan = readJson(planFile);
    const [first] = plan.days;
    writeFileSync(
      planFile,
      JSON.stringify({
        ...plan,
        days: [{ ...first, date: '2026-12-31', keep: [], delete: [] }],
      }),
    );
    const calls = getDbSpy.mock.calls.length;

    await expect(apply(planFile)).rejects.toThrow(
      /is not a dry-run plan this script wrote/,
    );

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
  });
});

// ── The range edges ─────────────────────────────────────────

describe('the range', () => {
  it('rebuilds 2026-04-29 and 2026-12-30 and leaves the day before and after', async () => {
    // Literal dates: a range constant moved by a day must fail here.
    const before = '2026-04-28';
    const first = '2026-04-29';
    const last = '2026-12-30';
    const after = '2026-12-31';
    for (const date of [before, first, last, after]) {
      await addSession(date);
      await addRow('SPY', date, '10:00', {
        returns: ['0.5', '0.5', '0.5', '0.5'],
      });
    }
    const start = await snapshot();
    const { planFile, plan } = await dryRun();
    expect(plan.days.map((d) => d.date)).toEqual([first, last]);
    const backupOut = path('backup.json');

    await apply(planFile, backupOut);

    expect(await rowsOf(before)).toHaveLength(1);
    expect(await rowsOf(first)).toEqual([]);
    expect(await rowsOf(last)).toEqual([]);
    expect(await rowsOf(after)).toHaveLength(1);
    // The backup holds the range only, and the undo puts back the range only.
    expect(readJson(backupOut).rows.map((r) => r.date)).toEqual([first, last]);
    await runUndo({ file: backupOut, apply: true });
    expect(await snapshot()).toEqual(start);
  });
});

// ── The forward returns ─────────────────────────────────────

describe('forward returns', () => {
  it('fills every row of the range that lacks one, added or kept, and leaves a full row', async () => {
    await seedStandard();
    for (const date of [A, D, E]) {
      await addCandles('SPY', date, CANDLES_0930);
    }
    await addCandles('QQQ', A, {
      '09:31': 200,
      '09:36': 202,
      '09:46': 204,
      '10:01': 206,
      '14:59': 208,
    });
    const { planFile } = await dryRun();

    const result = await apply(planFile);

    expect(result.returns).toEqual({
      filled: 3,
      changed: [],
      empty: [],
      failed: [],
    });
    expect(exitCodeOfApply(result)).toBe(0);
    const rows = await snapshot();
    const spyA = rows.find((r) => r.date === A && r.ticker === 'SPY');
    expect(Number(spyA?.fwd_return_5m)).toBeCloseTo(0.01, 10);
    expect(Number(spyA?.fwd_return_eod)).toBeCloseTo(0.04, 10);
    expect(Number(rows.find((r) => r.date === D)?.fwd_return_30m)).toBeCloseTo(
      0.03,
      10,
    );
    // E had all four: not touched.
    expect(rows.find((r) => r.date === E)).toMatchObject({
      fwd_return_5m: '0.5',
      fwd_return_eod: '0.5',
    });
  });

  it('reports a row that fails, goes on, exits 1, and the next run finishes it', async () => {
    await addSession(A, {
      spy: { '09:30': -700_000 },
      qqq: { '09:31': -700_000 },
    });
    await addCandles('SPY', A, CANDLES_0930);
    await addCandles('QQQ', A, {
      '09:31': 200,
      '09:36': 202,
      '09:46': 204,
      '10:01': 206,
      '14:59': 208,
    });
    const { planFile } = await dryRun();
    // The second row's UPDATE (its id is the last parameter).
    failWhen = (text, params) =>
      text.includes('SET fwd_return_5m') && params.at(-1) === 1
        ? new Error('permission denied on row 1')
        : null;

    const first = await apply(planFile);

    expect(first.returns.filled).toBe(1);
    expect(first.returns.failed).toEqual([
      {
        row: 'SPY 2026-05-01 09:30 CT',
        why: 'permission denied on row 1',
      },
    ]);
    expect(exitCodeOfApply(first)).toBe(1);
    expect(formatApply(first)).toContain(
      'SPY 2026-05-01 09:30 CT: permission denied on row 1',
    );
    const half = await snapshot();
    expect(half[0]?.fwd_return_5m).toBeNull();
    expect(half[1]?.fwd_return_5m).not.toBeNull();

    failWhen = null;
    const second = await apply(planFile);

    expect(second.returns).toEqual({
      filled: 1,
      changed: [],
      empty: [],
      failed: [],
    });
    expect(second.changed).toEqual([]);
    expect((await snapshot())[0]?.fwd_return_5m).not.toBeNull();
  });

  it('fills the returns of a stored row on a date left alone, and changes nothing else of it', async () => {
    // QQQ has no bars, so A is left alone.
    await addBars(A, 'SPY', { spikes: { '09:30': -700_000 } });
    // Figures and a flag the rule would not give.
    await addRow('SPY', A, '09:30', { z: '50', confluence: true });
    await addCandles('SPY', A, CANDLES_0930);
    const before = (await snapshot())[0];
    const { planFile, plan } = await dryRun();
    expect(plan.leftAlone.find((l) => l.date === A)?.rows).toBe(1);

    await apply(planFile);

    expect(await snapshot()).toEqual([
      {
        ...before,
        fwd_return_5m: expect.any(String),
        fwd_return_15m: expect.any(String),
        fwd_return_30m: expect.any(String),
        fwd_return_eod: expect.any(String),
      },
    ]);
  });

  it('counts only the rows that gained a return: a second run over the same gap says 0', async () => {
    // 30 minutes after 14:40 CT is past the close: that return never comes.
    await addSession(A, { spy: { '14:40': -700_000 } });
    await addCandles('SPY', A, {
      '14:40': 100,
      '14:45': 101,
      '14:55': 102,
      '14:59': 103,
    });
    const { planFile } = await dryRun();

    const first = await apply(planFile);
    const second = await apply(planFile);

    expect(first.returns.filled).toBe(1);
    expect(second.returns).toEqual({
      filled: 0,
      changed: [],
      empty: ['SPY 2026-05-01 14:40 CT: no candle 30 minutes later'],
      failed: [],
    });
    expect(formatApply(second)).toContain('Forward returns: filled 0 rows.');
    expect(formatApply(second)).toContain(
      'Returns a row already held that changed in this run: none.',
    );
  });

  it('works out all four again for a row that lacks one, and names each held value that changed', async () => {
    // QQQ has no bars, so A is left alone.
    await addBars(A, 'SPY', { spikes: { '09:30': -700_000 } });
    // No 15 minute return; a wrong end of day value; a 30 minute value with
    // no candle behind it.
    await addRow('SPY', A, '09:30', { returns: ['0.01', null, '0.9', '0.5'] });
    // A rise of 1 a candle from 100, and nothing at 10:00.
    await addCandles('SPY', A, {
      '09:30': 100,
      '09:35': 101,
      '09:45': 102,
      '14:59': 104,
    });
    const { planFile } = await dryRun();

    const result = await apply(planFile);

    expect((await snapshot())[0]).toMatchObject({
      fwd_return_5m: '0.01',
      fwd_return_15m: '0.02',
      fwd_return_30m: null,
      fwd_return_eod: '0.04',
    });
    const line =
      'SPY 2026-05-01 09:30 CT: 30 minute +90.0000% -> empty, end of day +50.0000% -> +4.0000%';
    expect(result.returns.changed).toEqual([line]);
    // It gained its 15 minute return and lost its 30 minute one.
    expect(result.returns.filled).toBe(1);
    expect(formatApply(result)).toContain(
      `Returns a row already held that changed in this run (old -> new):\n  ${line}`,
    );
  });

  it('prints a changed return as a percentage, and says when both sides print alike', async () => {
    await addBars(A, 'SPY', { spikes: { '09:30': -700_000 } });
    // The 5 minute value differs from the candles' past the fourth decimal of
    // the percentage, the 30 minute one matches, the end of day one is wrong.
    await addRow('SPY', A, '09:30', {
      returns: ['0.0008333', null, '0.005', '0.0125'],
    });
    await addCandles('SPY', A, {
      '09:30': 600,
      '09:35': 600.5,
      '09:45': 602,
      '10:00': 603,
      '14:59': 597,
    });
    const { planFile } = await dryRun();

    const result = await apply(planFile);

    expect(result.returns.changed).toEqual([
      'SPY 2026-05-01 09:30 CT: 5 minute +0.0833% -> +0.0833% (differ past the digits shown), end of day +1.2500% -> -0.5000%',
    ]);
  });

  it('says returns may already have changed when the step stops after writing them', async () => {
    await addBars(A, 'SPY', { spikes: { '09:30': -700_000 } });
    await addRow('SPY', A, '09:30', { returns: ['0.01', null, '0.9', '0.5'] });
    await addCandles('SPY', A, CANDLES_0930);
    const { planFile } = await dryRun();
    // The reads of the range: the backup's, then the step's before and after.
    let reads = 0;
    failWhen = (text) => {
      if (!text.includes('ORDER BY vega_spike_events.timestamp')) return null;
      reads += 1;
      return reads === 3 ? new Error('permission denied on the read') : null;
    };

    await expect(apply(planFile)).rejects.toThrow(
      /did not finish:.*backup\.json.*That step may already have changed returns that rows held; the next run will not list those, and their old values are in this backup\./,
    );

    failWhen = null;
    // Rewritten by then, from the 0.5 the row held.
    expect((await snapshot())[0]?.fwd_return_eod).toBe('0.04');
  });

  it('says the dates are written when the returns step itself cannot read', async () => {
    await addSession(A, { spy: { '09:30': -700_000 } });
    const { planFile } = await dryRun();
    // The first read of the range is the backup's; the second is the step's.
    let reads = 0;
    failWhen = (text) => {
      if (!text.includes('ORDER BY vega_spike_events.timestamp')) return null;
      reads += 1;
      return reads === 2 ? new Error('permission denied on the read') : null;
    };

    await expect(apply(planFile)).rejects.toThrow(
      /permission denied on the read\. Every date was written, and the forward returns step did not finish: run --apply again.*backup\.json/,
    );

    expect(await rowsOf(A)).toEqual(['SPY 09:30 false']);
  });

  it('leaves a row whose minute has no candle, lists it, and the check passes', async () => {
    await addSession(A, {
      spy: { '09:30': -700_000 },
      qqq: { '09:31': -700_000 },
    });
    // SPY has no candle at 09:30; QQQ has none 15 minutes after 09:31.
    await addCandles('SPY', A, { '09:35': 101 });
    await addCandles('QQQ', A, {
      '09:31': 200,
      '09:36': 202,
      '10:01': 206,
      '14:59': 208,
    });
    const { planFile } = await dryRun();

    const result = await apply(planFile);

    expect(result.returns.failed).toEqual([]);
    expect(result.returns.empty).toEqual([
      'SPY 2026-05-01 09:30 CT: no candle at the minute',
      'QQQ 2026-05-01 09:31 CT: no candle 15 minutes later',
    ]);
    expect(exitCodeOfApply(result)).toBe(0);
    const checked = await runCheck();
    expect(checked.failures).toEqual([]);
    expect(checked.empty).toEqual(result.returns.empty);
    expect(exitCodeOfCheck(checked)).toBe(0);
  });
});

// ── Check ───────────────────────────────────────────────────

describe('check', () => {
  async function applied(): Promise<void> {
    await seedStandard();
    for (const date of [A, D]) await addCandles('SPY', date, CANDLES_0930);
    const { planFile } = await dryRun();
    await apply(planFile);
  }

  it('passes on a table that holds what the rule finds', async () => {
    await applied();

    const result = await runCheck();

    expect(result.failures).toEqual([]);
    expect(exitCodeOfCheck(result)).toBe(0);
    expect(result.database).toBe(DATABASE);
    // QQQ has no candles: listed, not failed.
    expect(result.empty.length).toBeGreaterThan(0);
    expect(formatCheck(result)).toContain(
      'The table holds what the rule finds.',
    );
  });

  it('fails naming a missing row, an extra row, other figures, a wrong confluence and a return its candles give', async () => {
    await applied();
    await db.query(
      `DELETE FROM vega_spike_events WHERE date = $1 AND ticker = 'QQQ'`,
      [A],
    );
    await db.query(
      `UPDATE vega_spike_events SET fwd_return_5m = NULL, fwd_return_eod = NULL
        WHERE date = $1 AND ticker = 'SPY'`,
      [A],
    );
    await addRow('QQQ', B, '10:00');
    await db.query(
      `UPDATE vega_spike_events SET z_score = 12 WHERE date = $1`,
      [C],
    );
    await db.query(
      `UPDATE vega_spike_events SET confluence = true WHERE date = $1`,
      [D],
    );

    const result = await runCheck();

    expect(result.failures).toEqual([
      'missing: QQQ 2026-05-01 09:31 CT, which the rule finds',
      // SPY's flag stays true: the rule finds both, so it is not a failure.
      `empty: SPY 2026-05-01 09:30 CT has no 5m, end of day return though its candles are there; run --apply again`,
      'extra: QQQ 2026-05-04 10:00 CT, which the rule does not find',
      `differs: SPY 2026-05-05 09:30 CT z_score 12, the rule gives ${Z}`,
      'confluence: SPY 2026-05-06 09:30 CT is true, the rule gives false',
    ]);
    expect(exitCodeOfCheck(result)).toBe(1);
  });

  it('names a session left alone and compares nothing on it', async () => {
    await addRow('SPY', A, '10:00');

    const result = await runCheck();

    expect(result.failures).toEqual([]);
    expect(result.leftAlone.find((l) => l.date === A)?.rows).toBe(1);
    expect(formatCheck(result)).toContain('2026-05-01: SPY 0 of 390');
    // No return is compared by value, so the heading does not say "checked".
    expect(formatCheck(result)).toContain(
      'Left alone, rows not compared with the rule (a missing forward return there is still reported):',
    );
  });
});

// ── Undo ────────────────────────────────────────────────────

describe('undo', () => {
  it('puts the range back exactly: ids, inserted_at and returns', async () => {
    await seedStandard();
    for (const date of [A, D]) await addCandles('SPY', date, CANDLES_0930);
    const before = await snapshot();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');
    await apply(planFile, backupOut);
    expect(await snapshot()).not.toEqual(before);

    const result = await runUndo({ file: backupOut, apply: true });

    expect(result).toMatchObject({
      apply: true,
      rows: 4,
      deleted: 5,
      restored: 4,
      database: DATABASE,
    });
    expect(await snapshot()).toEqual(before);
  });

  it('only says what it would do without --apply', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');
    await apply(planFile, backupOut);
    const after = await snapshot();
    transactions.length = 0;

    const result = await runUndo({ file: backupOut, apply: false });

    expect(result).toMatchObject({
      apply: false,
      rows: 4,
      deleted: 5,
      restored: 0,
    });
    expect(transactions).toEqual([]);
    expect(await snapshot()).toEqual(after);
    expect(formatUndo(result)).toContain(
      'would delete the 5 rows now in the range and put back 4',
    );
  });

  it('refuses a backup for another database, before any query', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');
    await apply(planFile, backupOut);
    const calls = getDbSpy.mock.calls.length;
    process.env.DATABASE_URL = OTHER_URL;

    await expect(runUndo({ file: backupOut, apply: true })).rejects.toThrow(
      /was written for the database ep-test.neon.tech\/neondb/,
    );

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
  });

  it('refuses a backup holding a row outside the range, and changes nothing', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');
    await apply(planFile, backupOut);
    const backup = readJson(backupOut);
    writeFileSync(
      backupOut,
      JSON.stringify({
        ...backup,
        rows: backup.rows.map((r) => ({ ...r, date: '2026-12-31' })),
      }),
    );
    const before = await snapshot();

    await expect(runUndo({ file: backupOut, apply: true })).rejects.toThrow(
      /is not a backup this script wrote/,
    );

    expect(await snapshot()).toEqual(before);
  });

  it('changes nothing when its transaction fails, and says to check', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');
    await apply(planFile, backupOut);
    const after = await snapshot();
    failWhen = (text) =>
      text.startsWith('INSERT INTO vega_spike_events (id')
        ? new Error('permission denied')
        : null;

    ran.length = 0;

    await expect(runUndo({ file: backupOut, apply: true })).rejects.toThrow(
      /permission denied\. The undo did not report success.*--check.*backup\.json/,
    );

    // The delete of the range had run, and was rolled back.
    expect(ran.map((t) => t.split(' ')[0])).toEqual(['DELETE']);
    expect(await snapshot()).toEqual(after);
  });
});

// ── The text and the clock ──────────────────────────────────

describe('the dry run’s text', () => {
  it('gives the totals, then the dates left alone, then each dropped and added row', async () => {
    await seedStandard();

    const text = formatDryRun(await dryRun());

    const lines = text.split('\n');
    expect(lines[1]).toBe(
      'Would rebuild 2026-04-29 to 2026-12-30: keep 2 rows (1 of them changes only its pair mark, the amber ring on the panel), correct 1, drop 1, add 2. Pairs on the rebuilt dates after that (SPY and QQQ within 60 seconds of each other): 1.',
    );
    expect(lines[2]).toBe('Sessions where rows or pair marks change: 4.');
    const leftAt = lines.findIndex((l) => l.startsWith('Left alone'));
    const droppedAt = lines.findIndex((l) => l.startsWith('Dropped'));
    const addedAt = lines.findIndex((l) => l.startsWith('Added'));
    expect(leftAt).toBeGreaterThan(2);
    expect(droppedAt).toBeGreaterThan(leftAt);
    expect(addedAt).toBeGreaterThan(droppedAt);
    expect(text).toContain(
      '  2026-05-08: SPY 0 of 390 minutes, QQQ 0 of 390 minutes; 0 stored rows',
    );
    expect(lines.slice(droppedAt + 1, addedAt)).toEqual([
      "  SPY 2026-05-04 10:00 CT  flow -700,000  score 93.3  23.3x the day's earlier peak",
    ]);
    expect(lines.slice(addedAt + 1, addedAt + 3)).toEqual([
      "  SPY 2026-05-01 09:30 CT  flow -700,000  score 93.3  23.3x the day's earlier peak",
      // One bar later than SPY's, so its baseline median deviation is 8,000.
      "  QQQ 2026-05-01 09:31 CT  flow -700,000  score 87.5  23.3x the day's earlier peak",
    ]);
  });

  it('says what stays untouched on a date left alone, and which missing returns --apply fills', async () => {
    await seedStandard();
    // A date with no bars: its row stays and lacks its returns.
    await addRow('SPY', '2026-05-08', '10:00');

    const lines = formatDryRun(await dryRun()).split('\n');

    // D's row and the one on 05-08. B's is dropped; C's and E's are full.
    expect(lines).toContain(
      '--apply also works out the forward returns (the price move after a spike) again from the price candles, for every row that lacks at least one: 2 stored rows that stay, 2 added rows. A return such a row already holds can change.',
    );
    expect(lines).toContain(
      'Left alone: no row is added, dropped or corrected on these dates. Each line says why (not a trading day, or too few minutes of flow data). A row there that lacks a forward return has its returns worked out again.',
    );
  });

  it('lists each corrected row old to new, and each row that only changes its pair mark', async () => {
    await seedStandard();
    // Corrected in a figure the line does not print.
    await addSession('2026-05-11', { spy: { '09:30': -700_000 } });
    await addRow('SPY', '2026-05-11', '09:30', { bars: 59 });
    // And one whose score differs only past the digit the line prints.
    await addSession('2026-05-12', { spy: { '09:30': -700_000 } });
    await addRow('SPY', '2026-05-12', '09:30', { z: '93.31' });

    const lines = formatDryRun(await dryRun()).split('\n');

    const correctedAt = lines.findIndex((l) => l.startsWith('Corrected'));
    const marksAt = lines.findIndex((l) => l.startsWith('Only the pair mark'));
    expect(lines.slice(correctedAt + 1, marksAt)).toEqual([
      "  SPY 2026-05-05 09:30 CT  flow -700,000 -> -700,000  score 50.0 -> 93.3  23.3x -> 23.3x the day's earlier peak  pair mark: yes -> no",
      "  SPY 2026-05-11 09:30 CT  flow -700,000 -> -700,000  score 93.3 -> 93.3  23.3x -> 23.3x the day's earlier peak  (what differs is not shown here: the count of earlier minutes)",
      "  SPY 2026-05-12 09:30 CT  flow -700,000 -> -700,000  score 93.3 -> 93.3  23.3x -> 23.3x the day's earlier peak  (differs past the digits shown: the score)",
    ]);
    expect(lines.slice(marksAt + 1, -1)).toEqual([
      '  SPY 2026-05-06 09:30 CT  pair mark: yes -> no',
    ]);
  });
});

describe('the clock', () => {
  it.each([
    ['08:14 CT on a weekday', '2026-12-31T14:14:00Z', null],
    ['08:15 CT', '2026-12-31T14:15:00Z', /08:15–15:30 CT/],
    ['15:29 CT', '2026-12-31T21:29:00Z', /08:15–15:30 CT/],
    ['15:30 CT', '2026-12-31T21:30:00Z', null],
    ['17:59 CT', '2026-12-31T23:59:00Z', null],
    ['18:00 CT', '2027-01-01T00:00:00Z', /18:00 and 05:00 CT/],
    ['04:59 CT', '2026-12-31T10:59:00Z', /18:00 and 05:00 CT/],
    ['05:00 CT', '2026-12-31T11:00:00Z', null],
    ['10:00 CT on a Saturday', '2026-12-26T16:00:00Z', null],
  ])('at %s', (_when, instant, refusal) => {
    const run = () => refuseWindow(new Date(instant));
    if (refusal === null) expect(run).not.toThrow();
    else expect(run).toThrow(refusal);
  });

  it('refuses every mode that opens the database, before any query', async () => {
    await seedStandard();
    const { planFile } = await dryRun();
    const backupOut = path('backup.json');
    await apply(planFile, backupOut);
    const calls = getDbSpy.mock.calls.length;

    for (const [instant, window] of [
      ['2026-12-31T16:00:00Z', /08:15–15:30 CT/],
      ['2027-01-01T04:00:00Z', /18:00 and 05:00 CT/],
    ] as const) {
      vi.setSystemTime(new Date(instant));
      await expect(dryRun()).rejects.toThrow(window);
      await expect(apply(planFile)).rejects.toThrow(window);
      await expect(runCheck()).rejects.toThrow(window);
      await expect(runUndo({ file: backupOut, apply: false })).rejects.toThrow(
        window,
      );
      await expect(runUndo({ file: backupOut, apply: true })).rejects.toThrow(
        window,
      );
    }

    expect(getDbSpy).toHaveBeenCalledTimes(calls);
  });
});
