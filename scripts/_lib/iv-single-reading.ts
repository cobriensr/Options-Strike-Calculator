/**
 * Clear the IV features of the days whose `iv_monitor` table holds one reading
 * (plan docs/superpowers/plans/2026-12-28-uw-iv-capture.md, Task 2). The command
 * line is scripts/repair-iv-single-reading.ts.
 *
 * Why: `scripts/backfill-iv-monitor.mjs` stored one 9:31 ET reading for a day,
 * and the build read it as the whole day: `iv_range` 0 and `iv_spike_count` 0,
 * which is false. `engineerMonitorFeatures` no longer takes the whole-day values
 * from one reading, but the upsert keeps a stored value over an unset one
 * (`COALESCE`), so the old values stay until something clears them.
 *
 * A `training_features` date is cleared when `iv_monitor` holds exactly one row
 * for it and one of nine columns is set: the six taken from `iv_monitor`, and
 * the three `iv_ts_*` that `addVolSurfaceFeatures` computed from its first
 * reading. A date with two or more rows that do not cover the session
 * (`coversSession`) and has a whole-day value stored is listed as partial and
 * never changed: the owner decides about those.
 *
 * A dry run writes a plan file. Applying it writes a backup of the old values
 * and then one UPDATE, and an undo writes them back. The values are text from
 * the SELECT to the files and back, so the DECIMAL(8,4) columns return exactly.
 * `iv_monitor` is only read.
 */

import { resolve } from 'node:path';

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { z } from 'zod';

import { coversSession } from '../../api/_lib/build-features-monitor.js';
import { getDb } from '../../api/_lib/db.js';
import {
  databaseOf,
  requireSameDatabase,
  requireUsableDatabase,
} from './db-host.js';
import { DateText, readFileAs, writeNewFile } from './repair-files.js';

type Sql = NeonQueryFunction<false, false>;

const BACKUP_DIR = 'docs/tmp/iv-single-reading';
/** About 28 are expected. Far more means `iv_monitor` is not what this assumes. */
const MAX_ONE_READING_DAYS = 35;
const COMMAND = 'npx tsx scripts/repair-iv-single-reading.ts';

/** The nine columns the repair clears and their types (migrations #26, #33). */
const COLUMN_TYPES = {
  iv_open: 'numeric',
  iv_max: 'numeric',
  iv_range: 'numeric',
  iv_crush_rate: 'numeric',
  iv_spike_count: 'integer',
  iv_at_t2: 'numeric',
  iv_ts_spread: 'numeric',
  iv_ts_contango: 'boolean',
  iv_ts_slope_0d_30d: 'numeric',
} as const;
type IvColumn = keyof typeof COLUMN_TYPES;
const COLUMNS = Object.keys(COLUMN_TYPES) as IvColumn[];

/** The four of them that speak for the whole day. */
const WHOLE_DAY: readonly IvColumn[] = [
  'iv_max',
  'iv_range',
  'iv_crush_rate',
  'iv_spike_count',
];

/** A date, how many `iv_monitor` rows it has, and its stored values as text. */
export type IvDay = { date: string; readings: number } & Record<
  IvColumn,
  string | null
>;

// ── The database ────────────────────────────────────────────────────────────

export async function findOneReadingDays(
  sql: Sql,
): Promise<{ oneReading: IvDay[]; partial: IvDay[] }> {
  const stored = (await sql.query(
    `SELECT TO_CHAR(tf.date, 'YYYY-MM-DD') AS date, m.readings,
            ${COLUMNS.map((c) => `tf.${c}::text AS ${c}`).join(', ')}
       FROM training_features AS tf
       JOIN (SELECT date, count(*)::int AS readings
               FROM iv_monitor GROUP BY date) AS m ON m.date = tf.date
      WHERE ${COLUMNS.map((c) => `tf.${c} IS NOT NULL`).join(' OR ')}
      ORDER BY tf.date`,
  )) as IvDay[];

  const several = stored.filter(
    (day) => day.readings > 1 && WHOLE_DAY.some((c) => day[c] != null),
  );
  // Every row is a reading with a volatility: the column is NOT NULL (#25).
  const rows = (await sql`
    SELECT TO_CHAR(date, 'YYYY-MM-DD') AS date, timestamp
    FROM iv_monitor
    WHERE date = ANY(${several.map((day) => day.date)}::date[])
  `) as { date: string; timestamp: string | Date }[];

  return {
    oneReading: stored.filter((day) => day.readings === 1),
    partial: several.filter(
      (day) =>
        !coversSession(
          rows.filter((row) => row.date === day.date),
          day.date,
        ),
    ),
  };
}

/**
 * One UPDATE over `days`, each row joined to its old values through `unnest`.
 * It is one statement, so all of it happens or none. The dates it wrote.
 */
async function updateDays(
  sql: Sql,
  days: readonly IvDay[],
  set: string[],
  where: string[],
): Promise<string[]> {
  const arrays = COLUMNS.map((_, i) => `$${i + 2}::text[]`).join(', ');
  const rows = (await sql.query(
    `UPDATE training_features AS tf
        SET ${set.join(', ')}
       FROM unnest($1::date[], ${arrays}) AS o(date, ${COLUMNS.join(', ')})
      WHERE tf.date = o.date AND ${where.join(' AND ')}
      RETURNING TO_CHAR(tf.date, 'YYYY-MM-DD') AS date`,
    [
      days.map((day) => day.date),
      ...COLUMNS.map((c) => days.map((day) => day[c])),
    ],
  )) as { date: string }[];
  return rows.map((row) => row.date);
}

/** The dates of `days` that are not among `written`, in the order of `days`. */
function notWritten(days: readonly IvDay[], written: string[]): string[] {
  return days.map((day) => day.date).filter((date) => !written.includes(date));
}

/**
 * Set the nine columns to NULL, a date only while it still has one reading and
 * holds exactly the values the dry run read. The others are `changed`.
 */
export async function clearIvDays(
  sql: Sql,
  days: readonly IvDay[],
): Promise<{ cleared: string[]; changed: string[] }> {
  const cleared = await updateDays(
    sql,
    days,
    COLUMNS.map((c) => `${c} = NULL`),
    [
      '(SELECT count(*) FROM iv_monitor AS m WHERE m.date = tf.date) = 1',
      ...COLUMNS.map(
        (c) => `tf.${c} IS NOT DISTINCT FROM o.${c}::${COLUMN_TYPES[c]}`,
      ),
    ],
  );
  return { cleared, changed: notWritten(days, cleared) };
}

/** Write the old values back, a date only while all nine columns are NULL. */
async function restoreIvDays(
  sql: Sql,
  days: readonly IvDay[],
): Promise<{ restored: string[]; leftAlone: string[] }> {
  const restored = await updateDays(
    sql,
    days,
    COLUMNS.map((c) => `${c} = o.${c}::${COLUMN_TYPES[c]}`),
    COLUMNS.map((c) => `tf.${c} IS NULL`),
  );
  return { restored, leftAlone: notWritten(days, restored) };
}

// ── Plan and backup files ───────────────────────────────────────────────────

const StoredValue = z.string().nullable();
const DaySchema = z.strictObject({
  date: DateText,
  readings: z.number().int(),
  ...(Object.fromEntries(COLUMNS.map((c) => [c, StoredValue])) as Record<
    IvColumn,
    typeof StoredValue
  >),
});
const PlanSchema = z.strictObject({
  database: z.string(),
  oneReading: z.array(DaySchema),
  partial: z.array(DaySchema),
});
const BackupSchema = z.strictObject({
  database: z.string(),
  days: z.array(DaySchema),
});

// ── The three runs ──────────────────────────────────────────────────────────

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export interface DryRun {
  database: string;
  oneReading: IvDay[];
  partial: IvDay[];
  planFile: string;
}

/** Read the days and write the plan file. */
export async function dryRun(): Promise<DryRun> {
  requireUsableDatabase();
  const found = await findOneReadingDays(getDb());
  // A query on the URL has succeeded, so its name can be written and printed.
  const database = databaseOf(process.env.DATABASE_URL);
  const planFile = writeNewFile(
    BACKUP_DIR,
    'dry-run',
    'all',
    { database, ...found },
    new Date(),
  );
  return { database, ...found, planFile };
}

export interface ApplyRun {
  database: string;
  apply: boolean;
  /** The one-reading dates the plan lists. */
  dates: number;
  cleared: string[];
  changed: string[];
  backupFile: string | null;
}

/** Check a plan file and, with `apply`, back up its values and clear them. */
export async function applyPlan(
  file: string,
  apply: boolean,
): Promise<ApplyRun> {
  const path = resolve(file);
  const plan = readFileAs(path, PlanSchema, 'plan');
  requireSameDatabase(path, plan.database);
  const days = plan.oneReading;
  if (days.length > MAX_ONE_READING_DAYS) {
    throw new Error(
      `${path} lists ${days.length} one-reading dates, more than ${MAX_ONE_READING_DAYS}: check iv_monitor before clearing that many. Nothing was written.`,
    );
  }
  const run: ApplyRun = {
    database: plan.database,
    apply,
    dates: days.length,
    cleared: [],
    changed: [],
    backupFile: null,
  };
  if (!apply || days.length === 0) return run;

  let backupFile: string;
  try {
    backupFile = writeNewFile(
      BACKUP_DIR,
      'backup',
      'all',
      { database: plan.database, days },
      new Date(),
    );
  } catch (err) {
    throw new Error(
      `The backup could not be written, so nothing was cleared: ${messageOf(err)}`,
      { cause: err },
    );
  }
  // Named before the write: an interrupted run prints no report.
  process.stderr.write(`backup written: ${backupFile}\n`);
  try {
    return { ...run, ...(await clearIvDays(getDb(), days)), backupFile };
  } catch (err) {
    throw new Error(
      `The UPDATE failed: ${messageOf(err)}. It is one statement, so it cleared every date or none; a dry run shows which. The old values are in ${backupFile}`,
      { cause: err },
    );
  }
}

export interface UndoRun {
  database: string;
  apply: boolean;
  rows: number;
  restored: number;
  changedSince: string[];
}

/** Check a backup file and, with `apply`, write its values back. */
export async function undoBackup(
  file: string,
  apply: boolean,
): Promise<UndoRun> {
  const path = resolve(file);
  const backup = readFileAs(path, BackupSchema, 'backup');
  requireSameDatabase(path, backup.database);
  const run: UndoRun = {
    database: backup.database,
    apply,
    rows: backup.days.length,
    restored: 0,
    changedSince: [],
  };
  if (!apply) return run;
  try {
    const { restored, leftAlone } = await restoreIvDays(getDb(), backup.days);
    return { ...run, restored: restored.length, changedSince: leftAlone };
  } catch (err) {
    throw new Error(
      `The UPDATE failed: ${messageOf(err)}. It is one statement, so it restored every date or none. Run the same command again.`,
      { cause: err },
    );
  }
}

// ── Reports ─────────────────────────────────────────────────────────────────

/** A day's stored values, `column value` each, for the check by hand. */
const valuesOf = (day: IvDay): string =>
  COLUMNS.filter((c) => day[c] != null)
    .map((c) => `${c} ${day[c]}`)
    .join(', ');

export function formatDryRun(run: DryRun): string {
  const lines = [
    `Days with one iv_monitor reading and IV values to clear: ${run.oneReading.length}`,
    ...run.oneReading.map((day) => `  ${day.date}: ${valuesOf(day)}`),
    `Partial days (two or more readings that do not cover the session, with a whole-day value stored; never changed): ${run.partial.length}`,
    ...run.partial.map(
      (day) => `  ${day.date} (${day.readings} readings): ${valuesOf(day)}`,
    ),
    `Plan file: ${run.planFile}`,
  ];
  if (run.oneReading.length > MAX_ONE_READING_DAYS) {
    lines.push(
      `More than ${MAX_ONE_READING_DAYS} one-reading days: an apply refuses this plan. Check iv_monitor first.`,
    );
  } else if (run.oneReading.length > 0) {
    lines.push(`To clear them: ${COMMAND} --apply --plan "${run.planFile}"`);
  }
  return lines.join('\n');
}

export function formatApply(run: ApplyRun): string {
  if (run.dates === 0) {
    return 'The plan lists no date to clear. Nothing was written.';
  }
  if (!run.apply) {
    return `The plan lists ${run.dates} date(s). Add --apply to clear them.`;
  }
  const lines = [`Cleared ${run.cleared.length} of ${run.dates} dates.`];
  if (run.changed.length > 0) {
    lines.push(
      `Left alone, changed since the dry run: ${run.changed.join(', ')}`,
    );
  }
  lines.push(
    `Backup: ${run.backupFile}`,
    `To undo: ${COMMAND} --undo-file "${run.backupFile}" --apply`,
  );
  return lines.join('\n');
}

export function formatUndo(run: UndoRun): string {
  if (!run.apply) {
    return `The backup holds ${run.rows} date(s). Add --apply to restore them, each only where all nine columns are still NULL.`;
  }
  const lines = [`Restored ${run.restored} of ${run.rows} dates.`];
  if (run.changedSince.length > 0) {
    lines.push(`Left alone, no longer blank: ${run.changedSince.join(', ')}`);
  }
  return lines.join('\n');
}

/** 1 when the apply left a date alone. */
export function exitCodeOfApply(run: ApplyRun): 0 | 1 {
  return run.changed.length > 0 ? 1 : 0;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export const USAGE = `Usage: ${COMMAND} [--env-file F]
       ${COMMAND} --plan <dry-run file> [--apply]
       ${COMMAND} --undo-file <backup> [--apply]

Clears the nine IV columns of training_features for the days whose iv_monitor
table holds one reading. With no arguments it is a dry run: it reads the database
DATABASE_URL points at (production, in .env.local), writes nothing to it, lists
each date with its stored values and writes a plan file under ${BACKUP_DIR}/.

  --plan <f>       a dry-run file: check it, or with --apply clear its dates
  --apply          write: with --plan clear the dates, with --undo-file restore
  --undo-file <f>  a backup of an apply: with --apply write its values back, only
                   where all nine columns are still NULL
  --env-file <p>   .env.local to load (default: the nearest one up the tree)
  --help, -h       print this and exit

Do not apply before both feature readers use the live IV feed (plan Task 11):
until then a rebuild writes some of the values back.`;

export interface CliArgs {
  apply: boolean;
  planFile: string | null;
  undoFile: string | null;
  envFile: string | null;
  help: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    apply: false,
    planFile: null,
    undoFile: null,
    envFile: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') {
      args.help = true;
    } else if (flag === '--apply') {
      args.apply = true;
    } else if (
      flag === '--plan' ||
      flag === '--undo-file' ||
      flag === '--env-file'
    ) {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) {
        throw new Error(`${flag} needs a value`);
      }
      if (flag === '--plan') args.planFile = value;
      else if (flag === '--undo-file') args.undoFile = value;
      else args.envFile = value;
      i += 1;
    } else {
      throw new Error(`unknown argument ${flag ?? ''}. Try --help.`);
    }
  }
  if (args.help) return args;
  if (args.planFile != null && args.undoFile != null) {
    throw new Error('--undo-file restores a backup: it contradicts --plan');
  }
  if (args.apply && args.planFile == null && args.undoFile == null) {
    throw new Error('--apply needs --plan or --undo-file');
  }
  return args;
}
