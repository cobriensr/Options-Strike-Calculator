/**
 * The file, date and undo-status helpers the production repair tools share
 * (spec: docs/superpowers/specs/2026-12-14-repair-tool-shared-helpers.md).
 *
 * Each repair library follows one template: a dry run writes a plan file,
 * `--apply --plan F` re-plans and writes only if the plan still holds, and
 * `--undo-file F` restores a backup. These are the parts of that template that
 * do not differ by tool, so a fix to one reaches all. What each tool plans, its
 * plan and backup schemas, its report and its arguments stay in the tool.
 *
 * Every path these helpers print, throw or return is absolute, so a report or
 * an error names a file that can be opened from anywhere, whatever the working
 * directory was when the run started.
 *
 * The two database refusals (`requireSameDatabase`, `requireUsableDatabase`)
 * are in db-host.ts, beside the `databaseOf` they wrap.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const IsoDate = /^\d{4}-\d{2}-\d{2}$/;

/** A date as the plan and backup files hold it: the shape, not the calendar. */
export const DateText = z.string().regex(IsoDate);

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

/** A real calendar date, YYYY-MM-DD, or the error that names the flag. */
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

/**
 * Exit status of an undo: 1 for an apply that restored fewer than the file
 * holds or found a row changed since, else 0 (a count without `--apply`
 * restores nothing and is always 0). Typed by the fields it reads, so each
 * tool's own `UndoResult` fits: `changedSince` is a list of dates in most
 * tools and of tables and dates in the flow-sign repair, and only its length
 * is read.
 */
export function exitCodeOfUndo(result: {
  apply: boolean;
  rows: number;
  restored: number;
  changedSince: readonly unknown[];
}): 0 | 1 {
  return result.apply &&
    (result.changedSince.length > 0 || result.restored < result.rows)
    ? 1
    : 0;
}

/** The reach of a run, as the tools whose scope names it by these three fields hold it. */
interface RunScope {
  date: string | null;
  since: string | null;
  until: string | null;
}

/**
 * What the file names say about the run's reach: a date, a range or all.
 * Typed by the fields it reads, so each tool's own `Scope` fits.
 */
export function scopeLabel(scope: RunScope): string {
  if (scope.date != null) return scope.date;
  if (scope.since == null && scope.until == null) return 'all';
  return `${scope.since ?? 'first'}..${scope.until ?? 'last'}`;
}

/**
 * Whether a plan reaches more than one date: its scope is not a single date
 * (`--date`, or `--since` and `--until` naming the same one). This is the scope
 * the dry run was given and its plan file records, not the dates that happened
 * to need a write: a dry run with no arguments is an all-dates plan even when
 * one date has repairs. An apply of such a plan needs `--all`.
 */
export function coversManyDates(scope: RunScope): boolean {
  if (scope.date != null) return false;
  return !(scope.since != null && scope.since === scope.until);
}
