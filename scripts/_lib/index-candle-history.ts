/**
 * The shared part of the index-candle history tools (scripts/index-candle-
 * history.ts; spec docs/superpowers/specs/2026-12-05-index-candles-schwab-
 * design.md, Phases 7-8; plan docs/superpowers/plans/2026-12-08-index-candles-
 * history.md). Each step (H1, H2, H4, H5, the classification) rewrites
 * index_candles_1m history on production data, so what makes it reversible is
 * here, once:
 *
 *   the guards       `historyGuard` (market hours; Schwab's crons) and
 *                    `checkDates` (never a date on or after the switch floor,
 *                    never any date when there is no floor).
 *   the backup       `backupIndexDay`: the day's exact window as JSONL, then
 *                    the manifest, both read back, before any write.
 *   the commit       `commitManifest`: the manifest rewritten committed.
 *   the undo         `undoHistory`: the backed-up rows put back, the minutes
 *                    the run inserted deleted (an h5 run's ETF bars first, in
 *                    etf_candles_1m, then its index rows). It works the same
 *                    on a manifest that never got committed. A classify run
 *                    changed no price, only `source`, so its undo sets the
 *                    rows it labelled back to NULL instead (`undoClassify`).
 *   changed days     `changedDays`: what the rebuilds downstream must redo.
 *
 * The flags and the usage text are in index-candle-history-args.ts.
 *
 * The order inside a day, which each step keeps (this module gives the
 * pieces, not the order): every backup file, then the manifest
 * (`committed: false`), then the writes through `writeIndexRows`, then
 * `commitManifest`. A backup that does not read back throws before any write.
 * A rejected write leaves the manifest uncommitted and the day failed.
 *
 * Writers: `HISTORY_WRITERS`, never the live cron's, so the settle's floor
 * (`readSwitchFloor`) does not move. Fences: H1 and H2 overwrite only a row
 * that is not already Schwab's (`HISTORY_FENCE`), H4 only a fitted one
 * (`CLIP_FENCE`), the undo any row (`TRUE`).
 *
 * Files go to the main checkout's docs/tmp/spx-candle-repair/history/
 * (gitignored), found through git as the older repair CLI finds its folder.
 */

import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NeonQueryFunction } from '@neondatabase/serverless';

import { withDbRetry } from '../../api/_lib/db.js';
import {
  INDEX_SYMBOLS,
  type BarSource,
  type StoredSymbol,
} from '../../api/_lib/index-bar-rules.js';
import {
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  readSwitchFloor,
  writeIndexRows,
  type HistoryIndexRow,
} from '../../api/_lib/index-candles-write.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import {
  EXIT_FAILED,
  EXIT_GUARD_STOP,
  EXIT_OK,
  WRITE_BATCH,
  chunk,
  marketHoursRefusal,
} from './backfill-cli.mjs';
import { backupDirFromGit } from './backup-dir-from-git.mjs';
import {
  deleteEtfMinutes,
  loadEtfUndoPlan,
  restoreEtfRows,
} from './etf-candle-rows.js';
import { isIsoDate, type HistoryKind } from './index-candle-history-args.js';
import {
  parseBackupText,
  stampOf,
  writeBackup,
  type BackupShape,
} from './index-candle-backup.mjs';
import { schwabCronsBusyRefusal } from './schwab-local.mjs';

type Sql = NeonQueryFunction<false, false>;

// ── Writers and fences ─────────────────────────────────────

/** The revision-log writer of each step. None is the live cron's. */
export const HISTORY_WRITERS = {
  h1: 'history-h1',
  h2: 'history-h2',
  h4: 'history-h4',
  h5: 'history-h5',
  undo: 'history-undo',
} as const;

/** H1 and H2 overwrite a stored row unless it already is Schwab's own. */
export const HISTORY_FENCE =
  "index_candles_1m.source IS DISTINCT FROM 'schwab'";

/** H4 clips only a fitted row. */
export const CLIP_FENCE = "index_candles_1m.source = 'etf_fit'";

/**
 * The kinds whose manifest backs up index_candles_1m rows, which the undo puts
 * back through `writeIndexRows`. H5's manifest also names an ETF backup, which
 * the undo restores first (`loadEtfUndoPlan`). `classify` is not one: it has
 * an undo of its own, `undoClassify`, since it writes only `source`, outside
 * the revision log.
 */
const INDEX_ROW_KINDS: ReadonlySet<string> = new Set(['h1', 'h2', 'h4', 'h5']);

const STORED_SYMBOLS: readonly string[] = INDEX_SYMBOLS.map((s) => s.stored);
const SOURCES: ReadonlySet<string> = new Set<BarSource>([
  'schwab',
  'etf_live',
  'etf_fit',
]);
const MARKET_TIMES: ReadonlySet<string> = new Set(['pr', 'r', 'po']);

// ── The backup folder ──────────────────────────────────────

/** This module's folder, where git is asked for the main checkout. */
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The main checkout's docs/tmp/spx-candle-repair/history/. Run from a worktree
 * it still names the main checkout: the files live in a gitignored folder that
 * outlives the worktree. Throws when git cannot name it, so a worktree with no
 * git in reach never gets as far as a write.
 */
export function historyBackupDir(): string {
  return join(backupDirFromGit(HERE), 'history');
}

// ── The guards ─────────────────────────────────────────────

/**
 * The refusal to print when a run may not start now, or null: none on a
 * weekday 08:15-15:30 CT (the live crons' hours), and, when the step calls
 * Schwab (`fetchesSchwab`), none on a weekday 13:00-22:59 UTC either (7:00 AM-
 * 4:59 PM CT; 8:00 AM-5:59 PM in daylight time), so the token is never
 * refreshed while the Schwab crons run. Dry runs use it too: h2, h4 and h5 call
 * it for a dry run, since a dry run makes the same UW and Schwab calls, so it
 * guards reads as well as writes; h1, classify and undo call it only to apply
 * (an h1 dry run that fetches Schwab is held to the Schwab window alone). Both
 * hours read the clock themselves. There is no flag to lift either, so the
 * texts name none.
 */
export function historyGuard({
  fetchesSchwab,
}: {
  fetchesSchwab: boolean;
}): string | null {
  return (
    marketHoursRefusal({ allowMarketHours: false, offerFlag: false }) ??
    (fetchesSchwab ? schwabCronsBusyRefusal({ offerFlag: false }) : null)
  );
}

/**
 * The refusal to print when a date may not be touched, or null: no date at all
 * while there is no switch floor (`readSwitchFloor` is null), and no date on or
 * after it. The live cron wrote from the floor on, and its rows are not the
 * history's to rewrite. Dates are `YYYY-MM-DD`.
 */
export function checkDates(
  dates: readonly string[],
  floor: string | null,
): string | null {
  if (floor === null) {
    return (
      'Refusing every date: there is no switch floor, because the live cron has ' +
      'written no session yet.'
    );
  }
  const late = dates.filter((date) => date >= floor);
  if (late.length === 0) return null;
  return (
    `Refusing ${late.join(', ')}: on or after the switch floor ${floor}, ` +
    "where the live cron's own rows begin."
  );
}

// ── Manifests ──────────────────────────────────────────────

/** A history run's manifest: what was backed up, what the run inserts, whether it finished. */
export interface HistoryManifest {
  version: 1;
  kind: string;
  symbol: StoredSymbol;
  /** The ET trading day, `YYYY-MM-DD`. */
  date: string;
  /** The JSONL backup's path. */
  backup: string;
  /** ISO start of every row in the backup, oldest first. */
  backedUpMinutes: string[];
  /** ISO start of every planned minute with no stored row: the run inserts these. */
  insertedMinutes: string[];
  /** The database's clock when the backup was read, ISO: revisions the run logs are not older. */
  marker: string;
  /** False from the backup until `commitManifest`, after the writes. */
  committed: boolean;
  /**
   * True once `undoHistory` has finished an apply (the restore and the delete
   * both done). Absent until then. `runUndo` does not count an undone manifest
   * as a newer run that must be undone first, and refuses to undo it again.
   */
  undone?: boolean;
  /** A step's own fields (`backupIndexDay`'s `extra`). */
  [field: string]: unknown;
}

/**
 * The fields of a classify manifest beyond the common ones (the `extra` of its
 * `backupIndexDay`): the ids of the rows the run planned to label, by the class
 * it gave them. `undoClassify` reads them: only a row listed here, backed up
 * with a NULL source and still holding its class, is set back to NULL (a row
 * another writer gave a source before the backup is listed but not labelled).
 */
export interface ClassifyFields {
  etfFitIds: number[];
  etfLiveIds: number[];
}

const MANIFEST_VERSION = 1;

/** The fields `backupIndexDay` sets, which a step's `extra` may not carry. */
const MANIFEST_FIELDS: ReadonlySet<string> = new Set([
  'version',
  'kind',
  'symbol',
  'date',
  'backup',
  'backedUpMinutes',
  'insertedMinutes',
  'marker',
  'committed',
  'undone',
]);

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string');

function isHistoryManifest(doc: unknown): doc is HistoryManifest {
  if (doc === null || typeof doc !== 'object') return false;
  const m = doc as Record<string, unknown>;
  return (
    m.version === MANIFEST_VERSION &&
    typeof m.kind === 'string' &&
    m.kind !== '' &&
    typeof m.symbol === 'string' &&
    STORED_SYMBOLS.includes(m.symbol) &&
    isIsoDate(m.date) &&
    typeof m.backup === 'string' &&
    isStringList(m.backedUpMinutes) &&
    isStringList(m.insertedMinutes) &&
    typeof m.marker === 'string' &&
    m.marker !== '' &&
    typeof m.committed === 'boolean' &&
    (m.undone === undefined || typeof m.undone === 'boolean')
  );
}

/** Read a manifest's text; throws on anything that is not a version-1 history manifest. */
function parseHistoryManifest(text: string, file: string): HistoryManifest {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `manifest ${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!isHistoryManifest(doc)) {
    throw new Error(`${file} is not a history manifest (version 1)`);
  }
  return doc;
}

async function readManifest(file: string): Promise<HistoryManifest> {
  return parseHistoryManifest(await readFile(file, 'utf8'), file);
}

// ── The backup of a day ────────────────────────────────────

/** The backup's columns, in a fixed order, all text (or null). `source` is NULL on a row written before migration #216. */
const BACKUP_COLUMNS = [
  'id',
  'symbol',
  'date',
  'timestamp',
  'open',
  'high',
  'low',
  'close',
  'volume',
  'market_time',
  'source',
  'spx_schwab_price',
  'ndx_schwab_price',
  'created_at',
] as const;

type BackupRow = Record<(typeof BACKUP_COLUMNS)[number], string | null>;

const BACKUP_SHAPE: BackupShape<BackupRow> = {
  isRow: (value) =>
    value !== null &&
    typeof value === 'object' &&
    BACKUP_COLUMNS.every((c) => {
      const v = (value as Record<string, unknown>)[c];
      return typeof v === 'string' || v === null;
    }),
  project: (value) =>
    Object.fromEntries(
      BACKUP_COLUMNS.map((c) => [c, value[c] as string | null]),
    ) as BackupRow,
};

/** What `backupIndexDay` is asked to back up. */
export interface BackupSpec {
  kind: HistoryKind;
  symbol: StoredSymbol;
  /** The ET trading day, `YYYY-MM-DD`. */
  date: string;
  /** The minutes the step will write, ISO (`IndexBarRow.timestamp`). */
  plannedMinutes: readonly string[];
  /** The step's own manifest fields (H5's ETF backup, H2's ratio). */
  extra?: Record<string, unknown>;
}

/**
 * A planned minute in the form the database and the writers use. Throws on a
 * value that is not a time and on a minute that is not on `date` (ET).
 * `backupIndexDay` runs it on every planned minute; a dry run that would
 * otherwise reach no backup runs it too, so it never plans a day `--apply`
 * would refuse (classify does).
 */
export function canonicalMinute(value: string, date: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`planned minute ${JSON.stringify(value)} is not a time`);
  }
  const iso = new Date(ms).toISOString();
  // A minute of another day would be missing from the backup's window, and the
  // write would change a row the backup does not hold.
  if (getETDateStr(new Date(ms)) !== date) {
    throw new Error(`planned minute ${iso} is not on ${date} (ET)`);
  }
  return iso;
}

/**
 * Back up one day before a step writes it. Reads the day's regular (`r`) rows
 * plus every stored row, of any `market_time`, at a planned minute (the write
 * turns such a row into a regular one), all columns, `source` included. Writes
 * them as JSONL and reads the file back, then writes the manifest `{ version,
 * kind, symbol, date, backup, backedUpMinutes, insertedMinutes, marker,
 * committed: false, ...extra }` and reads that back too. `insertedMinutes` are
 * the planned minutes with no stored row. The manifest exists, uncommitted,
 * before the first write, so a run that dies after it can be undone. Writes
 * nothing to the database. Pre- and post-market rows at no planned minute are
 * not touched by a step, so they are not in the window.
 *
 * Throws, writing nothing to the database, when the spec is malformed, git
 * cannot name the backup folder, a file does not read back as written, or the
 * database read fails.
 */
export async function backupIndexDay(
  sql: Sql,
  spec: BackupSpec,
): Promise<{ manifestFile: string; manifest: HistoryManifest }> {
  const { kind, symbol, date, extra = {} } = spec;
  if (!isIsoDate(date)) {
    throw new Error(`date ${JSON.stringify(date)} is not a YYYY-MM-DD date`);
  }
  if (!STORED_SYMBOLS.includes(symbol)) {
    throw new Error(`symbol ${JSON.stringify(symbol)} is not SPX or NDX`);
  }
  const taken = Object.keys(extra).filter((k) => MANIFEST_FIELDS.has(k));
  if (taken.length > 0) {
    throw new Error(
      `extra carries ${taken.map((k) => JSON.stringify(k)).join(', ')}, a field the manifest sets itself`,
    );
  }
  const planned = [
    ...new Set(spec.plannedMinutes.map((m) => canonicalMinute(m, date))),
  ].sort();
  const dir = historyBackupDir();

  const marker = await readMarker(sql);
  const rows = await readWindow(sql, symbol, date, planned);

  const base = join(dir, `${symbol}-${date}-${kind}-${stampOf(new Date())}`);
  const backup = `${base}.jsonl`;
  const manifestFile = `${base}.manifest.json`;
  await writeBackup(dir, backup, rows, BACKUP_SHAPE);

  const stored = new Set(rows.map((r) => r.timestamp));
  const manifest: HistoryManifest = {
    version: MANIFEST_VERSION,
    kind,
    symbol,
    date,
    backup,
    backedUpMinutes: rows.map((r) => r.timestamp as string),
    insertedMinutes: planned.filter((m) => !stored.has(m)),
    marker,
    committed: false,
    // After the fields above: `extra` may not carry any of them (checked).
    ...extra,
  };
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  });
  const back = await readManifest(manifestFile);
  if (JSON.stringify(back) !== JSON.stringify(manifest)) {
    throw new Error(`manifest ${manifestFile} does not read back as written`);
  }
  return { manifestFile, manifest };
}

/** The database's clock, ISO UTC, as the revision log's `seen_at` reads. */
async function readMarker(sql: Sql): Promise<string> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS marker
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as { marker: string }[];
  const marker = rows[0]?.marker;
  if (marker === undefined)
    throw new Error("the database's clock read nothing");
  return marker;
}

/** The day's regular rows and every row at a planned minute, as text, oldest first. */
async function readWindow(
  sql: Sql,
  symbol: string,
  date: string,
  planned: string[],
): Promise<BackupRow[]> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT id::text AS id, symbol, date::text AS date,
             to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
             open::text AS open, high::text AS high, low::text AS low,
             close::text AS close, volume::text AS volume, market_time, source,
             spx_schwab_price::text AS spx_schwab_price,
             ndx_schwab_price::text AS ndx_schwab_price,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
      FROM index_candles_1m
      WHERE symbol = ${symbol}
        AND date = ${date}::date
        AND (market_time = 'r' OR timestamp = ANY(${planned}::timestamptz[]))
      ORDER BY timestamp
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as Record<string, string | null>[];
  return rows.map((r) => BACKUP_SHAPE.project(r));
}

/**
 * Replace a manifest's file. Written to a temp file and renamed over it, so a
 * write that fails halfway leaves the manifest as it was, not torn (an
 * unreadable manifest cannot be undone).
 */
async function replaceManifest(
  manifestFile: string,
  manifest: HistoryManifest,
): Promise<void> {
  const temp = `${manifestFile}.tmp`;
  await writeFile(temp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await rename(temp, manifestFile);
}

/**
 * Rewrite the manifest `committed: true`, after the step's writes. Already
 * committed: nothing to do.
 */
export async function commitManifest(
  manifestFile: string,
): Promise<HistoryManifest> {
  const manifest = await readManifest(manifestFile);
  if (manifest.committed) return manifest;
  const committed = { ...manifest, committed: true };
  await replaceManifest(manifestFile, committed);
  return committed;
}

/** Rewrite the manifest `undone: true`, once the undo has restored and deleted. Already undone: nothing to do. */
async function markUndone(manifestFile: string): Promise<void> {
  const manifest = await readManifest(manifestFile);
  if (manifest.undone === true) return;
  await replaceManifest(manifestFile, { ...manifest, undone: true });
}

// ── Undo ───────────────────────────────────────────────────

/** What an undo did, or (without `apply`) would do. */
export interface UndoReport {
  manifestFile: string;
  kind: string;
  symbol: StoredSymbol;
  date: string;
  committed: boolean;
  apply: boolean;
  /**
   * Backed-up rows the undo puts back. For a classify run: the rows it
   * labelled, which the backup holds with a NULL source.
   */
  backedUp: number;
  /** Minutes the run inserted, which the undo deletes. */
  inserted: number;
  /**
   * Rows the undo changed (0 in a dry run). Rows already as backed up are left.
   * For a classify run: the rows set back to NULL, of `backedUp`.
   */
  restored: number;
  /** Rows the undo deleted (0 in a dry run). */
  removed: number;
  /** An h5 run's ETF side, which the undo does before the index rows; absent for the other kinds. */
  etf?: {
    ticker: string;
    /** Backed-up ETF bars the undo puts back. */
    backedUp: number;
    /** Minutes the run inserted into etf_candles_1m, which the undo deletes. */
    inserted: number;
    /** ETF bars the undo changed (0 in a dry run). Bars already as backed up are left. */
    restored: number;
    /** ETF bars the undo deleted (0 in a dry run). */
    removed: number;
  };
}

function requiredText(row: BackupRow, column: keyof BackupRow): string {
  const value = row[column];
  if (value === null) {
    throw new Error(
      `backup row ${row.symbol} ${row.timestamp} has no ${column}`,
    );
  }
  return value;
}

function requiredNumber(row: BackupRow, column: keyof BackupRow): number {
  const text = requiredText(row, column);
  const n = Number(text);
  if (!Number.isFinite(n)) {
    throw new Error(
      `backup row ${row.symbol} ${row.timestamp} has ${column} ${JSON.stringify(text)}, not a number`,
    );
  }
  return n;
}

/** A backed-up row as the writer takes it: the values it held, a NULL source kept NULL. */
function toHistoryRow(row: BackupRow): HistoryIndexRow {
  const source = row.source;
  if (source !== null && !SOURCES.has(source)) {
    throw new Error(
      `backup row ${row.symbol} ${row.timestamp} has source "${source}", which index_candles_1m does not allow`,
    );
  }
  const marketTime = requiredText(row, 'market_time');
  if (!MARKET_TIMES.has(marketTime)) {
    throw new Error(
      `backup row ${row.symbol} ${row.timestamp} has market_time "${marketTime}", which index_candles_1m does not allow`,
    );
  }
  return {
    symbol: requiredText(row, 'symbol') as StoredSymbol,
    date: requiredText(row, 'date'),
    timestamp: requiredText(row, 'timestamp'),
    open: requiredNumber(row, 'open'),
    high: requiredNumber(row, 'high'),
    low: requiredNumber(row, 'low'),
    close: requiredNumber(row, 'close'),
    volume: requiredNumber(row, 'volume'),
    market_time: marketTime as HistoryIndexRow['market_time'],
    source: source as BarSource | null,
  };
}

/** The manifest's backup rows, checked against the manifest before any write. */
async function loadBackedUp(
  manifest: HistoryManifest,
  manifestFile: string,
): Promise<BackupRow[]> {
  const rows = parseBackupText(
    await readFile(manifest.backup, 'utf8'),
    manifest.backup,
    BACKUP_SHAPE,
  );
  const matches =
    rows.length === manifest.backedUpMinutes.length &&
    rows.every(
      (r, i) =>
        r.symbol === manifest.symbol &&
        r.date === manifest.date &&
        r.timestamp === manifest.backedUpMinutes[i],
    );
  if (!matches) {
    throw new Error(
      `backup ${manifest.backup} does not match its manifest ${manifestFile} ` +
        '(row count, minutes, symbol or date)',
    );
  }
  return rows;
}

/**
 * Undo a history run from its manifest: put every backed-up row back with the
 * values it held, `source` (NULL included) and `market_time` too, through
 * `writeIndexRows` unfenced, as writer `history-undo` (so the log shows the
 * undo), then delete the minutes the run inserted, then mark the manifest
 * `undone: true`. It reads only the files in a dry run (no `apply`). It works
 * the same whether the manifest is committed or not, since a run that died
 * before its commit still wrote. A row already as backed up is left, so a
 * second undo straight after the first changes nothing. That holds only while
 * the day is as the first undo left it: the restore is unfenced and the delete
 * goes by minute, so an undo run again after anything else changed the day (a
 * later run, another writer) puts the backed-up values over that change and
 * deletes whatever row now sits on a minute the run inserted. The restore, the
 * delete and the mark are separate steps, in that order, so a failure between
 * them is finished by running the undo again; the delete's and the mark's
 * errors say so.
 *
 * What it puts back is the writer's columns only. A row that was deleted
 * since the run comes back with a new `id` and `created_at` and NULL
 * `spx_schwab_price` and `ndx_schwab_price`: the backup holds them, but the
 * restore does not write them. A step that deletes stored rows needs more than
 * this undo.
 *
 * Undo runs newest first. A backup is the whole day's regular rows, restored
 * unfenced, so undoing an older run while a newer one stands also reverts the
 * newer one, and undoing a run that is already undone would bring back what an
 * older run's undo took away. This function checks neither, so that a retry of
 * an undo that failed part-way works; `runUndo` checks both.
 *
 * An h5 run also changed etf_candles_1m, so its undo does that side first: the
 * backed-up ETF bars put back (`restoreEtfRows`: the five values, never `id`
 * or `inserted_at`), then the ETF minutes the run inserted deleted, and only
 * then the index rows as above. Each of the four writes is its own step, so a
 * failure after the first is finished by running the undo again, and each
 * error says which steps are done. Both backup files and the manifest's H5
 * fields (`etfTicker`, `etfBackup`, `etfInsertedMinutes`) are checked before
 * any write, a dry run included.
 *
 * A classify run is undone by `undoClassify`, which sets the rows it labelled
 * back to NULL and writes no revision.
 *
 * Refuses a kind it does not know, and a backup file that does not match its
 * manifest, before any write.
 */
export async function undoHistory(
  sql: Sql,
  manifestFile: string,
  { apply }: { apply: boolean },
): Promise<UndoReport> {
  const manifest = await readManifest(manifestFile);
  if (manifest.kind === 'classify') {
    return undoClassify(sql, manifestFile, manifest, { apply });
  }
  if (!INDEX_ROW_KINDS.has(manifest.kind)) {
    throw new Error(
      `undo does not know the manifest kind "${manifest.kind}" (manifest ${manifestFile})`,
    );
  }
  const backedUp = await loadBackedUp(manifest, manifestFile);
  const restore = backedUp.map(toHistoryRow);
  const etfPlan =
    manifest.kind === 'h5'
      ? await loadEtfUndoPlan(manifest, manifestFile)
      : null;
  const report: UndoReport = {
    manifestFile,
    kind: manifest.kind,
    symbol: manifest.symbol,
    date: manifest.date,
    committed: manifest.committed,
    apply,
    backedUp: restore.length,
    inserted: manifest.insertedMinutes.length,
    restored: 0,
    removed: 0,
    ...(etfPlan === null
      ? {}
      : {
          etf: {
            ticker: etfPlan.ticker,
            backedUp: etfPlan.backedUp.length,
            inserted: etfPlan.inserted.length,
            restored: 0,
            removed: 0,
          },
        }),
  };
  if (!apply) return report;

  if (etfPlan !== null && report.etf !== undefined) {
    // Nothing is changed yet, so a rejected restore needs no note: it is atomic.
    const put = await restoreEtfRows(sql, etfPlan.backedUp);
    report.etf.restored = put.inserted + put.updated;
    try {
      report.etf.removed = await deleteEtfMinutes(
        sql,
        etfPlan.ticker,
        etfPlan.inserted,
      );
    } catch (err) {
      throw new Error(
        `undo of ${manifestFile}: the backed-up ETF bars are restored, but the inserted ETF bars are not yet removed ` +
          `(${err instanceof Error ? err.message : String(err)}). Run the undo again.`,
        { cause: err },
      );
    }
  }
  let written: { inserted: number; updated: number };
  try {
    written = await writeIndexRows(sql, restore, {
      fence: 'TRUE', // unfenced: the undo puts back whatever the run replaced
      writer: HISTORY_WRITERS.undo,
    });
  } catch (err) {
    if (report.etf === undefined) throw err;
    throw new Error(
      `undo of ${manifestFile}: the ETF bars are put back and the inserted ETF bars removed, but the index rows are not yet restored ` +
        `(${err instanceof Error ? err.message : String(err)}). Run the undo again.`,
      { cause: err },
    );
  }
  report.restored = written.inserted + written.updated;
  try {
    report.removed = await deleteInserted(sql, manifest);
  } catch (err) {
    throw new Error(
      `undo of ${manifestFile}: the backed-up rows are restored, but the inserted minutes are not yet removed ` +
        `(${err instanceof Error ? err.message : String(err)}). Run the undo again.`,
      { cause: err },
    );
  }
  try {
    await markUndone(manifestFile);
  } catch (err) {
    throw new Error(
      `undo of ${manifestFile}: the rows are restored and the inserted minutes removed, but the manifest is not marked undone ` +
        `(${err instanceof Error ? err.message : String(err)}). Run the undo again to mark it.`,
      { cause: err },
    );
  }
  return report;
}

/** A row a classify run labelled, with the class it gave it. */
interface LabelledRow {
  id: number;
  source: 'etf_fit' | 'etf_live';
}

const isIdList = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every(Number.isInteger);

/**
 * The rows a classify manifest says it labelled, each with its class, checked
 * against the backup: every listed id must be a backed-up row, and none may be
 * listed twice. A listed row the backup holds with a source is left out: the
 * run lists the rows it planned from its own read, and a row another writer
 * gave a source after that read but before the backup's is in the backup with
 * it, which the run's NULL fence never labelled. A manifest that fails is not
 * read any further: an id taken on trust could set back a row the run never
 * touched.
 */
function labelledRows(
  manifest: HistoryManifest,
  backedUp: readonly BackupRow[],
  manifestFile: string,
): LabelledRow[] {
  const heldSource = new Map(backedUp.map((r) => [Number(r.id), r.source]));
  const seen = new Set<number>();
  const listed = new Map<number, LabelledRow['source']>();
  for (const [source, field] of [
    ['etf_fit', 'etfFitIds'],
    ['etf_live', 'etfLiveIds'],
  ] as const) {
    const ids = manifest[field];
    if (!isIdList(ids)) {
      throw new Error(
        `manifest ${manifestFile} has no ${field} list: a classify manifest names the rows it labelled`,
      );
    }
    for (const id of ids) {
      if (!heldSource.has(id)) {
        throw new Error(
          `manifest ${manifestFile} lists row ${id} as ${source}, but its backup holds no row ${id}`,
        );
      }
      if (seen.has(id)) {
        throw new Error(`manifest ${manifestFile} lists row ${id} twice`);
      }
      seen.add(id);
      if (heldSource.get(id) === null) listed.set(id, source);
    }
  }
  return [...listed].map(([id, source]) => ({ id, source }));
}

/**
 * Set the rows of a classify run back to NULL, each only while it still holds
 * the class the run gave it (`source = v.source`): a row a later step has given
 * another source (H1's `schwab`, H2's `etf_fit`) is that step's and stays. In
 * batches of up to `WRITE_BATCH`, in one transaction, so a rejected batch
 * leaves every row as it was. Returns how many rows were set back.
 */
async function clearSources(
  sql: Sql,
  rows: readonly LabelledRow[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const results = (await withDbRetry(
    () =>
      sql.transaction(
        chunk(rows, WRITE_BATCH).map(
          (batch) => sql`
            UPDATE index_candles_1m SET source = NULL
            FROM unnest(
              ${batch.map((r) => r.id)}::int[],
              ${batch.map((r) => r.source)}::text[]
            ) AS v(id, source)
            WHERE index_candles_1m.id = v.id
              AND index_candles_1m.source = v.source
            RETURNING index_candles_1m.id
          `,
        ),
      ),
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as unknown[][];
  return results.reduce((n, result) => n + result.length, 0);
}

/**
 * Undo a classify run: the rows its manifest lists set back to a NULL `source`
 * (`clearSources`), then the manifest marked `undone: true`. A classify run
 * changes only `source`, and logs nothing, so there is no price to restore and
 * no minute to delete. The backup and the manifest's id lists are checked
 * against each other before any write, a dry run included. Like the other
 * kinds it works on a manifest that never committed, and a rerun after a
 * failure finishes the job: the rows already back are not touched again, so
 * the mark's error says to run it again.
 */
async function undoClassify(
  sql: Sql,
  manifestFile: string,
  manifest: HistoryManifest,
  { apply }: { apply: boolean },
): Promise<UndoReport> {
  const backedUp = await loadBackedUp(manifest, manifestFile);
  const labelled = labelledRows(manifest, backedUp, manifestFile);
  const report: UndoReport = {
    manifestFile,
    kind: manifest.kind,
    symbol: manifest.symbol,
    date: manifest.date,
    committed: manifest.committed,
    apply,
    backedUp: labelled.length,
    inserted: 0,
    restored: 0,
    removed: 0,
  };
  if (!apply) return report;
  report.restored = await clearSources(sql, labelled);
  try {
    await markUndone(manifestFile);
  } catch (err) {
    throw new Error(
      `undo of ${manifestFile}: the sources are set back, but the manifest is not marked undone ` +
        `(${err instanceof Error ? err.message : String(err)}). Run the undo again to mark it.`,
      { cause: err },
    );
  }
  return report;
}

/** Delete the minutes a run inserted: planned minutes that had no stored row. */
async function deleteInserted(
  sql: Sql,
  manifest: HistoryManifest,
): Promise<number> {
  if (manifest.insertedMinutes.length === 0) return 0;
  const deleted = (await withDbRetry(
    () => sql`
      DELETE FROM index_candles_1m
      WHERE symbol = ${manifest.symbol}
        AND date = ${manifest.date}::date
        AND timestamp = ANY(${manifest.insertedMinutes}::timestamptz[])
      RETURNING id
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as unknown[];
  return deleted.length;
}

// ── Changed days ───────────────────────────────────────────

/**
 * Every manifest in `dir`, oldest file name first, each read. A folder not made
 * yet has none. Throws, naming the file, on a manifest it cannot read: a caller
 * that skipped it could miss a run.
 */
async function listManifests(
  dir: string,
): Promise<{ file: string; manifest: HistoryManifest }[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const found: { file: string; manifest: HistoryManifest }[] = [];
  for (const name of names.filter((n) => n.endsWith('.manifest.json')).sort()) {
    const file = join(dir, name);
    found.push({ file, manifest: await readManifest(file) });
  }
  return found;
}

/** A run of the asked kinds that never committed and was not undone: it may have written. */
export interface UncommittedRun {
  file: string;
  symbol: string;
  date: string;
  kind: string;
}

/** What `changedDays` found in the folder. */
export interface ChangedDays {
  /**
   * Symbol, then date, then the kinds that ran, sorted: the committed runs and
   * the uncommitted ones that were not undone (a run that died after its write
   * may have changed the day).
   */
  days: Map<string, Map<string, string[]>>;
  /**
   * The uncommitted runs that were not undone, oldest file name first. Their
   * days are in `days` too; this is for the note that says the run never
   * finished.
   */
  uncommitted: UncommittedRun[];
}

/**
 * The days a run changed: symbol, then date, then the kinds (of `kinds`) that
 * ran, sorted. Read from the manifests in `dir`: every committed one, and every
 * uncommitted one that was not undone, since a run that died between its write
 * and its commit changed the day and a rebuild must redo it (a re-run of the
 * day then plans nothing, so no later manifest would say so). Those uncommitted
 * runs are also returned in `uncommitted`, for the caller's note. An uncommitted
 * run that was undone is left out: the undo put the day back. An undone
 * committed run stays listed: its outputs may have been rebuilt in between, and
 * a rebuild of an unchanged day costs time, not correctness. Throws, naming the
 * file, on a manifest it cannot read: skipping it would leave a changed day off
 * the list. A folder not made yet lists nothing.
 */
export async function changedDays(
  dir: string,
  kinds: readonly string[],
): Promise<ChangedDays> {
  const found = new Map<string, Map<string, Set<string>>>();
  const uncommitted: UncommittedRun[] = [];
  for (const { file, manifest } of await listManifests(dir)) {
    if (!kinds.includes(manifest.kind)) continue;
    if (!manifest.committed) {
      if (manifest.undone === true) continue;
      uncommitted.push({
        file,
        symbol: manifest.symbol,
        date: manifest.date,
        kind: manifest.kind,
      });
    }
    const byDate = found.get(manifest.symbol) ?? new Map<string, Set<string>>();
    const ran = byDate.get(manifest.date) ?? new Set<string>();
    ran.add(manifest.kind);
    byDate.set(manifest.date, ran);
    found.set(manifest.symbol, byDate);
  }
  const sorted = <T>(entries: Iterable<[string, T]>): [string, T][] =>
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const days = new Map(
    sorted(found).map(([symbol, byDate]): [string, Map<string, string[]>] => [
      symbol,
      new Map(
        sorted(byDate).map(([date, ran]): [string, string[]] => [
          date,
          [...ran].sort(),
        ]),
      ),
    ]),
  );
  return { days, uncommitted };
}

/** A run that stands: not undone, and either committed or one that may have written. */
export interface StandingRun {
  file: string;
  kind: string;
  committed: boolean;
}

/**
 * The runs of `kinds` on one symbol and day that stand: every manifest in `dir`
 * that is not marked `undone`, committed or not (an uncommitted run may have
 * written before it died). `changedDays` cannot say this: it keeps an undone
 * run's day listed, and a step that must not run over another's output (H2 over
 * H4's clips) needs to know whether that output is still there. Oldest file
 * name first. Throws, naming the file, on a manifest it cannot read, since it
 * may be a run that stands; a folder not made yet has none.
 */
export async function standingRuns(
  dir: string,
  {
    kinds,
    symbol,
    date,
  }: { kinds: readonly string[]; symbol: string; date: string },
): Promise<StandingRun[]> {
  return (await listManifests(dir))
    .filter(
      ({ manifest }) =>
        kinds.includes(manifest.kind) &&
        manifest.symbol === symbol &&
        manifest.date === date &&
        manifest.undone !== true,
    )
    .map(({ file, manifest }) => ({
      file,
      kind: manifest.kind,
      committed: manifest.committed,
    }));
}

/** A run that may have written and was never committed or undone, and no later run of its kind stands. */
export interface StrandedRun {
  file: string;
  kind: string;
  symbol: string;
  date: string;
  /** The database's clock when its backup was read, the order the undo uses. */
  marker: string;
}

/**
 * The runs of one `kind` on one `symbol` that are stranded: `committed: false`,
 * not `undone`, and with no later manifest that stands (by `marker`, the order
 * `runUndo` uses) of the same kind for the same symbol and date. A later
 * manifest stands when it is not `undone`, committed or not. Such a run wrote,
 * or may have, and nothing since has covered the day: a re-run finds the day as
 * the run left it, plans nothing and reports "nothing to write". Oldest date
 * first, then oldest run; `date` keeps one day. A run with a later one that
 * stands is not named: that later run read the day as it stood, so the day was
 * not finished when it ran. A later run that was undone does not hide it: the
 * undo put that run's backup back, and the backup is the day as the earlier run
 * left it. Throws, naming the file, on a manifest it cannot read, since it may
 * be the run that stranded; a folder not made yet has none.
 */
export async function strandedRuns(
  dir: string,
  { kind, symbol, date }: { kind: string; symbol: string; date?: string },
): Promise<StrandedRun[]> {
  const mine = (await listManifests(dir)).filter(
    ({ manifest }) => manifest.kind === kind && manifest.symbol === symbol,
  );
  // The last backup of each day that still stands (an undone run's day is
  // back as before it): a run before it is not the last word on its day.
  const last = new Map<string, string>();
  for (const { manifest } of mine) {
    if (manifest.undone === true) continue;
    const seen = last.get(manifest.date);
    if (seen === undefined || manifest.marker > seen) {
      last.set(manifest.date, manifest.marker);
    }
  }
  return mine
    .filter(
      ({ manifest }) =>
        !manifest.committed &&
        manifest.undone !== true &&
        manifest.marker >= (last.get(manifest.date) ?? '') &&
        (date === undefined || manifest.date === date),
    )
    .map(({ file, manifest }) => ({
      file,
      kind: manifest.kind,
      symbol: manifest.symbol,
      date: manifest.date,
      marker: manifest.marker,
    }))
    .sort((a, b) => textOrder(a.date, b.date) || textOrder(a.marker, b.marker));
}

const textOrder = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/**
 * The lines that name stranded runs of one day: a headline, then for each its
 * manifest and the command that undoes it. The undo is `undo <manifest>
 * --apply`, as a failed day's lines give it, and it works on a manifest that
 * never committed; the day can be run again after it.
 */
export function strandedLines(
  head: string,
  runs: readonly StrandedRun[],
): string[] {
  const one = runs.length === 1;
  const count = `${runs.length} runs`;
  return [
    `${head}: STRANDED: ${one ? 'a run' : count} of this day never committed and ${one ? 'was' : 'were'} not undone, so ${one ? 'it' : 'they'} may have written`,
    ...runs.map(
      (run) =>
        `  manifest ${run.file} is not committed. Undo the day with: undo ${run.file} --apply`,
    ),
  ];
}

/** The end of a summary line when days were stranded: `, 2 stranded`; nothing when none were. */
export const strandedTail = (stranded: number): string =>
  stranded > 0 ? `, ${stranded} stranded` : '';

/** How far a run's writes fell short of its plans: rows missing, rows planned (on the days that wrote), days short. */
export interface ShortOfPlan {
  rows: number;
  planned: number;
  days: number;
}

/**
 * Why an h1 or h2 write can land fewer rows than it planned: their fence
 * (`HISTORY_FENCE`) keeps a row that is `schwab` by then. H4's fence
 * (`CLIP_FENCE`) keeps any row that is no longer `etf_fit`, so h4 has its own
 * wording.
 */
export const SCHWAB_FENCE_CAUSE =
  'a row another writer made schwab after the day was read is kept as it is';

/**
 * The summary line for a run whose writes landed fewer rows than they planned,
 * so the run is not passed off as complete; none when nothing fell short.
 * `cause` is why a row is kept as it is, in the step's own words.
 */
export function shortOfPlanLines(
  { rows, planned, days }: ShortOfPlan,
  cause: string,
): string[] {
  return rows > 0
    ? [
        `  short of the plan: ${rows} of ${planned} planned row(s), in ${days} day(s) (${cause})`,
      ]
    : [];
}

/** What a day that plans nothing to write finds when it looks for a stranded run. */
export interface StrandedCheck {
  status: 'clear' | 'stranded' | 'failed';
  lines: string[];
}

/**
 * The check a day makes when it plans nothing to write: is a run of this
 * command's `kind` on this `symbol` and `date` stranded (`strandedRuns`)? A day
 * that does write is not checked, because its new manifest is the later one.
 * Never rejects: a folder or manifest that cannot be read is a failed check,
 * with the reason in its line, since the manifest may be the run that stranded.
 * `head` is the day's own heading, which its lines start with.
 */
export async function strandedCheck(
  kind: string,
  symbol: string,
  date: string,
  head: string,
): Promise<StrandedCheck> {
  try {
    const runs = await strandedRuns(historyBackupDir(), {
      kind,
      symbol,
      date,
    });
    return runs.length === 0
      ? { status: 'clear', lines: [] }
      : { status: 'stranded', lines: strandedLines(head, runs) };
  } catch (err) {
    return {
      status: 'failed',
      lines: [
        `${head}: FAILED, the manifests could not be read to look for a run that never committed: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
}

/**
 * One line a changed day, `SPX 2026-11-12 h1,h4`, for one symbol or all, an
 * uncommitted run's day among them. Then, when a run of that symbol never
 * committed, a last line naming its manifest, `NOTE: 1 uncommitted
 * manifest(s): <file>`: its day is on the list above, but its run never
 * finished and may have written only part of the day (or all of it).
 */
export function changedDaysLines(
  { days, uncommitted }: ChangedDays,
  symbol: string | null,
): string[] {
  const lines = [...days]
    .filter(([s]) => symbol === null || s === symbol)
    .flatMap(([s, byDate]) =>
      [...byDate].map(([date, ran]) => `${s} ${date} ${ran.join(',')}`),
    );
  if (lines.length === 0) {
    lines.push(
      symbol === null
        ? 'no committed history run in the folder'
        : `no committed history run for ${symbol}`,
    );
  }
  const unfinished = uncommitted.filter(
    (run) => symbol === null || run.symbol === symbol,
  );
  if (unfinished.length > 0) {
    lines.push(
      `NOTE: ${unfinished.length} uncommitted manifest(s): ${unfinished.map((run) => run.file).join(', ')}`,
    );
  }
  return lines;
}

// ── The commands ───────────────────────────────────────────

/**
 * What a command prints and the exit code it ends with. `lines` is everything
 * the command printed, in order. A command given an `emit` handed its leading
 * lines to it as they became final, a finished day at a time and then the
 * summary (`runLog`); what follows them in `lines` was not emitted. That is a
 * refusal or a stop, which the caller puts on stderr.
 */
export interface CommandResult {
  exitCode: number;
  lines: string[];
}

/** Takes the lines of a finished day, or the summary of a run, the moment they are final. */
export type EmitLines = (lines: readonly string[]) => void;

/**
 * The lines of a run that reports as it goes. `report` adds a finished day's
 * lines, or the summary, to `lines` and hands them to `emit` at once, so a run
 * that is killed part-way has already printed every day it finished, with its
 * manifest. A refusal, a stop or a failure to start is added to the result
 * without `report`: it is not emitted, and comes after everything that was.
 */
export function runLog(emit?: EmitLines): {
  lines: string[];
  report: (batch: readonly string[]) => void;
} {
  const lines: string[] = [];
  return {
    lines,
    report(batch) {
      lines.push(...batch);
      emit?.(batch);
    },
  };
}

/**
 * What a guard that ends a run returns: exit 3, or exit 1 when `badDays`, the
 * days of the run before the stop that failed (and, for a command that counts
 * them, were skipped or incomplete: each command's own idea of what makes exit 1
 * at the end of a full run), is above 0. The same precedence as `summarizeRun`
 * in backfill-cli.mjs: a stop never hides a failure, and 3 is for a run with
 * nothing wrong so far. A refusal before the first day passes none.
 */
export function stoppedResult(lines: string[], badDays = 0): CommandResult {
  return { exitCode: badDays > 0 ? EXIT_FAILED : EXIT_GUARD_STOP, lines };
}

function undoLines(report: UndoReport): string[] {
  const { symbol, date, kind, committed, apply, etf } = report;
  const lines = [
    `${symbol} ${date}: undo of a ${committed ? 'committed' : 'not committed'} ${kind} run` +
      (apply ? '' : ' (DRY RUN: nothing written)'),
  ];
  if (kind === 'classify') {
    const rows = 'labelled row(s) (backed up with a NULL source) to NULL';
    if (!apply) {
      lines.push(
        `  would set back up to ${report.backedUp} ${rows}, each only while it still holds the class the run gave it`,
        'DRY RUN: nothing written. Re-run with --apply to undo.',
      );
    } else {
      lines.push(
        `  set back ${report.restored} of ${report.backedUp} ${rows}; a row that no longer holds the class the run gave it is left`,
      );
    }
    return lines;
  }
  if (etf !== undefined) {
    lines.push(
      `  restore ${etf.backedUp} backed-up ${etf.ticker} bar(s), delete ${etf.inserted} inserted ${etf.ticker} bar(s)`,
    );
  }
  lines.push(
    `  restore ${report.backedUp} backed-up rows, delete ${report.inserted} inserted minutes`,
  );
  if (!apply) {
    lines.push('DRY RUN: nothing written. Re-run with --apply to undo.');
    return lines;
  }
  if (etf !== undefined) {
    lines.push(
      `  restored ${etf.restored} changed ${etf.ticker} bar(s), removed ${etf.removed} inserted ${etf.ticker} bar(s)`,
    );
  }
  lines.push(
    `  restored ${report.restored} changed rows, removed ${report.removed} inserted minutes`,
  );
  return lines;
}

/** A run of the same symbol and day that stands newer than the one being undone. */
interface NewerRun {
  file: string;
  kind: string;
  committed: boolean;
  marker: string;
}

/**
 * The runs of `manifest`'s symbol and day that were backed up after it and are
 * not undone, committed or not, newest first, read from the manifests in the
 * folder of `manifestFile`. "After" is a later `marker`: the database's clock
 * when the backup was read, fixed-width ISO, so text order is time order. An
 * uncommitted run counts, since it may have written. Throws, naming the file,
 * on a manifest it cannot read: it may be a newer run.
 */
async function newerRuns(
  manifestFile: string,
  manifest: HistoryManifest,
): Promise<NewerRun[]> {
  const dir = dirname(manifestFile);
  const found: NewerRun[] = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.manifest.json')) continue;
    const file = join(dir, name);
    const other = await readManifest(file);
    if (
      other.symbol === manifest.symbol &&
      other.date === manifest.date &&
      other.undone !== true &&
      other.marker > manifest.marker
    ) {
      found.push({
        file,
        kind: other.kind,
        committed: other.committed,
        marker: other.marker,
      });
    }
  }
  return found.sort((a, b) => (a.marker < b.marker ? 1 : -1));
}

/** The text of the newer runs, for a refusal or a dry run's warning. */
function newerRunLines(
  lead: string,
  manifest: HistoryManifest,
  runs: readonly NewerRun[],
): string[] {
  return [
    `${lead}: ${runs.length} newer run(s) of ${manifest.symbol} ${manifest.date} are not undone. ` +
      'Undo these first, newest first:',
    ...runs.map(
      (run) =>
        `  ${run.file} (${run.kind}, ${run.committed ? 'committed' : 'not committed'}, backed up ${run.marker})`,
    ),
  ];
}

/** Why a run that is marked undone is not undone again. */
function alreadyUndoneLine(lead: string, manifestFile: string): string {
  return (
    `${lead}: ${manifestFile} was already undone. Its backup is the day as it ` +
    'stood before that run, so restoring it again would overwrite whatever has ' +
    'been done to the day since.'
  );
}

/**
 * The `undo` command. A write, so with `apply` the checks run first, each a
 * refusal with exit 3 and nothing written: the market-hours window (it calls no
 * Schwab), the date check against the switch floor (the manifest's date being
 * the date), a run already marked `undone` (its backup is the day as it stood
 * before that run, so a second restore would put back what an older run's undo
 * took away: run A, run B, undo B, undo A, undo B again would bring A's output
 * back; an undo that failed part-way is not marked, so a retry is not one), and
 * the order. A backup is the whole day's regular rows, restored unfenced, so
 * undoing an older run while a newer one of the same symbol and day stands
 * would revert the newer one too: it refuses until every newer run, committed
 * or not, is undone (`undone: true`), and names them newest first. A dry run
 * reads the files only, and prints the same already-undone line or newer runs
 * as a warning before it goes on. Throws what `undoHistory` throws, and on a
 * manifest in the folder it cannot read (the CLI ends with exit 1).
 */
export async function runUndo(
  sql: Sql,
  manifestFile: string,
  { apply }: { apply: boolean },
): Promise<CommandResult> {
  const manifest = await readManifest(manifestFile);
  if (apply) {
    const refusal =
      historyGuard({ fetchesSchwab: false }) ??
      checkDates([manifest.date], await readSwitchFloor(sql));
    if (refusal !== null)
      return { exitCode: EXIT_GUARD_STOP, lines: [refusal] };
  }
  const undone = manifest.undone === true;
  if (apply && undone) {
    return {
      exitCode: EXIT_GUARD_STOP,
      lines: [alreadyUndoneLine('Refusing to undo', manifestFile)],
    };
  }
  const newer = await newerRuns(manifestFile, manifest);
  const stand = newer.length > 0;
  if (apply && stand) {
    return {
      exitCode: EXIT_GUARD_STOP,
      lines: newerRunLines(`Refusing to undo ${manifestFile}`, manifest, newer),
    };
  }
  const report = await undoHistory(sql, manifestFile, { apply });
  return {
    exitCode: EXIT_OK,
    lines: [
      ...(undone
        ? [
            alreadyUndoneLine(
              'WARNING: --apply would refuse this undo',
              manifestFile,
            ),
          ]
        : []),
      ...(stand
        ? newerRunLines(
            'WARNING: --apply would refuse this undo',
            manifest,
            newer,
          )
        : []),
      ...undoLines(report),
    ],
  };
}
