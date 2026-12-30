/**
 * The re-derivation of `lottery_finder_fires.spy_etf_diff` and `qqq_etf_diff`
 * for fires dated 2026-11-06 or earlier (plan:
 * docs/superpowers/plans/2026-12-17-fire-etf-diff-repair.md, Phase 1). Logic for
 * scripts/repair-fire-etf-diffs.ts; it lives here so vitest covers it
 * (scripts/_lib/**).
 *
 * Why. Those two columns were computed from the old ETF tide rows: start
 * labelled (about 5 minutes of look-ahead) before 2026-04-07, the all-zero grid
 * from 04-07 to 11-06. The rows were repaired (plan 2026-12-16), so the columns
 * can be rebuilt from them. Fires dated after 11-06 hold what live saw and are
 * never written.
 *
 * The rule for history (`historyPick`, the owner's open question 1). Live's
 * `fetchMacroSnapshot` (api/_lib/lottery-macro-snapshot.ts) keeps the newest row
 * of each source labelled in [trigger - 30 min, trigger], among the rows that
 * existed when it ran. A repaired row was written on 2026-12-17, so the time it
 * would have existed is not known; a row counts once its label is at least
 * HISTORY_LAG_SECONDS before the trigger. The new value is
 * `COALESCE(ncp,0) - COALESCE(npp,0)` of that row, computed by Postgres in
 * NUMERIC (`Number(null)` is 0 in live), and NULL when no row counts. A
 * fallback fire (every macro diff NULL: live's macro query failed and it stored
 * EMPTY_MACRO) keeps NULL.
 *
 * Exact values. Old values are the database's own text (`::text`); new values
 * are Postgres's NUMERIC text. Every comparison of an old value with a new one,
 * and every guard of a write, is NUMERIC against NUMERIC cast from that text,
 * in SQL (`kindSql` in `KINDS_SQL`, `STATES_SQL`, `moveSql`), never a JS float.
 * Live stored the JS float `Number(ncp) - Number(npp)`, so an old value can be
 * the picked row's own diff with a float tail (24691357.019999996 for
 * 24691357.02): such a change is still written, and counted as its own kind
 * ('floatTail') apart from the real changes.
 *
 * The three modes. Each refuses 08:15-15:30 CT on a weekday (the crons run) and
 * 18:00-05:00 CT (Neon sleeps and a query would wake it) unless `--allow-night`
 * is given; both windows are `refuseWindow`'s in etf-tide-repair.ts.
 *
 * 1. Dry run, `--since`/`--until` or `--all`, never past 2026-11-06. Per fire
 *    date it reads the fires and the ETF rows from 30 minutes before the first
 *    trigger to the last, picks each fire's rows in JS by the rule, and lets
 *    Postgres say which values change and how. It writes the plan file (every
 *    changed fire with the old and new text of both columns; the plan is also
 *    the backup) and nothing to the database. It also reads the fires dated
 *    after 11-06 for the parity report: live's own write-time rule must
 *    reproduce what they store (the gate, which also fails when no live fire
 *    was there to check), and the rule for history is measured against them.
 * 2. Apply, `--apply --plan F --backup-out B` (`--all` for a plan over many
 *    dates). Refuses a plan for another database or one whose parity gate
 *    did not pass, copies F to B (or finds B already a copy of F: a resumed apply),
 *    then reads every planned row: each must hold its old values (pending) or
 *    its new ones (an earlier apply wrote it), else it refuses before writing.
 *    The pending rows are updated 500 to a statement, each statement its own
 *    transaction, each row only where it still holds its old values. A row a
 *    statement did not update is read again: holding its new values it is
 *    "already new" (a retried statement whose first try committed), else it was
 *    changed by someone else (reported; exit 1). A database error stops the run
 *    after saying how many statements committed (the failed one wrote nothing
 *    or committed whole); the same command resumes.
 * 3. Undo, `--undo-file F [--apply]`, F the plan or its copy. The same
 *    statements the other way: each row goes back to its old values only where
 *    it holds the new ones. A row already holding its old values counts as
 *    restored (an apply stopped before it); only a row holding a third value
 *    makes the exit code 1.
 *
 * The tool prints or writes no name derived from DATABASE_URL until a query on
 * it has succeeded (see databaseOf in db-host.ts).
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

import { getDb, withDbRetry } from '../../api/_lib/db.js';
import { WRITE_BATCH, chunk } from './backfill-cli.mjs';
import {
  databaseOf,
  requireSameDatabase,
  requireUsableDatabase,
} from './db-host.js';
import {
  CUTOFF_DATE,
  SOURCES,
  addDays,
  refuseWindow,
  type Source,
} from './etf-tide-repair.js';
import {
  DateText,
  checkDate,
  coversManyDates,
  readFileAs,
  scopeLabel,
  writeNewFileAt,
} from './repair-files.js';

export { CUTOFF_DATE };

type Sql = ReturnType<typeof getDb>;

// ── The constants ───────────────────────────────────────────────────────────

/**
 * The rule for history: a row counts once its label is at least this many
 * seconds before the trigger. The owner's open question 1 (plan, "The rule for
 * history"); 120 s reproduced live on 88.7% of the 226,870 fires after 11-06.
 * The pure test pins its 120/119-s edges.
 */
export const HISTORY_LAG_SECONDS = 120;
/** Live's window: `timestamp >= asOf - INTERVAL '30 minutes'`. */
const WINDOW_MINUTES = 30;
const US_PER_SECOND = 1_000_000;
const LAG_US = HISTORY_LAG_SECONDS * US_PER_SECOND;
const WINDOW_US = WINDOW_MINUTES * 60 * US_PER_SECOND;
/** Rows per UPDATE of an apply or an undo (R5). */
export const WRITE_CHUNK = WRITE_BATCH;
/** Rows per state read (R5). */
const READ_PAGE = 5000;
/** The first fire date whose stored diffs came from the all-zero grid. */
const ZERO_GRID_FIRST = '2026-04-07';
/** The parity gate: unexplained misses at most 1 in 200 (0.5%) of the non-fallback fires. */
const GATE_FIRES_PER_MISS = 200;
const SAMPLES_PER_KIND = 2;
const UNEXPLAINED_SAMPLES = 20;
/** A refusal or report line names at most this many fires. */
const LISTED = 10;

const COLUMNS = ['spy_etf_diff', 'qqq_etf_diff'] as const;
type Column = (typeof COLUMNS)[number];
const SOURCE_OF: Record<Column, Source> = {
  spy_etf_diff: 'spy_etf_tide',
  qqq_etf_diff: 'qqq_etf_tide',
};

// ── The as-of rules (pure) ──────────────────────────────────────────────────

/** One ETF `flow_data` row, as the dry run reads it. Times are epoch microseconds. */
export interface EtfRow {
  /** The flow_data id: breaks a tie between two rows with one label. */
  id: number;
  source: Source;
  /** `timestamp`, the window's end label. */
  labelUs: number;
  /** `created_at`, when the row was written. */
  writtenUs: number;
  /** `(COALESCE(ncp, 0) - COALESCE(npp, 0))::text`, computed by Postgres. */
  diff: string;
  ncp: string | null;
  npp: string | null;
}

export interface Pick {
  spy: EtfRow | null;
  qqq: EtfRow | null;
}

interface Bounds {
  earliestUs: number;
  latestUs: number;
  /** Only rows written by then; null when the write time does not count. */
  writtenByUs: number | null;
}

/**
 * The newest row of `source` labelled in [earliest, latest] (and written by
 * `writtenByUs`, when given). A row whose ncp or npp is NULL counts: live's
 * `Number(null)` reads it as 0, and its `diff` already does. Two rows with one
 * label (a protected day's wrong-day copy) go to the newest flow_data id.
 */
function newestRow(
  rows: readonly EtfRow[],
  source: Source,
  bounds: Bounds,
): EtfRow | null {
  let best: EtfRow | null = null;
  for (const row of rows) {
    if (row.source !== source) continue;
    if (row.labelUs < bounds.earliestUs || row.labelUs > bounds.latestUs) {
      continue;
    }
    if (bounds.writtenByUs !== null && row.writtenUs > bounds.writtenByUs) {
      continue;
    }
    if (
      best === null ||
      row.labelUs > best.labelUs ||
      (row.labelUs === best.labelUs && row.id > best.id)
    ) {
      best = row;
    }
  }
  return best;
}

function pickBoth(rows: readonly EtfRow[], bounds: Bounds): Pick {
  return {
    spy: newestRow(rows, SOURCE_OF.spy_etf_diff, bounds),
    qqq: newestRow(rows, SOURCE_OF.qqq_etf_diff, bounds),
  };
}

/** The rule for history: labelled in [trigger - 30 min, trigger - 120 s]. */
export function historyPick(triggerUs: number, rows: readonly EtfRow[]): Pick {
  return pickBoth(rows, {
    earliestUs: triggerUs - WINDOW_US,
    latestUs: triggerUs - LAG_US,
    writtenByUs: null,
  });
}

/**
 * Live's write-time rule, the parity's self-check: live's window
 * [trigger - 30 min, trigger], among the rows written by the fire's insert.
 */
export function writeTimePick(
  triggerUs: number,
  insertedUs: number,
  rows: readonly EtfRow[],
): Pick {
  return pickBoth(rows, {
    earliestUs: triggerUs - WINDOW_US,
    latestUs: triggerUs,
    writtenByUs: insertedUs,
  });
}

export type MissKind = 'liveNewer' | 'historyNewer' | 'other';

/**
 * How a history-rule miss differs from the row live saw (the write-time pick):
 * live saw a newer row (it was detected late), the rule picked a newer row than
 * live could have had, or neither (the same label: the write-time rule missed
 * too).
 */
export function missKind(
  history: EtfRow | null,
  live: EtfRow | null,
): MissKind {
  const h = history?.labelUs ?? null;
  const l = live?.labelUs ?? null;
  if (l !== null && (h === null || l > h)) return 'liveNewer';
  if (h !== null && (l === null || h > l)) return 'historyNewer';
  return 'other';
}

/**
 * Unexplained misses at most 0.5% of the non-fallback fires, in integers. No
 * non-fallback fire means nothing was checked: that never passes.
 */
export function gatePasses(unexplained: number, nonFallback: number): boolean {
  return nonFallback > 0 && unexplained * GATE_FIRES_PER_MISS <= nonFallback;
}

// ── The plan file ───────────────────────────────────────────────────────────

/** NUMERIC text as Postgres prints it, or NULL. */
const NumericText = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/)
  .nullable();

const PlanRowSchema = z
  .strictObject({
    id: z.number().int().positive(),
    date: DateText,
    spyOld: NumericText,
    spyNew: NumericText,
    qqqOld: NumericText,
    qqqNew: NumericText,
  })
  .refine((r) => r.date <= CUTOFF_DATE, {
    message: `a fire dated after ${CUTOFF_DATE} is never rewritten`,
  })
  .refine((r) => r.spyOld !== r.spyNew || r.qqqOld !== r.qqqNew, {
    message: 'a row whose old and new text are the same is no change',
  });
export type PlanRow = z.infer<typeof PlanRowSchema>;

const Count = z.number().int().nonnegative();
const KindCountsSchema = z.strictObject({
  unchanged: Count,
  zeroToValue: Count,
  zeroToNull: Count,
  nullToValue: Count,
  valueToOther: Count,
  valueToNull: Count,
  /**
   * A value whose float is the picked row's float diff: live's own value of
   * that row with a float tail, now its exact NUMERIC text. Written, but no
   * real change.
   */
  floatTail: Count,
});
export type KindCounts = z.infer<typeof KindCountsSchema>;
export type Kind = Exclude<keyof KindCounts, 'unchanged'>;
const KINDS: readonly Kind[] = [
  'zeroToValue',
  'zeroToNull',
  'nullToValue',
  'valueToOther',
  'valueToNull',
  'floatTail',
];
const KIND_LABEL: Record<Kind, string> = {
  zeroToValue: '0 -> value',
  zeroToNull: '0 -> NULL',
  nullToValue: 'NULL -> value',
  valueToOther: 'value -> other value',
  valueToNull: 'value -> NULL',
  floatTail: 'only a float tail dropped (no real change)',
};

const RangeSchema = z.strictObject({
  label: z.string(),
  first: DateText,
  last: DateText,
  fires: Count,
  fallback: Count,
  spy: KindCountsSchema,
  qqq: KindCountsSchema,
});
type Range = z.infer<typeof RangeSchema>;

/** `floatMatch`: of the matches, those equal only under live's float arithmetic. */
const ColumnParitySchema = z.strictObject({
  writeTime: z.strictObject({
    match: Count,
    floatMatch: Count,
    unexplained: Count,
  }),
  history: z.strictObject({
    match: Count,
    floatMatch: Count,
    liveNewer: Count,
    historyNewer: Count,
    other: Count,
  }),
});
type ColumnParity = z.infer<typeof ColumnParitySchema>;

const ParitySchema = z.strictObject({
  first: DateText.nullable(),
  last: DateText.nullable(),
  fires: Count,
  fallback: Count,
  spy: ColumnParitySchema,
  qqq: ColumnParitySchema,
  /** 'none': no non-fallback fire after the cutoff, so nothing was checked. */
  gate: z.enum(['pass', 'fail', 'none']),
});
type Parity = z.infer<typeof ParitySchema>;

const ScopeSchema = z.strictObject({
  date: z.null(),
  since: DateText.nullable(),
  until: DateText.nullable(),
});
export type Scope = z.infer<typeof ScopeSchema>;

const PlanSchema = z
  .strictObject({
    note: z.string(),
    createdAt: z.string(),
    database: z.string(),
    scope: ScopeSchema,
    historyLagSeconds: z.number().int().nonnegative(),
    /** Fires read in scope. */
    read: Count,
    /** Of those, the fallback fires, left NULL. */
    fallback: Count,
    changed: Count,
    /** Of the changed rows, those whose every change only drops a float tail. */
    floatTailOnly: Count,
    etfRowsRead: Count,
    etfRowsWithNull: Count,
    /** Fires whose picked row had another row of its source with one label. */
    firesWithTwin: Count,
    ranges: z.array(RangeSchema),
    parity: ParitySchema,
    rows: z.array(PlanRowSchema),
  })
  .refine((p) => p.changed === p.rows.length, {
    message: 'it lists a different number of rows than its header says',
  })
  .refine((p) => new Set(p.rows.map((r) => r.id)).size === p.rows.length, {
    message: 'a fire appears in two rows',
  })
  .refine((p) => checkScopeText(p.scope) === null, {
    message: `its scope ends after ${CUTOFF_DATE} or ends before it starts`,
  });
export type PlanFile = z.infer<typeof PlanSchema>;

const PLAN_NOTE =
  'What a dry run would write to lottery_finder_fires.spy_etf_diff and qqq_etf_diff, and the backup: every changed fire with the old and new text of both columns. `--apply --plan <this file> --backup-out <new file>` copies it and writes the new values, each row only where it still holds the old ones; `--undo-file <this file or its copy> --apply` writes the old values back, each row only where it still holds the new ones.';

// ── The scope ───────────────────────────────────────────────────────────────

/** Why a scope is refused, or null: past the cutoff, or ending before it starts. */
function checkScopeText(scope: {
  since: string | null;
  until: string | null;
}): string | null {
  const why = (flag: string, date: string): string =>
    `${flag} ${date} is after ${CUTOFF_DATE}: fires dated after it hold the values live saw and are never rewritten (the parity report reads them). Nothing was read or written.`;
  if (scope.until != null && scope.until > CUTOFF_DATE) {
    return why('--until', scope.until);
  }
  if (scope.since != null && scope.since > CUTOFF_DATE) {
    return why('--since', scope.since);
  }
  if (scope.since != null && scope.until != null && scope.since > scope.until) {
    return `--since ${scope.since} is after --until ${scope.until}. Nothing was read or written.`;
  }
  return null;
}

function checkScope(scope: {
  since: string | null;
  until: string | null;
}): void {
  const why = checkScopeText(scope);
  if (why !== null) throw new Error(why);
}

/** The fire dates a scope covers, as the plan and its report say them. */
function scopeDates(scope: Scope): string {
  if (scope.since == null) return `through ${scope.until ?? CUTOFF_DATE}`;
  return `${scope.since} to ${scope.until ?? CUTOFF_DATE}`;
}

// ── Reading ─────────────────────────────────────────────────────────────────

/** An integer the SQL printed as text (an id, an epoch in microseconds). */
function intOf(text: unknown, what: string): number {
  const value = typeof text === 'string' ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${what} is not an integer: ${String(text)}`);
  }
  return value;
}

/** Epoch microseconds of a timestamptz column, exact (extract is NUMERIC). */
const epochUs = (column: string): string =>
  `(extract(epoch FROM ${column}) * 1000000)::bigint::text`;

interface FireRow {
  id: number;
  date: string;
  triggerUs: number;
  insertedUs: number;
  spy: string | null;
  qqq: string | null;
  /** Every macro diff NULL: live's macro query failed (EMPTY_MACRO). */
  fallback: boolean;
}

/** The fire dates from `from` to `to` (either open), in order (one aggregate). */
async function listDates(
  sql: Sql,
  from: string | null,
  to: string | null,
): Promise<string[]> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d
         FROM lottery_finder_fires
        WHERE ($1::date IS NULL OR date >= $1::date)
          AND ($2::date IS NULL OR date <= $2::date)
        GROUP BY date
        ORDER BY date`,
      [from, to],
    ),
  )) as Array<{ d: string }>;
  return rows.map((r) => r.d);
}

/**
 * A date's fires. A day holds at most about 16,000 (15,964 on the busiest), so
 * one read a date is bounded (R5).
 */
async function readFires(sql: Sql, date: string): Promise<FireRow[]> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT id::text AS id,
              ${epochUs('trigger_time_ct')} AS trigger_us,
              ${epochUs('inserted_at')} AS inserted_us,
              spy_etf_diff::text AS spy,
              qqq_etf_diff::text AS qqq,
              (mkt_tide_diff IS NULL AND mkt_tide_otm_diff IS NULL
                AND spx_flow_diff IS NULL AND zero_dte_diff IS NULL
                AND spy_etf_diff IS NULL AND qqq_etf_diff IS NULL) AS fallback
         FROM lottery_finder_fires
        WHERE date = $1::date
        ORDER BY id`,
      [date],
    ),
  )) as Array<{
    id: string;
    trigger_us: string;
    inserted_us: string;
    spy: string | null;
    qqq: string | null;
    fallback: boolean;
  }>;
  return rows.map((r) => ({
    id: intOf(r.id, 'a fire id'),
    date,
    triggerUs: intOf(r.trigger_us, 'a trigger time'),
    insertedUs: intOf(r.inserted_us, 'an insert time'),
    spy: r.spy,
    qqq: r.qqq,
    fallback: r.fallback,
  }));
}

/**
 * The ETF rows a date's fires can see: labelled from 30 minutes before its
 * first trigger to its last trigger, by timestamp alone, as live reads them
 * (never by `flow_data.date`). Each row's diff is Postgres's NUMERIC
 * `COALESCE(ncp, 0) - COALESCE(npp, 0)`. About 80 rows a source a day.
 */
async function readEtfRows(sql: Sql, date: string): Promise<EtfRow[]> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `WITH span AS (
         SELECT min(trigger_time_ct) AS lo, max(trigger_time_ct) AS hi
           FROM lottery_finder_fires
          WHERE date = $1::date
       )
       SELECT r.id::text AS id, r.source,
              ${epochUs('r.timestamp')} AS label_us,
              ${epochUs('r.created_at')} AS written_us,
              (COALESCE(r.ncp, 0) - COALESCE(r.npp, 0))::text AS diff,
              r.ncp::text AS ncp, r.npp::text AS npp
         FROM flow_data r, span
        WHERE r.source = ANY($2::text[])
          AND r.timestamp >= span.lo - INTERVAL '${WINDOW_MINUTES} minutes'
          AND r.timestamp <= span.hi
        ORDER BY r.timestamp, r.id`,
      [date, [...SOURCES]],
    ),
  )) as Array<{
    id: string;
    source: string;
    label_us: string;
    written_us: string | null;
    diff: string;
    ncp: string | null;
    npp: string | null;
  }>;
  return rows.map((r) => {
    const source = SOURCES.find((s) => s === r.source);
    if (source === undefined) throw new Error(`not an ETF source: ${r.source}`);
    return {
      id: intOf(r.id, 'a flow_data id'),
      source,
      labelUs: intOf(r.label_us, 'a flow_data timestamp'),
      writtenUs: intOf(r.written_us, 'a flow_data created_at'),
      diff: r.diff,
      ncp: r.ncp,
      npp: r.npp,
    };
  });
}

// ── The SQL comparisons ─────────────────────────────────────────────────────

/**
 * What live computed from a row, `Number(ncp) - Number(npp)`: Postgres's
 * numeric -> float8 cast and float8 subtraction are those of a JS Number.
 */
const liveFloatSql = (ncp: string, npp: string): string =>
  `(COALESCE(${ncp}, 0)::float8 - COALESCE(${npp}, 0)::float8)`;

/**
 * How a column moves from `o` to `n`, both NUMERIC, `n` the diff of the picked
 * row whose `ncp` and `npp` are given: the kind, or 'same'. A value whose float
 * is live's float of that row only loses a float tail ('floatTail').
 */
function kindSql(o: string, n: string, ncp: string, npp: string): string {
  return `CASE WHEN ${o} IS NOT DISTINCT FROM ${n} THEN 'same'
               WHEN ${o} IS NULL THEN 'nullToValue'
               WHEN ${o} = 0 AND ${n} IS NULL THEN 'zeroToNull'
               WHEN ${o} = 0 THEN 'zeroToValue'
               WHEN ${n} IS NULL THEN 'valueToNull'
               WHEN ${o}::float8 = ${liveFloatSql(ncp, npp)} THEN 'floatTail'
               ELSE 'valueToOther' END`;
}

/**
 * Old and new text of both columns, and each picked row's ncp and npp, in; the
 * changed positions (1-based) and their kinds out.
 */
const KINDS_SQL = `SELECT t.i::int AS i,
       ${kindSql('t.so', 't.sn', 't.sncp', 't.snpp')} AS spy,
       ${kindSql('t.qo', 't.qn', 't.qncp', 't.qnpp')} AS qqq
  FROM unnest($1::text[]::numeric[], $2::text[]::numeric[],
              $3::text[]::numeric[], $4::text[]::numeric[],
              $5::text[]::numeric[], $6::text[]::numeric[],
              $7::text[]::numeric[], $8::text[]::numeric[])
       WITH ORDINALITY AS t(so, sn, qo, qn, sncp, snpp, qncp, qnpp, i)
 WHERE t.so IS DISTINCT FROM t.sn OR t.qo IS DISTINCT FROM t.qn`;

type KindOrSame = Kind | 'same';

interface Candidate {
  fire: FireRow;
  spyNew: string | null;
  qqqNew: string | null;
  pick: Pick;
}

/** The changed candidates, by position, with each column's kind (Postgres decides). */
async function kindsOf(
  sql: Sql,
  candidates: readonly Candidate[],
): Promise<Map<number, { spy: KindOrSame; qqq: KindOrSame }>> {
  const rows = (await withDbRetry(() =>
    sql.query(KINDS_SQL, [
      candidates.map((c) => c.fire.spy),
      candidates.map((c) => c.spyNew),
      candidates.map((c) => c.fire.qqq),
      candidates.map((c) => c.qqqNew),
      candidates.map((c) => c.pick.spy?.ncp ?? null),
      candidates.map((c) => c.pick.spy?.npp ?? null),
      candidates.map((c) => c.pick.qqq?.ncp ?? null),
      candidates.map((c) => c.pick.qqq?.npp ?? null),
    ]),
  )) as Array<{ i: number; spy: KindOrSame; qqq: KindOrSame }>;
  return new Map(
    rows.map((r) => [Number(r.i) - 1, { spy: r.spy, qqq: r.qqq }]),
  );
}

/**
 * Stored text against a picked row in; out, the positions (1-based) that do not
 * match exactly, each 'float' or 'miss'. No row matches NULL only. A row
 * matches exactly when the stored value is its NUMERIC diff, and by float when
 * it is what live itself computed from it: live wrote `Number(ncp) -
 * Number(npp)`, a float difference that can carry a float tail the NUMERIC
 * difference does not (1333333.3199999998 for 1234567.89 - -98765.43).
 */
const PARITY_SQL = `SELECT i, how FROM (
  SELECT t.i::int AS i,
         CASE WHEN t.diff IS NULL THEN
                CASE WHEN t.stored IS NULL THEN 'exact' ELSE 'miss' END
              WHEN t.stored IS NULL THEN 'miss'
              WHEN t.stored::numeric = t.diff::numeric THEN 'exact'
              WHEN t.stored::numeric::float8 =
                   ${liveFloatSql('t.ncp::numeric', 't.npp::numeric')} THEN 'float'
              ELSE 'miss' END AS how
    FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])
         WITH ORDINALITY AS t(stored, diff, ncp, npp, i)
) m
 WHERE how <> 'exact'`;

interface Comparison {
  stored: string | null;
  row: EtfRow | null;
}

type Inexact = 'float' | 'miss';

/** How each comparison that is not an exact match fails it, by position (0-based). */
async function inexactMatches(
  sql: Sql,
  comparisons: readonly Comparison[],
): Promise<Map<number, Inexact>> {
  if (comparisons.length === 0) return new Map();
  const rows = (await withDbRetry(() =>
    sql.query(PARITY_SQL, [
      comparisons.map((c) => c.stored),
      comparisons.map((c) => c.row?.diff ?? null),
      comparisons.map((c) => c.row?.ncp ?? null),
      comparisons.map((c) => c.row?.npp ?? null),
    ]),
  )) as Array<{ i: number; how: Inexact }>;
  return new Map(rows.map((r) => [Number(r.i) - 1, r.how]));
}

// ── The dry run ─────────────────────────────────────────────────────────────

export interface Sample {
  /** The date range's label, as in the plan's `ranges`. */
  range: string;
  column: Column;
  kind: Kind;
  id: number;
  date: string;
  triggerUs: number;
  old: string | null;
  new: string | null;
  /** The picked row's label; null when no row counts. */
  labelUs: number | null;
}

export interface UnexplainedSample {
  column: Column;
  id: number;
  date: string;
  triggerUs: number;
  insertedUs: number;
  stored: string | null;
  picked: { diff: string; labelUs: number; writtenUs: number } | null;
}

export interface DryRunResult {
  database: string;
  planFile: string;
  plan: PlanFile;
  samples: Sample[];
  unexplained: UnexplainedSample[];
}

export interface DryRunOptions {
  since: string | null;
  until: string | null;
  planOut: string;
  allowNight: boolean;
}

const zeroCounts = (): KindCounts => ({
  unchanged: 0,
  zeroToValue: 0,
  zeroToNull: 0,
  nullToValue: 0,
  valueToOther: 0,
  valueToNull: 0,
  floatTail: 0,
});

const RANGES = [
  {
    label: `before ${ZERO_GRID_FIRST}`,
    holds: (d: string) => d < ZERO_GRID_FIRST,
  },
  {
    label: `${ZERO_GRID_FIRST} to ${CUTOFF_DATE}`,
    holds: (d: string) => d >= ZERO_GRID_FIRST,
  },
] as const;

/** Whether the row picked for a fire has another row of its source with one label. */
function twinKeys(rows: readonly EtfRow[]): Set<string> {
  const seen = new Set<string>();
  const twins = new Set<string>();
  for (const row of rows) {
    const key = `${row.source}|${row.labelUs}`;
    if (seen.has(key)) twins.add(key);
    seen.add(key);
  }
  return twins;
}

interface RepairScan {
  read: number;
  fallback: number;
  etfRowsRead: number;
  etfRowsWithNull: number;
  firesWithTwin: number;
  floatTailOnly: number;
  ranges: Range[];
  rows: PlanRow[];
  samples: Sample[];
}

/** Plan every fire date in range: three queries a date, none a row (R5). */
async function scanRepair(
  sql: Sql,
  range: { since: string | null; until: string },
): Promise<RepairScan> {
  const scan: RepairScan = {
    read: 0,
    fallback: 0,
    etfRowsRead: 0,
    etfRowsWithNull: 0,
    firesWithTwin: 0,
    floatTailOnly: 0,
    ranges: [],
    rows: [],
    samples: [],
  };
  const byRange = new Map<string, Range>();
  for (const date of await listDates(sql, range.since, range.until)) {
    const fires = await readFires(sql, date);
    if (fires.length === 0) continue;
    const etfRows = await readEtfRows(sql, date);
    scan.etfRowsRead += etfRows.length;
    scan.etfRowsWithNull += etfRows.filter(
      (r) => r.ncp === null || r.npp === null,
    ).length;
    const twins = twinKeys(etfRows);

    const candidates: Candidate[] = fires.map((fire) => {
      if (fire.fallback) {
        // Live never had an ETF value for it: it keeps NULL.
        return {
          fire,
          spyNew: fire.spy,
          qqqNew: fire.qqq,
          pick: { spy: null, qqq: null },
        };
      }
      const pick = historyPick(fire.triggerUs, etfRows);
      return {
        fire,
        spyNew: pick.spy?.diff ?? null,
        qqqNew: pick.qqq?.diff ?? null,
        pick,
      };
    });
    scan.firesWithTwin += candidates.filter((c) =>
      [c.pick.spy, c.pick.qqq].some(
        (r) => r !== null && twins.has(`${r.source}|${r.labelUs}`),
      ),
    ).length;
    const kinds = await kindsOf(sql, candidates);

    const spec = RANGES.find((r) => r.holds(date)) ?? RANGES[1];
    const tally = byRange.get(spec.label) ?? {
      label: spec.label,
      first: date,
      last: date,
      fires: 0,
      fallback: 0,
      spy: zeroCounts(),
      qqq: zeroCounts(),
    };
    tally.last = date;
    tally.fires += fires.length;
    tally.fallback += fires.filter((f) => f.fallback).length;
    tally.spy.unchanged += fires.length;
    tally.qqq.unchanged += fires.length;
    byRange.set(spec.label, tally);
    scan.read += fires.length;
    scan.fallback += fires.filter((f) => f.fallback).length;

    for (const [at, kind] of [...kinds].sort(([a], [b]) => a - b)) {
      const c = candidates[at];
      if (c === undefined) throw new Error(`no candidate at ${at}`);
      // A column Postgres calls the same keeps its exact old text, so a write
      // never turns "0" into "0.00".
      const spyNew = kind.spy === 'same' ? c.fire.spy : c.spyNew;
      const qqqNew = kind.qqq === 'same' ? c.fire.qqq : c.qqqNew;
      scan.rows.push({
        id: c.fire.id,
        date,
        spyOld: c.fire.spy,
        spyNew,
        qqqOld: c.fire.qqq,
        qqqNew,
      });
      if (
        [kind.spy, kind.qqq].every((k) => k === 'same' || k === 'floatTail')
      ) {
        scan.floatTailOnly += 1;
      }
      for (const column of COLUMNS) {
        const k = column === 'spy_etf_diff' ? kind.spy : kind.qqq;
        if (k === 'same') continue;
        const counts = column === 'spy_etf_diff' ? tally.spy : tally.qqq;
        counts[k] += 1;
        counts.unchanged -= 1;
        // Two samples a range, column and kind: each range gets its own hand check.
        const taken = scan.samples.filter(
          (s) => s.range === spec.label && s.column === column && s.kind === k,
        ).length;
        if (taken < SAMPLES_PER_KIND) {
          const picked = column === 'spy_etf_diff' ? c.pick.spy : c.pick.qqq;
          scan.samples.push({
            range: spec.label,
            column,
            kind: k,
            id: c.fire.id,
            date,
            triggerUs: c.fire.triggerUs,
            old: column === 'spy_etf_diff' ? c.fire.spy : c.fire.qqq,
            new: column === 'spy_etf_diff' ? spyNew : qqqNew,
            labelUs: picked?.labelUs ?? null,
          });
        }
      }
    }
  }
  scan.ranges = RANGES.flatMap((r) => byRange.get(r.label) ?? []);
  return scan;
}

const zeroParity = (): ColumnParity => ({
  writeTime: { match: 0, floatMatch: 0, unexplained: 0 },
  history: {
    match: 0,
    floatMatch: 0,
    liveNewer: 0,
    historyNewer: 0,
    other: 0,
  },
});

/**
 * The parity report over every fire dated after the cutoff. Reads only. Per
 * fire and column: live's write-time rule (match or unexplained) and the rule
 * for history (match, or how it missed); a fallback fire is its own kind. The
 * matches made only under live's float arithmetic are counted apart. With no
 * non-fallback fire the gate is 'none': nothing was checked.
 */
async function scanParity(
  sql: Sql,
): Promise<{ parity: Parity; unexplained: UnexplainedSample[] }> {
  const parity: Parity = {
    first: null,
    last: null,
    fires: 0,
    fallback: 0,
    spy: zeroParity(),
    qqq: zeroParity(),
    gate: 'pass',
  };
  const unexplained: UnexplainedSample[] = [];
  for (const date of await listDates(sql, addDays(CUTOFF_DATE, 1), null)) {
    const fires = await readFires(sql, date);
    if (fires.length === 0) continue;
    parity.first ??= date;
    parity.last = date;
    parity.fires += fires.length;
    const live = fires.filter((f) => !f.fallback);
    parity.fallback += fires.length - live.length;
    const etfRows = await readEtfRows(sql, date);

    // Four comparisons a fire: each column against the write-time pick, then
    // against the history pick.
    const picks = live.map((fire) => ({
      fire,
      live: writeTimePick(fire.triggerUs, fire.insertedUs, etfRows),
      history: historyPick(fire.triggerUs, etfRows),
    }));
    const comparisons = picks.flatMap((p) => [
      { stored: p.fire.spy, row: p.live.spy },
      { stored: p.fire.qqq, row: p.live.qqq },
      { stored: p.fire.spy, row: p.history.spy },
      { stored: p.fire.qqq, row: p.history.qqq },
    ]);
    const inexact = await inexactMatches(sql, comparisons);

    picks.forEach((p, n) => {
      COLUMNS.forEach((column, c) => {
        const tally = column === 'spy_etf_diff' ? parity.spy : parity.qqq;
        const liveRow = column === 'spy_etf_diff' ? p.live.spy : p.live.qqq;
        const historyRow =
          column === 'spy_etf_diff' ? p.history.spy : p.history.qqq;
        const writeTime = inexact.get(4 * n + c);
        if (writeTime === 'miss') {
          tally.writeTime.unexplained += 1;
          if (unexplained.length < UNEXPLAINED_SAMPLES) {
            unexplained.push({
              column,
              id: p.fire.id,
              date,
              triggerUs: p.fire.triggerUs,
              insertedUs: p.fire.insertedUs,
              stored: column === 'spy_etf_diff' ? p.fire.spy : p.fire.qqq,
              picked:
                liveRow === null
                  ? null
                  : {
                      diff: liveRow.diff,
                      labelUs: liveRow.labelUs,
                      writtenUs: liveRow.writtenUs,
                    },
            });
          }
        } else {
          tally.writeTime.match += 1;
          if (writeTime === 'float') tally.writeTime.floatMatch += 1;
        }
        const history = inexact.get(4 * n + 2 + c);
        if (history === 'miss') {
          tally.history[missKind(historyRow, liveRow)] += 1;
        } else {
          tally.history.match += 1;
          if (history === 'float') tally.history.floatMatch += 1;
        }
      });
    });
  }
  const nonFallback = parity.fires - parity.fallback;
  if (nonFallback === 0) {
    parity.gate = 'none';
  } else {
    parity.gate = COLUMNS.every((column) =>
      gatePasses(
        (column === 'spy_etf_diff' ? parity.spy : parity.qqq).writeTime
          .unexplained,
        nonFallback,
      ),
    )
      ? 'pass'
      : 'fail';
  }
  return { parity, unexplained };
}

/** Refuse an output file that is already there, before any database read. */
function refuseExisting(path: string): void {
  const file = resolve(path);
  if (existsSync(file)) {
    throw new Error(
      `Refusing to overwrite ${file}. Nothing was read or written.`,
    );
  }
}

/**
 * Read the database and write the plan file. Nothing is written to the
 * database. The plan is checked against its own schema before it is written,
 * so an apply can always read what a dry run wrote.
 */
export async function runDryRun(opts: DryRunOptions): Promise<DryRunResult> {
  const now = new Date();
  refuseWindow(now, opts.allowNight);
  const scope: Scope = { date: null, since: opts.since, until: opts.until };
  checkScope(scope);
  refuseExisting(opts.planOut);
  requireUsableDatabase();

  const sql = getDb();
  const repair = await scanRepair(sql, {
    since: scope.since,
    until: scope.until ?? CUTOFF_DATE,
  });
  const { parity, unexplained } = await scanParity(sql);
  // Queries on this URL have succeeded: from here its name may be printed and
  // written, and not before.
  const database = databaseOf(process.env.DATABASE_URL);
  const plan = PlanSchema.parse({
    note: PLAN_NOTE,
    createdAt: now.toISOString(),
    database,
    scope,
    historyLagSeconds: HISTORY_LAG_SECONDS,
    read: repair.read,
    fallback: repair.fallback,
    changed: repair.rows.length,
    floatTailOnly: repair.floatTailOnly,
    etfRowsRead: repair.etfRowsRead,
    etfRowsWithNull: repair.etfRowsWithNull,
    firesWithTwin: repair.firesWithTwin,
    ranges: repair.ranges,
    parity,
    rows: repair.rows,
  } satisfies PlanFile);
  const planFile = writeNewFileAt(opts.planOut, plan);
  return { database, planFile, plan, samples: repair.samples, unexplained };
}

/** Exit status of a dry run: 1 unless its parity gate passed ('fail' or 'none'). */
export function exitCodeOfDryRun(result: {
  plan: { parity: { gate: Parity['gate'] } };
}): 0 | 1 {
  return result.plan.parity.gate === 'pass' ? 0 : 1;
}

// ── The writes ──────────────────────────────────────────────────────────────

/** A planned row's state now: its old values, its new values, neither, or gone. */
type State = 'old' | 'new' | 'other' | 'missing';

/** The arrays the state read and the moves take: id, date, then old and new of both columns. */
function rowArrays(rows: readonly PlanRow[]): unknown[] {
  return [
    rows.map((r) => String(r.id)),
    rows.map((r) => r.date),
    rows.map((r) => r.spyOld),
    rows.map((r) => r.qqqOld),
    rows.map((r) => r.spyNew),
    rows.map((r) => r.qqqNew),
    CUTOFF_DATE,
  ];
}

/** Two NUMERIC columns hold `spy` and `qqq` exactly (NULL matches NULL). */
const holds = (spy: string, qqq: string): string =>
  `f.spy_etf_diff IS NOT DISTINCT FROM ${spy}::numeric AND f.qqq_etf_diff IS NOT DISTINCT FROM ${qqq}::numeric`;

/** The planned fire, matched by id and date, and never one dated after the cutoff. */
const PLANNED_ROW = `f.id = v.id::bigint AND f.date = v.date::date AND f.date <= $7::date`;
const PLAN_UNNEST = `unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
         AS v(id, date, spy_old, qqq_old, spy_new, qqq_new)`;

const STATES_SQL = `SELECT v.id,
       CASE WHEN f.id IS NULL THEN 'missing'
            WHEN ${holds('v.spy_old', 'v.qqq_old')} THEN 'old'
            WHEN ${holds('v.spy_new', 'v.qqq_new')} THEN 'new'
            ELSE 'other' END AS state,
       f.spy_etf_diff::text AS spy_now,
       f.qqq_etf_diff::text AS qqq_now
  FROM ${PLAN_UNNEST}
  LEFT JOIN lottery_finder_fires f ON ${PLANNED_ROW}`;

/**
 * One UPDATE of a batch: each row moves `from` -> `to` only where both columns
 * still hold `from`, and only the two ETF columns are set. The ids it moved come
 * back. One statement, so one transaction.
 */
function moveSql(direction: 'apply' | 'undo'): string {
  const [from, to] = direction === 'apply' ? ['old', 'new'] : ['new', 'old'];
  return `UPDATE lottery_finder_fires AS f
   SET spy_etf_diff = v.spy_${to}::numeric,
       qqq_etf_diff = v.qqq_${to}::numeric
  FROM ${PLAN_UNNEST}
 WHERE ${PLANNED_ROW}
   AND ${holds(`v.spy_${from}`, `v.qqq_${from}`)}
RETURNING f.id::text AS id`;
}

interface StateNow {
  state: State;
  spy: string | null;
  qqq: string | null;
}

/** What each planned row holds now, a page of 5000 at a time (R5). */
async function readStates(
  sql: Sql,
  rows: readonly PlanRow[],
): Promise<Map<number, StateNow>> {
  const states = new Map<number, StateNow>();
  for (const page of chunk(rows, READ_PAGE)) {
    const read = (await withDbRetry(() =>
      sql.query(STATES_SQL, rowArrays(page)),
    )) as Array<{
      id: string;
      state: State;
      spy_now: string | null;
      qqq_now: string | null;
    }>;
    for (const r of read) {
      states.set(intOf(r.id, 'a fire id'), {
        state: r.state,
        spy: r.spy_now,
        qqq: r.qqq_now,
      });
    }
  }
  return states;
}

export interface BatchOutcome {
  /** Moved by this statement. */
  moved: number[];
  /** Not moved, and already holding the values the move would write. */
  already: number[];
  /** Not moved, and holding a third value (or gone). */
  changed: number[];
}

/**
 * One batch: the UPDATE, then the rows it did not move, read again. A retry
 * after a lost answer is safe: a row its first try moved no longer holds `from`
 * and reads as `already`.
 */
async function moveBatch(
  sql: Sql,
  rows: readonly PlanRow[],
  direction: 'apply' | 'undo',
): Promise<BatchOutcome> {
  const moved = (await withDbRetry(() =>
    sql.query(moveSql(direction), rowArrays(rows)),
  )) as Array<{ id: string }>;
  const movedIds = new Set(moved.map((r) => intOf(r.id, 'a fire id')));
  const left = rows.filter((r) => !movedIds.has(r.id));
  const outcome: BatchOutcome = {
    moved: rows.filter((r) => movedIds.has(r.id)).map((r) => r.id),
    already: [],
    changed: [],
  };
  if (left.length === 0) return outcome;
  const target: State = direction === 'apply' ? 'new' : 'old';
  const states = await readStates(sql, left);
  for (const row of left) {
    if (states.get(row.id)?.state === target) outcome.already.push(row.id);
    else outcome.changed.push(row.id);
  }
  return outcome;
}

/** One batch of an apply: each row to its new values only where it holds its old ones. */
export function applyBatch(
  sql: Sql,
  rows: readonly PlanRow[],
): Promise<BatchOutcome> {
  return moveBatch(sql, rows, 'apply');
}

/** Copy the plan to `backupOut` byte for byte; an identical file there is an earlier apply's copy. */
function copyPlan(planPath: string, backupOut: string): string {
  const target = resolve(backupOut);
  const bytes = readFileSync(planPath);
  mkdirSync(dirname(target), { recursive: true });
  try {
    writeFileSync(target, bytes, { flag: 'wx', flush: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (!readFileSync(target).equals(bytes)) {
      throw new Error(
        `Refusing to overwrite ${target}: it is not a copy of ${planPath}. Nothing was written.`,
        { cause: err },
      );
    }
  }
  return target;
}

const listIds = (ids: readonly number[]): string => {
  const head = ids.slice(0, LISTED).join(', ');
  return ids.length > LISTED
    ? `${head}, and ${ids.length - LISTED} more`
    : head;
};

export interface ApplyOptions {
  planFile: string;
  backupOut: string;
  all: boolean;
  allowNight: boolean;
}

export interface ApplyResult {
  database: string;
  backupFile: string;
  planned: number;
  /** Rows that held their new values before this run: an earlier apply wrote them. */
  alreadyDone: number;
  written: number;
  /** Rows a batch did not move that already held their new values (a retried batch). */
  alreadyNew: number;
  changedBySomeoneElse: number[];
  /** UPDATE statements run. */
  batches: number;
}

/**
 * Write what the plan says. Refuses, before writing: a plan for another
 * database, a plan over many dates without `--all`, a plan whose parity gate
 * failed, a backup path holding another file, and a planned row holding
 * neither its old nor its new values. Then the pending rows, 500 to a
 * statement, each statement its own transaction.
 */
export async function runApply(opts: ApplyOptions): Promise<ApplyResult> {
  refuseWindow(new Date(), opts.allowNight);
  const planPath = resolve(opts.planFile);
  const plan = readFileAs(planPath, PlanSchema, 'dry-run plan');
  requireSameDatabase(planPath, plan.database);
  if (!opts.all && coversManyDates(plan.scope)) {
    throw new Error(
      `${planPath} covers more than one date (${scopeLabel(plan.scope)}). To apply every date in it, add --all. Nothing was written.`,
    );
  }
  if (plan.parity.gate === 'fail') {
    throw new Error(
      `${planPath} failed its parity gate: the write-time rule did not reproduce the live fires, so the tool's row selection is wrong. Nothing was written.`,
    );
  }
  if (plan.parity.gate === 'none') {
    throw new Error(
      `${planPath} checked no live fire dated after ${CUTOFF_DATE}, so its parity gate stands on nothing: the tool's row selection was never checked against live. Nothing was written.`,
    );
  }
  const backupFile = copyPlan(planPath, opts.backupOut);

  const sql = getDb();
  const states = await readStates(sql, plan.rows);
  const database = databaseOf(process.env.DATABASE_URL);
  const stray = plan.rows.filter((r) => {
    const state = states.get(r.id)?.state;
    return state !== 'old' && state !== 'new';
  });
  if (stray.length > 0) {
    const shown = stray.slice(0, LISTED).map((r) => {
      const now = states.get(r.id);
      const held =
        now === undefined || now.state === 'missing'
          ? 'is gone (or is not dated as planned)'
          : `holds spy ${now.spy ?? 'NULL'}, qqq ${now.qqq ?? 'NULL'}`;
      return `fire ${r.id} (${r.date}) ${held}; planned old spy ${r.spyOld ?? 'NULL'}, qqq ${r.qqqOld ?? 'NULL'}, new spy ${r.spyNew ?? 'NULL'}, qqq ${r.qqqNew ?? 'NULL'}`;
    });
    const more =
      stray.length > LISTED ? `\n  ... and ${stray.length - LISTED} more` : '';
    throw new Error(
      `${stray.length} planned rows hold neither their old nor their new values: they changed since the dry run. Nothing was written. Dry-run again.\n  ${shown.join('\n  ')}${more}`,
    );
  }
  const pending = plan.rows.filter((r) => states.get(r.id)?.state === 'old');
  const result: ApplyResult = {
    database,
    backupFile,
    planned: plan.rows.length,
    alreadyDone: plan.rows.length - pending.length,
    written: 0,
    alreadyNew: 0,
    changedBySomeoneElse: [],
    batches: 0,
  };
  const batches = chunk(pending, WRITE_CHUNK);
  for (const [k, batch] of batches.entries()) {
    let outcome: BatchOutcome;
    try {
      outcome = await applyBatch(sql, batch);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${why}. The apply stopped at batch ${k + 1} of ${batches.length}, and the batches before it committed: ${result.written} rows, besides the ${result.alreadyDone} done before this run. The failed batch is one statement, so it either wrote nothing or committed whole (its answer, or the read after it, can be what was lost). Run the same command again to resume: it counts whatever was committed as already done. To roll back instead, --undo-file ${backupFile} --apply.`,
        { cause: err },
      );
    }
    result.batches += 1;
    result.written += outcome.moved.length;
    result.alreadyNew += outcome.already.length;
    result.changedBySomeoneElse.push(...outcome.changed);
  }
  return result;
}

export function exitCodeOfApply(result: {
  changedBySomeoneElse: readonly unknown[];
}): 0 | 1 {
  return result.changedBySomeoneElse.length > 0 ? 1 : 0;
}

// ── Undo ────────────────────────────────────────────────────────────────────

export interface UndoOptions {
  file: string;
  apply: boolean;
  allowNight: boolean;
}

export interface UndoResult {
  apply: boolean;
  /** Rows the file holds. */
  rows: number;
  /** Moved back by this run. */
  restored: number;
  /** Already holding their old values: an apply stopped before them. Counted as restored. */
  already: number;
  /** Holding a third value: left alone. */
  changedSince: number[];
  /** The database the file was written for, as it recorded it. */
  database: string;
}

/**
 * Write the file's old values back, 500 rows to a statement, each row only
 * where it holds its new values. Without `apply` it only counts the file. A
 * file written for another database is refused, counting or not.
 */
export async function runUndo(opts: UndoOptions): Promise<UndoResult> {
  refuseWindow(new Date(), opts.allowNight);
  const file = resolve(opts.file);
  const plan = readFileAs(file, PlanSchema, 'plan or backup');
  requireSameDatabase(file, plan.database);
  const result: UndoResult = {
    apply: opts.apply,
    rows: plan.rows.length,
    restored: 0,
    already: 0,
    changedSince: [],
    database: plan.database,
  };
  if (!opts.apply) return result;

  const sql = getDb();
  const batches = chunk(plan.rows, WRITE_CHUNK);
  for (const [k, batch] of batches.entries()) {
    let outcome: BatchOutcome;
    try {
      outcome = await moveBatch(sql, batch, 'undo');
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${why}. The undo stopped at batch ${k + 1} of ${batches.length}, and the batches before it committed: ${result.restored} rows restored. The failed batch is one statement, so it either wrote nothing or committed whole. Run the same command again to finish: rows already holding their old values count as restored.`,
        { cause: err },
      );
    }
    result.restored += outcome.moved.length;
    result.already += outcome.already.length;
    result.changedSince.push(...outcome.changed);
  }
  return result;
}

/**
 * Exit status of an undo: 1 only for a row holding a third value. A row
 * already holding its old values counts as restored, so `restored < rows` is
 * fine (late-snapshot-picks' rule, not the shared one in repair-files.ts).
 */
export function exitCodeOfUndo(result: {
  apply: boolean;
  changedSince: readonly unknown[];
}): 0 | 1 {
  return result.apply && result.changedSince.length > 0 ? 1 : 0;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs {
  since: string | null;
  until: string | null;
  all: boolean;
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

type TextField = 'planOut' | 'planFile' | 'backupOut' | 'undoFile' | 'envFile';
type RuleField = 'since' | 'until' | 'all' | TextField;

export const USAGE = `Usage: npx tsx scripts/repair-fire-etf-diffs.ts (--since D [--until D] | --until D | --all) --plan-out <new file>
       npx tsx scripts/repair-fire-etf-diffs.ts --apply --plan <dry-run file> --backup-out <file> [--all]
       npx tsx scripts/repair-fire-etf-diffs.ts --undo-file <plan or backup> [--apply]

Re-derives lottery_finder_fires.spy_etf_diff and qqq_etf_diff for fires dated
${CUTOFF_DATE} or earlier from the repaired ETF tide rows of flow_data, by the
rule for history: a row counts for a fire once its label is at least
${HISTORY_LAG_SECONDS} s before the trigger, within live's 30 minutes; the
newest such row gives COALESCE(ncp,0) - COALESCE(npp,0), computed in NUMERIC,
and no such row gives NULL. A fallback fire (every macro diff NULL) keeps NULL.
Fires dated after ${CUTOFF_DATE} hold what live saw and are never written. No
other column changes, the takeit_features JSONB included.

Modes:
  dry run   reads the database DATABASE_URL points at (production, in
            .env.local) and writes nothing to it. Writes the plan file: every
            changed fire with the old and new text of both columns (it is also
            the backup), the counts by date range and kind, and the parity
            report over the fires dated after ${CUTOFF_DATE}: live's write-time
            rule must reproduce them (unexplained misses at most 0.5%, on at
            least one live fire, else the exit code is 1 and the plan cannot be
            applied), and the rule for history is measured against them.
  --apply   copies the plan to --backup-out (a file already there must be that
            copy: a resumed apply), refuses unless every planned fire holds its
            old or its new values, then writes the pending ones 500 to a
            statement, each its own transaction and each row only where it
            still holds its old values. A database error stops it after saying
            how many statements committed: the same command resumes. A plan
            over more than one date needs --all.
  --undo-file  with --apply, writes the old values back the same way, each row
            only where it holds the new values; a row already holding its old
            values counts as restored. Without --apply it only counts.

Runs only when the crons and Neon are quiet: it refuses 08:15-15:30 CT on a
weekday and 18:00-05:00 CT, unless --allow-night is given.

Options:
  --since <D>        first fire date, YYYY-MM-DD
  --until <D>        last fire date, YYYY-MM-DD (${CUTOFF_DATE} at the latest)
  --all              every fire date through ${CUTOFF_DATE} (a dry run), or the
                     confirmation that an apply may write a plan over many dates
  --plan-out <f>     where the dry run writes the plan (never overwrites)
  --plan <f>         the dry-run plan to carry out
  --apply            write: with --plan and --backup-out, or with --undo-file
  --backup-out <f>   where --apply copies the plan
  --undo-file <f>    restore the old values a plan or its copy holds
  --allow-night      run 18:00-05:00 CT too, for an owner-approved overnight run
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

/** The flags each mode needs and refuses, by field. */
const MODE_RULES: Record<Mode, { needs: RuleField[]; refuses: RuleField[] }> = {
  'dry-run': { needs: ['planOut'], refuses: ['planFile', 'backupOut'] },
  apply: {
    needs: ['planFile', 'backupOut'],
    refuses: ['since', 'until', 'planOut'],
  },
  undo: {
    needs: ['undoFile'],
    refuses: ['since', 'until', 'all', 'planOut', 'planFile', 'backupOut'],
  },
};

const FLAG_OF: Record<RuleField, string> = {
  since: '--since',
  until: '--until',
  all: '--all',
  planOut: '--plan-out',
  planFile: '--plan',
  backupOut: '--backup-out',
  undoFile: '--undo-file',
  envFile: '--env-file',
};

export function modeOf(args: CliArgs): Mode {
  if (args.undoFile != null) return 'undo';
  return args.apply ? 'apply' : 'dry-run';
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    since: null,
    until: null,
    all: false,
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
    } else if (flag === '--since') {
      args.since = checkDate(flag, next);
      i += 1;
    } else if (flag === '--until') {
      args.until = checkDate(flag, next);
      i += 1;
    } else if (flag === '--all') args.all = true;
    else if (flag === '--apply') args.apply = true;
    else if (flag === '--allow-night') args.allowNight = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`unknown argument ${flag}. Try --help.`);
  }
  if (args.help) return args;

  const mode = modeOf(args);
  const given = (field: RuleField): boolean =>
    field === 'all' ? args.all : args[field] != null;
  for (const field of MODE_RULES[mode].needs) {
    if (!given(field)) {
      throw new Error(`${mode} needs ${FLAG_OF[field]}. Try --help.`);
    }
  }
  for (const field of MODE_RULES[mode].refuses) {
    if (given(field)) {
      throw new Error(
        `${FLAG_OF[field]} does not go with ${mode}. Try --help.`,
      );
    }
  }
  if (mode === 'dry-run') {
    const ranged = args.since != null || args.until != null;
    if (args.all && ranged) {
      throw new Error(
        `--all covers every date through ${CUTOFF_DATE}: it does not go with --since or --until. Try --help.`,
      );
    }
    if (!args.all && !ranged) {
      throw new Error(
        'A dry run needs --since, --until or --all: the fire dates to cover. Try --help.',
      );
    }
    checkScope(args);
  }
  return args;
}

// ── The reports ─────────────────────────────────────────────────────────────

const shown = (cell: string | null): string => cell ?? 'NULL';
const isoOf = (us: number): string =>
  new Date(Math.floor(us / 1000)).toISOString();
const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? '' : 's'}`;
const percent = (part: number, whole: number): string =>
  whole === 0 ? 'n/a' : `${((100 * part) / whole).toFixed(1)}%`;

/** A column's counts: the real changes and the unchanged, then the float tails apart. */
function countsLine(column: Column, counts: KindCounts): string {
  const real = KINDS.filter((k) => k !== 'floatTail' && counts[k] > 0).map(
    (k) => `${KIND_LABEL[k]} ${counts[k]}`,
  );
  const unchanged = `unchanged ${counts.unchanged}`;
  const tails =
    counts.floatTail > 0 ? `; ${KIND_LABEL.floatTail} ${counts.floatTail}` : '';
  return `    ${column}: ${[...real, unchanged].join(', ')}${tails}`;
}

const GATE_SAYS: Record<Parity['gate'], string> = {
  pass: 'PASS',
  fail: "FAIL: do not apply this plan; the tool's row selection does not reproduce live",
  none: 'NONE: no live fire was there to check, so nothing was checked; an apply refuses this plan',
};

function sampleLine(s: Sample): string {
  const from =
    s.labelUs === null
      ? 'no row counts'
      : `from the row labelled ${isoOf(s.labelUs)}`;
  return `    fire ${s.id} (${s.date}, trigger ${isoOf(s.triggerUs)}): ${shown(s.old)} -> ${shown(s.new)}, ${from}`;
}

function unexplainedLine(u: UnexplainedSample): string {
  const gives =
    u.picked === null
      ? 'NULL (no row)'
      : `${u.picked.diff} (row labelled ${isoOf(u.picked.labelUs)}, written ${isoOf(u.picked.writtenUs)})`;
  return `      fire ${u.id} (${u.date}) ${u.column}: stored ${shown(u.stored)}, the write-time rule gives ${gives}`;
}

function parityLines(result: DryRunResult): string[] {
  const { parity } = result.plan;
  if (parity.fires === 0) {
    return [
      `Parity: no fires dated after ${CUTOFF_DATE} to check against.`,
      `    Gate: ${GATE_SAYS[parity.gate]}`,
    ];
  }
  const nonFallback = parity.fires - parity.fallback;
  const column = (c: Column): ColumnParity =>
    c === 'spy_etf_diff' ? parity.spy : parity.qqq;
  const lines = [
    `Parity on the ${parity.fires} fires dated ${parity.first ?? '?'} to ${parity.last ?? '?'} (${parity.fallback} fallback), which this tool never writes:`,
    "  The write-time rule (live's window, rows written by the fire's insert), the tool's self-check:",
    ...COLUMNS.map((c) => {
      const w = column(c).writeTime;
      return `    ${c}: ${w.match} match (${w.floatMatch} of them only under live's float arithmetic), ${parity.fallback} fallback, ${w.unexplained} unexplained`;
    }),
    `    Gate (unexplained at most 0.5% of the ${nonFallback} non-fallback fires): ${GATE_SAYS[parity.gate]}`,
  ];
  if (result.unexplained.length > 0) {
    lines.push(
      `    Unexplained (up to ${UNEXPLAINED_SAMPLES}):`,
      ...result.unexplained.map(unexplainedLine),
    );
  }
  lines.push(
    `  The rule for history (label at least ${HISTORY_LAG_SECONDS} s before the trigger), the calibration (88.7% measured on 2026-12-17):`,
    ...COLUMNS.map((c) => {
      const h = column(c).history;
      return `    ${c}: ${h.match} of ${parity.fires} match (${percent(h.match, parity.fires)}; ${h.floatMatch} only under live's float arithmetic); misses: live saw a newer row ${h.liveNewer}, the rule picked a newer row than live ${h.historyNewer}, fallback ${parity.fallback}, other ${h.other}`;
    }),
  );
  return lines;
}

export function formatDryRun(result: DryRunResult): string {
  const { plan } = result;
  const lines = [
    `Read ${plan.read} fires dated ${scopeDates(plan.scope)} (scope ${scopeLabel(plan.scope)}): ${plan.changed} to write (${plan.floatTailOnly} of them only drop a float tail), ${plural(plan.fallback, 'fallback fire')} left NULL.`,
    `ETF rows read: ${plan.etfRowsRead}, ${plan.etfRowsWithNull} of them with a NULL ncp or npp (counted as 0, as live does).`,
    `Fires whose picked row had another row with its label: ${plan.firesWithTwin} (the newest flow_data id was taken).`,
    '',
    `By date range and kind (the rule for history: a row counts once its label is at least ${HISTORY_LAG_SECONDS} s before the trigger, within ${WINDOW_MINUTES} minutes):`,
  ];
  for (const r of plan.ranges) {
    lines.push(
      `  ${r.label} (${r.first} to ${r.last}): ${r.fires} fires, ${r.fallback} fallback`,
      countsLine('spy_etf_diff', r.spy),
      countsLine('qqq_etf_diff', r.qqq),
    );
  }
  if (plan.rows.length === 0) {
    lines.push(
      '',
      'Nothing to write: every fire in scope already holds the values the rule gives.',
    );
  } else {
    lines.push(
      '',
      'Samples for the hand check (two a date range, kind and column):',
    );
    for (const range of plan.ranges) {
      for (const column of COLUMNS) {
        for (const kind of KINDS) {
          const picked = result.samples.filter(
            (s) =>
              s.range === range.label && s.column === column && s.kind === kind,
          );
          if (picked.length === 0) continue;
          lines.push(
            `  ${range.label}, ${column} ${KIND_LABEL[kind]}:`,
            ...picked.map(sampleLine),
          );
        }
      }
    }
  }
  lines.push('', ...parityLines(result), '', `Plan file: ${result.planFile}`);
  return lines.join('\n');
}

export function formatApply(result: ApplyResult): string {
  const lines: string[] = [];
  if (result.written === 0 && result.changedBySomeoneElse.length === 0) {
    lines.push(
      'Nothing left to write: every planned row already holds its new values.',
    );
  } else {
    lines.push(
      `Planned ${result.planned} rows: ${result.alreadyDone} already held their new values (an earlier apply), ${result.written} written now in ${result.batches} ${result.batches === 1 ? 'batch' : 'batches'}.`,
    );
  }
  if (result.alreadyNew > 0) {
    lines.push(
      `${result.alreadyNew} rows a batch did not move already held their new values (a retried batch whose first try committed).`,
    );
  }
  if (result.changedBySomeoneElse.length > 0) {
    lines.push(
      `Changed by someone else, not written (${result.changedBySomeoneElse.length}): ${listIds(result.changedBySomeoneElse)}`,
    );
  }
  lines.push(
    `Backup: ${result.backupFile}`,
    'Dry-run again to confirm: it should find 0 to write.',
  );
  return lines.join('\n');
}

export function formatUndo(result: UndoResult): string {
  if (!result.apply) {
    return `The file holds ${result.rows} rows. Add --apply to restore their old values, each only where it still holds the new ones.`;
  }
  const lines = [
    `Restored ${result.restored} of ${result.rows} rows; ${result.already} already held their old values (counted as restored).`,
  ];
  if (result.changedSince.length > 0) {
    lines.push(
      `Left alone, holding a third value (${result.changedSince.length}): ${listIds(result.changedSince)}`,
    );
  }
  return lines.join('\n');
}
