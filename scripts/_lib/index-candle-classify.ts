/**
 * The `source` classification of the index-candle history tools
 * (scripts/index-candle-history.ts `classify`; spec docs/superpowers/specs/
 * 2026-12-05-index-candles-schwab-design.md, Phase 8; plan docs/superpowers/
 * plans/2026-12-08-index-candles-history.md, Task 7). A regular (`r`) bar stored
 * before migration #216 has a NULL `source`. After H1 and H2 have rewritten the
 * days they cover, what is left is labelled, so H4 can pick the `etf_fit` rows
 * to clip:
 *
 *   etf_fit    a row a committed repair or refit manifest inserted (the ids in
 *              the main checkout's docs/tmp/spx-candle-repair/, through H2's
 *              `insertedIdsOf`), or one the 11-06 summer backfill wrote
 *              (`created_at` inside `SUMMER_BACKFILL_WINDOW`, half-open).
 *   etf_live   every other one: the old live cron's own bar.
 *
 *   classifyRows   the rule, pure.
 *   runClassify    the command: the guards, then per day the rows, the dry-run
 *                  counts or, with `apply`, the backup, the labelling and the
 *                  commit.
 *
 * It changes no price, only `source`, so it is not in the revision log: its
 * backup and its manifest (kind `classify`, listing the ids it gave each class)
 * are its record, and `undo` sets those rows back to NULL, each only while it
 * still holds the class the run gave it (`undoClassify`, in the history
 * module). `changed-days` does not list it: nothing a rebuild reads changed.
 *
 * What a day does (the order is Task 3's, in index-candle-history.ts): every
 * backup file, then the manifest (`committed: false`), then the labelling, then
 * `commitManifest`. A backup that does not read back stops the day before any
 * write; a rejected write leaves the manifest uncommitted and the day failed. A
 * day's labelling is one transaction of statements of up to 500 rows, so a
 * rejected statement leaves the day as it was. It labels a row only while its
 * `source` is still NULL, so a re-run changes nothing, and a row another writer
 * gave a source in between is kept.
 *
 * The scope is the `r` rows with a NULL `source` on dates before the switch
 * floor, symbol by symbol. A day with nothing to label gets no backup and no
 * manifest. The command calls neither UW nor Schwab, so a dry run has no clock
 * guard; `apply` is refused 08:15-15:30 CT on a weekday, before the run and
 * again before each day, and no date on or after the switch floor is touched
 * (nothing at all without a floor).
 */

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NeonQueryFunction } from '@neondatabase/serverless';

import { withDbRetry } from '../../api/_lib/db.js';
import type { StoredSymbol } from '../../api/_lib/index-bar-rules.js';
import {
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  readSwitchFloor,
} from '../../api/_lib/index-candles-write.js';
import { EXIT_FAILED, EXIT_OK, WRITE_BATCH, chunk } from './backfill-cli.mjs';
import { backupDirFromGit } from './backup-dir-from-git.mjs';
import { insertedIdsOf } from './index-candle-h2.js';
import {
  backupIndexDay,
  canonicalMinute,
  checkDates,
  commitManifest,
  historyBackupDir,
  historyGuard,
  runLog,
  stoppedResult,
  strandedLines,
  strandedRuns,
  type ClassifyFields,
  type CommandResult,
  type EmitLines,
} from './index-candle-history.js';
import { SUMMER_BACKFILL_WINDOW } from './index-candle-refit.mjs';

type Sql = NeonQueryFunction<false, false>;

/** What the classification gives a row. */
export type ClassifiedSource = 'etf_fit' | 'etf_live';

/** The classes, in the order they are printed. */
const CLASSES: readonly ClassifiedSource[] = ['etf_fit', 'etf_live'];

/** This module's folder, where git is asked for the main checkout. */
const HERE = dirname(fileURLToPath(import.meta.url));

const SUMMER_FROM_MS = Date.parse(SUMMER_BACKFILL_WINDOW.from);
const SUMMER_TO_MS = Date.parse(SUMMER_BACKFILL_WINDOW.to);

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

// ── The rule ───────────────────────────────────────────────

/**
 * The class of each row, by id: `etf_fit` for a row in `insertedIds` (what the
 * committed repair and refit manifests inserted) or one whose `createdAt` (ISO)
 * is inside the summer backfill's minute, `[from, to)` of
 * `SUMMER_BACKFILL_WINDOW`; `etf_live` for any other. Throws, naming the row,
 * on a `createdAt` that is not a time: a guess would label it live.
 */
export function classifyRows(
  rows: ReadonlyArray<{ id: number; createdAt: string }>,
  insertedIds: ReadonlySet<number>,
): Map<number, ClassifiedSource> {
  const classes = new Map<number, ClassifiedSource>();
  for (const { id, createdAt } of rows) {
    const created = Date.parse(createdAt);
    if (Number.isNaN(created)) {
      throw new Error(
        `row ${id} has created_at ${JSON.stringify(createdAt)}, not a time`,
      );
    }
    const summer = created >= SUMMER_FROM_MS && created < SUMMER_TO_MS;
    classes.set(id, insertedIds.has(id) || summer ? 'etf_fit' : 'etf_live');
  }
  return classes;
}

// ── The reads and the write ────────────────────────────────

/** The dates before `floor` with a regular row whose `source` is NULL, oldest first. */
async function classifyDays(
  sql: Sql,
  symbol: StoredSymbol,
  floor: string,
): Promise<string[]> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT date::text AS date
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND market_time = 'r'
        AND source IS NULL
        AND date < ${floor}::date
      GROUP BY date
      ORDER BY date
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as { date: string }[];
  return rows.map((r) => r.date);
}

/** A regular row with a NULL `source`: its id, its minute (ISO) and when it was written (ISO, to the microsecond). */
interface NullRow {
  id: number;
  timestamp: string;
  createdAt: string;
}

/** The day's regular rows with a NULL `source`, oldest first. */
async function readNullRows(
  sql: Sql,
  symbol: StoredSymbol,
  date: string,
): Promise<NullRow[]> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT id,
             to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND date = ${date}::date
        AND market_time = 'r'
        AND source IS NULL
      ORDER BY timestamp
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as { id: number; timestamp: string; created_at: string }[];
  return rows.map((r) => ({
    id: r.id,
    timestamp: r.timestamp,
    createdAt: r.created_at,
  }));
}

type Counts = Record<ClassifiedSource, number>;

const noCounts = (): Counts => ({ etf_fit: 0, etf_live: 0 });

/**
 * Give each row its class, only while its `source` is still NULL, in
 * statements of up to `WRITE_BATCH` rows run as one transaction: a rejected
 * statement leaves every row as it was. The ids go in as `int[]`: the column is
 * an int4. Returns how many rows each class took, counted from the rows the
 * statements returned. A row that is no longer NULL (another writer gave it a
 * source after the day was read) is kept and not counted. `withDbRetry` replays
 * the transaction when a commit's response is lost, and the replay finds no
 * NULL row left, so the count then falls short of the plan's: the rows are
 * right, and the line shows both.
 */
async function labelRows(
  sql: Sql,
  labelled: ReadonlyMap<number, ClassifiedSource>,
): Promise<Counts> {
  const results = (await withDbRetry(
    () =>
      sql.transaction(
        chunk([...labelled], WRITE_BATCH).map(
          (batch) => sql`
            UPDATE index_candles_1m SET source = v.source
            FROM unnest(
              ${batch.map(([id]) => id)}::int[],
              ${batch.map(([, source]) => source)}::text[]
            ) AS v(id, source)
            WHERE index_candles_1m.id = v.id
              AND index_candles_1m.source IS NULL
            RETURNING index_candles_1m.source
          `,
        ),
      ),
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as { source: ClassifiedSource }[][];
  const counts = noCounts();
  for (const row of results.flat()) counts[row.source]++;
  return counts;
}

// ── What the command prints ────────────────────────────────

/** The ids of each class, smallest first. */
function idsByClass(
  labelled: ReadonlyMap<number, ClassifiedSource>,
): Record<ClassifiedSource, number[]> {
  const byClass: Record<ClassifiedSource, number[]> = {
    etf_fit: [],
    etf_live: [],
  };
  for (const [id, source] of labelled) byClass[source].push(id);
  for (const ids of Object.values(byClass)) ids.sort((a, b) => a - b);
  return byClass;
}

const sampleText = (ids: readonly number[]): string =>
  ids.length === 0 ? '' : ` (sample ids ${ids.slice(0, 2).join(', ')})`;

/** `etf_fit 3 (sample ids 1, 2), etf_live 2 (sample ids 4, 5)`: the plan of a day. */
const planText = (byClass: Record<ClassifiedSource, number[]>): string =>
  CLASSES.map((c) => `${c} ${byClass[c].length}${sampleText(byClass[c])}`).join(
    ', ',
  );

/** `etf_fit 3, etf_live 2`. */
const countsText = (counts: Counts): string =>
  CLASSES.map((c) => `${c} ${counts[c]}`).join(', ');

const sum = (counts: Counts): number => counts.etf_fit + counts.etf_live;

// ── The command ────────────────────────────────────────────

type DayStatus = 'would-label' | 'labelled' | 'unchanged' | 'failed';

interface DayResult {
  status: DayStatus;
  lines: string[];
  /** Rows per class: the plan in a dry run, what the write returned with `apply`. */
  counts: Counts;
  /** Rows the day planned that the write did not take (a row given a source after the day was read); 0 unless a day was labelled. */
  short: number;
}

interface DayInput {
  sql: Sql;
  symbol: StoredSymbol;
  day: string;
  insertedIds: ReadonlySet<number>;
  apply: boolean;
}

const failed = (lines: string[]): DayResult => ({
  status: 'failed',
  lines,
  counts: noCounts(),
  short: 0,
});

/** Classify one day and, with `apply`, back it up, label it and commit. Never rejects. */
async function runDay(input: DayInput): Promise<DayResult> {
  const { sql, symbol, day, insertedIds, apply } = input;
  const head = `${symbol} ${day}`;
  let rows: NullRow[];
  let labelled: Map<number, ClassifiedSource>;
  try {
    rows = await readNullRows(sql, symbol, day);
    // `backupIndexDay` refuses a minute that is not on the day (it would sit
    // outside the backup's window). A dry run makes no backup, so it runs the
    // same check here: it must not plan a day `--apply` then fails.
    for (const row of rows) canonicalMinute(row.timestamp, day);
    labelled = classifyRows(rows, insertedIds);
  } catch (err) {
    return failed([`${head}: FAILED, nothing was written: ${errorText(err)}`]);
  }
  if (rows.length === 0) {
    return {
      status: 'unchanged',
      lines: [`${head}: nothing to label (no regular row with a NULL source)`],
      counts: noCounts(),
      short: 0,
    };
  }

  const byClass = idsByClass(labelled);
  const planned: Counts = {
    etf_fit: byClass.etf_fit.length,
    etf_live: byClass.etf_live.length,
  };
  if (!apply) {
    return {
      status: 'would-label',
      lines: [
        `${head}: would label ${rows.length} row(s): ${planText(byClass)}`,
      ],
      counts: planned,
      short: 0,
    };
  }

  let manifestFile: string | null = null;
  let landed: Counts;
  try {
    const fields: ClassifyFields = {
      etfFitIds: byClass.etf_fit,
      etfLiveIds: byClass.etf_live,
    };
    manifestFile = (
      await backupIndexDay(sql, {
        kind: 'classify',
        symbol,
        date: day,
        plannedMinutes: rows.map((r) => r.timestamp),
        extra: { ...fields },
      })
    ).manifestFile;
    landed = await labelRows(sql, labelled);
    await commitManifest(manifestFile);
  } catch (err) {
    return failed([
      `${head}: FAILED, ${manifestFile === null ? 'nothing was written' : 'the day may be partly written'}: ${errorText(err)}`,
      ...(manifestFile === null
        ? []
        : [
            `  manifest ${manifestFile} is not committed. Undo the day with: undo ${manifestFile} --apply`,
          ]),
    ]);
  }
  return {
    status: 'labelled',
    lines: [
      // What the database says it wrote. A row another writer gave a source
      // after the day was read is kept by the NULL fence, so the count can
      // fall short of the plan's: both are shown, and the day is not failed.
      `${head}: labelled ${sum(landed)} row(s): ${countsText(landed)}` +
        (sum(landed) === rows.length ? '' : `, the plan had ${rows.length}`),
      `  manifest ${manifestFile}`,
    ],
    counts: landed,
    short: rows.length - sum(landed),
  };
}

export interface ClassifyOptions {
  symbol: StoredSymbol;
  apply: boolean;
  /** Takes the stranded lines, each day's lines and then the summary as they become final (see `runLog`). */
  emit?: EmitLines;
}

/**
 * The lines for the days outside the run's plan that a classify run left
 * stranded: one that never committed, was not undone and has no later one. A
 * day with a NULL-source row is in the plan and gets a new manifest when it
 * writes, so it is not looked at: the plan holds every day a stranded run did
 * not finish, and a day it did label has no NULL row left, so it is not in the
 * plan, which is the day this finds.
 */
async function strandedDays(
  symbol: StoredSymbol,
  planned: readonly string[],
): Promise<{ days: number; lines: string[] }> {
  const runs = (
    await strandedRuns(historyBackupDir(), { kind: 'classify', symbol })
  ).filter((r) => !planned.includes(r.date));
  const dates = [...new Set(runs.map((r) => r.date))];
  return {
    days: dates.length,
    lines: dates.flatMap((date) =>
      strandedLines(
        `${symbol} ${date}`,
        runs.filter((r) => r.date === date),
      ),
    ),
  };
}

/**
 * The `classify` command over every date before the switch floor that holds a
 * regular row with a NULL `source`, oldest first. Every day is a dry run unless
 * `apply`. Checked before the run and again before each day: the clock (only
 * with `apply`: nothing here calls UW or Schwab) and the switch floor. A
 * refusal ends the run with the days before it kept and the rest listed as not
 * run: exit 3, or exit 1 when a day before it failed (`stoppedResult`), so the
 * stop does not hide the failure; with no floor there is no date to touch, and
 * that is exit 3 as well. One day's failure (a read, a minute that is not on
 * the day, a backup, a rejected write, a commit) is listed and the run goes on:
 * exit 1 at the end. A labelled day whose write took fewer rows than it
 * planned is not a failure, and the summary says how far short it fell. A
 * labelled day has no NULL row left, so a run that labelled a day and died
 * before its commit is not in the plan, and a re-run would see nothing: before
 * the days, the run names every manifest of this symbol that never committed,
 * was not undone, has no later one and is on a day outside the plan
 * (`strandedDays`), with its undo, and the run ends with exit 1, dry run or
 * not, even when there is no day to label. Never rejects for a day. A floor read
 * rejected before a day ends the run with exit 1, the lines so far, the reason
 * and the days not run; one rejected before the run starts, an unreadable or
 * torn manifest folder and a git that cannot name the checkout propagate
 * (nothing was done yet; the CLI ends with exit 1).
 *
 * With `emit`, the stranded lines, each day's lines and then the summary are
 * handed to it as soon as they are final (`runLog`); the returned `lines` hold
 * all of them, and a refusal or a stop after them (or in their place), which
 * are not emitted.
 */
export async function runClassify(
  sql: Sql,
  { symbol, apply, emit }: ClassifyOptions,
): Promise<CommandResult> {
  const clockRefusal = apply ? historyGuard({ fetchesSchwab: false }) : null;
  if (clockRefusal !== null) return stoppedResult([clockRefusal]);

  const floor = await readSwitchFloor(sql);
  // No floor means no date is safe to touch: `checkDates` refuses it.
  const days = floor === null ? [] : await classifyDays(sql, symbol, floor);
  const floorRefusal = checkDates(days, floor);
  if (floorRefusal !== null) return stoppedResult([floorRefusal]);

  const { lines, report } = runLog(emit);
  const stranded = await strandedDays(symbol, days);
  if (stranded.days > 0) report(stranded.lines);
  const first = days[0];
  const last = days.at(-1);
  if (first === undefined || last === undefined) {
    report([
      `${symbol} classify: no regular row before the switch floor has a NULL source, nothing to do`,
    ]);
    return { exitCode: stranded.days > 0 ? EXIT_FAILED : EXIT_OK, lines };
  }

  const insertedIds = new Set(
    await insertedIdsOf(backupDirFromGit(HERE), symbol),
  );
  const statuses: Record<DayStatus, number> = {
    'would-label': 0,
    labelled: 0,
    unchanged: 0,
    failed: 0,
  };
  const rowTotals = noCounts();
  const short = { rows: 0, days: 0 };
  for (const [i, day] of days.entries()) {
    // The floor read can be rejected (a dropped connection): the run stops
    // here with the days already done listed, their manifests included, not
    // with a bare abort that loses them.
    let stop: string | null;
    try {
      stop =
        (apply ? historyGuard({ fetchesSchwab: false }) : null) ??
        checkDates([day], await readSwitchFloor(sql));
    } catch (err) {
      return {
        exitCode: EXIT_FAILED,
        lines: [
          ...lines,
          `Stopped before ${day}: could not read the switch floor: ${errorText(err)}`,
          `Not run: ${days.slice(i).join(', ')}`,
        ],
      };
    }
    if (stop !== null) {
      return stoppedResult(
        [
          ...lines,
          `Stopped before ${day}: ${stop}`,
          `Not run: ${days.slice(i).join(', ')}`,
        ],
        statuses.failed + stranded.days,
      );
    }

    const result = await runDay({ sql, symbol, day, insertedIds, apply });
    statuses[result.status]++;
    for (const c of CLASSES) rowTotals[c] += result.counts[c];
    if (result.short > 0) {
      short.rows += result.short;
      short.days++;
    }
    // Printed now, not when the run returns: a run that is killed part-way has
    // already shown every day it finished, manifest included.
    report(result.lines);
  }

  report([
    `${symbol} classify ${first} to ${last}: ${days.length} day(s): ` +
      (apply
        ? `${statuses.labelled} labelled`
        : `${statuses['would-label']} would label`) +
      `, ${statuses.unchanged} unchanged, ${statuses.failed} failed`,
    `  rows ${apply ? 'labelled' : 'that would be labelled'}: ${countsText(rowTotals)}`,
    // A labelled day whose write took fewer rows than it planned is not passed
    // off as complete: the summary says how far short the run fell.
    ...(short.rows > 0
      ? [
          `  short of the plan: ${short.rows} of ${sum(rowTotals) + short.rows} planned row(s), in ${short.days} day(s) (a row that got a source after the day was read is kept as it is)`,
        ]
      : []),
    ...(stranded.days > 0
      ? [
          `  stranded: ${stranded.days} day(s) outside this run's plan hold a run that never committed (named above)`,
        ]
      : []),
    ...(apply
      ? []
      : ['DRY RUN: nothing written. Re-run with --apply to write.']),
  ]);
  const bad = statuses.failed + stranded.days;
  return { exitCode: bad > 0 ? EXIT_FAILED : EXIT_OK, lines };
}
