/**
 * H2 of the index-candle history tools (scripts/index-candle-history.ts `h2` and
 * `h2-days`; spec docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md,
 * Phase 7; plan docs/superpowers/plans/2026-12-08-index-candles-history.md, Task
 * 6): the days before 2026-10-12 whose regular bars the old live cron wrote get
 * UW's final ETF bars times ONE ratio fitted to that day's option-tape prices
 * (SPX: the `tape` price file, NDX: `parity`), `source = 'etf_fit'`, the ETF's
 * volume.
 *
 *   h2Days     the days H2 changes: a regular row that no committed repair or
 *              refit manifest inserted and the summer backfill did not write.
 *   runH2Days  the `h2-days` command: that list, with whether each day has a
 *              usable price file. Reads the database and files only.
 *   runH2      the command: guards, then per day the checks, the fit
 *              (`prepareRefitDay`, Task 2's module, unchanged) and, with
 *              `apply`, the backup, the fenced write and the commit.
 *
 * What a day does (the order is Task 3's, in index-candle-history.ts): every
 * backup file, then the manifest (`committed: false`), then
 * `writeIndexRows(rows, { fence: HISTORY_FENCE, writer: 'history-h2' })`, then
 * `commitManifest`. Before any of that, a day is skipped, with its reason and
 * its rows left as they are, for: a standing h4 run on the day (it clipped the
 * fitted rows, and a fit over it would undo the clip), and everything
 * `prepareRefitDay` refuses (no Schwab ratio, a missing or wrong price file, a
 * UW error or an empty or capped answer, a failed fit gate, a regular-bar count
 * that is not the session's, a failed level check). A skipped or failed day is
 * listed and the run goes on; the run ends with exit 1.
 *
 * A day whose new rows are all as stored, or whose stored row is `schwab`,
 * writes nothing, backs nothing up and is not a failure: a re-run is harmless
 * and no manifest says the day changed when it did not. Rows are compared as
 * the column stores them (text cast to NUMERIC, as the write casts them). Only
 * regular rows are written. A stored regular row at a minute the new rows do
 * not cover is listed and left alone.
 *
 * Every run, a dry run included, calls UW and Schwab's daily history (once,
 * for the whole range), so it is refused in market hours and in the Schwab
 * crons' window first of all, before the database or the manifest folder is
 * read (the switch floor is checked once the days are known), and the
 * market-hours guard and the floor are checked again before each day. `h2-days`
 * calls neither.
 *
 * Every clock time this prints is Central time, labelled CT.
 */

import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { Redis } from '@upstash/redis';

import { withDbRetry } from '../../api/_lib/db.js';
import type { StoredSymbol } from '../../api/_lib/index-bar-rules.js';
import {
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  readSwitchFloor,
  writeIndexRows,
  type HistoryIndexRow,
} from '../../api/_lib/index-candles-write.js';
import {
  EXIT_BAD_ARGS,
  EXIT_FAILED,
  EXIT_OK,
  UW_REQUESTS_PER_MINUTE,
  createRequestThrottle,
} from './backfill-cli.mjs';
import { backupDirFromGit } from './backup-dir-from-git.mjs';
import {
  DROPPED_BAR_REASONS,
  loadSchwabCloses,
  type SchwabHistories,
} from './candles-backfill.mjs';
import { ctClock, minuteRuns } from './ct-clock.js';
import { parseManifest } from './index-candle-backup.mjs';
import { SOURCE_FOR, readSpots } from './index-candle-fit.mjs';
import { H1_FIRST_DAY } from './index-candle-h1.js';
import {
  HISTORY_FENCE,
  HISTORY_WRITERS,
  backupIndexDay,
  checkDates,
  commitManifest,
  historyBackupDir,
  historyGuard,
  runLog,
  SCHWAB_FENCE_CAUSE,
  shortOfPlanLines,
  standingRuns,
  stoppedResult,
  strandedCheck,
  strandedTail,
  type CommandResult,
  type EmitLines,
  type ShortOfPlan,
  type StandingRun,
} from './index-candle-history.js';
import {
  SUMMER_BACKFILL_WINDOW,
  prepareRefitDay,
  type MappedIndexRow,
} from './index-candle-refit.mjs';
import { readSchwabEnv } from './schwab-local.mjs';

type Sql = NeonQueryFunction<false, false>;

/** This module's folder, where git is asked for the main checkout. */
const HERE = dirname(fileURLToPath(import.meta.url));

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

// ── The days ───────────────────────────────────────────────

/** A day H2 changes, as `h2Days` lists it. */
export interface H2Day {
  /** The ET trading day, `YYYY-MM-DD`. */
  date: string;
  /** Its regular rows that no repair or refit manifest inserted and the summer backfill did not write. */
  liveRows: number;
  /** Whether `spotsDir` holds a price file for the day that `readSpots` accepts and that is the symbol's own source (SPX tape, NDX parity). */
  hasSpots: boolean;
}

/**
 * Every id the committed repair and refit manifests of `symbol` in `dir`
 * inserted. A manifest of another `kind` (the lottery-spots one) is not one of
 * theirs and is skipped; a file that is not valid JSON or not a version-1
 * manifest throws, naming it, since skipping it could hide a day H2 would then
 * refit over. A folder that cannot be read throws too: with no manifest read,
 * every day would look live. The `source` classification
 * (index-candle-classify.ts) takes its ids from here too, for the same reason:
 * a manifest it skipped would turn a fitted row into a live one.
 */
export async function insertedIdsOf(
  dir: string,
  symbol: string,
): Promise<number[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    throw new Error(
      `cannot read the repair manifest folder ${dir}: ${errorText(err)}`,
      { cause: err },
    );
  }
  const ids: number[] = [];
  for (const name of names.filter((n) => n.endsWith('.manifest.json')).sort()) {
    const file = join(dir, name);
    const text = await readFile(file, 'utf8');
    if (isOtherKind(text)) continue;
    const manifest = parseManifest(text, file);
    if (manifest.symbol !== symbol || !manifest.committed) continue;
    for (const id of manifest.insertedIds ?? []) ids.push(id);
  }
  return ids;
}

/** Whether `text` is a manifest of another tool: a string `kind` that is not a refit's. */
function isOtherKind(text: string): boolean {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return false;
  }
  const kind = (doc as { kind?: unknown } | null)?.kind;
  return typeof kind === 'string' && kind !== 'refit';
}

/**
 * The trading days before 2026-10-12 with a regular (`r`) row that is neither
 * the row of a committed repair or refit manifest's `insertedIds` (`manifestDir`,
 * the main checkout's docs/tmp/spx-candle-repair) nor written in the summer
 * backfill's minute (`SUMMER_BACKFILL_WINDOW`, on `created_at`, half-open):
 * those the old live cron wrote, partial days included. Oldest first. A mixed
 * day is listed, with only its live rows counted. `hasSpots` is whether
 * `spotsDir` holds the day's price file in a form `readSpots` accepts and from
 * the symbol's own source (`SOURCE_FOR`: SPX tape, NDX parity; a file of the
 * other source is one `prepareRefitDay` would skip); a missing folder means
 * none. A day H2 has already written stays listed: its rows are still ones no
 * manifest inserted, and a re-run finds it unchanged.
 */
export async function h2Days(
  sql: Sql,
  {
    symbol,
    manifestDir,
    spotsDir,
  }: { symbol: StoredSymbol; manifestDir: string; spotsDir: string },
): Promise<H2Day[]> {
  const ids = await insertedIdsOf(manifestDir, symbol);
  const rows = (await withDbRetry(
    () => sql`
      SELECT date::text AS date, count(*)::int AS live_rows
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND market_time = 'r'
        AND date < ${H1_FIRST_DAY}::date
        AND NOT (id = ANY(${ids}::int[]))
        AND NOT (
          created_at >= ${SUMMER_BACKFILL_WINDOW.from}::timestamptz
          AND created_at < ${SUMMER_BACKFILL_WINDOW.to}::timestamptz
        )
      GROUP BY date
      ORDER BY date
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as { date: string; live_rows: number }[];
  const days: H2Day[] = [];
  for (const row of rows) {
    const spots = await readSpots(spotsDir, symbol, row.date);
    days.push({
      date: row.date,
      liveRows: row.live_rows,
      hasSpots: spots.ok && spots.source === SOURCE_FOR[symbol],
    });
  }
  return days;
}

/**
 * The `h2-days` command: the days `h2Days` lists, one line each, with the live
 * rows and whether a usable price file is there, then a summary. Reads the
 * database and the files only, so no clock or floor guard.
 */
export async function runH2Days(
  sql: Sql,
  { symbol, spotsDir }: { symbol: StoredSymbol; spotsDir: string },
): Promise<CommandResult> {
  const days = await h2Days(sql, {
    symbol,
    manifestDir: backupDirFromGit(HERE),
    spotsDir,
  });
  if (days.length === 0) {
    return {
      exitCode: EXIT_OK,
      lines: [
        `${symbol}: no day before ${H1_FIRST_DAY} holds a live regular row.`,
      ],
    };
  }
  const withSpots = days.filter((d) => d.hasSpots).length;
  return {
    exitCode: EXIT_OK,
    lines: [
      `${symbol}: ${days.length} day(s) before ${H1_FIRST_DAY} hold live regular rows (not a repair's, a refit's or the summer backfill's):`,
      ...days.map(
        (d) =>
          `  ${d.date}  ${d.liveRows} live row(s)  price file: ${d.hasSpots ? 'yes' : 'no usable one'}`,
      ),
      `${symbol} h2-days: ${days.length} day(s), ${withSpots} with a usable price file, ${days.length - withSpots} without`,
    ],
  };
}

// ── The plan of a day ──────────────────────────────────────

/** What a planned minute is against the stored row there. */
type MinuteStatus = 'insert' | 'update' | 'same' | 'schwab' | 'uncovered';

interface MinutePlan {
  status: MinuteStatus;
  /** The stored close, or null when no row is stored. */
  storedClose: number | null;
}

/**
 * Each planned minute and each stored regular row compared, in one statement,
 * keyed by the minute (ISO): `insert` (no row stored), `update` (a row that
 * differs), `same` (a row already holding these values, as the column stores
 * them: the values go in as text and are cast to NUMERIC and BIGINT, as the
 * write casts them), `schwab` (the fence keeps it) and `uncovered` (a stored
 * regular row at a minute the plan has no row for). Writes nothing.
 */
async function planMinutes(
  sql: Sql,
  symbol: StoredSymbol,
  date: string,
  rows: readonly HistoryIndexRow[],
): Promise<Map<string, MinutePlan>> {
  const column = (pick: (r: HistoryIndexRow) => string | number): string[] =>
    rows.map((r) => String(pick(r)));
  const planned = (await withDbRetry(
    () => sql`
      WITH planned AS (
        SELECT p.ts::timestamptz AS ts, p.open::numeric AS open,
               p.high::numeric AS high, p.low::numeric AS low,
               p.close::numeric AS close, p.volume::bigint AS volume
        FROM unnest(
          ${column((r) => r.timestamp)}::text[], ${column((r) => r.open)}::text[],
          ${column((r) => r.high)}::text[], ${column((r) => r.low)}::text[],
          ${column((r) => r.close)}::text[], ${column((r) => r.volume)}::text[]
        ) AS p(ts, open, high, low, close, volume)
      ), kept AS (
        SELECT timestamp, open, high, low, close, volume, market_time, source
        FROM index_candles_1m
        WHERE symbol = ${symbol} AND date = ${date}::date
      )
      SELECT to_char(COALESCE(p.ts, s.timestamp) AT TIME ZONE 'UTC',
                     'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS minute,
             CASE
               WHEN p.ts IS NULL THEN 'uncovered'
               WHEN s.timestamp IS NULL THEN 'insert'
               WHEN s.source = 'schwab' THEN 'schwab'
               WHEN (s.open, s.high, s.low, s.close, s.volume, s.market_time, s.source)
                    IS NOT DISTINCT FROM
                    (p.open, p.high, p.low, p.close, p.volume, 'r', 'etf_fit')
                 THEN 'same'
               ELSE 'update'
             END AS status,
             s.close::float8 AS stored_close
      FROM planned p
      FULL OUTER JOIN kept s ON s.timestamp = p.ts
      WHERE p.ts IS NOT NULL OR s.market_time = 'r'
      ORDER BY 1
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as { minute: string; status: MinuteStatus; stored_close: number | null }[];
  return new Map(
    planned.map((r) => [
      r.minute,
      {
        status: r.status,
        storedClose: r.stored_close === null ? null : Number(r.stored_close),
      },
    ]),
  );
}

/** The fitted regular rows `prepareRefitDay` mapped, as the writer takes them: `etf_fit`, `r`. */
function regularRowsOf(
  symbol: StoredSymbol,
  date: string,
  mapped: readonly MappedIndexRow[],
): HistoryIndexRow[] {
  return mapped
    .filter((r) => r.market_time === 'r')
    .map((r) => ({
      symbol,
      date,
      timestamp: r.timestamp,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      market_time: 'r' as const,
      source: 'etf_fit' as const,
    }));
}

// ── What the command prints ────────────────────────────────

/** A ratio for a printed line: six decimals, no trailing zeros. */
const ratioText = (value: number): string => String(Number(value.toFixed(6)));

/** A level miss for a printed line: signed, two decimals, never -0. */
function missText(value: number): string {
  const shown = Number(value.toFixed(2)) + 0;
  return shown >= 0 ? `+${shown}` : String(shown);
}

/** A close for the hand-check: four decimals, no trailing zeros. */
const closeText = (value: number | null): string =>
  value === null ? 'no row' : String(Number(value.toFixed(4)));

/** The open minute and the highest-close minute (the earliest on a tie), stored close -> fitted close. */
function handCheckLine(
  rows: readonly HistoryIndexRow[],
  plan: ReadonlyMap<string, MinutePlan>,
): string {
  const open = rows[0];
  if (open === undefined) return '';
  const highest = rows.reduce((a, r) => (r.close > a.close ? r : a), open);
  const cells = [
    [open, 'open'],
    [highest, 'highest close'],
  ].map(([row, label]) => {
    const r = row as HistoryIndexRow;
    return (
      `${ctClock(Date.parse(r.timestamp))} (${label as string}) ` +
      `${closeText(plan.get(r.timestamp)?.storedClose ?? null)} -> ${closeText(r.close)}`
    );
  });
  return `  hand-check, close stored -> fitted: ${cells.join('; ')}`;
}

/** The reason an h4 run on the day stops H2: it clipped fitted rows, or may have. */
function clipReason(standing: readonly StandingRun[]): string {
  const files = standing.map((r) => r.file).join(', ');
  return standing.some((r) => r.committed)
    ? `an h4 run clipped this day (${files}); a fit over it would undo the clip`
    : `an h4 run on this day never committed and may have clipped rows (${files})`;
}

// ── The command ────────────────────────────────────────────

type DayStatus =
  | 'would-write'
  | 'written'
  | 'unchanged'
  | 'skipped'
  | 'stranded'
  | 'failed';

interface DayResult {
  status: DayStatus;
  lines: string[];
  /** On a written day: the rows the plan had and the rows the write landed. */
  rows?: { planned: number; landed: number };
}

interface DayInput {
  sql: Sql;
  symbol: StoredSymbol;
  day: string;
  closes: SchwabHistories;
  apiKey: string;
  spotsDir: string;
  historyDir: string;
  waitForSlot: () => Promise<void>;
  apply: boolean;
}

const skipped = (head: string, reason: string): DayResult => ({
  status: 'skipped',
  lines: [`${head}: SKIPPED, rows left as they are: ${reason}`],
});

/** What a day is once its checks and its fit have passed: what to write, and the lines to print. */
interface PreparedDay {
  /** The planned rows that insert or change a stored row. */
  changed: HistoryIndexRow[];
  /** The fit, recorded in the manifest. */
  manifestFields: { ratio: number; closeRatio: number; priceSource: string };
  detail: string;
  extra: string[];
}

/**
 * Check, fit and plan one day. Returns the day's result when it is skipped, or
 * what is to be written. Rejects on an error (a manifest it cannot read, a UW
 * call that throws, the plan's read), which the caller reports as a failed day
 * with nothing written.
 */
async function prepareDay(
  input: DayInput,
): Promise<DayResult | { prepared: PreparedDay }> {
  const { sql, symbol, day, closes, apiKey, spotsDir, historyDir } = input;
  const head = `${symbol} ${day}`;
  const standing = await standingRuns(historyDir, {
    kinds: ['h4'],
    symbol,
    date: day,
  });
  if (standing.length > 0) return skipped(head, clipReason(standing));

  const fit = await prepareRefitDay(sql, {
    symbol,
    date: day,
    closes,
    uwKey: apiKey,
    waitForSlot: input.waitForSlot,
    spotsDir,
  });
  if (!fit.ok) return skipped(head, fit.reason);

  const rows = regularRowsOf(symbol, day, fit.rows);
  const plan = await planMinutes(sql, symbol, day, rows);
  const count = (status: MinuteStatus): number =>
    [...plan.values()].filter((p) => p.status === status).length;
  const changed = rows.filter((r) => {
    const status = plan.get(r.timestamp)?.status;
    return status === 'insert' || status === 'update';
  });
  const uncovered = [...plan.entries()]
    .filter(([, p]) => p.status === 'uncovered')
    .map(([minute]) => Date.parse(minute));
  const extra = [
    `  fit: ratio ${ratioText(fit.ratio)} (close ratio ${ratioText(fit.closeRatio)}), ` +
      `${fit.source} prices, ${fit.matched} of ${rows.length} minutes matched, ` +
      `dh ${missText(fit.dh)} dl ${missText(fit.dl)}`,
    ...(fit.dropped > 0
      ? [`  left out ${fit.dropped} UW bar(s): ${DROPPED_BAR_REASONS}`]
      : []),
    handCheckLine(rows, plan),
    ...(uncovered.length > 0
      ? [
          `  ${uncovered.length} stored regular row(s) the fit does not cover, left alone: ${minuteRuns(uncovered)}`,
        ]
      : []),
  ];
  return {
    prepared: {
      changed,
      manifestFields: {
        ratio: fit.ratio,
        closeRatio: fit.closeRatio,
        priceSource: fit.source,
      },
      detail: `${rows.length} planned, ${count('same')} already as stored, ${count('schwab')} schwab row(s) kept`,
      extra,
    },
  };
}

/** Prepare one day and, with `apply`, back it up, write it and commit. Never rejects. */
async function runDay(input: DayInput): Promise<DayResult> {
  const { sql, symbol, day, apply } = input;
  const head = `${symbol} ${day}`;
  let outcome: DayResult | { prepared: PreparedDay };
  try {
    outcome = await prepareDay(input);
  } catch (err) {
    return {
      status: 'failed',
      lines: [`${head}: FAILED, nothing was written: ${errorText(err)}`],
    };
  }
  if ('status' in outcome) return outcome;
  const { changed, manifestFields, detail, extra } = outcome.prepared;

  if (changed.length === 0) {
    // Nothing to write is also what a day looks like after a run wrote it and
    // died before its commit: look for that run.
    const stranded = await strandedCheck('h2', symbol, day, head);
    return {
      status: stranded.status === 'clear' ? 'unchanged' : stranded.status,
      lines: [
        `${head}: nothing to write (${detail})`,
        ...extra,
        ...stranded.lines,
      ],
    };
  }
  if (!apply) {
    return {
      status: 'would-write',
      lines: [
        `${head}: would write ${changed.length} row(s) (${detail})`,
        ...extra,
      ],
    };
  }

  let manifestFile: string | null = null;
  let landed: number;
  try {
    manifestFile = (
      await backupIndexDay(sql, {
        kind: 'h2',
        symbol,
        date: day,
        plannedMinutes: changed.map((r) => r.timestamp),
        extra: manifestFields,
      })
    ).manifestFile;
    const result = await writeIndexRows(sql, changed, {
      fence: HISTORY_FENCE,
      writer: HISTORY_WRITERS.h2,
    });
    landed = result.inserted + result.updated;
    await commitManifest(manifestFile);
  } catch (err) {
    return {
      status: 'failed',
      lines: [
        `${head}: FAILED, ${manifestFile === null ? 'nothing was written' : 'the day may be partly written'}: ${errorText(err)}`,
        ...(manifestFile === null
          ? []
          : [
              `  manifest ${manifestFile} is not committed. Undo the day with: undo ${manifestFile} --apply`,
            ]),
      ],
    };
  }
  return {
    status: 'written',
    lines: [
      // What the database says it wrote. A row another writer made `schwab`
      // after the plan is kept by the fence, so the count can fall short of
      // the plan's: both are shown, and the day is not failed for it.
      `${head}: wrote ${landed} row(s)` +
        (landed === changed.length ? '' : `, the plan had ${changed.length}`) +
        ` (${detail})`,
      ...extra,
      `  manifest ${manifestFile}`,
    ],
    rows: { planned: changed.length, landed },
  };
}

export interface H2Options {
  symbol: StoredSymbol;
  /** The one ET day to run, `YYYY-MM-DD`; null runs every day `h2Days` lists (`--all`). */
  date: string | null;
  /** The folder of `<SYMBOL>-<date>-spots.json` price files. */
  spotsDir: string;
  apply: boolean;
  /** The UW API key. */
  apiKey: string;
  /** Takes each day's lines as the day finishes, then the summary (see `runLog`). */
  emit?: EmitLines;
}

/** Why `date` is not a day `h2Days` lists. */
function notAnH2Day(symbol: string, date: string): string {
  const why =
    date >= H1_FIRST_DAY
      ? `H2 covers days before ${H1_FIRST_DAY}`
      : "it holds no live regular row (each is a refit's, a repair's or the summer backfill's, or there is none)";
  return `${symbol} ${date} is not a day H2 changes: ${why}`;
}

/**
 * The `h2` command over one day (`date`) or every day `h2Days` lists (`null`),
 * oldest first. Every day is a dry run unless `apply`. First the clock guards
 * (a dry run calls UW and Schwab too): market hours and the Schwab crons'
 * window, before the database, the manifest folder or git is read, so a run in
 * either is exit 3 whatever else is wrong. Then a `date` that is not listed is
 * exit 2 with the reason, and the switch floor is checked against every day: a
 * refusal is exit 3. Schwab's daily history is loaded once for the range. The
 * clock (market hours only: the Schwab window was checked, and nothing is
 * called from it now) and the floor are checked again before each day, a
 * refusal ending the run with the days before it kept and the rest listed as
 * not run: exit 3, or exit 1 when a day before it was skipped or failed
 * (`stoppedResult`), so the stop does not hide it. One day's skip or failure is
 * listed and the run goes on: exit 1 at the end. A day with nothing to write
 * looks for a stranded run of its own (`strandedCheck`: an h2 manifest of the
 * day that never committed and was not undone, with no later one that stands):
 * it is named with the manifest and its undo, counts as bad, and the run ends
 * with exit 1, dry run or not. Never rejects for a day. A floor read rejected
 * before a day ends the run with exit 1, the lines so far, the reason and the
 * days not run; one rejected before the run starts, an unreadable manifest
 * folder, and a git that cannot name the checkout propagate (nothing was done
 * yet; the CLI ends with exit 1). Missing Schwab or Redis settings are exit 1
 * with nothing run.
 *
 * With `emit`, each day's lines and then the summary are handed to it as soon
 * as they are final (`runLog`); the returned `lines` hold all of them, and a
 * refusal, a failure to start or a stop after them (or in their place), which
 * are not emitted.
 */
export async function runH2(
  sql: Sql,
  { symbol, date, spotsDir, apply, apiKey, emit }: H2Options,
): Promise<CommandResult> {
  // The clock comes first: a run in market hours or the Schwab crons' window is
  // refused before the database, the manifest folder or git is touched, so
  // whatever follows (an unlisted --date, a torn manifest) is exit 3 there. The
  // floor needs the days, so it waits for them.
  const clockRefusal = historyGuard({ fetchesSchwab: true });
  if (clockRefusal !== null) return stoppedResult([clockRefusal]);

  const historyDir = historyBackupDir();
  const listed = await h2Days(sql, {
    symbol,
    manifestDir: backupDirFromGit(HERE),
    spotsDir,
  });
  let days: string[];
  if (date !== null) {
    if (!listed.some((d) => d.date === date)) {
      return { exitCode: EXIT_BAD_ARGS, lines: [notAnH2Day(symbol, date)] };
    }
    days = [date];
  } else {
    days = listed.map((d) => d.date);
  }
  const first = days[0];
  const last = days.at(-1);
  const { lines, report } = runLog(emit);
  if (first === undefined || last === undefined) {
    report([
      `${symbol} h2: no day before ${H1_FIRST_DAY} holds a live regular row, nothing to do`,
    ]);
    return { exitCode: EXIT_OK, lines };
  }

  const floorRefusal = checkDates(days, await readSwitchFloor(sql));
  if (floorRefusal !== null) return stoppedResult([floorRefusal]);

  const env = readSchwabEnv();
  if (
    env.problem !== null ||
    env.redisUrl === undefined ||
    env.redisToken === undefined ||
    env.clientId === undefined ||
    env.clientSecret === undefined
  ) {
    return {
      exitCode: EXIT_FAILED,
      lines: [
        `Cannot load Schwab's daily history: ${env.problem ?? 'Missing Schwab or Redis settings'}`,
        'Nothing was run.',
      ],
    };
  }
  const closes = await loadSchwabCloses(
    new Redis({ url: env.redisUrl, token: env.redisToken }),
    { clientId: env.clientId, clientSecret: env.clientSecret },
    first,
    last,
  );
  const waitForSlot = createRequestThrottle(UW_REQUESTS_PER_MINUTE);

  const counts: Record<DayStatus, number> = {
    'would-write': 0,
    written: 0,
    unchanged: 0,
    skipped: 0,
    stranded: 0,
    failed: 0,
  };
  const short: ShortOfPlan = { rows: 0, planned: 0, days: 0 };
  for (const [i, day] of days.entries()) {
    // The floor read can be rejected (a dropped connection): the run stops
    // here with the days already done listed, their manifests included, not
    // with a bare abort that loses them.
    let stop: string | null;
    try {
      stop =
        historyGuard({ fetchesSchwab: false }) ??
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
      // A skipped day makes the end of a full run exit 1 too.
      return stoppedResult(
        [
          ...lines,
          `Stopped before ${day}: ${stop}`,
          `Not run: ${days.slice(i).join(', ')}`,
        ],
        counts.skipped + counts.stranded + counts.failed,
      );
    }

    const result = await runDay({
      sql,
      symbol,
      day,
      closes,
      apiKey,
      spotsDir,
      historyDir,
      waitForSlot,
      apply,
    });
    counts[result.status]++;
    if (result.rows !== undefined) {
      short.planned += result.rows.planned;
      if (result.rows.landed < result.rows.planned) {
        short.rows += result.rows.planned - result.rows.landed;
        short.days++;
      }
    }
    // Printed now, not when the run returns: a run that is killed part-way has
    // already shown every day it finished, manifest included.
    report(result.lines);
  }

  const bad = counts.skipped + counts.stranded + counts.failed;
  report([
    `${symbol} h2 ${first} to ${last}: ${days.length} day(s): ` +
      (apply
        ? `${counts.written} written, ${counts.unchanged} unchanged`
        : `${counts['would-write']} would write, ${counts.unchanged} unchanged`) +
      `, ${counts.skipped} skipped, ${counts.failed} failed` +
      strandedTail(counts.stranded),
    // A written day whose write landed fewer rows than it planned is not
    // passed off as complete: the summary says how far short the run fell.
    ...shortOfPlanLines(short, SCHWAB_FENCE_CAUSE),
    ...(apply
      ? []
      : ['DRY RUN: nothing written. Re-run with --apply to write.']),
  ]);
  return { exitCode: bad > 0 ? EXIT_FAILED : EXIT_OK, lines };
}
