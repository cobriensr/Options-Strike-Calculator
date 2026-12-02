/**
 * Fill `outcomes.vix3m_close`, the VIX3M close of each session, from Cboe's
 * public history files (spec: docs/superpowers/specs/2026-11-28-vix3m-close-design.md,
 * Phase 3a). Logic for scripts/backfill-vix3m-close.ts; it lives here so vitest
 * covers it (scripts/_lib/**).
 *
 * Why. `fetch-outcomes` writes the column from the day Phase 2 ships. Every
 * session before that is NULL, and the prior-close VIX/VIX3M ratio needs them.
 * Cboe publishes the VIX3M close (VIX3M_History.csv) and the VIX close
 * (VIX_History.csv); the dates are MM/DD/YYYY and the values have 6 decimals.
 *
 * When to run it. After Cboe posts both of that day's files and before the live
 * writer ships, with `--through` the newest `outcomes` date. The files post
 * hours apart: VIX3M about 16:30 CT (after fetch-outcomes at 15:25 CT), VIX
 * later (20:11 CT on 2026-12-01), and the CDN caches each for 15 + 15 minutes.
 * Until a file has the `--through` date, which has an `outcomes` row, the run
 * names the file that is behind and its newest date, exits 1, and the apply
 * refuses, since that date's NULL would stay NULL for good. A file that lacks
 * the date but has a later one has a hole there (a holiday, or a real gap): that
 * is an ordinary skip of the date, not "not posted yet". A `--through` later
 * than the newest `outcomes` date is refused too.
 *
 * What it plans, for each `outcomes` row on or before `--through` (the cut-off
 * between this backfill and the live writer):
 * - Cboe has no VIX3M row for the date: skipped and listed. The join is on the
 *   VIX3M file's dates, since the VIX file has 34 extra holiday rows since 2022.
 * - The alignment gate: `outcomes.vix_close` must be set and within 0.01 of Cboe's
 *   VIX close for the same date. NULL, or a miss, skips the date and lists it
 *   ("no VIX to check", "mismatch"). A date shift in either file shows here.
 * - The gates pass and `vix3m_close` is NULL: planned, NULL -> Cboe's close.
 * - `vix3m_close` already holds a value that an undo file of this tool records
 *   for that date, in the backup folder and for this database: already set,
 *   written no more. That is what a second apply, or the one date applied first,
 *   leaves behind. The provenance is the undo files, not Cboe: a correct live
 *   write matches Cboe too, so a match says nothing about who wrote it.
 * - Any other non-NULL `vix3m_close` on or before `--through`, whether or not it
 *   matches Cboe: never changed, listed as unplanned, and the apply refuses. The
 *   run order puts this backfill before the live writer ships, so a value no undo
 *   file records is a live write, and `--through` is too late: filling the NULLs
 *   past it would erase the "Schwab gave no close" evidence (a NULL plus that
 *   day's warning). Every run of one backfill must use the same `--backup-dir`,
 *   or its earlier writes read as live ones. An undo file matches on (date,
 *   value), so a live write of the same value after an undo is not told apart.
 *
 * The run. A dry run is the default: it downloads the two files, reads
 * `outcomes` and writes a plan file under the backup directory and nothing to
 * the database. `--apply --plan F` refuses at once if F was written for another
 * database, or if F covers more than one date and `--all` is not also given. It
 * plans afresh and refuses unless every date is F's. It then writes an undo file
 * (with `wx`: an existing file is never overwritten) and every write in one
 * transaction, 500 dates to a statement, each only where the row still holds a
 * NULL `vix3m_close` and the `vix_close` the gate checked. `--undo-file F --apply`
 * sets the written dates back to NULL where they still hold what was written.
 * Every written row went from NULL to a value, so no earlier value needs a
 * backup: an undo file holds the dates and the values one apply wrote. It
 * matches on value, so it can also NULL an equal live write on a date it
 * covers. A full undo needs every undo file: the one-date apply's and the
 * `--all` apply's are separate.
 *
 * `--verify-from D` is read-only: it compares the live `vix3m_close` of every
 * session from D on with Cboe's close, to within 0.01, and lists every
 * mismatch and every NULL close (a session Cboe has a row for, where Schwab gave
 * none). A run of mismatches means Schwab's lastPrice lags a session. It exits 1
 * on either.
 *
 * The tool prints or writes no name derived from DATABASE_URL (`host/name`, see
 * `databaseOf` in db-host.ts) until a query on it has succeeded. The plan, undo
 * and path helpers are the cone repair's (cone-levels-repair.ts), as in
 * cone-breach-rebuild.ts.
 */

import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

import { parseCboeCsv } from '../../api/cron/refresh-vix1d.js';
import { getDb, withDbRetry } from '../../api/_lib/db.js';
import {
  DateText,
  arrayParams,
  chunksOf,
  commit,
  listLine,
  readFileAs,
  requireSameDatabase,
  requireUsableDatabase,
  wasMoved,
  writeNewFile,
  type Moved,
  type Stmt,
} from './cone-levels-repair.js';
import { databaseOf, NO_DATABASE } from './db-host.js';

type Sql = ReturnType<typeof getDb>;

/** Where the plan and undo files go, relative to the working directory. */
export const BACKUP_DIR = 'docs/tmp/vix3m-backfill';

/** Redirects to cdn-api.cboe.com: fetch follows it, so `redirect` stays unset. */
export const VIX3M_URL =
  'https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX3M_History.csv';
export const VIX_URL =
  'https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv';
const DOWNLOAD_TIMEOUT_MS = 30_000;

/** The alignment gate and the live check, in cents: closes within 0.01. */
export const TOLERANCE_CENTS = 1;
/** DECIMAL(6,2) holds below 10^4. */
const COLUMN_LIMIT = 10_000;

// ── Closes in cents ─────────────────────────────────────────────────────────

/**
 * A close as whole cents, or null when it is not one the column can hold or is
 * not exact at 2 decimals (Cboe's are, at 6 decimals with zeros after the 2nd).
 * Compared in cents: 26.36 - 26.35 is 0.010000000000000231 in floats, over a
 * tolerance of 0.01 that it meets exactly.
 */
export function centsOf(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0 || value >= COLUMN_LIMIT) {
    return null;
  }
  const cents = Math.round(value * 100);
  return Math.abs(value * 100 - cents) < 1e-6 ? cents : null;
}

const centsOfText = (text: string): number | null =>
  centsOf(Number.parseFloat(text));

/** Cents as the 2-decimal text the column stores: 2547 -> "25.47". */
const dollars = (cents: number): string => (cents / 100).toFixed(2);

// ── Cboe ────────────────────────────────────────────────────────────────────

export interface CboeCloses {
  /** `YYYY-MM-DD` -> VIX3M close. */
  vix3m: Map<string, number>;
  /** `YYYY-MM-DD` -> VIX close. */
  vix: Map<string, number>;
}

/** The first line of a Cboe history file, which `parseCboeCsv` skips unread. */
const CBOE_HEADER = 'DATE,OPEN,HIGH,LOW,CLOSE';

/** A download that failed, named by file: a bare "terminated" names nothing. */
const downloadFailed = (what: string, why: unknown): Error =>
  new Error(
    `Cboe ${what} download failed: ${why instanceof Error ? why.message : String(why)}`,
    { cause: why },
  );

/** The body of a 2xx, or the error that names the file. */
async function downloadText(url: string, what: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    throw downloadFailed(what, err);
  }
  if (!response.ok) {
    throw new Error(`Cboe ${what} download failed: HTTP ${response.status}`);
  }
  try {
    return await response.text();
  } catch (err) {
    throw downloadFailed(what, err);
  }
}

/**
 * One file's closes by ISO date. `parseCboeCsv` skips its first line without
 * reading it, drops a row that does not parse, and keeps the last of a repeated
 * date, so a moved column, a damaged row or a repeat would pass as a smaller or
 * shifted file. Hence two checks of its own: the first line is the header this
 * code was written for, and the data lines are as many as the dates read.
 */
async function downloadCloses(
  url: string,
  what: string,
): Promise<Map<string, number>> {
  const text = await downloadText(url, what);
  const [header = '', ...rows] = text.split('\n');
  if (header.trim() !== CBOE_HEADER) {
    throw new Error(
      `Cboe ${what} file does not start with the header ${CBOE_HEADER} (a moved layout?)`,
    );
  }
  // Both live files end with a line break. A text that does not was cut off,
  // and a last line cut inside a number still parses, as the wrong close.
  if (!text.endsWith('\n')) {
    throw new Error(
      `Cboe ${what} file does not end with a line break (a cut-off download?)`,
    );
  }
  const closes = new Map(
    Object.entries(parseCboeCsv(text)).map(([date, bar]) => [date, bar.c]),
  );
  if (closes.size === 0) {
    throw new Error(`Cboe ${what} file parsed to no rows`);
  }
  const dataLines = rows.filter((line) => line.trim() !== '').length;
  if (dataLines !== closes.size) {
    throw new Error(
      `Cboe ${what} file has ${dataLines} data lines but ${closes.size} distinct dates were read (a repeated date, or a row that did not parse)`,
    );
  }
  return closes;
}

/** Both history files, downloaded together. */
export async function downloadCboe(): Promise<CboeCloses> {
  const [vix3m, vix] = await Promise.all([
    downloadCloses(VIX3M_URL, 'VIX3M'),
    downloadCloses(VIX_URL, 'VIX'),
  ]);
  return { vix3m, vix };
}

// ── The plan ────────────────────────────────────────────────────────────────

/** A stored `outcomes` row, the two closes as text (NUMERIC is a string). */
export interface OutcomeText {
  date: string;
  vix_close: string | null;
  vix3m_close: string | null;
}

export interface Scope {
  /** `YYYY-MM-DD`: only this date is planned; null plans every date. */
  date: string | null;
  /** The last date the backfill may touch or look at. */
  through: string;
}

export type SkipReason =
  | 'no_cboe_vix3m'
  | 'no_vix_close'
  | 'no_cboe_vix'
  | 'vix_mismatch'
  | 'bad_cboe_value';

export interface Skip {
  date: string;
  reason: SkipReason;
  detail: string;
}

export interface Fill {
  date: string;
  /** The `outcomes.vix_close` the gate checked, as stored. */
  vix: string;
  /** Cboe's VIX3M close, the value to write. */
  vix3m: string;
}

/** A non-NULL `vix3m_close` the plan did not make and will not touch. */
export interface Unplanned {
  date: string;
  stored: string;
  why: string;
}

export interface BackfillPlan {
  scope: Scope;
  /** `outcomes` rows on or before `scope.through`. */
  outcomesRead: number;
  fills: Fill[];
  /** Dates whose stored close an undo file of this tool records, with it. */
  alreadySet: Array<{ date: string; stored: string }>;
  skips: Skip[];
  unplanned: Unplanned[];
  /**
   * Set when the plan should fill the `--through` date, which has an `outcomes`
   * row, and a Cboe file that ends before it lacks it: the file is behind, not
   * holed. `file` is the first such file (VIX3M, then VIX) and `newest` its
   * newest date.
   */
  notPosted: {
    through: string;
    file: 'VIX3M' | 'VIX';
    newest: string;
  } | null;
}

// ── What this tool wrote: its undo files ────────────────────────────────────

/** One undo file this tool wrote, as read back. */
export interface UndoFileContents {
  file: string;
  database: string;
  fills: Array<{ date: string; vix3m: string }>;
}

/** The (date, value) pair of a close, as text: how a close is recognised. */
export const provenanceKey = (date: string, value: string): string =>
  `${date} ${value}`;

/**
 * The (date, value) pairs the undo files written for `database` record: the
 * closes this tool put there. A close that matches Cboe is not in this set
 * unless an undo file says so, since a correct live write matches Cboe too. A
 * database that cannot be named matches no file.
 */
export function provenanceOf(
  files: readonly UndoFileContents[],
  database: string,
): ReadonlySet<string> {
  const known = new Set<string>();
  if (database === NO_DATABASE) return known;
  for (const file of files) {
    if (file.database !== database) continue;
    for (const f of file.fills) known.add(provenanceKey(f.date, f.vix3m));
  }
  return known;
}

type Gate =
  | { ok: true; cents: number; vix: string }
  | { ok: false; reason: SkipReason; detail: string };

const fail = (reason: SkipReason, detail: string): Gate => ({
  ok: false,
  reason,
  detail,
});

/** The Cboe-side gates for one stored row: a VIX3M row, and an aligned VIX. */
function checkGates(row: OutcomeText, cboe: CboeCloses): Gate {
  const vix3m = cboe.vix3m.get(row.date);
  if (vix3m === undefined) {
    return fail('no_cboe_vix3m', 'Cboe has no VIX3M row for this date');
  }
  const cents = centsOf(vix3m);
  if (cents === null) {
    return fail(
      'bad_cboe_value',
      `Cboe VIX3M close ${vix3m} is not a 2-decimal value below ${COLUMN_LIMIT}`,
    );
  }
  if (row.vix_close === null) {
    return fail('no_vix_close', 'outcomes.vix_close is NULL: no VIX to check');
  }
  const cboeVix = cboe.vix.get(row.date);
  if (cboeVix === undefined) {
    return fail('no_cboe_vix', 'Cboe has no VIX row to check the date against');
  }
  const vixCents = centsOf(cboeVix);
  const storedVixCents = centsOfText(row.vix_close);
  if (vixCents === null || storedVixCents === null) {
    return fail(
      'bad_cboe_value',
      `a VIX close is not a 2-decimal value (outcomes ${row.vix_close}, Cboe ${cboeVix})`,
    );
  }
  if (Math.abs(vixCents - storedVixCents) > TOLERANCE_CENTS) {
    return fail(
      'vix_mismatch',
      `outcomes.vix_close ${row.vix_close} vs Cboe VIX ${dollars(vixCents)}`,
    );
  }
  return { ok: true, cents, vix: row.vix_close };
}

/**
 * Why a non-NULL close is not this tool's: no undo file records it, and what
 * Cboe says of it, where the gates can say.
 */
function unplannedWhy(gate: Gate, stored: string): string {
  const base = 'no undo file of this tool records it';
  if (!gate.ok) {
    return `${base}, and it cannot be checked against Cboe: ${gate.detail}`;
  }
  const storedCents = centsOfText(stored);
  const matches =
    storedCents !== null &&
    Math.abs(storedCents - gate.cents) <= TOLERANCE_CENTS;
  return matches
    ? `${base}: a live write, or one from elsewhere (it matches Cboe's ${dollars(gate.cents)})`
    : `${base}, and it differs from Cboe's ${dollars(gate.cents)} by more than 0.01`;
}

/**
 * Sort one row into the plan. A NULL close is filled when the gates pass and
 * skipped when they do not. A non-NULL one is already set when an undo file of
 * this tool records that (date, value), whatever the gates say now, and
 * unplanned otherwise.
 */
function sortRow(
  plan: BackfillPlan,
  row: OutcomeText,
  gate: Gate,
  inScope: boolean,
  written: ReadonlySet<string>,
): void {
  const stored = row.vix3m_close;
  if (stored === null) {
    if (!inScope) return;
    if (gate.ok) {
      plan.fills.push({
        date: row.date,
        vix: gate.vix,
        vix3m: dollars(gate.cents),
      });
    } else {
      plan.skips.push({
        date: row.date,
        reason: gate.reason,
        detail: gate.detail,
      });
    }
    return;
  }
  if (written.has(provenanceKey(row.date, stored))) {
    plan.alreadySet.push({ date: row.date, stored });
  } else {
    plan.unplanned.push({
      date: row.date,
      stored,
      why: unplannedWhy(gate, stored),
    });
  }
}

/** The newest date in a Cboe file, or '' for an empty one. */
function newestDate(closes: ReadonlyMap<string, number>): string {
  let newest = '';
  for (const date of closes.keys()) if (date > newest) newest = date;
  return newest;
}

/**
 * Whether the run came before Cboe posted the `--through` date. It matters only
 * when the plan would fill that date and it has an `outcomes` row. Each file is
 * checked, since they post hours apart: VIX3M about 16:30 CT, VIX later (last
 * night 20:11 CT). A file that lacks the date and ends before it is behind. One
 * that lacks the date but has a later one has a hole there (a holiday, or a real
 * gap): that stays an ordinary skip of the date, not "not posted yet".
 */
function notPostedOf(
  outcomes: readonly OutcomeText[],
  cboe: CboeCloses,
  scope: Scope,
): BackfillPlan['notPosted'] {
  if (scope.date !== null && scope.date !== scope.through) return null;
  if (!outcomes.some((o) => o.date === scope.through)) return null;
  for (const [file, closes] of [
    ['VIX3M', cboe.vix3m],
    ['VIX', cboe.vix],
  ] as const) {
    if (closes.has(scope.through)) continue;
    const newest = newestDate(closes);
    if (newest < scope.through) return { through: scope.through, file, newest };
  }
  return null;
}

/**
 * The plan for the rows on or before `scope.through`. Pure: no database, no
 * network. A row after the cut-off is not read. The one-date scope narrows what
 * is filled and skipped, not what is checked: a non-NULL close that no undo file
 * of this tool records is unplanned wherever it is. `written` holds the
 * (date, value) pairs those files record (`provenanceOf`); pass an empty set for
 * a run with no earlier apply. `notPosted` is `notPostedOf`'s answer.
 */
export function planBackfill(
  outcomes: readonly OutcomeText[],
  cboe: CboeCloses,
  scope: Scope,
  written: ReadonlySet<string>,
): BackfillPlan {
  const plan: BackfillPlan = {
    scope,
    outcomesRead: 0,
    fills: [],
    alreadySet: [],
    skips: [],
    unplanned: [],
    notPosted: null,
  };
  for (const row of outcomes) {
    if (row.date > scope.through) continue;
    plan.outcomesRead += 1;
    sortRow(
      plan,
      row,
      checkGates(row, cboe),
      scope.date === null || scope.date === row.date,
      written,
    );
  }
  plan.notPosted = notPostedOf(outcomes, cboe, scope);
  return plan;
}

// ── Reading the database ────────────────────────────────────────────────────

/** Every stored row, the two closes as text, oldest first. */
export async function readOutcomes(sql: Sql): Promise<OutcomeText[]> {
  return (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date,
              vix_close::text AS vix_close,
              vix3m_close::text AS vix3m_close
         FROM outcomes
        ORDER BY date`,
    ),
  )) as OutcomeText[];
}

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * The guarded UPDATE of one chunk. A date is filled only where `vix3m_close` is
 * still NULL and `vix_close` still holds the value the gate checked (compared
 * with IS NOT DISTINCT FROM, so a NULL matches a NULL). Column names are code
 * constants.
 */
function fillStatement(chunk: readonly Fill[]): Stmt {
  return {
    text: `
    UPDATE outcomes AS t
       SET vix3m_close = v.close::numeric
      FROM unnest(${arrayParams(['date', 'text', 'text'])}) AS v(d, vix, close)
     WHERE t.date = v.d
       AND t.vix3m_close IS NULL
       AND t.vix_close IS NOT DISTINCT FROM v.vix::numeric
    RETURNING 'fill'::text AS kind, to_char(t.date, 'YYYY-MM-DD') AS key`,
    params: [
      chunk.map((f) => f.date),
      chunk.map((f) => f.vix),
      chunk.map((f) => f.vix3m),
    ],
  };
}

/**
 * The guarded undo of one chunk: back to NULL, only where the row still holds
 * the value the backfill wrote.
 */
function undoStatement(chunk: readonly UndoFill[]): Stmt {
  return {
    text: `
    UPDATE outcomes AS t
       SET vix3m_close = NULL
      FROM unnest(${arrayParams(['date', 'text'])}) AS v(d, written)
     WHERE t.date = v.d
       AND t.vix3m_close = v.written::numeric
    RETURNING 'fill'::text AS kind, to_char(t.date, 'YYYY-MM-DD') AS key`,
    params: [chunk.map((f) => f.date), chunk.map((f) => f.vix3m)],
  };
}

// ── Files ───────────────────────────────────────────────────────────────────

const Text = z.string();
const ScopeSchema = z.strictObject({
  date: DateText.nullable(),
  through: DateText,
});
const FillSchema = z.strictObject({
  date: DateText,
  vix: Text,
  vix3m: Text,
});
const UndoFillSchema = z.strictObject({ date: DateText, vix3m: Text });
type UndoFill = z.infer<typeof UndoFillSchema>;

const PlanSchema = z.strictObject({
  note: Text,
  createdAt: Text,
  database: Text,
  scope: ScopeSchema,
  summary: Text,
  fills: z.array(FillSchema),
});
type PlanFile = z.infer<typeof PlanSchema>;

const UndoSchema = z.strictObject({
  note: Text,
  createdAt: Text,
  database: Text,
  scope: ScopeSchema,
  fills: z.array(UndoFillSchema),
});

const PLAN_NOTE =
  'What a dry run would write: outcomes.vix3m_close, NULL -> Cboe close. `--apply --plan <this file>` plans afresh and writes only if the file was written for this database and every date, its outcomes vix_close and the value to write, is the same as here. A plan that covers every date also needs `--all`: apply one date first. Every row written goes from NULL to a value, so no earlier value needs a backup.';
const UNDO_NOTE =
  "The dates one backfill apply wrote and the values it wrote. `--undo-file <this file> --apply` sets each back to NULL, only where the row still holds the value written. It matches on value, so it can also NULL an equal live write on a date it covers. This file is also how a later run knows these closes are this tool's: keep it in the --backup-dir every run uses. A full undo needs every undo file, the one-date apply's and the --all apply's.";

/**
 * Every `undo-*.json` under the folder, oldest name first: what earlier applies
 * of this tool wrote, which is how a later plan tells its own closes from a live
 * writer's. A folder that is not there yet holds none. A file that is named like
 * one and is not one this tool wrote stops the run, naming it: the plan cannot
 * say who wrote a close if a file that might record it cannot be read.
 */
export function readUndoFiles(dir: string): UndoFileContents[] {
  const folder = resolve(dir);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return names
    .filter((name) => /^undo-.*\.json$/.test(name))
    .sort()
    .map((name) => {
      const file = join(folder, name);
      try {
        const { database, fills } = readFileAs(file, UndoSchema, 'undo file');
        return { file, database, fills };
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new Error(
          `${why} It is in the folder this run reads undo files from (${folder}): move it out or pass another --backup-dir. Nothing was written.`,
          { cause: err },
        );
      }
    });
}

/** What the file names say about the run's reach: a date, or all through one. */
export function scopeLabel(scope: Scope): string {
  return scope.date ?? `through-${scope.through}`;
}

/** Whether a plan reaches more than one date: its scope names none. */
export function coversManyDates(scope: Scope): boolean {
  return scope.date === null;
}

// ── Comparing with the reviewed plan ────────────────────────────────────────

/**
 * The problems that make a fresh plan differ from the file the owner reviewed:
 * a date planned now that the file did not list, a date whose outcomes VIX or
 * value to write differs, and a listed date no longer planned (unless it
 * already holds the file's value: a second apply writes nothing). Empty when
 * the fresh plan writes exactly what the file says, or what is left of it.
 */
export function comparePlan(
  reviewed: Pick<PlanFile, 'fills'>,
  fresh: BackfillPlan,
): string[] {
  const problems: string[] = [];
  const reviewedBy = new Map(reviewed.fills.map((f) => [f.date, f]));
  const freshBy = new Map(fresh.fills.map((f) => [f.date, f]));
  const holds = new Map(fresh.alreadySet.map((a) => [a.date, a.stored]));
  for (const f of fresh.fills) {
    const was = reviewedBy.get(f.date);
    if (was === undefined) {
      problems.push(`${f.date}: planned now (${f.vix3m}) but not in the file`);
    } else if (was.vix3m !== f.vix3m || was.vix !== f.vix) {
      problems.push(
        `${f.date}: the file has VIX3M ${was.vix3m} (outcomes VIX ${was.vix}), now ${f.vix3m} (outcomes VIX ${f.vix})`,
      );
    }
  }
  for (const was of reviewed.fills) {
    if (freshBy.has(was.date) || holds.get(was.date) === was.vix3m) continue;
    problems.push(`${was.date}: in the file but no longer planned`);
  }
  return problems;
}

/**
 * The refusal for non-NULL closes no undo file of this tool records, or null.
 * `undoFiles` is how many undo files of this database were read, and `folder`
 * where from: the first thing to check when the closes are this tool's own.
 */
function unplannedRefusal(
  plan: BackfillPlan,
  undoFiles: number,
  folder: string,
): string | null {
  if (plan.unplanned.length === 0) return null;
  const shown = plan.unplanned
    .slice(0, 10)
    .map((u) => `${u.date}: stored ${u.stored}, ${u.why}`)
    .join('\n  ');
  const more =
    plan.unplanned.length > 10
      ? `\n  ... and ${plan.unplanned.length - 10} more`
      : '';
  return `${plan.unplanned.length} outcomes rows on or before ${plan.scope.through} already hold a vix3m_close this backfill did not make. A live write means --through is too late (the backfill runs before the live writer ships), and filling the NULLs near it would erase the "no close" evidence. If this tool wrote them, its undo files are not where this run looked: ${undoFiles} undo files of this database were read from ${folder}, and every run needs the same --backup-dir. Nothing was written.\n  ${shown}${more}`;
}

/** The text that says Cboe has not posted the through date yet. */
const notPostedText = (n: NonNullable<BackfillPlan['notPosted']>): string =>
  `Cboe has not posted ${n.through} to its ${n.file} file yet; its newest ${n.file} row is ${n.newest}. Re-run after Cboe posts both files (VIX3M about 16:30 CT, VIX can be later).`;

// ── Run ─────────────────────────────────────────────────────────────────────

export interface RunOptions {
  /** `YYYY-MM-DD`: only this date. */
  date: string | null;
  /** Required unless `planFile` names its own scope. */
  through: string | null;
  /**
   * Write. Needs `planFile`, whose scope replaces `date` and `through`.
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
  undoFile: string | null;
  planned: number;
  written: number;
  /** Planned dates no statement wrote: they changed since the read. */
  changedSinceRead: string[];
}

export interface RunResult {
  apply: boolean;
  plan: BackfillPlan;
  /** The plan file a dry run wrote, or the one `--plan` named. */
  planFile: string | null;
  applied: ApplyResult | null;
  /**
   * The database it read, `host/name`, derived from DATABASE_URL only after the
   * reads succeeded. The CLI prints this, not a name of its own taken earlier.
   */
  database: string;
}

function planSummary(plan: BackfillPlan): string {
  return `Planned ${plan.fills.length} dates to fill, ${plan.alreadySet.length} already written by this tool, ${plan.skips.length} skipped, ${plan.unplanned.length} unplanned non-NULL.`;
}

function scopeFor(opts: RunOptions, reviewed: PlanFile | null): Scope {
  if (reviewed !== null) return reviewed.scope;
  if (opts.through === null) {
    throw new Error('--through <date> is required for a dry run');
  }
  return { date: opts.date, through: opts.through };
}

/**
 * Plan from Cboe's files and the stored rows, or check a reviewed plan file
 * against a fresh plan, or apply it. See the header for what each refuses.
 */
export async function runBackfill(opts: RunOptions): Promise<RunResult> {
  if (opts.apply && opts.planFile === null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written.',
    );
  }
  const reviewed =
    opts.planFile === null
      ? null
      : readFileAs(opts.planFile, PlanSchema, 'dry-run plan');
  if (reviewed === null) requireUsableDatabase();
  else requireSameDatabase(opts.planFile ?? '', reviewed.database);
  if (
    opts.apply &&
    reviewed !== null &&
    !opts.all &&
    coversManyDates(reviewed.scope)
  ) {
    throw new Error(
      `${resolve(opts.planFile ?? '')} covers every date through ${reviewed.scope.through}. Apply one date first: dry-run with --date <date> and apply that plan. To apply every date in this plan, add --all. Nothing was written.`,
    );
  }
  const scope = scopeFor(opts, reviewed);
  // What earlier applies wrote tells this plan its own closes from a live
  // writer's. Read before any download: an undo-* file that is not one of this
  // tool's stops the run here.
  const undoFiles = readUndoFiles(opts.backupDir);

  const cboe = await downloadCboe();
  const sql = getDb();
  const outcomes = await readOutcomes(sql);
  // Queries on this URL have succeeded (the read): from here its name may be
  // printed and written, and not before.
  const database = databaseOf(process.env.DATABASE_URL);
  const newest = outcomes.at(-1)?.date;
  if (newest === undefined) {
    throw new Error('outcomes has no rows. Nothing was written.');
  }
  if (scope.through > newest) {
    throw new Error(
      `--through ${scope.through} is later than the newest outcomes date, ${newest}. Use --through ${newest}: a later cut-off reaches dates the live writer stores. Nothing was written.`,
    );
  }
  if (scope.date !== null && !outcomes.some((o) => o.date === scope.date)) {
    throw new Error(`no outcomes row for ${scope.date}`);
  }
  const plan = planBackfill(
    outcomes,
    cboe,
    scope,
    provenanceOf(undoFiles, database),
  );

  if (reviewed !== null) {
    if (opts.apply) {
      const refusal = unplannedRefusal(
        plan,
        undoFiles.filter((f) => f.database === database).length,
        resolve(opts.backupDir),
      );
      if (refusal !== null) throw new Error(refusal);
      if (plan.notPosted !== null) {
        throw new Error(
          `${notPostedText(plan.notPosted)} Nothing was written.`,
        );
      }
    }
    const problems = comparePlan(reviewed, plan);
    if (problems.length > 0) {
      const shown = problems.slice(0, 10).join('\n  ');
      const more =
        problems.length > 10 ? `\n  ... and ${problems.length - 10} more` : '';
      throw new Error(
        `A fresh plan is not the plan in ${resolve(opts.planFile ?? '')}. Nothing was written.\n  ${shown}${more}`,
      );
    }
    const applied = opts.apply
      ? await applyPlan(sql, plan, { backupDir: opts.backupDir, database })
      : null;
    return {
      apply: opts.apply,
      plan,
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
      summary: planSummary(plan),
      fills: plan.fills,
    } satisfies PlanFile,
    new Date(),
  );
  return { apply: false, plan, planFile, applied: null, database };
}

/** The statements that fill a plan's dates, 500 to a statement. */
const fillStatements = (fills: readonly Fill[]): Stmt[] =>
  chunksOf(fills).map((c) => fillStatement(c));

/**
 * The undo file first, then every write in one transaction. Nothing to write
 * writes no file. The writes are one transaction, which commits all of them or
 * none. A failure throws with the undo file and command, and says the outcome
 * is not known (the connection can drop after the commit), how a dry run tells,
 * and that running the apply again is safe.
 */
async function applyPlan(
  sql: Sql,
  plan: BackfillPlan,
  ctx: { backupDir: string; database: string },
): Promise<ApplyResult> {
  if (plan.fills.length === 0) {
    return { undoFile: null, planned: 0, written: 0, changedSinceRead: [] };
  }
  const undoFile = writeNewFile(
    ctx.backupDir,
    'undo',
    scopeLabel(plan.scope),
    {
      note: UNDO_NOTE,
      createdAt: new Date().toISOString(),
      database: ctx.database,
      scope: plan.scope,
      fills: plan.fills.map((f) => ({ date: f.date, vix3m: f.vix3m })),
    } satisfies z.infer<typeof UndoSchema>,
    new Date(),
  );
  let moved: Moved;
  try {
    moved = await commit(sql, fillStatements(plan.fills));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The apply's outcome is not known: its ${plan.fills.length} planned writes are one transaction, which commits all of them or none, and this error does not say which (a connection can drop after the commit). Run the same command without --apply (and without --all, which only goes with --apply) to see: it plans nothing to write if the apply committed. Running the apply again is safe, since every write is guarded on the values it expects. Undo file: ${undoFile}. To undo what was written: npx tsx scripts/backfill-vix3m-close.ts --undo-file "${undoFile}" --apply`,
      { cause: err },
    );
  }
  const missing = plan.fills.filter((f) => !wasMoved(moved, 'fill', f.date));
  return {
    undoFile,
    planned: plan.fills.length,
    written: plan.fills.length - missing.length,
    changedSinceRead: missing.map((m) => m.date),
  };
}

export interface UndoResult {
  apply: boolean;
  rows: number;
  restored: number;
  changedSince: string[];
  /** The database the file was written for, as it recorded it. */
  database: string;
}

/**
 * Set the dates of an undo file back to NULL in one transaction, each only
 * where the row still holds the value the backfill wrote. Without `apply` it
 * only counts. A file written for another database is refused, counting or not.
 */
export async function runUndo(opts: {
  file: string;
  apply: boolean;
}): Promise<UndoResult> {
  const parsed = readFileAs(opts.file, UndoSchema, 'undo file');
  requireSameDatabase(opts.file, parsed.database);
  const base = {
    apply: opts.apply,
    rows: parsed.fills.length,
    database: parsed.database,
  };
  if (!opts.apply) return { ...base, restored: 0, changedSince: [] };
  let moved: Moved;
  try {
    moved = await commit(
      getDb(),
      chunksOf(parsed.fills).map((c) => undoStatement(c)),
    );
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The undo's outcome is not known: its writes are one transaction, which commits all of them or none, and this error does not say which. Run the same command again: each restore is guarded, so one that already happened is not repeated (if the first run committed, this one restores 0).`,
      { cause: err },
    );
  }
  const missing = parsed.fills.filter((f) => !wasMoved(moved, 'fill', f.date));
  return {
    ...base,
    restored: parsed.fills.length - missing.length,
    changedSince: missing.map((m) => m.date),
  };
}

// ── Verify (read-only) ──────────────────────────────────────────────────────

export interface Mismatch {
  date: string;
  stored: string;
  cboe: string;
}

export interface VerifyResult {
  from: string;
  database: string;
  /** Sessions from `from` on that hold a close and have a Cboe row. */
  compared: number;
  matched: number;
  mismatches: Mismatch[];
  /** Sessions with a Cboe row and a NULL close: Schwab gave none. */
  nulls: string[];
  /** Sessions Cboe has no VIX3M row for (yet): nothing to compare. */
  unverified: string[];
}

/** Compare the live closes from `from` on with Cboe's. Pure. */
export function verifyAgainstCboe(
  outcomes: readonly OutcomeText[],
  cboe: CboeCloses,
  from: string,
): Omit<VerifyResult, 'database'> {
  const result: Omit<VerifyResult, 'database'> = {
    from,
    compared: 0,
    matched: 0,
    mismatches: [],
    nulls: [],
    unverified: [],
  };
  for (const row of outcomes) {
    if (row.date < from) continue;
    const close = cboe.vix3m.get(row.date);
    if (close === undefined) {
      result.unverified.push(row.date);
    } else if (row.vix3m_close === null) {
      result.nulls.push(row.date);
    } else {
      result.compared += 1;
      const cents = centsOf(close);
      const storedCents = centsOfText(row.vix3m_close);
      if (
        cents !== null &&
        storedCents !== null &&
        Math.abs(cents - storedCents) <= TOLERANCE_CENTS
      ) {
        result.matched += 1;
      } else {
        result.mismatches.push({
          date: row.date,
          stored: row.vix3m_close,
          cboe: cents === null ? String(close) : dollars(cents),
        });
      }
    }
  }
  return result;
}

/** Read-only: download, read, compare. Writes nothing and no file. */
export async function runVerify(opts: { from: string }): Promise<VerifyResult> {
  requireUsableDatabase();
  const cboe = await downloadCboe();
  const outcomes = await readOutcomes(getDb());
  const database = databaseOf(process.env.DATABASE_URL);
  return { ...verifyAgainstCboe(outcomes, cboe, opts.from), database };
}

// ── Exit codes ──────────────────────────────────────────────────────────────

export function exitCodeOf(result: RunResult): 0 | 1 {
  const a = result.applied;
  // A plan with a non-NULL close it did not make, or one whose through date
  // Cboe has not posted, cannot be applied, and a guarded write that matched
  // nothing is a run that did not do what it planned.
  if (result.plan.unplanned.length > 0 || result.plan.notPosted !== null) {
    return 1;
  }
  return a !== null && (a.changedSinceRead.length > 0 || a.written < a.planned)
    ? 1
    : 0;
}

export function exitCodeOfUndo(result: UndoResult): 0 | 1 {
  return result.apply &&
    (result.changedSince.length > 0 || result.restored < result.rows)
    ? 1
    : 0;
}

/** A mismatch, and a NULL close where Cboe has the row: both are a miss. */
export const exitCodeOfVerify = (result: VerifyResult): 0 | 1 =>
  result.mismatches.length > 0 || result.nulls.length > 0 ? 1 : 0;

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs {
  apply: boolean;
  /** Confirms an apply of a plan that covers every date. */
  all: boolean;
  date: string | null;
  through: string | null;
  verifyFrom: string | null;
  planFile: string | null;
  undoFile: string | null;
  backupDir: string;
  envFile: string | null;
  help: boolean;
}

export const USAGE = `Usage: npx tsx scripts/backfill-vix3m-close.ts --through <D> [--date <D>]
       npx tsx scripts/backfill-vix3m-close.ts --plan <dry-run file> [--apply] [--all]
       npx tsx scripts/backfill-vix3m-close.ts --undo-file <undo file> [--apply]
       npx tsx scripts/backfill-vix3m-close.ts --verify-from <D>

Fills outcomes.vix3m_close, the VIX3M close of each session, from Cboe's public
VIX3M_History.csv, where it is NULL. Each date is checked against Cboe's VIX
close first: outcomes.vix_close must be set and within 0.01 of it, or the date is
skipped and listed (a date shift shows up here). A date Cboe has no VIX3M row for
is skipped too. A non-NULL vix3m_close is never changed.

--through is required and is the last date the backfill touches: run it after
Cboe posts both of that day's files (VIX3M about 16:30 CT, VIX can be later;
fetch-outcomes has run at 15:25 CT) and before the live writer ships, with
--through the newest outcomes date.
A --through later than the newest outcomes date is refused. So is a run before
either Cboe file has the --through date: it names the file that is behind,
exits 1 and says when to re-run.
The apply refuses when any row on or before --through holds a vix3m_close that
no undo file of this tool in --backup-dir records, whether or not it matches
Cboe (a live write: --through is too late). A close the one date apply wrote is
this tool's only through its undo file, so pass the same --backup-dir to every
run of one backfill.

The dry run is the default: it downloads Cboe's two files, reads the database
DATABASE_URL points at (production, in .env.local) and writes nothing to it. It
prints the counts, every date to fill with the value and the VIX it was checked
against, and every skipped date with the reason. It writes a plan file under
${BACKUP_DIR}/. --apply needs --plan <that file>: it plans afresh, refuses unless
every date is the file's (and the file was written for this database, host and
name), writes an undo file under ${BACKUP_DIR}/ first (never overwriting one), then
every write in one transaction (500 to a statement), each only where vix3m_close
is still NULL and vix_close is still the value checked. --plan without --apply
only checks the file. --undo-file sets the written dates back to NULL, each only
where the row still holds the value written. It matches on value, so it can
also NULL an equal live write on a date it covers.
A full undo needs both the one-date file and the --all file: each apply writes
its own undo file.

One date first: a plan with no --date covers every date through --through, and is
applied only with --all as well. Dry-run one date with --date, apply that plan,
hand-check it against Cboe's file, then the rest.

--verify-from <D> is read-only: it compares the live vix3m_close of every
session from D on with Cboe's close to within 0.01 and lists every mismatch, the
NULL closes and the sessions Cboe has no row for yet. Exit 1 on a mismatch or a NULL close.

Files: the plan and the undo file are written under --backup-dir, and every
report and error prints their absolute paths. The default is relative to the
working directory and git ignores it, so pass --backup-dir <a durable folder>
for a production run: the undo file is what an undo reads.

Options:
  --through <D>      last date to touch, YYYY-MM-DD (required for a dry run)
  --date <D>         only this date, YYYY-MM-DD
  --plan <f>         a dry-run file: check it, or with --apply write it
  --apply            write the plan named by --plan
  --all              with --apply --plan: confirm a plan that covers every date
                     (apply one date first, then this)
  --dry-run          the default, said aloud; contradicts --apply
  --undo-file <f>    set a backfill's dates back to NULL (with --apply; without
                     it, only counts)
  --verify-from <D>  read-only check of the live closes from D on against Cboe
  --backup-dir <d>   where the plan and the undo file go (default ${BACKUP_DIR})
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

const IsoDate = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date, YYYY-MM-DD, or the error that names the flag. */
export function checkDate(flag: string, value: string | undefined): string {
  if (value === undefined || value.startsWith('--')) {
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

function needValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

/** The mode's own flags: the ones that name what a run reads. */
function checkModes(args: CliArgs, dryRun: boolean): void {
  if (dryRun && args.apply) {
    throw new Error('--dry-run and --apply contradict each other');
  }
  if (args.verifyFrom !== null) {
    if (
      args.apply ||
      args.all ||
      args.date !== null ||
      args.through !== null ||
      args.planFile !== null ||
      args.undoFile !== null
    ) {
      throw new Error(
        '--verify-from is read-only and stands alone: it contradicts --apply, --all, --date, --through, --plan and --undo-file',
      );
    }
    return;
  }
  if (
    args.undoFile !== null &&
    (args.date !== null || args.through !== null || args.planFile !== null)
  ) {
    throw new Error(
      '--undo-file restores an undo file: it contradicts --date, --through and --plan',
    );
  }
  if (args.planFile !== null && (args.date !== null || args.through !== null)) {
    throw new Error(
      '--plan names its own scope: it contradicts --date and --through',
    );
  }
  if (args.apply && args.undoFile === null && args.planFile === null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written',
    );
  }
  if (args.all && !(args.apply && args.planFile !== null)) {
    throw new Error(
      '--all only confirms --apply --plan <dry-run file>: it lets a plan that covers every date be applied. Apply one date first',
    );
  }
  if (args.planFile === null && args.undoFile === null) {
    if (args.through === null) {
      throw new Error(
        '--through <date> is required: it is the last date the backfill may touch (the newest outcomes date, when it runs before the live writer ships)',
      );
    }
    if (args.date !== null && args.date > args.through) {
      throw new Error('--date must be on or before --through');
    }
  }
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    apply: false,
    all: false,
    date: null,
    through: null,
    verifyFrom: null,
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
      case '--date':
        args.date = checkDate(flag, next);
        i += 1;
        break;
      case '--through':
        args.through = checkDate(flag, next);
        i += 1;
        break;
      case '--verify-from':
        args.verifyFrom = checkDate(flag, next);
        i += 1;
        break;
      case '--plan':
        args.planFile = needValue(flag, next);
        i += 1;
        break;
      case '--undo-file':
        args.undoFile = needValue(flag, next);
        i += 1;
        break;
      case '--backup-dir':
        args.backupDir = needValue(flag, next);
        i += 1;
        break;
      case '--env-file':
        args.envFile = needValue(flag, next);
        i += 1;
        break;
      default:
        throw new Error(`unknown argument ${flag ?? ''}. Try --help.`);
    }
  }
  if (args.help) return args;
  checkModes(args, dryRun);
  return args;
}

// ── The report ──────────────────────────────────────────────────────────────

const REASON_LABEL: Record<SkipReason, string> = {
  no_cboe_vix3m: 'No Cboe VIX3M row',
  no_vix_close: 'No VIX to check (outcomes.vix_close is NULL)',
  no_cboe_vix: 'No Cboe VIX row to check against',
  vix_mismatch: 'VIX mismatch (more than 0.01 from Cboe)',
  bad_cboe_value: 'A close that is not a 2-decimal value',
};

const scopeText = (scope: Scope): string =>
  scope.date === null
    ? `every date through ${scope.through}`
    : `${scope.date} (through ${scope.through})`;

function skipLines(skips: readonly Skip[]): string[] {
  const lines: string[] = [];
  for (const reason of Object.keys(REASON_LABEL) as SkipReason[]) {
    const group = skips.filter((s) => s.reason === reason);
    if (group.length === 0) continue;
    if (reason === 'vix_mismatch' || reason === 'bad_cboe_value') {
      lines.push(`${REASON_LABEL[reason]} (${group.length}):`);
      for (const s of group.slice(0, 12)) {
        lines.push(`  ${s.date}: ${s.detail}`);
      }
      if (group.length > 12) lines.push(`  ... and ${group.length - 12} more`);
    } else {
      lines.push(
        ...listLine(
          REASON_LABEL[reason],
          group.map((s) => s.date),
        ),
      );
    }
  }
  return lines;
}

export function formatReport(
  result: Pick<RunResult, 'plan' | 'planFile'>,
): string {
  const { plan } = result;
  const lines: string[] = [
    `Scope: ${scopeText(plan.scope)}`,
    `outcomes rows read (on or before ${plan.scope.through}): ${plan.outcomesRead}`,
    `Planned: ${plan.fills.length} dates to fill (vix3m_close NULL -> Cboe close), ${plan.alreadySet.length} already written by this tool, ${plan.skips.length} skipped, ${plan.unplanned.length} unplanned non-NULL`,
  ];
  if (plan.notPosted !== null) {
    lines.push(
      '',
      `NOT POSTED: ${notPostedText(plan.notPosted)} --apply will refuse until then.`,
    );
  }
  if (plan.fills.length > 0) {
    lines.push('', 'Dates to fill, with the outcomes VIX each was checked on:');
    for (const f of plan.fills) {
      lines.push(
        `  ${f.date}  VIX3M ${f.vix3m}  (outcomes vix_close ${f.vix})`,
      );
    }
  }
  if (plan.skips.length > 0) lines.push('', ...skipLines(plan.skips));
  if (plan.unplanned.length > 0) {
    lines.push(
      '',
      `REFUSED: ${plan.unplanned.length} non-NULL vix3m_close values no undo file of this tool records, left as they are. --apply will refuse until --through is before them (or, if this tool wrote them, until the same --backup-dir is passed):`,
    );
    for (const u of plan.unplanned.slice(0, 12)) {
      lines.push(`  ${u.date}: stored ${u.stored}, ${u.why}`);
    }
    if (plan.unplanned.length > 12) {
      lines.push(`  ... and ${plan.unplanned.length - 12} more`);
    }
  }
  if (result.planFile !== null) lines.push('', `Plan file: ${result.planFile}`);
  return lines.join('\n');
}

export function formatApplyReport(applied: ApplyResult): string {
  if (applied.planned === 0)
    return 'Nothing to write: no date is left to fill.';
  const lines = [
    `Wrote ${applied.written} of ${applied.planned} planned writes.`,
    `Undo file: ${applied.undoFile ?? 'none'}`,
    'Earlier applies have their own undo files: a full undo needs each of them.',
  ];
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
    return `The undo file holds ${result.rows} writes. Add --apply to undo them, each only where the row still holds the value written.`;
  }
  const lines = [`Restored ${result.restored} of ${result.rows} writes.`];
  if (result.changedSince.length > 0) {
    lines.push(
      ...listLine(
        'Changed since the backfill, not restored',
        result.changedSince,
      ),
    );
  }
  return lines.join('\n');
}

export function formatVerifyReport(result: VerifyResult): string {
  const lines = [
    `Sessions from ${result.from} on: ${result.compared} hold a close and have a Cboe row, ${result.matched} match within 0.01, ${result.mismatches.length} do not`,
  ];
  if (result.mismatches.length > 0) {
    lines.push('', 'Mismatches (stored vs Cboe):');
    for (const m of result.mismatches) {
      lines.push(`  ${m.date}: stored ${m.stored}, Cboe ${m.cboe}`);
    }
  }
  lines.push(
    ...listLine(
      'NULL close, Cboe has the row (Schwab gave none)',
      result.nulls,
    ),
    ...listLine('No Cboe VIX3M row yet, not compared', result.unverified),
  );
  return lines.join('\n');
}
