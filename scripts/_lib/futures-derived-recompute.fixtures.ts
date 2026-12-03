/**
 * Fixtures and helpers shared by futures-derived-recompute-pglite.part1..part6
 * .test.ts: the pglite schema, the world `reset()` builds before every test,
 * the readers a test asserts with, the recompute runners, and the seeds of the
 * --rewrite-stale-at-write tests. The mock bodies are in
 * futures-derived-recompute.mocks.ts.
 *
 * An UPDATE trigger logs each row it touches, so "does not rewrite a row that
 * already holds the value" is observable. The session runs in UTC like Neon,
 * because computeSnapshot groups days with DATE(ts).
 *
 * It holds no `vi.mock` call (those are hoisted per test file; each part keeps
 * its block of six) and is imported statically at the top of a part, never from
 * a mock factory: `reset()` reaches computeSnapshot, which imports db.js, so a
 * db.js factory that loaded this module would re-enter its own pending mock.
 *
 * `pg`, `dir`, `workDir`, `backupPath` and `ids` are live bindings: the
 * part's beforeAll and beforeEach (createDatabase, prepareTest) assign them and
 * a test reads them. Vitest gives every test file its own module graph, so the
 * six parts never share them, nor the controlRows cache.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration } from '../../api/__tests__/pglite-migrations';
import {
  FUTURES_SYMBOLS,
  computeSnapshot,
} from '../../api/_lib/futures-derive.js';
import {
  roundNumeric,
  runRecompute,
  type RecomputeOptions,
} from './futures-derived-recompute.js';
import type { Hooks } from './futures-derived-recompute.mocks.js';

// ── Schema ──────────────────────────────────────────────────────────────────

export let pg: PGlite;
export let dir: string;
export let workDir: string;
export let backupPath: string;

/** A part's beforeAll: the pglite instance and the tables the recompute reads and writes. */
export async function createDatabase(hooks: Hooks): Promise<void> {
  pg = await PGlite.create();
  hooks.pg = pg;
  await pg.query(`SET TIME ZONE 'UTC'`);
  await pg.query(`
    CREATE TABLE futures_bars (
      id      BIGSERIAL PRIMARY KEY,
      symbol  TEXT NOT NULL,
      ts      TIMESTAMPTZ NOT NULL,
      open    NUMERIC(12,4) NOT NULL,
      high    NUMERIC(12,4) NOT NULL,
      low     NUMERIC(12,4) NOT NULL,
      close   NUMERIC(12,4) NOT NULL,
      volume  BIGINT NOT NULL DEFAULT 0,
      UNIQUE(symbol, ts)
    )
  `);
  await pg.query(`
    CREATE TABLE index_candles_1m (
      id          SERIAL PRIMARY KEY,
      symbol      TEXT NOT NULL DEFAULT 'SPX',
      market_time TEXT NOT NULL DEFAULT 'r',
      timestamp   TIMESTAMPTZ NOT NULL,
      close       NUMERIC(10,2) NOT NULL
    )
  `);
  // market_snapshots is created by initDb, not a migration: the columns the
  // recompute touches, plus two it must leave alone.
  await pg.query(`
    CREATE TABLE market_snapshots (
      id              SERIAL PRIMARY KEY,
      date            DATE NOT NULL,
      entry_time      TEXT NOT NULL,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      spx             DECIMAL(10,2),
      notes           TEXT,
      pre_market_data JSONB
    )
  `);
  await applyMigration(pg, 45);
  await applyMigration(pg, 179);
  await pg.query(
    `CREATE TABLE touch_log (tbl TEXT NOT NULL, id BIGINT NOT NULL)`,
  );
  await pg.query(`
    CREATE FUNCTION log_touch() RETURNS trigger AS $$
    BEGIN
      INSERT INTO touch_log (tbl, id) VALUES (TG_TABLE_NAME, NEW.id);
      RETURN NEW;
    END $$ LANGUAGE plpgsql
  `);
  for (const t of [
    'futures_snapshots',
    'market_snapshots',
    'ws_gamma_setup_fires',
  ]) {
    await pg.query(
      `CREATE TRIGGER ${t}_touch AFTER UPDATE ON ${t}
         FOR EACH ROW EXECUTE FUNCTION log_touch()`,
    );
  }
}

/** A part's afterAll. */
export async function closeDatabase(): Promise<void> {
  await pg.close();
}

/** A part's beforeEach: a fresh work dir and backup, default hooks, and the world `reset()` builds. */
export async function prepareTest(hooks: Hooks): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-08T12:00:00Z')); // Sunday: not market hours
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  dir = mkdtempSync(join(tmpdir(), 'recompute-pglite-'));
  workDir = join(dir, 'work');
  backupPath = join(dir, 'phase2-backup.jsonl');
  writeFileSync(backupPath, `${BACKUP}\n`);
  hooks.calls = [];
  hooks.plainFetch = [];
  hooks.beforeWrite = null;
  hooks.failRead = null;
  hooks.failWriteAt = null;
  hooks.dropWrites = false;
  hooks.plainReadOnly = true;
  hooks.shortBackup = false;
  hooks.writeChunk = 500;
  hooks.chunksPerTransaction = 10;
  hooks.writes = 0;
  await reset();
  // The first reset computes the clean-era snapshots through computeSnapshot.
  hooks.calls = [];
  hooks.plainFetch = [];
}

/** A part's afterEach. */
export function finishTest(): void {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
}

// ── Fixture ─────────────────────────────────────────────────────────────────

export async function bar(
  symbol: string,
  ts: string,
  close: number,
  volume: number,
  hl: [number, number] = [close, close],
): Promise<void> {
  await pg.query(
    `INSERT INTO futures_bars (symbol, ts, open, high, low, close, volume)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [symbol, ts, close, hl[0], hl[1], close, volume],
  );
}

/**
 * The world before Phase 5a: every thin root still has a month-mixed bar in the
 * span on a day that is not clean, so the D1 lift leaves ruling 9 in force for it.
 * Every reset seeds it, so no test depends on a bar another seed happens to place
 * in the span, and a Phase 2 backup, which holds none of 5a's deletes, is valid for
 * every root (a lifted root needs the 5a backup). The day is 05-04, outside the
 * 20-day volume windows of the rows these tests use.
 */
export async function leaveThinBarsInSpan(): Promise<void> {
  for (const symbol of ['RTY', 'CL', 'GC', 'ZN']) {
    await bar(symbol, '2026-05-04T14:00:00Z', 7000, 100);
  }
}

/**
 * One trading day of bars: a prior-day bar of volume 1000 (500 for NQ), the
 * open bar, the hour-ago bar and the last closed bar, 100 each (50 for NQ).
 * `openHour` is the UTC hour of the cash open at :30 (13 in EDT, 14 in EST). A
 * snapshot one minute and a half after the last bar (`openHour + 1`:31:30)
 * recomputes to price `now`, 1h and day changes of (now - ref) / ref, and a
 * volume ratio of 300 / avg(1000, 300) = 0.4615.
 */
export async function snapshotDay(
  symbol: string,
  date: string,
  prior: string,
  ref: number,
  now: number,
  openHour = 13,
): Promise<void> {
  await bar(
    symbol,
    `${prior}T15:00:00Z`,
    ref - 10,
    symbol === 'ES' ? 1000 : 500,
  );
  const v = symbol === 'ES' ? 100 : 50;
  await bar(symbol, `${date}T${openHour}:30:00Z`, ref, v);
  await bar(symbol, `${date}T${openHour}:31:00Z`, ref, v);
  await bar(symbol, `${date}T${openHour + 1}:30:00Z`, now, v);
}

type SnapshotValuesTuple = [
  number,
  number | null,
  number | null,
  number | null,
];

export async function snapshotRow(
  symbol: string,
  ts: string,
  tradeDate: string,
  v: SnapshotValuesTuple,
): Promise<number> {
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO futures_snapshots
       (trade_date, ts, symbol, price, change_1h_pct, change_day_pct, volume_ratio)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [tradeDate, ts, symbol, ...v],
  );
  return rows[0]!.id;
}

async function premarketRow(
  date: string,
  entryTime: string,
  pm: object | null,
): Promise<number> {
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO market_snapshots (date, entry_time, spx, notes, pre_market_data)
     VALUES ($1, $2, 5800.5, 'keep', $3::jsonb) RETURNING id`,
    [date, entryTime, pm === null ? null : JSON.stringify(pm)],
  );
  return rows[0]!.id;
}

/** SPX closes for the 6 minutes to `t` (spxThen until t, then spxNow) and ES at t-5 and t. */
async function basisBars(
  t: string,
  spx: [number, number],
  es: [number, number] | null,
): Promise<void> {
  const at = Date.parse(t);
  for (let back = 5; back >= 0; back -= 1) {
    await pg.query(
      `INSERT INTO index_candles_1m (timestamp, close) VALUES ($1, $2)`,
      [
        new Date(at - back * 60_000).toISOString(),
        back === 0 ? spx[1] : spx[0],
      ],
    );
  }
  if (es != null) {
    await bar('ES', new Date(at - 5 * 60_000).toISOString(), es[0], 1);
    await bar('ES', t, es[1], 1);
  }
}

async function fireRow(
  firedAt: string,
  type: string,
  value: number | null,
): Promise<number> {
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO ws_gamma_setup_fires
       (fired_at, signal_type, dow_label, confidence_tier, spot_at_fire,
        node_strike, node_gex, bar_open, bar_high, bar_low, bar_close,
        bar_range, es_basis_change_5m)
     VALUES ($1, $2, 'Monday', 'HIGH', 5000, 5000, 100, 5000, 5001, 4999, 5000, 2, $3)
     RETURNING id`,
    [firedAt, type, value],
  );
  return rows[0]!.id;
}

/** The auto-filled JSON the cron stores, with one extra key a merge must keep. */
const autoFilled = (h: number, l: number, c: number, v: number | null) => ({
  globexHigh: h,
  globexLow: l,
  globexClose: c,
  globexVwap: v,
  savedAt: '2026-05-13T13:30:30.000Z',
  autoFilled: true,
  extra: 7,
});

/** A Phase 2 backup row as the repair tool writes it: the pre-repair values as text. */
export function backupLine(
  op: 'update' | 'delete',
  symbol: string,
  ts: string,
  v: { close: number; volume?: number; high?: number; low?: number },
): string {
  return JSON.stringify({
    op,
    reason: 'tick_span',
    row: {
      id: '1',
      symbol,
      ts,
      open: String(v.close),
      high: String(v.high ?? v.close),
      low: String(v.low ?? v.close),
      close: String(v.close),
      volume: String(v.volume ?? 100),
      buy_volume: null,
    },
  });
}

/** What Phase 2 changed, as far as this fixture is concerned. */
export const BACKUP = [
  // S1: the ES 14:30 bar's close was 7067 (price, 1h and day change), and the
  // 13:30 bar's volume was 90 (the volume ratio).
  backupLine('update', 'ES', '2026-04-14T14:30:00Z', { close: 7067 }),
  backupLine('update', 'ES', '2026-04-14T13:30:00Z', {
    close: 7000,
    volume: 90,
  }),
  // S3: the NQ close only; its volumes were right, so its volume ratio is not repaired.
  backupLine('update', 'NQ', '2026-04-14T14:30:00Z', {
    close: 24100,
    volume: 50,
  }),
  // S6: a bar that Phase 2 deleted, where the snapshot's latest bar was.
  backupLine('delete', 'ES', '2026-05-14T14:30:00Z', { close: 7500 }),
  // P1: the overnight bar's high was 7300.
  backupLine('update', 'ES', '2026-05-12T23:00:00Z', {
    close: 7200,
    high: 7300,
    low: 7100,
  }),
  // Saturday 04-11 junk bars Phase 2 deleted, which priced the Sunday 04-12 rows.
  backupLine('delete', 'ES', '2026-04-11T19:52:00Z', {
    close: 8283.5,
    volume: 10,
  }),
  backupLine('delete', 'RTY', '2026-04-11T15:40:00Z', {
    close: 2800.1,
    volume: 10,
  }),
].join('\n');

interface Ids {
  s1: number; // ES 04-14, bad everywhere, all four fields repair-affected
  s2: number; // ES 05-12, already right, nothing affected
  s3: number; // NQ 04-14, bad everywhere, volume ratio NOT affected
  s4: number; // ES 06-24, stale recompute, nothing affected
  s6: number; // ES 05-14, stale recompute, price affected (a deleted bar)
  info: number; // ES 10-20, before the control: a late bar (the price is an older bar's close)
  s5: number; // ES 10-06, before the control: only the volume ratio differs, inside the September window
  s7: number; // ES 10-21, before the control: only the volume ratio differs, outside the window
  s8: number; // ES 10-22, before the control: a price miss that is no late bar
  s9: number; // ES 05-15, 16:31 CT: stale, price affected, in the daily break
  s10: number; // ES Sunday 04-12, stores a deleted junk bar's close: found by value
  s11: number; // RTY Sunday 04-12, the same for a root Phase 2 only deleted bars of
  p1: number; // 05-13 auto-filled, bad high, a repaired bar in the window
  p1hand: number; // 05-13 hand-saved
  p2: number; // 05-14 auto-filled, already right
  p3: number; // 05-15 auto-filled, no bars
  p4: number; // 05-27 auto-filled, differs but no repaired bar in the window
  pc: number; // 06-17, outside the span, equal
  pw: number; // 06-18, outside the span, narrower than today's bars
  f1: number; // pcs, 0.2 -> 0.5 (gate flips to passes)
  f2: number; // e1, 0.9 -> 0.25 (gate flips to blocked)
  f3: number; // e1, 0.6 -> 0.75
  f4: number; // NULL, stays NULL
  f5: number; // no ES bars, left alone
  f6: number; // already right
  fc1: number; // control before
  fc2: number; // control after
}
export let ids: Ids;

const CONTROL_DAYS = ['2026-11-03', '2026-11-04', '2026-11-05'];
interface ControlRow {
  symbol: (typeof FUTURES_SYMBOLS)[number];
  ts: string;
  tradeDate: string;
  values: SnapshotValuesTuple;
}
/** What computeSnapshot returns for the clean-era rows: computed once, reinserted by every reset. */
const controlRows: ControlRow[] = [];

const ROOT_PRICE: Record<(typeof FUTURES_SYMBOLS)[number], number> = {
  ES: 7000,
  NQ: 24000,
  RTY: 2000,
  CL: 70,
  GC: 3000,
  ZN: 110,
};

/** Bars 13:00Z to 21:30Z for each control day (EST), every symbol. */
async function controlBars(): Promise<void> {
  const rows: [string, string, number, number][] = [];
  for (const [d, date] of ['2026-11-02', ...CONTROL_DAYS].entries()) {
    for (const symbol of FUTURES_SYMBOLS) {
      const base = ROOT_PRICE[symbol];
      // A bar every 5 minutes is enough: the snapshots at :31:21, :36:21 ... each see
      // a latest closed bar a minute old, an hour-ago bar and a day-open bar.
      for (let m = 0; m <= 510; m += 5) {
        const ts = new Date(Date.parse(`${date}T13:00:00Z`) + m * 60_000);
        rows.push([
          symbol,
          ts.toISOString(),
          base + ((m * 7 + d * 3) % 23) - 11,
          50 + (m % 17),
        ]);
      }
    }
  }
  await pg.query(
    `INSERT INTO futures_bars (symbol, ts, open, high, low, close, volume)
     SELECT s, t, c, c, c, c, v FROM unnest($1::text[], $2::timestamptz[], $3::numeric[], $4::bigint[]) AS x(s, t, c, v)`,
    [
      rows.map((r) => r[0]),
      rows.map((r) => r[1]),
      rows.map((r) => r[2]),
      rows.map((r) => r[3]),
    ],
  );
}

async function seedControlSnapshots(): Promise<void> {
  await pg.query(
    `INSERT INTO futures_snapshots (trade_date, ts, symbol, price, change_1h_pct, change_day_pct, volume_ratio)
     SELECT d, t, s, p, a, b, c FROM unnest($1::date[], $2::timestamptz[], $3::text[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[]) AS x(d, t, s, p, a, b, c)`,
    [
      controlRows.map((r) => r.tradeDate),
      controlRows.map((r) => r.ts),
      controlRows.map((r) => r.symbol),
      controlRows.map((r) => r.values[0]),
      controlRows.map((r) => r.values[1]),
      controlRows.map((r) => r.values[2]),
      controlRows.map((r) => r.values[3]),
    ],
  );
}

async function reset(): Promise<void> {
  await pg.query(
    `TRUNCATE futures_bars, index_candles_1m, market_snapshots,
              futures_snapshots, ws_gamma_setup_fires, touch_log
     RESTART IDENTITY`,
  );
  const right: SnapshotValuesTuple = [7007, 0.1, 0.1, 0.4615];
  await leaveThinBarsInSpan();

  // In-range snapshots (EDT: the cash open is 13:30Z).
  await snapshotDay('ES', '2026-04-14', '2026-04-13', 7000, 7007);
  await snapshotDay('NQ', '2026-04-14', '2026-04-13', 24000, 24024);
  await snapshotDay('ES', '2026-05-12', '2026-05-11', 7000, 7007);
  await snapshotDay('ES', '2026-10-20', '2026-10-19', 7000, 7007);
  await bar('ES', '2026-10-20T14:27:00Z', 7001, 10); // a bar that landed late
  const s1 = await snapshotRow(
    'ES',
    '2026-04-14T14:31:30.250Z',
    '2026-04-14',
    [7067, 0.9, 1, 0.3],
  );
  const s3 = await snapshotRow(
    'NQ',
    '2026-04-14T14:31:30.250Z',
    '2026-04-14',
    [24100, 0.9, 1, 0.3],
  );
  const s2 = await snapshotRow(
    'ES',
    '2026-05-12T14:31:30.250Z',
    '2026-05-12',
    right,
  );
  const s4 = await snapshotRow(
    'ES',
    '2026-06-24T14:31:30.250Z',
    '2026-06-24',
    [7000, 0, 0, 1],
  );
  const s6 = await snapshotRow(
    'ES',
    '2026-05-14T14:31:30.250Z',
    '2026-05-14',
    [7500, 0, 0, 1],
  );
  // Before the control window: the stored price is the close of an older bar.
  const info = await snapshotRow(
    'ES',
    '2026-10-20T14:31:30.250Z',
    '2026-10-20',
    [7001, 0.1, 0.1, 0.4615],
  );
  // Only the volume ratio is off. The 20-day window of 10-06 reaches the
  // September outage; the window of 10-21 does not.
  await snapshotDay('ES', '2026-10-06', '2026-10-05', 7000, 7007);
  const s5 = await snapshotRow(
    'ES',
    '2026-10-06T14:31:30.250Z',
    '2026-10-06',
    [7007, 0.1, 0.1, 0.9999],
  );
  await snapshotDay('ES', '2026-10-21', '2026-10-20', 7000, 7007);
  // An older bar that closed at the stored price too: a late bar is not needed to explain it.
  await bar('ES', '2026-10-21T14:28:00Z', 7007, 1);
  const s7 = await snapshotRow(
    'ES',
    '2026-10-21T14:31:30.250Z',
    '2026-10-21',
    [7007, 0.1, 0.1, 0.1111],
  );

  // Stale, with the deleted 05-14 bar still before it, and inside the 16:15-17:00 CT break.
  const s9 = await snapshotRow(
    'ES',
    '2026-05-15T21:31:30.250Z',
    '2026-05-15',
    [7500, 0, 0, 1],
  );
  // Sunday 04-12 after the reopen: the old writer had no freshness gate, so its
  // price was the Saturday junk bar's close (8283.5, deleted by Phase 2 27 hours
  // earlier) and the real reopen bars landed in the table later. The bars'
  // volumes make 04-12 a day of 650, so the 04-14 average stays 650.
  for (const [symbol, base] of [
    ['ES', 6769.5],
    ['RTY', 2000],
  ] as const) {
    await bar(symbol, '2026-04-12T22:27:00Z', base, 300);
    await bar(symbol, '2026-04-12T22:28:00Z', base + 0.5, 300);
    await bar(symbol, '2026-04-12T22:29:00Z', base + 1.75, 50);
  }
  const s10 = await snapshotRow(
    'ES',
    '2026-04-12T22:30:02.641Z',
    '2026-04-12',
    [8283.5, 0, null, null],
  );
  const s11 = await snapshotRow(
    'RTY',
    '2026-04-12T22:30:02.641Z',
    '2026-04-12',
    [2800.1, 0, null, null],
  );
  // A price that matches no bar near the latest closed one: not a late bar.
  await snapshotDay('ES', '2026-10-22', '2026-10-21', 7000, 7007);
  const s8 = await snapshotRow(
    'ES',
    '2026-10-22T14:31:30.250Z',
    '2026-10-22',
    [7099, 0.1, 0.1, 0.4615],
  );

  // The clean era (EST): bars, and the snapshots the cron would have written.
  await controlBars();
  if (controlRows.length === 0) {
    for (const symbol of FUTURES_SYMBOLS) {
      for (const date of CONTROL_DAYS) {
        for (let m = 15 * 60 + 31; m <= 21 * 60 + 26; m += 5) {
          const ts = `${date}T${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:21.500Z`;
          const result = await computeSnapshot(symbol, date, new Date(ts));
          if (result.kind !== 'fresh')
            throw new Error(`control row ${ts} is not fresh`);
          const s = result.snapshot;
          const r4 = (x: number | null) =>
            x == null ? null : roundNumeric(x, 4);
          controlRows.push({
            symbol,
            ts,
            tradeDate: date,
            values: [
              s.price,
              r4(s.change1hPct),
              r4(s.changeDayPct),
              r4(s.volumeRatio),
            ],
          });
        }
      }
    }
  }
  await seedControlSnapshots();

  // Pre-market: ES overnight bars. 05-13 window: H 7250, L 7100, last close
  // 7205, vwap (7200*100 + 7205*300) / 400 = 7203.75.
  await bar('ES', '2026-05-12T23:00:00Z', 7200, 100, [7250, 7100]);
  await bar('ES', '2026-05-13T03:00:00Z', 7205, 300, [7210, 7190]);
  await bar('ES', '2026-05-14T05:00:00Z', 7290, 200, [7300, 7280]);
  await bar('ES', '2026-05-27T04:00:00Z', 7400, 100, [7410, 7390]);
  await bar('ES', '2026-06-17T04:00:00Z', 7390, 100, [7400, 7380]);
  await bar('ES', '2026-06-18T04:00:00Z', 7490, 100, [7500, 7480]);
  // P1 stored the pre-repair high 7300 and the right vwap, so the bars as they
  // were before Phase 2 reproduce it.
  const p1 = await premarketRow(
    '2026-05-13',
    '8:30 AM CT',
    autoFilled(7300, 7100, 7205, 7203.75),
  );
  const p1hand = await premarketRow('2026-05-13', 'hand', {
    globexHigh: 1,
    globexLow: 1,
    globexClose: 1,
    globexVwap: 1,
    savedAt: '2026-05-13T13:45:00.000Z',
  });
  const p2 = await premarketRow(
    '2026-05-14',
    'pre-market',
    autoFilled(7300, 7280, 7290, 7290),
  );
  const p3 = await premarketRow(
    '2026-05-15',
    'pre-market',
    autoFilled(1, 1, 1, 1),
  );
  const p4 = await premarketRow(
    '2026-05-27',
    'pre-market',
    autoFilled(7405, 7390, 7400, 7400),
  );
  const pc = await premarketRow(
    '2026-06-17',
    'pre-market',
    autoFilled(7400, 7380, 7390, 7390),
  );
  const pw = await premarketRow(
    '2026-06-18',
    'pre-market',
    autoFilled(7495, 7485, 7490, 7490),
  );

  // Fires: SPX moves by `spx`, ES by `es`; basis = es - spx.
  await basisBars('2026-06-01T15:00:00Z', [5000, 5001], [7000, 7001.5]); // 0.5
  await basisBars('2026-06-02T15:00:00Z', [5000, 5001.25], [7000, 7001.5]); // 0.25
  await basisBars('2026-06-03T15:00:00Z', [5000, 5000.5], [7000, 7001.25]); // 0.75
  await basisBars('2026-06-04T15:00:00Z', [5000, 5001], [7000, 7001.5]); // 0.5
  await basisBars('2026-06-05T15:00:00Z', [5000, 5001], null); // no ES
  await basisBars('2026-06-08T15:00:00Z', [5000, 5001], [7000, 7001.5]); // 0.5
  await basisBars('2026-03-02T15:00:00Z', [5000, 5000.5], [7000, 7001.25]); // 0.75
  await basisBars('2026-08-17T15:00:00Z', [5000, 5001.5], [7000, 7001.25]); // -0.25
  const f1 = await fireRow('2026-06-01T15:00:00Z', 'pcs_monday', 0.2);
  const f2 = await fireRow('2026-06-02T15:00:00Z', 'e1_long_call', 0.9);
  const f3 = await fireRow('2026-06-03T15:00:00Z', 'e1_long_call', 0.6);
  const f4 = await fireRow('2026-06-04T15:00:00Z', 'e1_long_call', null);
  const f5 = await fireRow('2026-06-05T15:00:00Z', 'e1_long_call', 0.4);
  const f6 = await fireRow('2026-06-08T15:00:00Z', 'e1_long_call', 0.5);
  const fc1 = await fireRow('2026-03-02T15:00:00Z', 'e1_long_call', 0.75);
  const fc2 = await fireRow('2026-08-17T15:00:00Z', 'e1_long_call', -0.25);

  ids = {
    s1,
    s2,
    s3,
    s4,
    s6,
    info,
    s5,
    s7,
    s8,
    s9,
    s10,
    s11,
    p1,
    p1hand,
    p2,
    p3,
    p4,
    pc,
    pw,
    f1,
    f2,
    f3,
    f4,
    f5,
    f6,
    fc1,
    fc2,
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

export const ALL = ['snapshots', 'premarket', 'fires'] as const;

function options(over: Partial<RecomputeOptions> = {}): RecomputeOptions {
  return {
    workDir,
    apply: true,
    force: false,
    stores: [...ALL],
    roots: ['ES', 'NQ', 'ZN', 'RTY', 'CL', 'GC'],
    backup: backupPath,
    expectSnapshots: 4,
    expectPremarket: 1,
    expectFires: 3,
    deleteJunkStale: false,
    expectJunkDeletes: null,
    rewriteStaleAtWrite: false,
    expectStaleRewrites: null,
    frozen: false,
    volumeNull: false,
    deleteFrozenStale: false,
    expectFrozenDeletes: null,
    nullVolumeRatio: false,
    expectVolumeNulls: null,
    detectorDays: null,
    ...over,
  };
}
/** What the snapshot control line says: a thin root's miss counts when a late bar explains it. */
export const CONTROL_LABEL =
  'control set matches (a thin root: or is explained by a late bar)';

export const run = (over: Partial<RecomputeOptions> = {}) =>
  runRecompute(options(over));
export const dry = (over: Partial<RecomputeOptions> = {}) =>
  run({
    apply: false,
    expectSnapshots: null,
    expectPremarket: null,
    expectFires: null,
    ...over,
  });

export const errored = (): string =>
  vi
    .mocked(console.error)
    .mock.calls.map((c) => String(c[0]))
    .join('\n');
/**
 * The report the last run wrote: its path is the last "report:" line a run
 * printed. A dry run writes report.txt; an --apply leaves that file alone and
 * writes apply-<time>-report.txt.
 */
export const report = (): string => {
  const line = vi
    .mocked(console.log)
    .mock.calls.map((c) => String(c[0]))
    .reverse()
    .find((l) => /^\s*report: /.test(l));
  const path =
    line == null
      ? join(workDir, 'report.txt')
      : line.replace(/^\s*report: /, '').trim();
  return readFileSync(path, 'utf8');
};
export const backups = (): string[] =>
  existsSync(workDir)
    ? readdirSync(workDir).filter((f) => f.startsWith('backup-'))
    : [];

// plan.json and the plan file it names, for the tests that cut, edit or break them.
interface Pointer {
  backup: string;
  steps: string[];
  rows: Record<string, number>;
  lines: number;
  sha256: string;
  expect: Record<string, number | null>;
  command: {
    workDir: string;
    stores: string[];
    backup: string | null;
    detectorDays: string | null;
  };
}
export const pointerFile = (): string => join(workDir, 'plan.json');
export const readPointer = (): Pointer =>
  JSON.parse(readFileSync(pointerFile(), 'utf8')) as Pointer;
export const writePointer = (p: unknown): void =>
  writeFileSync(pointerFile(), JSON.stringify(p, null, 2));
export const planFile = (): string => join(workDir, readPointer().backup);
export const startedFile = (step: string): string =>
  join(workDir, `${step}.started`);
/** Writes the plan file and records its line count and sha256 in plan.json, as the tool would have. */
export const resealPlan = (text: string): void => {
  writeFileSync(planFile(), text);
  writePointer({
    ...readPointer(),
    lines: text.split('\n').filter(Boolean).length,
    sha256: createHash('sha256').update(text).digest('hex'),
  });
};
export const loggedText = (): string =>
  vi
    .mocked(console.log)
    .mock.calls.map((c) => String(c[0]))
    .join('\n');

export async function dump(): Promise<string> {
  const out: unknown[] = [];
  for (const t of [
    'futures_snapshots',
    'market_snapshots',
    'ws_gamma_setup_fires',
    'futures_bars',
    'index_candles_1m',
  ]) {
    out.push(
      (await pg.query(`SELECT to_jsonb(x) AS r FROM ${t} x ORDER BY id`)).rows,
    );
  }
  return JSON.stringify(out);
}

export async function snapshotValues(id: number) {
  const { rows } = await pg.query<Record<string, string | null>>(
    `SELECT price::text, change_1h_pct::text AS c1, change_day_pct::text AS cd,
            volume_ratio::text AS vr FROM futures_snapshots WHERE id = $1`,
    [id],
  );
  const r = rows[0]!;
  return [r.price, r.c1, r.cd, r.vr];
}

export async function premarketData(
  id: number,
): Promise<Record<string, unknown>> {
  const { rows } = await pg.query<{ pm: Record<string, unknown> }>(
    `SELECT pre_market_data AS pm FROM market_snapshots WHERE id = $1`,
    [id],
  );
  return rows[0]!.pm;
}

export async function fireValue(id: number): Promise<string | null> {
  const { rows } = await pg.query<{ v: string | null }>(
    `SELECT es_basis_change_5m::text AS v FROM ws_gamma_setup_fires WHERE id = $1`,
    [id],
  );
  return rows[0]!.v;
}

export async function touches(table: string): Promise<number[]> {
  const { rows } = await pg.query<{ id: string }>(
    `SELECT id::text AS id FROM touch_log WHERE tbl = $1 ORDER BY touch_log.id`,
    [table],
  );
  return rows.map((r) => Number(r.id));
}

/**
 * Stale rows that are not junk-priced although a repaired bar is behind them:
 * a stale row priced from a real bar (the close of the 05-12 14:30 bar), one
 * priced from a bar whose close Phase 2 changed (04-14 14:30, 7067 then, 7007
 * now), and one whose price is a real bar's but whose 1h change reconstructs the
 * close of the deleted 05-14 bar.
 */
export async function staleRowsNotJunk(): Promise<{
  real: number;
  changed: number;
  hourOnly: number;
}> {
  return {
    real: await snapshotRow(
      'ES',
      '2026-05-12T21:31:30.250Z',
      '2026-05-12',
      [7007, 0, 0, 1],
    ),
    changed: await snapshotRow(
      'ES',
      '2026-04-14T20:31:30.250Z',
      '2026-04-14',
      [7067, 0, 0, 1],
    ),
    hourOnly: await snapshotRow(
      'ES',
      '2026-05-14T16:00:30.250Z',
      '2026-05-14',
      [7007, -6.5733, null, 1],
    ),
  };
}

// ── The rewrite-stale seeds ─────────────────────────────────────────────────

/** What the cron could not see: the table later holds bars at 14:42 and 14:58 that the stale rows missed. */
export async function frozenDay(symbol: string, date: string, prior: string) {
  await snapshotDay(symbol, date, prior, 7000, 7007);
  await bar(symbol, `${date}T14:42:00Z`, 7010, 100);
  await bar(symbol, `${date}T14:58:00Z`, 7012, 100);
}
export const at = (
  symbol: string,
  date: string,
  time: string,
  price: number,
): Promise<number> =>
  snapshotRow(symbol, `${date}T${time}Z`, date, [price, 0.1, 0.1, 0.4615]);

/**
 * The old bar is the 14:30 one (7007); the table now also holds 14:42 (7010)
 * and 14:58 (7012). On 2026-06-10, a day no repaired bar's 20-day window
 * reaches: F1a-c and F1d store 7007 and FX stores 7010, all frozen on a bar
 * over 15 minutes old (U2 sits between F1c and F1d, FX comes after F1d); F2 is
 * exactly 15 minutes after the 14:30 bar, and SEP (7123) keeps it out of the
 * 10-minute run of F1a-c; U, SEP and U2 match no bar; RTY stores 7007
 * in the span, which a thin root leaves. VR is on 2026-05-20, whose 20-day
 * window holds the deleted 05-14 bar: the normal step writes its volume ratio and
 * the stale step the rest. POST and THINPOST are after the span end (06-22):
 * both rewritten (RTY's are on 07-06 and 07-07, after the 20 days that follow the
 * span end). THINFLAGGED and THINFLAGGED2 are RTY on 07-07, a day the Phase 1
 * detector confirmed contaminated (see `detector`): left. OCT1 is 2026-10-01, after
 * the freshness gate shipped: left.
 */
export async function seedStale() {
  for (const [symbol, date, prior] of [
    ['ES', '2026-06-10', '2026-06-09'],
    ['RTY', '2026-06-10', '2026-06-09'],
    ['ES', '2026-05-20', '2026-05-19'],
    ['ES', '2026-06-22', '2026-06-19'],
    ['RTY', '2026-07-06', '2026-07-03'],
    ['RTY', '2026-07-07', '2026-07-06'],
    ['ES', '2026-10-01', '2026-09-30'],
  ] as const) {
    await frozenDay(symbol, date, prior);
  }
  return {
    u: await at('ES', '2026-06-10', '14:40:30.250', 7123),
    f2: await at('ES', '2026-06-10', '14:45:00.000', 7007),
    sep: await at('ES', '2026-06-10', '14:47:00.250', 7123),
    f1a: await at('ES', '2026-06-10', '14:50:00.250', 7007),
    f1b: await at('ES', '2026-06-10', '14:55:00.250', 7007),
    f1c: await at('ES', '2026-06-10', '15:00:00.250', 7007),
    u2: await at('ES', '2026-06-10', '15:02:00.250', 7123),
    f1d: await at('ES', '2026-06-10', '15:05:00.250', 7007),
    fx: await at('ES', '2026-06-10', '15:06:00.250', 7010),
    rty: await at('RTY', '2026-06-10', '14:50:00.250', 7007),
    vr: await at('ES', '2026-05-20', '14:50:00.250', 7007),
    post: await at('ES', '2026-06-22', '14:50:00.250', 7007),
    thinPost: await at('RTY', '2026-07-06', '14:50:00.250', 7007),
    thinFlagged: await at('RTY', '2026-07-07', '14:50:00.250', 7007),
    thinFlagged2: await at('RTY', '2026-07-07', '14:55:00.250', 7007),
    oct1: await at('ES', '2026-10-01', '14:50:00.250', 7007),
  };
}
/**
 * The detector's file: the CT trading days (feat.py) per thin root. By default
 * RTY's 07-07 is contaminated and 07-06 has a single flagged bar.
 */
export const detector = (
  days: Partial<
    Record<
      'RTY' | 'CL' | 'GC' | 'ZN',
      { contaminated: string[]; flagged: string[] }
    >
  > = {
    RTY: {
      contaminated: ['2026-07-07'],
      flagged: ['2026-07-06', '2026-07-07'],
    },
  },
): string => {
  const none = { contaminated: [], flagged: [] };
  const path = join(dir, 'detector_days.json');
  writeFileSync(
    path,
    JSON.stringify({ RTY: none, CL: none, GC: none, ZN: none, ...days }),
  );
  return path;
};
/**
 * Snapshot rows five minutes apart at one stored price: five of them span 20
 * minutes from the first to the last, four span exactly 15.
 */
export const run20 = async (
  symbol: string,
  date: string,
  price: number,
  rows = 5,
) => {
  const ids: number[] = [];
  for (const time of [
    '14:50:00.250',
    '14:55:00.250',
    '15:00:00.250',
    '15:05:00.250',
    '15:10:00.250',
  ].slice(0, rows)) {
    ids.push(await at(symbol, date, time, price));
  }
  return ids;
};
/** No contaminated day (07-06 and 07-07 only have a flagged bar): the 10% rule does not refuse the apply. */
const applyDetector = () =>
  detector({
    RTY: { contaminated: [], flagged: ['2026-07-06', '2026-07-07'] },
  });
// 10 rows: ES 6 in the span (F1a-c, F1d, FX, VR) and 1 after it (POST), RTY 3 after it (THINPOST and the two on 07-07).
export const staleRun = (over: Partial<RecomputeOptions> = {}) =>
  run({
    stores: ['snapshots'],
    expectSnapshots: 5,
    expectPremarket: null,
    expectFires: null,
    rewriteStaleAtWrite: true,
    expectStaleRewrites: 10,
    ...over,
    detectorDays: over.detectorDays ?? applyDetector(),
  });
export const price = async (id: number): Promise<string | null> =>
  (await snapshotValues(id))[0] ?? null;
