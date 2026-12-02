/**
 * The repair of the stored 0DTE straddle cone, `cone_levels` (spec:
 * docs/superpowers/specs/2026-11-28-cone-width-fix-design.md, Phase 2a). Logic
 * for scripts/repair-cone-levels.ts; it lives here so vitest covers it
 * (scripts/_lib/**).
 *
 * Why. Until the 2026-12-02 fix, compute-cone stored ATM strike + call and
 * ATM strike - put: half the long-straddle breakeven width every consumer
 * assumes. The owner decided on 2026-10-27 (Q8) to recompute every stored row
 * as K +/- (C + P) from its own stored premiums. This does that, through
 * `computeCone` (api/_lib/cone-math.ts), the function the cron now uses, so
 * the two cannot diverge.
 *
 * What it plans, for each `cone_levels` row in scope, from its stored
 * atm_strike, call_premium, put_premium (4 dp) and spot_at_calc:
 * - parity passes (the put-call parity error is at most CONE_PARITY_MAX_ERR_PTS):
 *   cone_upper, cone_lower and cone_width are set to the full-width values,
 *   rounded to their column's 2 decimals (half away from zero on the decimal
 *   text). A row already at those values is "right" and written no more. The
 *   asymmetry and the inputs are never written.
 * - parity fails (a stale ATM mark on the day: 2026-08-25 and 2026-10-19): the
 *   marks cannot give a cone. `--stale=skip` (the default) leaves the row and
 *   lists it. `--stale=delete` deletes the row, and that date's
 *   `cone_breach_events` in the same statement (`periscope-format.ts` and
 *   `periscope-trade-plan.ts` read breaches even with no cone), after a backup
 *   of both.
 * A value that does not fit its column, or an input that is not a number, stops
 * the run with the date named, before anything is written.
 *
 * The run. A dry run is the default: it reads the database and writes a plan
 * file under the backup directory and nothing to the database. `--apply --plan F`
 * refuses at once if F was written for another database (host and name), or if
 * F's scope covers more than one date and `--all` is not also given. It plans
 * afresh and refuses unless every date's stored and new values are the ones in F
 * (a date F lists that already holds F's new values, or is already deleted, is
 * fine: a second apply writes nothing). It then writes a backup file (with `wx`:
 * an existing file is never overwritten, and the run stops before any write) and
 * does every write in one transaction, 500 dates to a statement, each only where
 * the row still holds the values the read found, the inputs included. A row
 * that changed since is listed and left alone. The transaction commits all of
 * its writes or none. A failure says the outcome is not known (a connection
 * can drop after the commit), how a dry run tells, and that running the apply
 * again is safe, with the backup and the undo command.
 * `--undo-file F --apply` restores a backup, each bound only where the row still
 * holds the repaired values, and re-inserts a deleted row and its events with
 * their original ids and timestamps. It refuses a backup written for another
 * database.
 *
 * The tool prints or writes no name derived from DATABASE_URL (`host/name`, see
 * `databaseOf` in db-host.ts) until a query on it has succeeded.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

import {
  CONE_PARITY_MAX_ERR_PTS,
  FIXED2_LIMIT,
  computeCone,
  conePassesParity,
  fixed2,
  fixed2Text,
} from '../../api/_lib/cone-math.js';
import { getDb, withDbRetry } from '../../api/_lib/db.js';
import { databaseOf, NO_DATABASE } from './db-host.js';

type Sql = ReturnType<typeof getDb>;

/** Where the plan and backup files go, relative to the working directory. */
export const BACKUP_DIR = 'docs/tmp/cone-levels-repair';
/** Rows per statement (R5). */
export const WRITE_CHUNK = 500;
/** A report line names at most this many dates; the count says the rest. */
const LISTED = 12;

export type StaleMode = 'skip' | 'delete';

// ── Values as text ──────────────────────────────────────────────────────────

/** NUMERIC(10,2) holds below 10^8; cone_width's NUMERIC(8,2) below 10^6. */
const BOUND = { limit: 1e8, label: 'NUMERIC(10,2)' } as const;
const WIDTH = { limit: 1e6, label: 'NUMERIC(8,2)' } as const;

/**
 * A computed bound as the text its column stores, rounded by `fixed2Text`:
 * the same rule the compute-cone cron uses, so a row the cron wrote is a row
 * this finds right. Throws on a value its column cannot hold.
 */
function renderBound(
  name: string,
  value: number,
  column: typeof BOUND | typeof WIDTH,
): string {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name}: ${value} is not a value a column holds`);
  }
  const text = Math.abs(value) < column.limit ? fixed2Text(value) : null;
  // Rounding can carry a value up to the limit (99999999.995 to 100000000.00).
  if (text == null || Math.abs(Number(text)) >= column.limit) {
    throw new RangeError(`${name}: ${value} does not fit ${column.label}`);
  }
  return text;
}

/**
 * A stored column read back as text at 2 decimals, to compare with
 * `renderBound`'s. A stored NaN or anything that is not a number is kept as it
 * is: it equals no planned value, so the repair replaces it.
 */
function canonical(raw: string): string {
  const text = raw.trim();
  const value = Number(text);
  if (
    text === '' ||
    !Number.isFinite(value) ||
    Math.abs(value) >= FIXED2_LIMIT
  ) {
    return text;
  }
  return fixed2Text(value);
}

function numberOf(date: string, name: string, text: string): number {
  const value = Number(text);
  if (text.trim() === '' || !Number.isFinite(value)) {
    throw new RangeError(
      `${date}: ${name} ${JSON.stringify(text)} is not a number. Nothing was written to the database.`,
    );
  }
  return value;
}

// ── Rows ────────────────────────────────────────────────────────────────────

/** A `cone_levels` row as read: every column as text. */
export interface ConeRowText {
  date: string;
  calc_time: string;
  spot_at_calc: string;
  atm_strike: string;
  call_premium: string;
  put_premium: string;
  cone_upper: string;
  cone_lower: string;
  cone_width: string;
  asymmetry_pts: string;
  inserted_at: string;
}

/** A `cone_breach_events` row as read: every column as text. */
export interface EventRowText {
  id: string;
  date: string;
  direction: string;
  breach_time: string;
  spot_at_breach: string;
  cone_bound_at_breach: string;
  pts_past_bound: string;
  inserted_at: string;
}

/** What a bound is computed from. A write is guarded on these too. */
export interface Inputs {
  atm_strike: string;
  call_premium: string;
  put_premium: string;
  spot_at_calc: string;
}

/** The three columns the repair moves. */
export interface Bounds {
  cone_upper: string;
  cone_lower: string;
  cone_width: string;
}

/** One date of a plan or a backup: what the guarded UPDATE moves. */
export interface UpdateRow {
  date: string;
  inputs: Inputs;
  before: Bounds;
  after: Bounds;
}

/** One date of a plan or a backup: a deleted row, and its deleted events. */
export interface DeleteRow {
  row: ConeRowText;
  parityErrPts: number;
  events: EventRowText[];
}

export interface DatePlan {
  date: string;
  status: 'right' | 'change' | 'stale';
  /** |(C - P) - (spot - K)|, 2 decimals. */
  parityErrPts: number;
  inputs: Inputs;
  /** The stored bounds, at 2 decimals. */
  before: Bounds;
  /** What the repair writes. A stale row keeps its stored bounds. */
  after: Bounds;
  /** The full stored row. */
  row: ConeRowText;
  /** The date's breach events: read only for a stale row under `delete`. */
  events: EventRowText[];
}

export interface RepairPlan {
  stale: StaleMode;
  /** Every row read, oldest first. */
  dates: DatePlan[];
}

const inputsOf = (row: ConeRowText): Inputs => ({
  atm_strike: row.atm_strike,
  call_premium: row.call_premium,
  put_premium: row.put_premium,
  spot_at_calc: row.spot_at_calc,
});

const BOUND_KEYS = ['cone_upper', 'cone_lower', 'cone_width'] as const;
const INPUT_KEYS = [
  'atm_strike',
  'call_premium',
  'put_premium',
  'spot_at_calc',
] as const;
const ROW_KEYS = [
  'date',
  'calc_time',
  'spot_at_calc',
  'atm_strike',
  'call_premium',
  'put_premium',
  'cone_upper',
  'cone_lower',
  'cone_width',
  'asymmetry_pts',
  'inserted_at',
] as const;
const EVENT_KEYS = [
  'id',
  'date',
  'direction',
  'breach_time',
  'spot_at_breach',
  'cone_bound_at_breach',
  'pts_past_bound',
  'inserted_at',
] as const;

const sameOn = <K extends string>(
  a: Record<K, string>,
  b: Record<K, string>,
  keys: readonly K[],
): boolean => keys.every((k) => a[k] === b[k]);

/** The input a row's parity and bounds are computed from, as numbers. */
function numbersOf(row: ConeRowText) {
  return {
    atmStrike: numberOf(row.date, 'atm_strike', row.atm_strike),
    callMark: numberOf(row.date, 'call_premium', row.call_premium),
    putMark: numberOf(row.date, 'put_premium', row.put_premium),
    spot: numberOf(row.date, 'spot_at_calc', row.spot_at_calc),
  };
}

/** The dates whose stored marks fail put-call parity: the stale rows. */
export function staleDatesOf(stored: readonly ConeRowText[]): string[] {
  return stored
    .filter(
      (row) => !conePassesParity(computeCone(numbersOf(row)).parityErrPts),
    )
    .map((row) => row.date);
}

/**
 * Plan every stored row. Pure: the rows and the events of the stale dates are
 * its only input. A value that does not fit its column, or an input that is not
 * a number, throws, naming the date.
 */
export function planRepair(
  stored: readonly ConeRowText[],
  stale: StaleMode,
  eventsByDate: ReadonlyMap<string, readonly EventRowText[]> = new Map(),
): RepairPlan {
  const dates = stored.map((row): DatePlan => {
    const cone = computeCone(numbersOf(row));
    const before: Bounds = {
      cone_upper: canonical(row.cone_upper),
      cone_lower: canonical(row.cone_lower),
      cone_width: canonical(row.cone_width),
    };
    const base = {
      date: row.date,
      parityErrPts: fixed2(cone.parityErrPts),
      inputs: inputsOf(row),
      before,
      row,
    };
    if (!conePassesParity(cone.parityErrPts)) {
      return {
        ...base,
        status: 'stale',
        after: before,
        events:
          stale === 'delete' ? [...(eventsByDate.get(row.date) ?? [])] : [],
      };
    }
    let after: Bounds;
    try {
      after = {
        cone_upper: renderBound('cone_upper', cone.coneUpper, BOUND),
        cone_lower: renderBound('cone_lower', cone.coneLower, BOUND),
        cone_width: renderBound('cone_width', cone.coneWidth, WIDTH),
      };
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new RangeError(
        `${row.date}: ${why}. Nothing was written to the database.`,
        { cause: err },
      );
    }
    return {
      ...base,
      status: sameOn(before, after, BOUND_KEYS) ? 'right' : 'change',
      after,
      events: [],
    };
  });
  return { stale, dates };
}

export const updatesOf = (plan: RepairPlan): UpdateRow[] =>
  plan.dates
    .filter((d) => d.status === 'change')
    .map((d) => ({
      date: d.date,
      inputs: d.inputs,
      before: d.before,
      after: d.after,
    }));

export const deletesOf = (plan: RepairPlan): DeleteRow[] =>
  plan.stale === 'delete'
    ? plan.dates
        .filter((d) => d.status === 'stale')
        .map((d) => ({
          row: d.row,
          parityErrPts: d.parityErrPts,
          events: d.events,
        }))
    : [];

// ── Reading the database ────────────────────────────────────────────────────

/** The stored rows in a scope, every column as text, oldest first. */
export async function readConeRows(
  sql: Sql,
  scope: { since: string | null; until: string | null },
): Promise<ConeRowText[]> {
  return (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date, calc_time::text AS calc_time,
              spot_at_calc::text AS spot_at_calc, atm_strike::text AS atm_strike,
              call_premium::text AS call_premium, put_premium::text AS put_premium,
              cone_upper::text AS cone_upper, cone_lower::text AS cone_lower,
              cone_width::text AS cone_width, asymmetry_pts::text AS asymmetry_pts,
              inserted_at::text AS inserted_at
         FROM cone_levels
        WHERE ($1::date IS NULL OR date >= $1::date)
          AND ($2::date IS NULL OR date <= $2::date)
        ORDER BY date`,
      [scope.since, scope.until],
    ),
  )) as ConeRowText[];
}

/** The breach events of these dates, every column as text. */
export async function readEvents(
  sql: Sql,
  dates: readonly string[],
): Promise<Map<string, EventRowText[]>> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT id::text AS id, to_char(date, 'YYYY-MM-DD') AS date, direction,
              breach_time::text AS breach_time, spot_at_breach::text AS spot_at_breach,
              cone_bound_at_breach::text AS cone_bound_at_breach,
              pts_past_bound::text AS pts_past_bound, inserted_at::text AS inserted_at
         FROM cone_breach_events
        WHERE date = ANY($1::date[])
        ORDER BY date, direction`,
      [dates],
    ),
  )) as EventRowText[];
  const byDate = new Map<string, EventRowText[]>();
  for (const row of rows)
    byDate.set(row.date, [...(byDate.get(row.date) ?? []), row]);
  return byDate;
}

/** Read and plan: the stale dates' events are read only under `delete`. */
async function planFromDatabase(
  sql: Sql,
  scope: { since: string | null; until: string | null },
  stale: StaleMode,
): Promise<RepairPlan> {
  const stored = await readConeRows(sql, scope);
  if (stored.length === 0) {
    throw new Error('no cone_levels rows in that range');
  }
  const staleDates = stale === 'delete' ? staleDatesOf(stored) : [];
  const events =
    staleDates.length > 0 ? await readEvents(sql, staleDates) : new Map();
  return planRepair(stored, stale, events);
}

// ── Writes ──────────────────────────────────────────────────────────────────

export interface Stmt {
  text: string;
  params: unknown[];
}
/** What a statement moved: its keys, by the `kind` its RETURNING names. */
export type Moved = Map<string, Set<string>>;

/** Whether a statement moved this key: false for a kind none of them named. */
export const wasMoved = (moved: Moved, kind: string, key: string): boolean =>
  moved.get(kind)?.has(key) ?? false;

type Kind = 'bounds' | 'row' | 'event';

/** `$1::t[], $2::t[]...` for an `unnest`, numbered from `after` + 1. */
export const arrayParams = (types: readonly string[], after = 0): string =>
  types.map((type, i) => `$${after + i + 1}::${type}[]`).join(', ');

/**
 * The guarded UPDATE of one chunk of dates. Each date moves from its `from`
 * bounds to its `to` bounds only where it still holds `from` and the inputs the
 * bounds were computed from (the text is cast in SQL and compared with
 * `IS NOT DISTINCT FROM`, so a stored NaN matches a planned NaN). `apply` moves
 * before to after, `undo` after to before. Column names are code constants.
 */
function updateStatement(
  chunk: readonly UpdateRow[],
  direction: 'apply' | 'undo',
): Stmt {
  const forward = direction === 'apply';
  const from = (r: UpdateRow): Bounds => (forward ? r.before : r.after);
  const to = (r: UpdateRow): Bounds => (forward ? r.after : r.before);
  const params: unknown[] = [
    chunk.map((r) => r.date),
    ...INPUT_KEYS.map((k) => chunk.map((r) => r.inputs[k])),
    ...BOUND_KEYS.map((k) => chunk.map((r) => from(r)[k])),
    ...BOUND_KEYS.map((k) => chunk.map((r) => to(r)[k])),
  ];
  const text = `
    UPDATE cone_levels AS t
       SET cone_upper = v.tu::numeric, cone_lower = v.tl::numeric,
           cone_width = v.tw::numeric
      FROM unnest(${arrayParams(['date', ...Array<string>(10).fill('text')])})
           AS v(k, a, c, p, s, fu, fl, fw, tu, tl, tw)
     WHERE t.date = v.k
       AND t.atm_strike IS NOT DISTINCT FROM v.a::integer
       AND t.call_premium IS NOT DISTINCT FROM v.c::numeric
       AND t.put_premium IS NOT DISTINCT FROM v.p::numeric
       AND t.spot_at_calc IS NOT DISTINCT FROM v.s::numeric
       AND t.cone_upper IS NOT DISTINCT FROM v.fu::numeric
       AND t.cone_lower IS NOT DISTINCT FROM v.fl::numeric
       AND t.cone_width IS NOT DISTINCT FROM v.fw::numeric
    RETURNING 'bounds'::text AS kind, to_char(t.date, 'YYYY-MM-DD') AS key`;
  return { text, params };
}

/**
 * The guarded DELETE of one chunk of stale rows and their events, in one
 * statement: an event goes only if its row went in the same statement (the CTEs
 * share one snapshot), so a row that changed since the read keeps its events.
 * A row goes only where it still holds every value the read found, and an event
 * only where it still holds its planned values.
 */
function deleteStatement(chunk: readonly DeleteRow[]): Stmt {
  const rows = chunk.map((d) => d.row);
  const events = chunk.flatMap((d) => d.events);
  const rowTypes = ['date', ...Array<string>(9).fill('text')];
  const eventTypes = ['bigint', 'date', ...Array<string>(5).fill('text')];
  const params: unknown[] = [
    rows.map((r) => r.date),
    ...ROW_KEYS.filter((k) => k !== 'date' && k !== 'inserted_at').map((k) =>
      rows.map((r) => r[k]),
    ),
    events.map((e) => e.id),
    events.map((e) => e.date),
    ...(
      [
        'direction',
        'breach_time',
        'spot_at_breach',
        'cone_bound_at_breach',
        'pts_past_bound',
      ] as const
    ).map((k) => events.map((e) => e[k])),
  ];
  const text = `
    WITH gone AS (
      DELETE FROM cone_levels AS t
            USING unnest(${arrayParams(rowTypes)})
                  AS v(k, ct, s, a, c, p, u, l, w, y)
       WHERE t.date = v.k
         AND t.calc_time IS NOT DISTINCT FROM v.ct::timestamptz
         AND t.spot_at_calc IS NOT DISTINCT FROM v.s::numeric
         AND t.atm_strike IS NOT DISTINCT FROM v.a::integer
         AND t.call_premium IS NOT DISTINCT FROM v.c::numeric
         AND t.put_premium IS NOT DISTINCT FROM v.p::numeric
         AND t.cone_upper IS NOT DISTINCT FROM v.u::numeric
         AND t.cone_lower IS NOT DISTINCT FROM v.l::numeric
         AND t.cone_width IS NOT DISTINCT FROM v.w::numeric
         AND t.asymmetry_pts IS NOT DISTINCT FROM v.y::numeric
      RETURNING t.date
    ), ev AS (
      DELETE FROM cone_breach_events AS e
            USING unnest(${arrayParams(eventTypes, rowTypes.length)})
                  AS x(id, k, dir, bt, s, b, pts)
       WHERE e.id = x.id AND e.date = x.k AND e.direction = x.dir
         AND e.breach_time IS NOT DISTINCT FROM x.bt::timestamptz
         AND e.spot_at_breach IS NOT DISTINCT FROM x.s::numeric
         AND e.cone_bound_at_breach IS NOT DISTINCT FROM x.b::numeric
         AND e.pts_past_bound IS NOT DISTINCT FROM x.pts::numeric
         AND e.date IN (SELECT date FROM gone)
      RETURNING e.id
    )
    SELECT 'row'::text AS kind, to_char(date, 'YYYY-MM-DD') AS key FROM gone
    UNION ALL
    SELECT 'event'::text, id::text FROM ev`;
  return { text, params };
}

/** Undo of a delete: put the rows back, with every original column. */
function insertRowsStatement(chunk: readonly DeleteRow[]): Stmt {
  const rows = chunk.map((d) => d.row);
  const text = `
    INSERT INTO cone_levels (date, calc_time, spot_at_calc, atm_strike,
                             call_premium, put_premium, cone_upper, cone_lower,
                             cone_width, asymmetry_pts, inserted_at)
    SELECT v.k, v.ct::timestamptz, v.s::numeric, v.a::integer, v.c::numeric,
           v.p::numeric, v.u::numeric, v.l::numeric, v.w::numeric, v.y::numeric,
           v.i::timestamptz
      FROM unnest(${arrayParams(['date', ...Array<string>(10).fill('text')])})
           AS v(k, ct, s, a, c, p, u, l, w, y, i)
    ON CONFLICT (date) DO NOTHING
    RETURNING 'row'::text AS kind, to_char(date, 'YYYY-MM-DD') AS key`;
  return {
    text,
    params: ROW_KEYS.map((k) => rows.map((r) => r[k])),
  };
}

/** Undo of a delete: put the events back, with their ids. */
export function insertEventsStatement(events: readonly EventRowText[]): Stmt {
  const text = `
    INSERT INTO cone_breach_events (id, date, direction, breach_time,
                                    spot_at_breach, cone_bound_at_breach,
                                    pts_past_bound, inserted_at)
    SELECT x.id, x.k, x.dir, x.bt::timestamptz, x.s::numeric, x.b::numeric,
           x.pts::numeric, x.i::timestamptz
      FROM unnest(${arrayParams(['bigint', 'date', ...Array<string>(6).fill('text')])})
           AS x(id, k, dir, bt, s, b, pts, i)
    ON CONFLICT DO NOTHING
    RETURNING 'event'::text AS kind, id::text AS key`;
  return {
    text,
    params: EVENT_KEYS.map((k) => events.map((e) => e[k])),
  };
}

export const chunksOf = <T>(items: readonly T[]): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += WRITE_CHUNK) {
    chunks.push(items.slice(i, i + WRITE_CHUNK));
  }
  return chunks;
};

/**
 * All the statements in one transaction, so a failure part-way leaves nothing
 * written. Returns, by kind, the keys the statements moved. A transaction is not
 * retried: if its answer were lost after a commit, the retry would match nothing
 * and call the rows changed.
 */
export async function commit(sql: Sql, stmts: readonly Stmt[]): Promise<Moved> {
  const moved: Moved = new Map();
  if (stmts.length === 0) return moved;
  const results = (await sql.transaction((txn) =>
    stmts.map((s) => txn.query(s.text, s.params)),
  )) as unknown as Array<Array<{ kind: string; key: string }>>;
  for (const rows of results) {
    for (const r of rows) {
      const keys = moved.get(r.kind) ?? new Set<string>();
      keys.add(r.key);
      moved.set(r.kind, keys);
    }
  }
  return moved;
}

/** The statements that write a plan's changes. */
function applyStatements(
  updates: readonly UpdateRow[],
  deletes: readonly DeleteRow[],
): Stmt[] {
  return [
    ...chunksOf(updates).map((c) => updateStatement(c, 'apply')),
    ...chunksOf(deletes).map((c) => deleteStatement(c)),
  ];
}

/** The statements that restore a backup: bounds, then rows, then events. */
function undoStatements(
  updates: readonly UpdateRow[],
  deletes: readonly DeleteRow[],
): Stmt[] {
  return [
    ...chunksOf(updates).map((c) => updateStatement(c, 'undo')),
    ...chunksOf(deletes).map((c) => insertRowsStatement(c)),
    ...chunksOf(deletes.flatMap((d) => d.events)).map((c) =>
      insertEventsStatement(c),
    ),
  ];
}

/** What each kind should have moved, as the labels a report names. */
function expectedLabels(
  updates: readonly UpdateRow[],
  deletes: readonly DeleteRow[],
): Array<{ kind: Kind; key: string; label: string }> {
  return [
    ...updates.map((u) => ({
      kind: 'bounds' as const,
      key: u.date,
      label: u.date,
    })),
    ...deletes.map((d) => ({
      kind: 'row' as const,
      key: d.row.date,
      label: `${d.row.date} (row)`,
    })),
    ...deletes.flatMap((d) =>
      d.events.map((e) => ({
        kind: 'event' as const,
        key: e.id,
        label: `${e.date} ${e.direction} event ${e.id}`,
      })),
    ),
  ];
}

// ── The files ───────────────────────────────────────────────────────────────

const Text = z.string();
export const DateText = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const InputsSchema = z.strictObject({
  atm_strike: Text,
  call_premium: Text,
  put_premium: Text,
  spot_at_calc: Text,
});
const BoundsSchema = z.strictObject({
  cone_upper: Text,
  cone_lower: Text,
  cone_width: Text,
});
const UpdateSchema = z.strictObject({
  date: DateText,
  inputs: InputsSchema,
  before: BoundsSchema,
  after: BoundsSchema,
});
const RowSchema = z.strictObject({
  date: DateText,
  calc_time: Text,
  spot_at_calc: Text,
  atm_strike: Text,
  call_premium: Text,
  put_premium: Text,
  cone_upper: Text,
  cone_lower: Text,
  cone_width: Text,
  asymmetry_pts: Text,
  inserted_at: Text,
});
export const EventSchema = z.strictObject({
  id: Text,
  date: DateText,
  direction: Text,
  breach_time: Text,
  spot_at_breach: Text,
  cone_bound_at_breach: Text,
  pts_past_bound: Text,
  inserted_at: Text,
});
const DeleteSchema = z.strictObject({
  row: RowSchema,
  parityErrPts: z.number(),
  events: z.array(EventSchema),
});
export const ScopeSchema = z.strictObject({
  date: DateText.nullable(),
  since: DateText.nullable(),
  until: DateText.nullable(),
});
const PlanSchema = z.strictObject({
  note: Text,
  createdAt: Text,
  database: Text,
  scope: ScopeSchema,
  stale: z.enum(['skip', 'delete']),
  summary: Text,
  updates: z.array(UpdateSchema),
  deletes: z.array(DeleteSchema),
});
const BackupSchema = z.strictObject({
  note: Text,
  createdAt: Text,
  database: Text,
  scope: Text,
  updates: z.array(UpdateSchema),
  deletes: z.array(DeleteSchema),
});
type PlanFile = z.infer<typeof PlanSchema>;
export type Scope = PlanFile['scope'];

const BACKUP_NOTE =
  'Backup of the cone_levels rows (and cone_breach_events) a repair replaced or deleted. `--undo-file <this file> --apply` puts them back: each bound only where the row still holds the repaired values, and each deleted row and event with its original id and timestamps.';
const PLAN_NOTE =
  'What a dry run would write. `--apply --plan <this file>` plans afresh and writes only if the file was written for this database and every date, the values it holds now and its new values, is the same as here. A plan that covers more than one date also needs `--all`: apply one date first.';

/**
 * A new JSON file, written with `wx`: a file already there is never
 * overwritten (a backup is the only record of an earlier run), and `flush` puts
 * it on disk before anything can need it.
 */
export function writeNewFile(
  dir: string,
  prefix: string,
  scope: string,
  payload: object,
  now: Date,
): string {
  // Absolute, so every report and error names a file that can be opened from
  // anywhere, whatever the working directory was when the run started, and
  // the file written is the file named.
  const folder = resolve(dir);
  mkdirSync(folder, { recursive: true });
  const stamp = now.toISOString().replaceAll(':', '-');
  const file = resolve(folder, `${prefix}-${scope}-${stamp}.json`);
  try {
    writeFileSync(file, JSON.stringify(payload), { flag: 'wx', flush: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `Refusing to overwrite ${file}. Nothing was written to the database.`,
        { cause: err },
      );
    }
    throw err;
  }
  return file;
}

/** Read a JSON file this script wrote, or say it is not one. */
export function readFileAs<T>(
  file: string,
  schema: z.ZodType<T>,
  what: string,
): T {
  const path = resolve(file);
  try {
    return schema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`${path} is not a ${what} this script wrote: ${why}`, {
      cause: err,
    });
  }
}

/**
 * Refuse a file written for another database than DATABASE_URL names, before
 * any connection. The message carries the name the file recorded and never the
 * one derived from DATABASE_URL, which no query has confirmed yet. A file that
 * records no usable name, or a DATABASE_URL that gives none, never matches.
 */
export function requireSameDatabase(file: string, recorded: string): void {
  const where = resolve(file);
  if (recorded === NO_DATABASE) {
    throw new Error(
      `${where} records no usable database name, so it cannot be matched to DATABASE_URL. Nothing was written.`,
    );
  }
  if (databaseOf(process.env.DATABASE_URL) !== recorded) {
    throw new Error(
      `${where} was written for the database ${recorded}, and DATABASE_URL names a different database or is not a usable URL. Nothing was written.`,
    );
  }
}

/** Refuse a dry run, before `getDb()`, when DATABASE_URL names no usable database. */
export function requireUsableDatabase(): void {
  if (databaseOf(process.env.DATABASE_URL) === NO_DATABASE) {
    throw new Error(
      'DATABASE_URL is missing or is not a usable database URL. Nothing was read or written.',
    );
  }
}

/** What the file names say about the run's reach: a date, a range or all. */
export function scopeLabel(scope: Scope): string {
  if (scope.date != null) return scope.date;
  if (scope.since == null && scope.until == null) return 'all';
  return `${scope.since ?? 'first'}..${scope.until ?? 'last'}`;
}

/**
 * Whether a plan reaches more than one date: its scope is not a single date
 * (`--date`, or `--since` and `--until` naming the same one). This is the scope
 * the dry run was given, not the dates that happened to need a write.
 */
export function coversManyDates(scope: Scope): boolean {
  if (scope.date != null) return false;
  return !(scope.since != null && scope.since === scope.until);
}

// ── Run ─────────────────────────────────────────────────────────────────────

export interface RunOptions {
  /** `YYYY-MM-DD`: only this date. */
  date: string | null;
  since: string | null;
  until: string | null;
  /** What to do with a row whose marks fail parity. */
  stale: StaleMode;
  /**
   * Write. Needs `planFile`, whose scope and stale mode replace the options.
   * Without it, `planFile` only checks the file against a fresh plan.
   */
  apply: boolean;
  planFile: string | null;
  /**
   * The owner's one-date-first rule: an apply of a plan that covers more than
   * one date needs this as a confirmation. A single-date plan does not.
   */
  all: boolean;
  backupDir: string;
}

export interface ApplyResult {
  backupFile: string | null;
  /** Dates to move, rows to delete and events to delete. */
  planned: number;
  written: number;
  /** Planned items no statement wrote: they changed since the read. */
  changedSinceRead: string[];
  /** Stale rows left as they are (`--stale=skip`): listed, and not written. */
  skipped: number;
}

export interface RunResult {
  apply: boolean;
  plan: RepairPlan;
  scope: Scope;
  backupFile: string | null;
  /** The plan file a dry run wrote, or the one `--plan` named. */
  planFile: string | null;
  applied: ApplyResult | null;
  /**
   * The database it read, `host/name`, derived from DATABASE_URL only after the
   * reads succeeded. The CLI prints this, not a name of its own taken earlier.
   */
  database: string;
}

function planSummary(plan: RepairPlan): string {
  const updates = updatesOf(plan).length;
  const stale = plan.dates.filter((d) => d.status === 'stale');
  const right = plan.dates.length - updates - stale.length;
  const staleNote =
    plan.stale === 'delete'
      ? `${stale.length} stale rows to delete (with ${stale.reduce((n, d) => n + d.events.length, 0)} breach events)`
      : `${stale.length} stale rows left alone`;
  return `Planned ${updates} dates to write, ${right} already right, ${staleNote}.`;
}

/**
 * The problems that make a fresh plan differ from the file the owner reviewed:
 * a date planned now that the file did not list, a date whose new values differ,
 * a date whose stored values or inputs changed since (it would be overwritten
 * unreviewed), a listed date no longer planned (unless it already holds the
 * file's new values, or is already gone: a second apply writes nothing), and a
 * stale row or its events that differ from the file's. Empty when the fresh plan
 * writes exactly what the file says, or what is left of it.
 */
export function comparePlan(
  file: Pick<PlanFile, 'updates' | 'deletes'>,
  plan: RepairPlan,
): string[] {
  const problems: string[] = [];
  const fresh = new Map(plan.dates.map((d) => [d.date, d]));

  const listed = new Map(file.updates.map((u) => [u.date, u]));
  for (const d of plan.dates) {
    if (d.status !== 'change') continue;
    const was = listed.get(d.date);
    if (was == null) {
      problems.push(`${d.date} is planned now and is not in the file`);
      continue;
    }
    if (!sameOn(was.after, d.after, BOUND_KEYS)) {
      problems.push(
        `${d.date}: the new values differ from the file's (${showDifference(was.after, d.after)})`,
      );
    }
    if (!sameOn(was.before, d.before, BOUND_KEYS)) {
      problems.push(
        `${d.date}: the stored values changed since the dry run (${showDifference(was.before, d.before)})`,
      );
    }
    if (!sameOn(was.inputs, d.inputs, INPUT_KEYS)) {
      problems.push(
        `${d.date}: the premiums, strike or spot it is computed from changed since the dry run`,
      );
    }
  }
  for (const was of file.updates) {
    const now = fresh.get(was.date);
    if (now != null && now.status === 'change') continue;
    if (now != null && sameOn(now.before, was.after, BOUND_KEYS)) continue;
    problems.push(
      `${was.date} is in the file and is no longer planned (${now == null ? 'it is no longer read' : 'it holds other values than the file writes'})`,
    );
  }

  const listedDeletes = new Map(file.deletes.map((d) => [d.row.date, d]));
  for (const d of deletesOf(plan)) {
    const was = listedDeletes.get(d.row.date);
    if (was == null) {
      problems.push(`${d.row.date} is a stale row now and is not in the file`);
      continue;
    }
    if (!sameOn(was.row, d.row, ROW_KEYS)) {
      problems.push(`${d.row.date}: the stale row changed since the dry run`);
    }
    if (!sameEvents(was.events, d.events)) {
      problems.push(
        `${d.row.date}: its breach events changed since the dry run`,
      );
    }
  }
  for (const was of file.deletes) {
    const now = fresh.get(was.row.date);
    // Already deleted: a second apply writes nothing.
    if (now == null) continue;
    if (now.status === 'stale' && plan.stale === 'delete') continue;
    problems.push(
      `${was.row.date} is a stale row in the file and is no longer one (${now.status === 'stale' ? 'the plan no longer deletes it' : 'its marks pass parity now'})`,
    );
  }
  return problems;
}

function sameEvents(
  a: readonly EventRowText[],
  b: readonly EventRowText[],
): boolean {
  return (
    a.length === b.length &&
    a.every((e, i) => {
      const other = b[i];
      return other != null && sameOn(e, other, EVENT_KEYS);
    })
  );
}

/** The bounds that differ between two sets, as `column a then b now`. */
function showDifference(then: Bounds, now: Bounds): string {
  return BOUND_KEYS.filter((k) => then[k] !== now[k])
    .map((k) => `${k} ${then[k]} then, ${now[k]} now`)
    .join('; ');
}

/**
 * Read, plan and, with `apply`, write. A dry run reads the database, writes a
 * plan file and nothing to the database. `--plan F` plans afresh with F's scope
 * and stale mode and refuses unless the plan is F's; without `apply` it only
 * says so.
 */
export async function runRepair(opts: RunOptions): Promise<RunResult> {
  if (opts.apply && opts.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written.',
    );
  }
  const reviewed =
    opts.planFile == null
      ? null
      : readFileAs(opts.planFile, PlanSchema, 'dry-run plan');
  if (reviewed == null) requireUsableDatabase();
  else requireSameDatabase(opts.planFile ?? '', reviewed.database);
  if (
    opts.apply &&
    reviewed != null &&
    !opts.all &&
    coversManyDates(reviewed.scope)
  ) {
    throw new Error(
      `${resolve(opts.planFile ?? '')} covers more than one date (${scopeLabel(reviewed.scope)}). Apply one date first: dry-run with --date <date> and apply that plan. To apply every date in this plan, add --all. Nothing was written.`,
    );
  }
  const scope: Scope = reviewed?.scope ?? {
    date: opts.date,
    since: opts.since,
    until: opts.until,
  };
  const stale = reviewed?.stale ?? opts.stale;

  const sql = getDb();
  const plan = await planFromDatabase(
    sql,
    { since: scope.date ?? scope.since, until: scope.date ?? scope.until },
    stale,
  );
  // Queries on this URL have succeeded (the reads): from here its name may be
  // printed and written, and not before.
  const database = databaseOf(process.env.DATABASE_URL);

  if (reviewed != null) {
    const problems = comparePlan(reviewed, plan);
    if (problems.length > 0) {
      const shown = problems.slice(0, 10).join('\n  ');
      const more =
        problems.length > 10 ? `\n  ... and ${problems.length - 10} more` : '';
      throw new Error(
        `A fresh plan is not the plan in ${resolve(opts.planFile ?? '')}. Nothing was written.\n  ${shown}${more}`,
      );
    }
    if (!opts.apply) {
      return {
        apply: false,
        plan,
        scope,
        backupFile: null,
        planFile: resolve(opts.planFile ?? ''),
        applied: null,
        database,
      };
    }
    const applied = await applyPlan(sql, plan, {
      backupDir: opts.backupDir,
      scope: scopeLabel(scope),
      database,
    });
    return {
      apply: true,
      plan,
      scope,
      backupFile: applied.backupFile,
      planFile: resolve(opts.planFile ?? ''),
      applied,
      database,
    };
  }

  const planFile = writeNewFile(
    opts.backupDir,
    'dry-run',
    scopeLabel(scope),
    {
      note: PLAN_NOTE,
      createdAt: new Date().toISOString(),
      database,
      scope,
      stale,
      summary: planSummary(plan),
      updates: updatesOf(plan),
      deletes: deletesOf(plan),
    } satisfies PlanFile,
    new Date(),
  );
  return {
    apply: false,
    plan,
    scope,
    backupFile: null,
    planFile,
    applied: null,
    database,
  };
}

/**
 * The backup first, then every write in one transaction. Nothing to write
 * writes no backup. The writes are one transaction, which commits all of them
 * or none. A failure throws with the backup and the undo command, and says the
 * outcome is not known (the connection can drop after the commit), how a dry
 * run tells, and that running the apply again is safe.
 */
async function applyPlan(
  sql: Sql,
  plan: RepairPlan,
  ctx: { backupDir: string; scope: string; database: string },
): Promise<ApplyResult> {
  const updates = updatesOf(plan);
  const deletes = deletesOf(plan);
  const expected = expectedLabels(updates, deletes);
  const skipped =
    plan.stale === 'skip'
      ? plan.dates.filter((d) => d.status === 'stale').length
      : 0;
  if (expected.length === 0) {
    return {
      backupFile: null,
      planned: 0,
      written: 0,
      changedSinceRead: [],
      skipped,
    };
  }
  const backupFile = writeNewFile(
    ctx.backupDir,
    'backup',
    ctx.scope,
    {
      note: BACKUP_NOTE,
      createdAt: new Date().toISOString(),
      database: ctx.database,
      scope: ctx.scope,
      updates,
      deletes,
    } satisfies z.infer<typeof BackupSchema>,
    new Date(),
  );
  let moved: Moved;
  try {
    moved = await commit(sql, applyStatements(updates, deletes));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The apply's outcome is not known: its ${expected.length} planned writes are one transaction, which commits all of them or none, and this error does not say which (a connection can drop after the commit). Run the same command without --apply (and without --all, which only goes with --apply) to see: it plans nothing to write if the apply committed. Running the apply again is safe, since every write is guarded on the values it expects. Backup: ${backupFile}. To undo what was written: npx tsx scripts/repair-cone-levels.ts --undo-file "${backupFile}" --apply`,
      { cause: err },
    );
  }
  const missing = expected.filter((e) => !wasMoved(moved, e.kind, e.key));
  return {
    backupFile,
    planned: expected.length,
    written: expected.length - missing.length,
    changedSinceRead: missing.map((m) => m.label),
    skipped,
  };
}

export interface UndoResult {
  apply: boolean;
  /** Dates to move back, rows and events to put back. */
  rows: number;
  restored: number;
  changedSince: string[];
  /**
   * The database the backup was written for, as the file recorded it. It
   * matched DATABASE_URL's, so it is the one named, and it is not taken from
   * the URL.
   */
  database: string;
}

/**
 * Restore a backup in one transaction: each bound only where the row still
 * holds the values the repair wrote, each deleted row and event put back unless
 * it is there again. Without `apply` it only counts what the file holds. A
 * backup written for another database is refused, counting or not.
 */
export async function runUndo(opts: {
  file: string;
  apply: boolean;
}): Promise<UndoResult> {
  const parsed = readFileAs(opts.file, BackupSchema, 'backup');
  requireSameDatabase(opts.file, parsed.database);
  const expected = expectedLabels(parsed.updates, parsed.deletes);
  const base = {
    apply: opts.apply,
    rows: expected.length,
    database: parsed.database,
  };
  if (!opts.apply) return { ...base, restored: 0, changedSince: [] };
  let moved: Moved;
  try {
    moved = await commit(
      getDb(),
      undoStatements(parsed.updates, parsed.deletes),
    );
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The undo's outcome is not known: its writes are one transaction, which commits all of them or none, and this error does not say which. Run the same command again: each restore is guarded, so one that already happened is not repeated (if the first run committed, this one restores 0).`,
      { cause: err },
    );
  }
  const missing = expected.filter((e) => !wasMoved(moved, e.kind, e.key));
  return {
    ...base,
    restored: expected.length - missing.length,
    changedSince: missing.map((m) => m.label),
  };
}

export function exitCodeOf(result: RunResult): 0 | 1 {
  const a = result.applied;
  // A guarded write that matched nothing (a row that changed since the read)
  // is a run that did not do what it planned.
  return a != null && (a.changedSinceRead.length > 0 || a.written < a.planned)
    ? 1
    : 0;
}

export function exitCodeOfUndo(result: UndoResult): 0 | 1 {
  return result.apply &&
    (result.changedSince.length > 0 || result.restored < result.rows)
    ? 1
    : 0;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs {
  apply: boolean;
  /** Confirms an apply of a plan that covers more than one date. */
  all: boolean;
  date: string | null;
  since: string | null;
  until: string | null;
  stale: StaleMode;
  /** True when `--stale` was given: it contradicts `--plan`. */
  staleGiven: boolean;
  planFile: string | null;
  undoFile: string | null;
  backupDir: string;
  envFile: string | null;
  help: boolean;
}

export const USAGE = `Usage: npx tsx scripts/repair-cone-levels.ts [--date D | --since D --until D] [--stale=skip|delete]
       npx tsx scripts/repair-cone-levels.ts --plan <dry-run file> [--apply] [--all]
       npx tsx scripts/repair-cone-levels.ts --undo-file <backup> [--apply]

Recomputes the stored 0DTE straddle cone, cone_levels, as the long-straddle
breakevens: ATM strike +/- (call + put), from each row's own stored premiums,
through the same function the compute-cone cron uses. cone_upper, cone_lower and
cone_width are written, at 2 decimals; the inputs and asymmetry_pts never are. A
row already at those values is left alone, so a second apply writes nothing.

A row whose put-call parity error is over ${CONE_PARITY_MAX_ERR_PTS} pts has a stale ATM mark and cannot give a
cone. --stale=skip (the default) leaves it and lists it. --stale=delete deletes
the row and that date's cone_breach_events, after a backup of both.

The dry run is the default: it reads the database DATABASE_URL points at
(production, in .env.local) and writes nothing to it. It prints the counts, a
per-date table, every changed value as stored then new, and the stale rows. It
writes a plan file under ${BACKUP_DIR}/. --apply needs --plan <that file>: it
plans afresh, refuses unless every date, the values it holds now and its new
values, is the file's (and the file was written for this database, host and
name), writes a backup file under ${BACKUP_DIR}/ first (never overwriting
one), then every write in one transaction (500 to a statement), each only where
the row still holds the values the dry run read. --plan without --apply only
checks the file. --undo-file restores a backup: each bound only where the row
still holds the repaired values, each deleted row and event with its original id.

One date first: a plan whose scope covers more than one date (a dry run with no
--date, or a --since and --until range of more than one day) is applied only
with --all as well. Dry-run one date with --date, apply that plan, then the rest.

Files: the plan and the backup are written under --backup-dir, and every report
and error prints their absolute paths. The default is relative to the working
directory and git ignores it, so pass --backup-dir <a durable folder> for a
production run: the backup is what an undo reads.

Undo order: if scripts/rebuild-cone-breaches.ts has also been applied, undo the
rebuild first, then this repair. The rebuild's events were found against the
repaired bounds, so undoing the repair first leaves them judged against a cone
that is no longer there.

Options:
  --date <D>         only this date, YYYY-MM-DD
  --since <D>        first date to cover, YYYY-MM-DD
  --until <D>        last date to cover, YYYY-MM-DD
  --stale=<mode>     skip (default) or delete, for rows that fail parity
  --plan <f>         a dry-run file: check it, or with --apply write it
  --apply            write the plan named by --plan
  --all              with --apply --plan: confirm a plan that covers more than
                     one date (apply one date first, then this)
  --dry-run          the default, said aloud; contradicts --apply
  --undo-file <f>    restore a backup (with --apply; without it, only counts)
  --backup-dir <d>   where the plan and the backup go (default ${BACKUP_DIR})
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

const IsoDate = /^\d{4}-\d{2}-\d{2}$/;

export function checkDate(flag: string, value: string | undefined): string {
  if (value == null || value.startsWith('--')) {
    throw new Error(`${flag} needs a value`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (
    !IsoDate.test(value) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${flag} must be a real date, YYYY-MM-DD (got "${value}")`);
  }
  return value;
}

function checkStale(value: string | undefined): StaleMode {
  if (value === 'skip' || value === 'delete') return value;
  throw new Error(
    `--stale must be skip or delete (got ${JSON.stringify(value ?? '')})`,
  );
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    apply: false,
    all: false,
    date: null,
    since: null,
    until: null,
    stale: 'skip',
    staleGiven: false,
    planFile: null,
    undoFile: null,
    backupDir: BACKUP_DIR,
    envFile: null,
    help: false,
  };
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag?.startsWith('--stale=')) {
      args.stale = checkStale(flag.slice('--stale='.length));
      args.staleGiven = true;
      continue;
    }
    switch (flag) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--apply':
        args.apply = true;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--all':
        args.all = true;
        break;
      case '--stale':
        args.stale = checkStale(next);
        args.staleGiven = true;
        i += 1;
        break;
      case '--date':
        args.date = checkDate(flag, next);
        i += 1;
        break;
      case '--since':
        args.since = checkDate(flag, next);
        i += 1;
        break;
      case '--until':
        args.until = checkDate(flag, next);
        i += 1;
        break;
      case '--plan':
      case '--undo-file':
      case '--backup-dir':
      case '--env-file': {
        if (next == null || next.startsWith('--')) {
          throw new Error(`${flag} needs a value`);
        }
        if (flag === '--plan') args.planFile = next;
        else if (flag === '--undo-file') args.undoFile = next;
        else if (flag === '--backup-dir') args.backupDir = next;
        else args.envFile = next;
        i += 1;
        break;
      }
      default:
        throw new Error(`unknown argument ${flag ?? ''}. Try --help.`);
    }
  }
  if (args.help) return args;
  if (dryRun && args.apply) {
    throw new Error('--dry-run and --apply contradict each other');
  }
  if (args.date != null && (args.since != null || args.until != null)) {
    throw new Error('--date cannot be combined with --since or --until');
  }
  if (
    args.planFile != null &&
    (args.date != null ||
      args.since != null ||
      args.until != null ||
      args.staleGiven ||
      args.undoFile != null)
  ) {
    throw new Error(
      '--plan names its own scope and stale mode: it contradicts --date, --since, --until, --stale and --undo-file',
    );
  }
  if (
    args.undoFile != null &&
    (args.date != null ||
      args.since != null ||
      args.until != null ||
      args.staleGiven)
  ) {
    throw new Error(
      '--undo-file restores a backup: it contradicts --date, --since, --until and --stale',
    );
  }
  if (args.apply && args.undoFile == null && args.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written',
    );
  }
  if (args.all && !(args.apply && args.planFile != null)) {
    throw new Error(
      '--all only confirms --apply --plan <dry-run file>: it lets a plan that covers more than one date be applied. Apply one date first',
    );
  }
  return args;
}

// ── The report ──────────────────────────────────────────────────────────────

/** A list of dates, at most LISTED of them, and the count of the rest. */
export function listLine(label: string, dates: readonly string[]): string[] {
  if (dates.length === 0) return [];
  const head = dates.slice(0, LISTED).join(', ');
  const more =
    dates.length > LISTED ? `, and ${dates.length - LISTED} more` : '';
  return [`${label} (${dates.length}): ${head}${more}`];
}

export function formatReport(
  result: Pick<RunResult, 'plan' | 'scope' | 'planFile'>,
): string {
  const { plan } = result;
  const writes = plan.dates.filter((d) => d.status === 'change');
  const stale = plan.dates.filter((d) => d.status === 'stale');
  const lines: string[] = [
    `Scope: ${scopeLabel(result.scope)}`,
    `cone_levels rows read: ${plan.dates.length}`,
    `Planned: ${writes.length} dates to write (cone_upper, cone_lower, cone_width), ${plan.dates.length - writes.length - stale.length} already right, ${stale.length} fail parity (over ${CONE_PARITY_MAX_ERR_PTS} pts), --stale=${plan.stale}`,
    '',
    'Per date (parity error is |(call - put) - (spot - strike)|):',
  ];
  for (const d of plan.dates) {
    const status =
      d.status === 'right'
        ? 'right'
        : d.status === 'change'
          ? 'change'
          : plan.stale === 'delete'
            ? 'STALE: delete'
            : 'STALE: skip';
    lines.push(
      `  ${d.date}  ${status}  parity error ${d.parityErrPts.toFixed(2)}`,
    );
  }
  if (writes.length > 0) lines.push('', 'Changed values, as stored then new:');
  for (const d of writes) {
    lines.push(`  ${d.date}`);
    for (const k of BOUND_KEYS) {
      lines.push(`    ${k}: ${d.before[k]} -> ${d.after[k]}`);
    }
  }
  if (stale.length > 0) {
    lines.push(
      '',
      'Stale rows (the marks break put-call parity, no cone from them):',
    );
    for (const d of stale) {
      const events =
        plan.stale === 'delete'
          ? `, ${d.events.length} breach events ${d.events.map((e) => e.direction).join('+') || 'none'}`
          : '';
      lines.push(
        `  ${d.date}: parity error ${d.parityErrPts.toFixed(2)}, stored ${d.before.cone_lower} to ${d.before.cone_upper}${events}`,
      );
    }
    lines.push(
      plan.stale === 'delete'
        ? 'These rows and their breach events will be deleted, after a backup.'
        : 'These rows are left as they are. Use --stale=delete to delete them.',
    );
  }
  if (result.planFile != null) lines.push('', `Plan file: ${result.planFile}`);
  return lines.join('\n');
}

export function formatApplyReport(applied: ApplyResult): string {
  if (applied.planned === 0) {
    // "Already right" is only true of the dates it did not skip.
    return applied.skipped > 0
      ? `Nothing to write; ${applied.skipped} dates skipped (listed above).`
      : 'Nothing to write: every date is already right.';
  }
  const lines = [
    `Wrote ${applied.written} of ${applied.planned} planned writes.`,
    `Backup: ${applied.backupFile ?? 'none'}`,
  ];
  if (applied.skipped > 0) {
    lines.push(
      `${applied.skipped} dates skipped and left as they are (listed above).`,
    );
  }
  if (applied.changedSinceRead.length > 0) {
    lines.push(
      ...listLine(
        'Changed since the read, not written',
        applied.changedSinceRead,
      ),
    );
  }
  return lines.join('\n');
}

export function formatUndoReport(result: UndoResult): string {
  if (!result.apply) {
    return `The backup holds ${result.rows} writes. Add --apply to undo them, each bound only where it still holds the repaired values.`;
  }
  const lines = [`Restored ${result.restored} of ${result.rows} writes.`];
  if (result.changedSince.length > 0) {
    lines.push(
      ...listLine(
        'Changed since the repair, not restored',
        result.changedSince,
      ),
    );
  }
  return lines.join('\n');
}
