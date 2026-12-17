/**
 * The repair of the eight raw ETF tide columns of `training_features`
 * (plan: docs/superpowers/plans/2026-12-16-etf-tide-history-repair.md, Phase D).
 * Logic for scripts/repair-etf-features.ts; it lives here so vitest covers it
 * (scripts/_lib/**).
 *
 * Why. `spy_etf_ncp_t1`, `spy_etf_npp_t1`, `spy_etf_ncp_t2`, `spy_etf_npp_t2`
 * and the four `qqq_etf_*` twins were computed by the build from `flow_data`'s
 * `spy_etf_tide` / `qqq_etf_tide` rows, which were bad: 0 on about 120 days,
 * NULL where no same-day row existed. Phase C replaced those rows. The build's
 * upsert COALESCEs every column, so running it again cannot clear a stale value:
 * this tool writes the exact values, NULL included.
 *
 * The one input is the database. Each date's values come from the build's own
 * lookup (`flowCheckpointValues`, which `engineerFlowFeatures` calls for every
 * source), called on the date's stored ETF `flow_data` rows at the build's two
 * checkpoints (t1 = 10:00 ET, t2 = 10:30 ET), so the tool and the build cannot
 * diverge. The tool never calls UW. It updates existing `training_features` rows
 * and creates none.
 *
 * The kind of a row, per date: `unchanged` (all eight stored values equal the
 * computed ones: NULL is NULL, and NUMERIC is compared to the cent) or
 * `refilled` (any differs). The plan file lists every refilled row with its
 * eight stored values (`before`) and its eight new ones (`after`).
 *
 * The three modes (each refuses 08:15-15:30 CT on a weekday, when the crons run,
 * and 18:00-05:00 CT, when Neon sleeps and a query would wake it, unless
 * `--allow-night` is given for an owner-approved overnight run; both windows are
 * `refuseWindow`'s in etf-tide-repair.ts):
 *
 * 1. Dry run, `--from` (default 2026-02-11) to `--until` (required, and before
 *    today ET: today's rows are still being written). Reads training_features and
 *    flow_data a window of dates at a time, writes nothing to the database, and
 *    writes the plan file: the database (host/name), the range, the counts and
 *    every refilled row.
 * 2. Apply, `--apply --plan F --backup-out B`. Refuses a plan written for
 *    another database, a plan file whose shape was edited by hand (the schema is
 *    strict, and its counts must agree with its rows), and a fresh dry run over
 *    F's range that is not F: every row, its stored values and its new values.
 *    Then writes the backup (the database, the apply time, and every row's
 *    before and after values; an existing file is never overwritten), then
 *    updates the rows in ONE transaction, 500 rows to a DO block. A block updates
 *    a row only where all eight columns still hold the before-values the backup
 *    holds, and raises unless it updated every row it was given, so a row that
 *    changed since the read, or a row that is not the backed-up row, rolls the
 *    whole transaction back inside the database (the HTTP driver's transaction
 *    is not interactive, so the check cannot be in this process). The backup is
 *    therefore proven to match what was overwritten: every planned row held its
 *    before-values at the moment of the write. If the transaction throws, the
 *    rows are read again and the error says whether the update rolled back,
 *    committed or is in an unknown state: a connection lost after a commit looks
 *    like a rollback.
 * 3. Undo, `--undo-file B [--apply]`. Writes B's before-values back, in one
 *    transaction, each row only where all eight columns still hold B's
 *    after-values (the repaired ones). A row that changed since, or that already
 *    holds the old values, is left alone and listed. Without `--apply` it only
 *    counts what the file holds.
 *
 * An apply of the same plan a second time finds every row already holding its
 * new values, so the fresh dry run lists none and the apply refuses, naming the
 * rows.
 *
 * The tool prints or writes no name derived from DATABASE_URL until a query on it
 * has succeeded (see databaseOf in db-host.ts).
 */

import { resolve } from 'node:path';
import { z } from 'zod';

import { flowCheckpointValues } from '../../api/_lib/build-features-flow.js';
import {
  CHECKPOINTS,
  FLOW_SOURCES,
  type FlowRow,
} from '../../api/_lib/build-features-types.js';
import { getDb, withDbRetry } from '../../api/_lib/db.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import { WRITE_BATCH, chunk } from './backfill-cli.mjs';
import {
  databaseOf,
  requireSameDatabase,
  requireUsableDatabase,
} from './db-host.js';
import {
  FIRST_DATE,
  SOURCES,
  addDays,
  refuseWindow,
} from './etf-tide-repair.js';
import {
  DateText,
  checkDate,
  readFileAs,
  writeNewFileAt,
} from './repair-files.js';

type Sql = ReturnType<typeof getDb>;

/** Rows per DO block of an apply and per UPDATE of an undo (R5). */
export const WRITE_CHUNK = WRITE_BATCH;
/** Calendar days per read of the two tables, so no read is unbounded (R5). */
const WINDOW_DAYS = 31;
/** A report line names at most this many rows or dates. */
const LISTED = 6;
const IsoDate = /^\d{4}-\d{2}-\d{2}$/;

// ── The eight columns ───────────────────────────────────────────────────────

interface ColumnSpec {
  column: string;
  source: string;
  /** The build's checkpoint, in ET minutes after midnight. */
  minutes: number;
  field: 'ncp' | 'npp';
}

/**
 * The raw ETF columns the build stores: the two ETF sources at checkpoints t1
 * and t2, NCP then NPP. The names are the build's (`${prefix}_${field}_${label}`
 * from FLOW_SOURCES and CHECKPOINTS); a test pins them to the eight, and to the
 * keys `engineerFlowFeatures` sets. They are spliced into SQL, and are code
 * constants, never request data.
 */
const COLUMN_SPECS: readonly ColumnSpec[] = SOURCES.flatMap((source) => {
  const prefix = FLOW_SOURCES.find((fs) => fs.source === source)?.prefix;
  if (prefix === undefined) throw new Error(`no flow source ${source}`);
  return CHECKPOINTS.filter(
    (cp) => cp.label === 't1' || cp.label === 't2',
  ).flatMap((cp) =>
    (['ncp', 'npp'] as const).map((field) => ({
      column: `${prefix}_${field}_${cp.label}`,
      source,
      minutes: cp.minutes,
      field,
    })),
  );
});

export const COLUMNS: readonly string[] = COLUMN_SPECS.map((c) => c.column);

/** A column's value as exact text with two decimals, or NULL. */
export type Cell = string | null;
export type Values = Record<string, Cell>;

/** A canonical cell: an optional minus, up to 12 digits (NUMERIC(14,2)), two decimals. */
const CELL_PATTERN = /^-?\d{1,12}\.\d{2}$/;
const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;

/**
 * A number as the exact text of a NUMERIC(14,2) value: rounded to the cent and
 * written with two decimals, so two values are equal to the cent exactly when
 * their texts are equal. Neon returns NUMERIC as a string ("12.5" and "12.50"
 * are one value), and the lookup returns a float (0.1 + 0.2 is
 * 0.30000000000000004): the cents are an integer, exact for 14 digits. NULL
 * stays NULL. Throws on text that is not a number, and on a float that is not
 * finite, rather than reading it as 0.
 */
export function canonicalCell(value: string | number | null): Cell {
  if (value === null) return null;
  const asNumber = typeof value === 'number' ? value : Number(value);
  if (
    !Number.isFinite(asNumber) ||
    (typeof value === 'string' && !NUMBER_TEXT.test(value))
  ) {
    const shownValue = typeof value === 'string' ? `"${value}"` : String(value);
    throw new Error(`not a number: ${shownValue}`);
  }
  const cents = Math.round(asNumber * 100);
  if (cents === 0) return '0.00';
  const abs = Math.abs(cents);
  const text = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  return cents < 0 ? `-${text}` : text;
}

/** Whether two sets of cells are equal, a missing cell being NULL. */
export function sameValues(a: Values, b: Values): boolean {
  return COLUMNS.every((c) => (a[c] ?? null) === (b[c] ?? null));
}

/**
 * The eight values the build computes from a date's ETF `flow_data` rows: for
 * each column, `flowCheckpointValues` at its source and checkpoint (the nearest
 * candle on that ET date within the tolerance), NULL when there is none.
 */
export function computedValues(rows: FlowRow[], date: string): Values {
  return Object.fromEntries(
    COLUMN_SPECS.map((spec) => {
      const found = flowCheckpointValues(rows, date, spec.source, spec.minutes);
      return [spec.column, canonicalCell(found?.[spec.field] ?? null)];
    }),
  );
}

// ── The plan ────────────────────────────────────────────────────────────────

/** One refilled row: the eight stored values and the eight new ones. */
export interface PlanRow {
  date: string;
  before: Values;
  after: Values;
}

/**
 * The plan row of one date, or null when the date is unchanged. Pure: the
 * date's rows and its stored values are its only input.
 */
export function planRow(
  date: string,
  rows: FlowRow[],
  stored: Values,
): PlanRow | null {
  const after = computedValues(rows, date);
  const before = Object.fromEntries(
    COLUMNS.map((c) => [c, canonicalCell(stored[c] ?? null)]),
  );
  return sameValues(before, after) ? null : { date, before, after };
}

const shown = (cell: Cell): string => cell ?? 'NULL';

/** The columns that differ between two value sets, as `name a then, b now`. */
function showDifference(then: Values, now: Values): string {
  const diffs = COLUMNS.filter(
    (c) => (then[c] ?? null) !== (now[c] ?? null),
  ).map(
    (c) => `${c} ${shown(then[c] ?? null)} then, ${shown(now[c] ?? null)} now`,
  );
  const head = diffs.slice(0, 3).join('; ');
  return diffs.length > 3 ? `${head}; and ${diffs.length - 3} more` : head;
}

/**
 * The problems that make a fresh dry run differ from the plan file the owner
 * reviewed: a row planned now that the file did not list, a listed row no longer
 * planned, a row whose stored values changed since, and a row whose new values
 * differ (the flow_data rows changed). Empty when the fresh rows are the file's.
 */
export function comparePlan(
  file: readonly PlanRow[],
  fresh: readonly PlanRow[],
): string[] {
  const problems: string[] = [];
  const listed = new Map(file.map((r) => [r.date, r]));
  const planned = new Set(fresh.map((r) => r.date));
  for (const now of fresh) {
    const was = listed.get(now.date);
    if (was === undefined) {
      problems.push(`${now.date} is planned now and is not in the file`);
      continue;
    }
    if (!sameValues(was.before, now.before)) {
      problems.push(
        `${now.date}: the stored values changed since the dry run (${showDifference(was.before, now.before)})`,
      );
    }
    if (!sameValues(was.after, now.after)) {
      problems.push(
        `${now.date}: the new values differ from the file’s (${showDifference(was.after, now.after)})`,
      );
    }
  }
  for (const was of file) {
    if (planned.has(was.date)) continue;
    problems.push(
      `${was.date} is in the file and is no longer planned: its stored values now equal what the build computes (applied already, or changed since the dry run)`,
    );
  }
  return problems;
}

// ── The files ───────────────────────────────────────────────────────────────

const CellSchema = z.string().regex(CELL_PATTERN).nullable();
const ValuesSchema = z.strictObject(
  Object.fromEntries(COLUMNS.map((c) => [c, CellSchema])),
);
const PlanRowSchema = z
  .strictObject({ date: DateText, before: ValuesSchema, after: ValuesSchema })
  .refine((r) => !sameValues(r.before, r.after), {
    message: 'a row whose before and after values are the same is no change',
  });
const RowsSchema = z
  .array(PlanRowSchema)
  .refine((rows) => new Set(rows.map((r) => r.date)).size === rows.length, {
    message: 'a date appears in two rows',
  });
const CountSchema = z.strictObject({
  unchanged: z.number().int().nonnegative(),
  refilled: z.number().int().nonnegative(),
  /** Of the refilled, the rows whose new value is NULL: the date has no candle there. */
  toNull: z.number().int().nonnegative(),
});

const PlanSchema = z
  .strictObject({
    note: z.string(),
    createdAt: z.string(),
    database: z.string(),
    from: DateText,
    until: DateText,
    /** training_features rows dated from `from` to `until`. */
    read: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    refilled: z.number().int().nonnegative(),
    /** Per column. Informational: an apply writes only what `rows` says. */
    counts: z.strictObject(
      Object.fromEntries(COLUMNS.map((c) => [c, CountSchema])),
    ),
    rows: RowsSchema,
  })
  .refine((p) => p.from <= p.until, {
    message: 'its range ends before it starts',
  })
  .refine((p) => p.refilled === p.rows.length, {
    message: 'it lists a different number of rows than its header says',
  })
  .refine((p) => p.read === p.unchanged + p.refilled, {
    message: 'its counts do not add up',
  });
type PlanFile = z.infer<typeof PlanSchema>;

const BackupSchema = z
  .strictObject({
    note: z.string(),
    database: z.string(),
    /** When the apply started (this process's clock). */
    appliedAt: z.string(),
    from: DateText,
    until: DateText,
    total: z.number().int().nonnegative(),
    rows: RowsSchema,
  })
  .refine((b) => b.rows.length === b.total, {
    message: 'it holds a different number of rows than its header says',
  });

const PLAN_NOTE =
  'What a dry run would refill. `--apply --plan <this file> --backup-out <new file>` refuses unless this file was written for this database and a fresh dry run over the same dates lists exactly these rows with exactly these stored and new values, backs the rows up, then updates them in one transaction that rolls back unless every row still held its stored values and every row was updated.';
const BACKUP_NOTE =
  'Backup of the training_features rows a repair refilled: the eight stored values (before) and the eight written (after) of each. `--undo-file <this file> --apply` writes the before-values back, each row only where it still holds the after-values.';

// ── The ranges ──────────────────────────────────────────────────────────────

export interface DateWindow {
  from: string;
  to: string;
}

/** The dates `from` to `until` in windows of at most 31 days, in order. */
export function windowsOf(from: string, until: string): DateWindow[] {
  const windows: DateWindow[] = [];
  let start = from;
  while (start <= until) {
    const end = addDays(start, WINDOW_DAYS - 1);
    const to = end < until ? end : until;
    windows.push({ from: start, to });
    start = addDays(to, 1);
  }
  return windows;
}

/** Refuse a range that ends today or later, or ends before it starts. */
function checkRange(from: string, until: string, today: string): void {
  if (until >= today) {
    throw new Error(
      `--until ${until} is today or later: today's flow_data and training_features are still being written by the live crons. Nothing was read or written.`,
    );
  }
  if (from > until) {
    throw new Error(
      `--from ${from} is after --until ${until}. Nothing was read or written.`,
    );
  }
}

// ── Reading the database ────────────────────────────────────────────────────

const STORED_SELECT = COLUMNS.map((c) => `${c}::text AS ${c}`).join(', ');

/** A window's training_features rows: date -> the eight stored values, canonical. */
async function readStored(
  sql: Sql,
  window: DateWindow,
): Promise<Map<string, Values>> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d, ${STORED_SELECT}
         FROM training_features
        WHERE date >= $1::date AND date <= $2::date
        ORDER BY date`,
      [window.from, window.to],
    ),
  )) as Array<Record<string, string | null>>;
  return new Map(
    rows.map((r) => [
      String(r.d),
      Object.fromEntries(COLUMNS.map((c) => [c, canonicalCell(r[c] ?? null)])),
    ]),
  );
}

/**
 * A window's ETF `flow_data` rows by date, as the build reads a date's rows
 * (`WHERE date = $1`, oldest first): `ncp` and `npp` are the NUMERIC text the
 * driver returns, and the timestamp is the same instant to the millisecond (the
 * build gets a `Date`, this an ISO string in UTC; `findNearestCandle` reads both
 * through `new Date(...)`). Only the two ETF sources are read: the lookup is per
 * source, so the others cannot change an answer.
 */
async function readFlowRows(
  sql: Sql,
  window: DateWindow,
): Promise<Map<string, FlowRow[]>> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d,
              to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts,
              source, ncp::text AS ncp, npp::text AS npp
         FROM flow_data
        WHERE date >= $1::date AND date <= $2::date AND source = ANY($3::text[])
        ORDER BY date, timestamp`,
      [window.from, window.to, [...SOURCES]],
    ),
  )) as Array<{
    d: string;
    ts: string;
    source: string;
    ncp: string | null;
    npp: string | null;
  }>;
  const byDate = new Map<string, FlowRow[]>();
  for (const r of rows) {
    const day = byDate.get(r.d) ?? [];
    day.push({ timestamp: r.ts, source: r.source, ncp: r.ncp, npp: r.npp });
    byDate.set(r.d, day);
  }
  return byDate;
}

interface Scan {
  /** training_features rows in the range. */
  read: number;
  rows: PlanRow[];
}

/**
 * Plan every stored date from `from` to `until`: two reads a window of 31
 * days (R5: paged by date, never a query a row), and only the refilled rows are
 * kept.
 */
async function scan(
  sql: Sql,
  range: { from: string; until: string },
): Promise<Scan> {
  const rows: PlanRow[] = [];
  let read = 0;
  for (const window of windowsOf(range.from, range.until)) {
    const stored = await readStored(sql, window);
    read += stored.size;
    if (stored.size === 0) continue;
    const flow = await readFlowRows(sql, window);
    for (const [date, values] of stored) {
      const row = planRow(date, flow.get(date) ?? [], values);
      if (row !== null) rows.push(row);
    }
  }
  return { read, rows };
}

/** How many of the plan's rows hold their before-values, their after-values, or neither. */
interface RowStates {
  before: number;
  after: number;
  other: number;
}

/**
 * Read the plan's dates again and say how many hold each side of the change:
 * the failure texts' evidence. A page of 500 dates at a time (R5).
 */
async function readStates(
  sql: Sql,
  rows: readonly PlanRow[],
): Promise<RowStates> {
  let before = 0;
  let after = 0;
  for (const part of chunk(rows, WRITE_CHUNK)) {
    const stored = (await withDbRetry(() =>
      sql.query(
        `SELECT to_char(date, 'YYYY-MM-DD') AS d, ${STORED_SELECT}
           FROM training_features
          WHERE date = ANY($1::date[])`,
        [part.map((r) => r.date)],
      ),
    )) as Array<Record<string, string | null>>;
    const byDate = new Map(
      stored.map((r) => [
        String(r.d),
        Object.fromEntries(
          COLUMNS.map((c) => [c, canonicalCell(r[c] ?? null)]),
        ),
      ]),
    );
    for (const row of part) {
      const now = byDate.get(row.date);
      if (now === undefined) continue;
      if (sameValues(now, row.before)) before += 1;
      else if (sameValues(now, row.after)) after += 1;
    }
  }
  return { before, after, other: rows.length - before - after };
}

// ── The SQL ─────────────────────────────────────────────────────────────────

/** The aliases of a statement's unnest: the date, then a guard and a set value a column. */
const ALIASES = [
  'date',
  ...COLUMNS.map((_, i) => `f${i}`),
  ...COLUMNS.map((_, i) => `t${i}`),
].join(', ');

/**
 * The UPDATE both modes share: each date moves to its `t` values only where all
 * eight columns still hold its `f` values (`IS NOT DISTINCT FROM`, so NULL
 * matches NULL). `arrays` is the unnest's argument list (the dates, the guard
 * arrays, the set arrays), `cast` the cast the `f` and `t` values need
 * ('' when the arrays are numeric already), and `tail` what follows the
 * statement's WHERE (RETURNING).
 */
function updateSql(arrays: string, cast: string, tail: string): string {
  const setClause = COLUMNS.map((c, i) => `${c} = v.t${i}${cast}`).join(', ');
  const guard = COLUMNS.map(
    (c, i) => `t.${c} IS NOT DISTINCT FROM v.f${i}${cast}`,
  ).join('\n         AND ');
  return `UPDATE training_features AS t
       SET ${setClause}
      FROM unnest(${arrays}) AS v(${ALIASES})
     WHERE t.date = v.date
       AND ${guard}
    ${tail}`;
}

/** A cell as an SQL numeric literal. It is checked: the DO block takes no parameters. */
function cellLiteral(cell: Cell): string {
  if (cell === null) return 'NULL';
  if (!CELL_PATTERN.test(cell))
    throw new Error(`not a cell for SQL: "${cell}"`);
  return cell;
}

/**
 * One chunk of an apply, as one DO block: UPDATE the rows where all eight
 * columns still hold their before-values, then RAISE unless every row was
 * updated. The HTTP driver's transaction is not interactive, so this check has
 * to run inside the database: the raise aborts the block, and with it the whole
 * transaction, whatever the other blocks did. A DO block takes no parameters,
 * so the dates and the cells are literals, each checked here (a date against
 * the date shape, a cell against the cell shape).
 */
export function applyBlock(rows: readonly PlanRow[]): string {
  if (rows.length === 0) throw new Error('an apply block has no rows');
  const seen = new Set<string>();
  for (const { date } of rows) {
    if (!IsoDate.test(date)) throw new Error(`not a date for SQL: "${date}"`);
    if (seen.has(date))
      throw new Error(`an apply block repeats a date: ${date}`);
    seen.add(date);
  }
  const dates = rows.map((r) => `'${r.date}'`).join(', ');
  const numeric = (pick: (r: PlanRow) => Values, column: string): string =>
    `ARRAY[${rows.map((r) => cellLiteral(pick(r)[column] ?? null)).join(', ')}]::numeric[]`;
  const arrays = [
    `ARRAY[${dates}]::date[]`,
    ...COLUMNS.map((c) => numeric((r) => r.before, c)),
    ...COLUMNS.map((c) => numeric((r) => r.after, c)),
  ].join(',\n             ');
  const expected = rows.length;
  return `DO $etf_features$
DECLARE updated_rows integer;
BEGIN
  WITH u AS (
    ${updateSql(arrays, '', 'RETURNING 1')}
  )
  SELECT count(*) INTO updated_rows FROM u;
  IF updated_rows <> ${expected} THEN
    RAISE EXCEPTION 'ETF features update: expected ${expected} rows, updated %, rolled back', updated_rows;
  END IF;
END
$etf_features$`;
}

/**
 * One chunk of an undo: each date goes back to its before-values only where all
 * eight columns still hold its after-values; the dates moved come back. The
 * statement takes one array of dates, one array a guard column and one a set
 * column, as text, cast in SQL.
 */
export function undoStatement(rows: readonly PlanRow[]): {
  text: string;
  params: unknown[];
} {
  const params: unknown[] = [
    rows.map((r) => r.date),
    ...COLUMNS.map((c) => rows.map((r) => r.after[c] ?? null)),
    ...COLUMNS.map((c) => rows.map((r) => r.before[c] ?? null)),
  ];
  const arrays = [
    '$1::date[]',
    ...COLUMNS.map((_, i) => `$${i + 2}::text[]`),
    ...COLUMNS.map((_, i) => `$${COLUMNS.length + i + 2}::text[]`),
  ].join(', ');
  return {
    text: updateSql(
      arrays,
      '::numeric',
      "RETURNING to_char(t.date, 'YYYY-MM-DD') AS day",
    ),
    params,
  };
}

// ── Dry run ─────────────────────────────────────────────────────────────────

export interface DryRunOptions {
  /** The first date to cover; null is the first refilled day, 2026-02-11. */
  from: string | null;
  /** The last date to cover: before today ET. */
  until: string;
  planOut: string;
  allowNight: boolean;
}

export interface DryRunResult {
  database: string;
  planFile: string;
  plan: PlanFile;
}

/** The per-column counts of a scan. */
function countsOf(scanned: Scan): PlanFile['counts'] {
  return Object.fromEntries(
    COLUMNS.map((c) => {
      const changed = scanned.rows.filter(
        (r) => (r.before[c] ?? null) !== (r.after[c] ?? null),
      );
      return [
        c,
        {
          unchanged: scanned.read - changed.length,
          refilled: changed.length,
          toNull: changed.filter((r) => r.after[c] == null).length,
        },
      ];
    }),
  );
}

/**
 * Read the database and write the plan file. Nothing is written to the
 * database.
 */
export async function runDryRun(opts: DryRunOptions): Promise<DryRunResult> {
  const now = new Date();
  refuseWindow(now, opts.allowNight);
  const from = opts.from ?? FIRST_DATE;
  checkRange(from, opts.until, getETDateStr(now));
  requireUsableDatabase();

  const scanned = await scan(getDb(), { from, until: opts.until });
  // Queries on this URL have succeeded: from here its name may be printed and
  // written, and not before.
  const database = databaseOf(process.env.DATABASE_URL);
  const plan: PlanFile = {
    note: PLAN_NOTE,
    createdAt: now.toISOString(),
    database,
    from,
    until: opts.until,
    read: scanned.read,
    unchanged: scanned.read - scanned.rows.length,
    refilled: scanned.rows.length,
    counts: countsOf(scanned),
    rows: scanned.rows,
  };
  const planFile = writeNewFileAt(opts.planOut, plan);
  return { database, planFile, plan };
}

// ── Apply ───────────────────────────────────────────────────────────────────

export interface ApplyOptions {
  planFile: string;
  backupOut: string;
  allowNight: boolean;
}

export interface ApplyResult {
  database: string;
  planned: number;
  written: number;
  /** Null when there was nothing to write: no backup is made then. */
  backupFile: string | null;
  appliedAt: string;
}

/**
 * What to tell the owner when the apply's transaction threw. An error over HTTP
 * does not say whether the server committed first (a connection lost after the
 * commit reads the same as a rollback), so the rows are read again: every one
 * holding its before-values means the update rolled back, every one holding its
 * after-values means it committed, anything else (or a read that fails) is not
 * known. The backup is never called unused: after a commit it is the only copy
 * of the old values.
 */
async function applyFailureText(
  sql: Sql,
  rows: readonly PlanRow[],
  backupFile: string,
  why: string,
): Promise<string> {
  let states: RowStates | null = null;
  let rereadError = '';
  try {
    states = await readStates(sql, rows);
  } catch (err) {
    rereadError = err instanceof Error ? err.message : String(err);
  }
  const total = rows.length;
  if (states?.before === total) {
    return `${why}. The update rolled back: all ${total} rows still hold the values the dry run read. The backup ${backupFile} holds those values; keep it until a new dry run is read, and pass a new --backup-out to run again (an existing file is never overwritten).`;
  }
  if (states?.after === total) {
    return `${why}. The update COMMITTED: all ${total} rows now hold the planned values. ${backupFile} is the only copy of the values they held before: keep it, and use it for --undo-file.`;
  }
  const seen =
    states === null
      ? `reading the rows again failed (${rereadError})`
      : `of the ${total} planned rows, ${states.before} hold the values read before, ${states.after} hold the planned values and ${states.other} hold others`;
  return `${why}. The state is unknown: ${seen}. Run a dry run before anything else, and keep ${backupFile}: it holds the values the rows had before the update.`;
}

/**
 * Write what the plan says, after a backup. Refuses a plan for another
 * database and a fresh dry run that is not the plan. The update is one
 * transaction that rolls back unless every row still held its before-values and
 * every row was updated.
 */
export async function runApply(opts: ApplyOptions): Promise<ApplyResult> {
  const now = new Date();
  refuseWindow(now, opts.allowNight);
  const planPath = resolve(opts.planFile);
  const plan = readFileAs(planPath, PlanSchema, 'dry-run plan');
  requireSameDatabase(planPath, plan.database);
  checkRange(plan.from, plan.until, getETDateStr(now));

  const sql = getDb();
  const fresh = await scan(sql, plan);
  const database = databaseOf(process.env.DATABASE_URL);
  const problems = comparePlan(plan.rows, fresh.rows);
  if (problems.length > 0) {
    const lines = problems.slice(0, 10).join('\n  ');
    const more =
      problems.length > 10 ? `\n  ... and ${problems.length - 10} more` : '';
    throw new Error(
      `A fresh dry run is not the plan in ${planPath}. Nothing was written. Dry-run again.\n  ${lines}${more}`,
    );
  }
  const appliedAt = now.toISOString();
  // The rows just read, which are the plan's: the backup holds exactly the
  // values the guarded update below compares with.
  const rows = fresh.rows;
  if (rows.length === 0) {
    return { database, planned: 0, written: 0, backupFile: null, appliedAt };
  }
  const backupFile = writeNewFileAt(opts.backupOut, {
    note: BACKUP_NOTE,
    database,
    appliedAt,
    from: plan.from,
    until: plan.until,
    total: rows.length,
    rows,
  } satisfies z.infer<typeof BackupSchema>);
  const blocks = chunk(rows, WRITE_CHUNK).map((part) => applyBlock(part));
  try {
    await sql.transaction((txn) => blocks.map((block) => txn.query(block, [])));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(await applyFailureText(sql, rows, backupFile, why), {
      cause: err,
    });
  }
  return {
    database,
    planned: rows.length,
    written: rows.length,
    backupFile,
    appliedAt,
  };
}

// ── Undo ────────────────────────────────────────────────────────────────────

export interface UndoOptions {
  file: string;
  apply: boolean;
  allowNight: boolean;
}

export interface UndoResult {
  apply: boolean;
  /** Rows the backup holds. */
  rows: number;
  restored: number;
  /** Dates left alone: they no longer hold the repaired values. */
  changedSince: string[];
  /** The database the backup was written for, as the file recorded it. */
  database: string;
}

/**
 * What to tell the owner when the undo's transaction threw: the rows are read
 * again, and all of them holding the backup's values means the undo committed,
 * none holding them means it changed nothing, anything else is not known (a
 * connection lost after a commit reads the same as a rollback).
 */
async function undoFailureText(
  sql: Sql,
  rows: readonly PlanRow[],
  file: string,
  why: string,
): Promise<string> {
  let states: RowStates | null = null;
  let rereadError = '';
  try {
    states = await readStates(sql, rows);
  } catch (err) {
    rereadError = err instanceof Error ? err.message : String(err);
  }
  const total = rows.length;
  if (states?.before === total) {
    return `${why}. The undo COMMITTED: all ${total} rows now hold the backup's values.`;
  }
  if (states?.before === 0) {
    return `${why}. The undo rolled back, or changed nothing: no row holds the backup's values (${states.after} still hold the repaired values and ${states.other} hold others). The backup ${file} is unchanged: run the same command again.`;
  }
  const seen =
    states === null
      ? `reading the rows again failed (${rereadError})`
      : `of the ${total} rows, ${states.before} hold the backup's values, ${states.after} hold the repaired values and ${states.other} hold others`;
  return `${why}. The state is unknown: ${seen}. Run a dry run before anything else, and keep the backup ${file}.`;
}

/**
 * Write the backup's before-values back, in one transaction, each row only
 * where it still holds the after-values. Without `apply` it only counts what
 * the file holds. A backup written for another database is refused, counting or
 * not.
 */
export async function runUndo(opts: UndoOptions): Promise<UndoResult> {
  refuseWindow(new Date(), opts.allowNight);
  const file = resolve(opts.file);
  const backup = readFileAs(file, BackupSchema, 'backup');
  requireSameDatabase(file, backup.database);
  const base = {
    apply: opts.apply,
    rows: backup.rows.length,
    database: backup.database,
  };
  if (!opts.apply) return { ...base, restored: 0, changedSince: [] };

  const sql = getDb();
  const statements = chunk(backup.rows, WRITE_CHUNK).map((part) =>
    undoStatement(part),
  );
  let results: Array<Array<{ day: string }>>;
  try {
    // A transaction is not retried: if its answer were lost after a commit,
    // the retry would match nothing and call the rows changed.
    results = (await sql.transaction((txn) =>
      statements.map((s) => txn.query(s.text, s.params)),
    )) as unknown as Array<Array<{ day: string }>>;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(await undoFailureText(sql, backup.rows, file, why), {
      cause: err,
    });
  }
  const moved = new Set(results.flatMap((rows) => rows.map((r) => r.day)));
  return {
    ...base,
    restored: moved.size,
    changedSince: backup.rows.map((r) => r.date).filter((d) => !moved.has(d)),
  };
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs {
  from: string | null;
  until: string | null;
  planOut: string | null;
  apply: boolean;
  planFile: string | null;
  backupOut: string | null;
  undoFile: string | null;
  allowNight: boolean;
  envFile: string | null;
  help: boolean;
}

export type Mode = 'dry-run' | 'apply' | 'undo';

/** The flags that take a file path, and the field each sets. */
type TextField = 'planOut' | 'planFile' | 'backupOut' | 'undoFile' | 'envFile';

export const USAGE = `Usage: npx tsx scripts/repair-etf-features.ts --until D --plan-out <new file> [--from D]
       npx tsx scripts/repair-etf-features.ts --apply --plan <dry-run file> --backup-out <new file>
       npx tsx scripts/repair-etf-features.ts --undo-file <backup> [--apply]

Sets the eight raw ETF tide columns of training_features (${COLUMNS.join(', ')}) to the
values the build computes now from the repaired flow_data rows: the build's own
lookup (flowCheckpointValues), at the checkpoints 10:00 ET (t1) and 10:30 ET (t2).
A computed NULL becomes NULL, and a stored 0 becomes the value: the build's upsert
COALESCEs, so running it again cannot clear a stale value. It updates existing
rows and creates none. The tool never calls UW.

Modes:
  dry run   reads the database DATABASE_URL points at (production, in
            .env.local) and writes nothing to it. For each training_features row
            from --from (default ${FIRST_DATE}) to --until it compares the eight
            stored values with the computed ones (NULL is NULL, NUMERIC to the
            cent): unchanged, or refilled. It writes the plan file: the database
            (host/name), the range, the counts per column and every refilled row
            with its stored and new values.
  --apply   refuses a plan written for another database, and a fresh dry run
            over the plan's dates that differs from the plan (any row, its stored
            values or its new values). Writes the backup (every refilled row's
            stored and new values; an existing file is never overwritten), then
            updates the rows in one transaction, 500 to a block, each only where
            all eight columns still hold the stored values, and rolls back unless
            every planned row was updated. If the transaction throws, it reads
            the rows again and says whether the update rolled back, committed or
            is unknown.
  --undo-file  with --apply, in one transaction: writes the backup's stored values
            back, each row only where it still holds the written values; a row
            that changed since is left alone and listed. Without --apply it only
            counts.

Runs only when the crons and Neon are quiet: it refuses 08:15-15:30 CT on a
weekday and 18:00-05:00 CT, unless --allow-night is given.

Options:
  --from <D>         first date to cover, YYYY-MM-DD (default ${FIRST_DATE})
  --until <D>        last date to cover, YYYY-MM-DD (required; before today ET:
                     today's rows are still being written)
  --plan-out <f>     where the dry run writes the plan (never overwrites)
  --plan <f>         the plan --apply writes
  --apply            write: with --plan and --backup-out, or with --undo-file
  --backup-out <f>   where --apply writes the backup (never overwrites)
  --undo-file <f>    restore a backup
  --allow-night      run 18:00-05:00 CT too. For an owner-approved overnight run
                     only: it wakes Neon on purpose (approved once, 2026-12-16)
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

/** The flags each mode needs and refuses, by field. */
const MODE_RULES: Record<
  Mode,
  { needs: Array<keyof CliArgs>; refuses: Array<keyof CliArgs> }
> = {
  'dry-run': {
    needs: ['until', 'planOut'],
    refuses: ['planFile', 'backupOut'],
  },
  apply: {
    needs: ['planFile', 'backupOut'],
    refuses: ['from', 'until', 'planOut'],
  },
  undo: {
    needs: ['undoFile'],
    refuses: ['from', 'until', 'planOut', 'planFile', 'backupOut'],
  },
};

const FLAG_OF: Partial<Record<keyof CliArgs, string>> = {
  from: '--from',
  until: '--until',
  planOut: '--plan-out',
  planFile: '--plan',
  backupOut: '--backup-out',
  undoFile: '--undo-file',
};

export function modeOf(args: CliArgs): Mode {
  if (args.undoFile != null) return 'undo';
  return args.apply ? 'apply' : 'dry-run';
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    from: null,
    until: null,
    planOut: null,
    apply: false,
    planFile: null,
    backupOut: null,
    undoFile: null,
    allowNight: false,
    envFile: null,
    help: false,
  };
  const textFlags: Record<string, TextField> = {
    '--plan-out': 'planOut',
    '--plan': 'planFile',
    '--backup-out': 'backupOut',
    '--undo-file': 'undoFile',
    '--env-file': 'envFile',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] ?? '';
    const next = argv[i + 1];
    const field = textFlags[flag];
    if (field !== undefined) {
      if (next == null || next.startsWith('--')) {
        throw new Error(`${flag} needs a value`);
      }
      args[field] = next;
      i += 1;
    } else if (flag === '--from') {
      args.from = checkDate(flag, next);
      i += 1;
    } else if (flag === '--until') {
      args.until = checkDate(flag, next);
      i += 1;
    } else if (flag === '--apply') args.apply = true;
    else if (flag === '--allow-night') args.allowNight = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`unknown argument ${flag}. Try --help.`);
  }
  if (args.help) return args;

  const mode = modeOf(args);
  const rules = MODE_RULES[mode];
  for (const field of rules.needs) {
    if (args[field] == null) {
      throw new Error(`${mode} needs ${FLAG_OF[field] ?? field}. Try --help.`);
    }
  }
  for (const field of rules.refuses) {
    if (args[field] != null) {
      throw new Error(
        `${FLAG_OF[field] ?? field} does not go with ${mode}. Try --help.`,
      );
    }
  }
  return args;
}

// ── The reports ─────────────────────────────────────────────────────────────

/** A label, the count, and at most LISTED items with the count of the rest. */
function listLine(label: string, items: readonly string[]): string {
  const head = items.slice(0, LISTED).join(', ');
  const more =
    items.length > LISTED ? `, and ${items.length - LISTED} more` : '';
  return `${label} (${items.length}): ${head}${more}`;
}

/** The cells of a refilled row that change, as `column stored -> new`. */
function changeLine(row: PlanRow): string {
  const changes = COLUMNS.filter(
    (c) => (row.before[c] ?? null) !== (row.after[c] ?? null),
  ).map(
    (c) =>
      `${c} ${shown(row.before[c] ?? null)} -> ${shown(row.after[c] ?? null)}`,
  );
  return `  ${row.date}  ${changes.join(', ')}`;
}

export function formatDryRun(result: DryRunResult): string {
  const { plan } = result;
  const lines = [
    `Read ${plan.read} training_features rows dated ${plan.from} to ${plan.until}: ${plan.unchanged} unchanged, ${plan.refilled} refilled.`,
    '',
    'Per column (rows whose stored value differs from the computed one):',
    ...COLUMNS.map((c) => {
      const n = plan.counts[c];
      return `  ${c}: ${n?.unchanged ?? 0} unchanged, ${n?.refilled ?? 0} refilled (${n?.toNull ?? 0} to NULL)`;
    }),
  ];
  if (plan.rows.length === 0) {
    lines.push('', 'Nothing to refill: every row holds the computed values.');
  } else {
    const cut = plan.rows.length > LISTED ? ` (the first ${LISTED})` : '';
    lines.push(
      '',
      `Refilled rows, as stored -> new${cut}:`,
      ...plan.rows.slice(0, LISTED).map(changeLine),
    );
    if (plan.rows.length > LISTED) {
      lines.push(
        `  ... and ${plan.rows.length - LISTED} more rows (see the plan file)`,
      );
    }
  }
  lines.push('', `Plan file: ${result.planFile}`);
  return lines.join('\n');
}

export function formatApply(result: ApplyResult): string {
  if (result.planned === 0) {
    return 'Nothing to write: every row already holds the computed values.';
  }
  return [
    `Wrote ${result.written} of ${result.planned} planned rows, in one transaction.`,
    `Backup: ${result.backupFile ?? 'none'} (applied ${result.appliedAt})`,
    'Dry-run again to confirm: it should read 0 refilled.',
  ].join('\n');
}

export function formatUndo(result: UndoResult): string {
  if (!result.apply) {
    return `The backup holds ${result.rows} rows. Add --apply to restore them, each only where it still holds the repaired values.`;
  }
  const lines = [`Restored ${result.restored} of ${result.rows} rows.`];
  if (result.changedSince.length > 0) {
    lines.push(
      listLine(
        'Not restored, because they no longer hold the repaired values (changed since, or restored already)',
        result.changedSince,
      ),
    );
  }
  return lines.join('\n');
}
