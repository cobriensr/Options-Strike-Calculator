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
 *                    the run inserted deleted. It works the same on a manifest
 *                    that never got committed.
 *   changed days     `changedDays`: what the rebuilds downstream must redo.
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
  EXIT_GUARD_STOP,
  EXIT_OK,
  marketHoursRefusal,
} from './backfill-cli.mjs';
import { backupDirFromGit } from './backup-dir-from-git.mjs';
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

/** What a manifest's `kind` is for a step. */
export type HistoryKind = 'h1' | 'h2' | 'h4' | 'h5' | 'classify';

/** The kinds that change a price, which `changed-days` lists by default. */
const PRICE_KINDS: readonly HistoryKind[] = ['h1', 'h2', 'h4', 'h5'];

/**
 * The kinds whose manifest backs up index_candles_1m rows, which the undo puts
 * back through `writeIndexRows`. H5 and the classification add an undo of their
 * own (plan Tasks 5 and 7), so until then they are refused like any unknown
 * kind.
 */
const INDEX_ROW_KINDS: ReadonlySet<string> = new Set(['h1', 'h2', 'h4']);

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
 * The refusal to print when a run may not start now, or null: no write on a
 * weekday 08:15-15:30 CT (the live crons' hours), and, when the step calls
 * Schwab (`fetchesSchwab`), none on a weekday 13:00-22:59 UTC either, so the
 * token is never refreshed while the Schwab crons run. Both read the clock
 * themselves. There is no flag to lift either, so the texts name none.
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
  /** A step's own fields (`backupIndexDay`'s `extra`). */
  [field: string]: unknown;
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
]);

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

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
    typeof m.committed === 'boolean'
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

/** A planned minute in the form the database and the writers use. */
function canonicalMinute(value: string, date: string): string {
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
 * Rewrite the manifest `committed: true`, after the step's writes. Written to
 * a temp file and renamed over it, so a write that fails halfway leaves the
 * manifest as it was, not torn (an unreadable manifest cannot be undone).
 * Already committed: nothing to do.
 */
export async function commitManifest(
  manifestFile: string,
): Promise<HistoryManifest> {
  const manifest = await readManifest(manifestFile);
  if (manifest.committed) return manifest;
  const committed = { ...manifest, committed: true };
  const temp = `${manifestFile}.tmp`;
  await writeFile(temp, `${JSON.stringify(committed, null, 2)}\n`, 'utf8');
  await rename(temp, manifestFile);
  return committed;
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
  /** Backed-up rows the undo puts back. */
  backedUp: number;
  /** Minutes the run inserted, which the undo deletes. */
  inserted: number;
  /** Rows the undo changed (0 in a dry run). Rows already as backed up are left. */
  restored: number;
  /** Rows the undo deleted (0 in a dry run). */
  removed: number;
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
 * Undo a history run from its manifest: put every backed-up row back as it
 * was, `source` (NULL included) and `market_time` too, through `writeIndexRows`
 * unfenced, as writer `history-undo` (so the log shows the undo), then delete
 * the minutes the run inserted. It reads only the files in a dry run (no
 * `apply`). It works the same whether the manifest is committed or not, since a
 * run that died before its commit still wrote. A row already as backed up is
 * left, and a second undo changes nothing. The restore and the delete are two
 * statements, in that order, so a failure between them is finished by running
 * the undo again.
 *
 * Undo runs newest first: a row another run has changed since is put back to
 * this run's backup, not to what the other run found.
 *
 * Refuses a kind it does not know (`h5` and `classify` until their tasks add an
 * undo), and a backup file that does not match its manifest, before any write.
 */
export async function undoHistory(
  sql: Sql,
  manifestFile: string,
  { apply }: { apply: boolean },
): Promise<UndoReport> {
  const manifest = await readManifest(manifestFile);
  if (!INDEX_ROW_KINDS.has(manifest.kind)) {
    throw new Error(
      `undo does not know the manifest kind "${manifest.kind}" (manifest ${manifestFile})`,
    );
  }
  const backedUp = await loadBackedUp(manifest, manifestFile);
  const restore = backedUp.map(toHistoryRow);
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
  };
  if (!apply) return report;

  const written = await writeIndexRows(sql, restore, {
    fence: 'TRUE', // unfenced: the undo puts back whatever the run replaced
    writer: HISTORY_WRITERS.undo,
  });
  report.restored = written.inserted + written.updated;
  report.removed = await deleteInserted(sql, manifest);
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
 * The days a committed run changed: symbol, then date, then the kinds (of
 * `kinds`) that ran, sorted. Read from the committed manifests in `dir`; an
 * uncommitted one is a run that did not finish and is not listed (undo it, or
 * run the step again). An undone run's manifest stays committed, so its day is
 * still listed: a rebuild of an unchanged day costs time, not correctness.
 * Throws, naming the file, on a manifest it cannot read: skipping it would
 * leave a changed day off the list. A folder not made yet lists nothing.
 */
export async function changedDays(
  dir: string,
  kinds: readonly string[],
): Promise<Map<string, Map<string, string[]>>> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw err;
  }
  const found = new Map<string, Map<string, Set<string>>>();
  for (const name of names.filter((n) => n.endsWith('.manifest.json')).sort()) {
    const manifest = await readManifest(join(dir, name));
    if (!manifest.committed || !kinds.includes(manifest.kind)) continue;
    const byDate = found.get(manifest.symbol) ?? new Map<string, Set<string>>();
    const ran = byDate.get(manifest.date) ?? new Set<string>();
    ran.add(manifest.kind);
    byDate.set(manifest.date, ran);
    found.set(manifest.symbol, byDate);
  }
  const sorted = <T>(entries: Iterable<[string, T]>): [string, T][] =>
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return new Map(
    sorted(found).map(([symbol, byDate]) => [
      symbol,
      new Map(
        sorted(byDate).map(([date, ran]): [string, string[]] => [
          date,
          [...ran].sort(),
        ]),
      ),
    ]),
  );
}

/** One line a changed day, `SPX 2026-11-12 h1,h4`, for one symbol or all. */
export function changedDaysLines(
  days: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
  symbol: string | null,
): string[] {
  const lines = [...days]
    .filter(([s]) => symbol === null || s === symbol)
    .flatMap(([s, byDate]) =>
      [...byDate].map(([date, ran]) => `${s} ${date} ${ran.join(',')}`),
    );
  if (lines.length > 0) return lines;
  return [
    symbol === null
      ? 'no committed history run in the folder'
      : `no committed history run for ${symbol}`,
  ];
}

// ── The commands ───────────────────────────────────────────

/** What a command prints and the exit code it ends with. */
export interface CommandResult {
  exitCode: number;
  lines: string[];
}

function undoLines(report: UndoReport): string[] {
  const { symbol, date, kind, committed, apply } = report;
  const lines = [
    `${symbol} ${date}: undo of a ${committed ? 'committed' : 'not committed'} ${kind} run` +
      (apply ? '' : ' (DRY RUN: nothing written)'),
    `  restore ${report.backedUp} backed-up rows, delete ${report.inserted} inserted minutes`,
  ];
  lines.push(
    apply
      ? `  restored ${report.restored} changed rows, removed ${report.removed} inserted minutes`
      : 'DRY RUN: nothing written. Re-run with --apply to undo.',
  );
  return lines;
}

/**
 * The `undo` command. A write, so with `apply` the guards run first: the
 * market-hours window (it calls no Schwab) and the date check against the
 * switch floor, the manifest's date being the date. A refusal is exit 3. A
 * dry run reads the files only. Throws what `undoHistory` throws (the CLI
 * ends with exit 1).
 */
export async function runUndo(
  sql: Sql,
  manifestFile: string,
  { apply }: { apply: boolean },
): Promise<CommandResult> {
  if (apply) {
    const { date } = await readManifest(manifestFile);
    const refusal =
      historyGuard({ fetchesSchwab: false }) ??
      checkDates([date], await readSwitchFloor(sql));
    if (refusal !== null)
      return { exitCode: EXIT_GUARD_STOP, lines: [refusal] };
  }
  const report = await undoHistory(sql, manifestFile, { apply });
  return { exitCode: EXIT_OK, lines: undoLines(report) };
}

// ── The flags ──────────────────────────────────────────────

export const USAGE = [
  'Usage: node --import tsx --env-file=<env file> scripts/index-candle-history.ts <command> [flags]',
  '',
  'Commands:',
  '  undo <manifest> [--apply]    put one run back: its backed-up rows restored, the minutes it',
  '                               inserted deleted. Works on a manifest that never committed.',
  '  changed-days [--kinds h1,h2,h4,h5] [--symbol SPX|NDX]',
  '                               the days a committed run changed, one line a day',
  '',
  'Every write command is a dry run unless --apply is given. It refuses 08:15-15:30 CT on a',
  'weekday, any date on or after the switch floor, and any date at all with no floor.',
  'Exit codes: 0 done, 1 a day skipped or failed, 2 bad flags, 3 a guard refused.',
].join('\n');

/** The commands, and the flags each takes (a later task adds its command here). */
const COMMANDS = {
  undo: { takesManifest: true, flags: ['--apply'] },
  'changed-days': { takesManifest: false, flags: ['--kinds', '--symbol'] },
} as const satisfies Record<
  string,
  { takesManifest: boolean; flags: readonly string[] }
>;

export type HistoryCommand = keyof typeof COMMANDS;

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['--all', '--apply']);
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--symbol',
  '--ticker',
  '--date',
  '--from',
  '--to',
  '--spots',
  '--kinds',
]);

export interface HistoryArgs {
  command: HistoryCommand;
  /** The `undo` argument. */
  manifest: string | null;
  symbol: StoredSymbol | null;
  ticker: 'SPY' | 'QQQ' | null;
  date: string | null;
  from: string | null;
  to: string | null;
  all: boolean;
  apply: boolean;
  spots: string | null;
  /** `changed-days`: the kinds to list (every price kind when not given). */
  kinds: HistoryKind[];
}

function oneOf<T extends string>(
  flag: string,
  value: string,
  allowed: readonly T[],
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${flag} must be ${allowed.join(' or ')}`);
  }
  return value as T;
}

function dateFlag(flag: string, value: string): string {
  if (!isIsoDate(value)) {
    throw new Error(`${flag} must be a real YYYY-MM-DD date`);
  }
  return value;
}

function kindsFlag(value: string): HistoryKind[] {
  return value.split(',').map((kind) => {
    if (!(PRICE_KINDS as readonly string[]).includes(kind)) {
      throw new Error(
        `--kinds has unknown kind ${JSON.stringify(kind)} (one of ${PRICE_KINDS.join(', ')})`,
      );
    }
    return kind as HistoryKind;
  });
}

/**
 * The command and flags of `argv` (without node and the script). Throws, with
 * a message that names the fault, on a missing or unknown command, an unknown
 * flag or one the command does not take, a flag given twice or with no value,
 * a value that is not one of the flag's, and a missing or extra argument.
 */
export function parseHistoryArgs(argv: readonly string[]): HistoryArgs {
  const [command, ...rest] = argv;
  if (command === undefined || command.startsWith('--')) {
    throw new Error(
      `a command is required (${Object.keys(COMMANDS).join(' or ')})`,
    );
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    throw new Error(`unknown command "${command}"`);
  }
  const spec = COMMANDS[command as HistoryCommand];
  const positional: string[] = [];
  const values = new Map<string, string>();
  const given = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if (!BOOLEAN_FLAGS.has(arg) && !VALUE_FLAGS.has(arg)) {
      throw new Error(`unknown flag "${arg}"`);
    }
    if (!(spec.flags as readonly string[]).includes(arg)) {
      throw new Error(`${command} does not take ${arg}`);
    }
    if (given.has(arg)) throw new Error(`${arg} given twice`);
    given.add(arg);
    if (BOOLEAN_FLAGS.has(arg)) continue;
    const value = rest[++i];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${arg} needs a value`);
    }
    values.set(arg, value);
  }
  if (spec.takesManifest) {
    if (positional.length === 0) {
      throw new Error(`${command} needs a manifest file`);
    }
    if (positional.length > 1) {
      throw new Error(
        `${command} takes one manifest, got ${positional.length}`,
      );
    }
  } else if (positional.length > 0) {
    throw new Error(
      `${command} takes no argument, got ${JSON.stringify(positional[0])}`,
    );
  }
  const value = (flag: string) => values.get(flag);
  const symbol = value('--symbol');
  const ticker = value('--ticker');
  const date = value('--date');
  const from = value('--from');
  const to = value('--to');
  const kinds = value('--kinds');
  return {
    command: command as HistoryCommand,
    manifest: positional[0] ?? null,
    symbol:
      symbol === undefined
        ? null
        : oneOf('--symbol', symbol, ['SPX', 'NDX'] as const),
    ticker:
      ticker === undefined
        ? null
        : oneOf('--ticker', ticker, ['SPY', 'QQQ'] as const),
    date: date === undefined ? null : dateFlag('--date', date),
    from: from === undefined ? null : dateFlag('--from', from),
    to: to === undefined ? null : dateFlag('--to', to),
    all: given.has('--all'),
    apply: given.has('--apply'),
    spots: value('--spots') ?? null,
    kinds: kinds === undefined ? [...PRICE_KINDS] : kindsFlag(kinds),
  };
}
