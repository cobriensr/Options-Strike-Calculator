/**
 * The backup files, the manifest and the undo of the index-candle repair
 * (index-candle-repair.mjs) and its refit (index-candle-refit.mjs). The
 * lottery-spot repair and the rebuild backup use the JSONL writer and parser
 * too. This module imports neither the repair nor the refit.
 * Spec: docs/superpowers/specs/2026-11-24-spx-candle-placeholder-repair.md
 * (Findings and Decision 2).
 *
 *   writeBackup    rows as JSONL, every column as text, read back before the
 *                  run goes on; parseBackupText reads one.
 *   parseManifest  a version-1 manifest: the backup, the ids it backed up, the
 *                  ids the run inserted and the run marker.
 *   undoRepair     one transaction: remove what the run inserted and put the
 *                  backed-up rows back with their own id and created_at. It
 *                  undoes a refit unchanged.
 *   describeUndo   what undoRepair would do, read from the files only.
 *
 * SQL is tagged templates only: sql.transaction takes lazy statements, and
 * only a tagged template is lazy on both neon and the pglite test client.
 * Restores are unnest batches of at most WRITE_BATCH (500) rows (R5).
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { WRITE_BATCH, chunk } from './backfill-cli.mjs';
import { INDEXES } from './candles-backfill.mjs';

// ── Backup files ───────────────────────────────────────────

/** The backup columns, in a fixed order, all text (or null). */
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
  'spx_schwab_price',
  'ndx_schwab_price',
  'created_at',
];

export function backupRowOf(row) {
  return Object.fromEntries(BACKUP_COLUMNS.map((c) => [c, row[c]]));
}

function isBackupRow(row) {
  return (
    row !== null &&
    typeof row === 'object' &&
    BACKUP_COLUMNS.every((c) => typeof row[c] === 'string' || row[c] === null)
  );
}

/** What this repair's backup rows look like, for parseBackupText and writeBackup. */
export const CANDLE_BACKUP_ROWS = { isRow: isBackupRow, project: backupRowOf };

/**
 * A backup's JSONL text as rows; throws on a line that is not a backup row.
 * `shape` says what a row is: `isRow(value)` is whether a parsed line is one,
 * `project(value)` the row cut down to its columns, in their fixed order. Both
 * repairs' backups go through here (the lottery-spot repair passes its own).
 */
export function parseBackupText(text, file, { isRow, project }) {
  const rows = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (line === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch (err) {
      throw new Error(`backup ${file} line ${i + 1} is malformed JSON`, {
        cause: err,
      });
    }
    if (!isRow(row)) {
      throw new Error(`backup ${file} line ${i + 1} is malformed`);
    }
    rows.push(project(row));
  }
  return rows;
}

/**
 * Write `rows` as JSONL to `file` ('wx': an existing file is an error, never
 * overwritten), then read it back with `shape` (see parseBackupText). A backup
 * that cannot be read back is no backup, so the run stops before anything is
 * changed. Shared with the lottery-spot repair.
 */
export async function writeBackup(backupDir, file, rows, shape) {
  await mkdir(backupDir, { recursive: true });
  const text = rows.map((r) => `${JSON.stringify(r)}\n`).join('');
  await writeFile(file, text, { encoding: 'utf8', flag: 'wx' });
  const back = parseBackupText(await readFile(file, 'utf8'), file, shape);
  if (JSON.stringify(back) !== JSON.stringify(rows)) {
    throw new Error(`backup ${file} does not read back as written`);
  }
}

/**
 * 20261125T231500123Z: sortable, no colons (Windows). The lottery-spot repair
 * (lottery-spot-repair.mjs) stamps its files the same way.
 */
export function stampOf(now) {
  return now.toISOString().replaceAll(/[-:.]/g, '');
}

export const SYMBOLS = INDEXES.map((i) => i.symbol);

export const MANIFEST_VERSION = 1;
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isIdList(value) {
  return Array.isArray(value) && value.every(Number.isInteger);
}

/** Read a manifest's text; throws on anything that is not a version-1 one. */
export function parseManifest(text, file) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(`manifest ${file} is not valid JSON: ${err.message}`, {
      cause: err,
    });
  }
  const valid =
    doc?.version === MANIFEST_VERSION &&
    SYMBOLS.includes(doc.symbol) &&
    ISO_DATE.test(doc.date) &&
    typeof doc.backup === 'string' &&
    isIdList(doc.backedUpIds) &&
    (doc.insertedIds == null || isIdList(doc.insertedIds)) &&
    typeof doc.marker === 'string' &&
    doc.marker !== '' &&
    typeof doc.committed === 'boolean';
  if (!valid) {
    throw new Error(
      `${file} is not an index-candle repair manifest (version 1)`,
    );
  }
  return doc;
}

// ── Statements ─────────────────────────────────────────────

export const column = (rows, name) => rows.map((r) => r[name] ?? null);

/**
 * DELETE rows by id, kept to one symbol and date. A repair deletes exactly the
 * rows it backed up (nothing the predicate's SELECT did not see); an undo
 * removes exactly the rows the run inserted.
 */
export function deleteByIdStatement(sql, symbol, date, ids) {
  return sql`
    DELETE FROM index_candles_1m
    WHERE symbol = ${symbol}
      AND date = ${date}::date
      AND id = ANY(${ids}::int[])
    RETURNING id`;
}

/**
 * Remove the rows a run inserted when the manifest never learned their ids (a
 * crash between the commit and the second manifest write): this symbol and
 * date, written since the run marker, and not one of the backed-up rows. The
 * run's own inserts get created_at = the transaction's now(), which is not
 * before the marker read just ahead of it.
 */
function removeSinceMarkerStatement(sql, manifest) {
  return sql`
    DELETE FROM index_candles_1m
    WHERE symbol = ${manifest.symbol}
      AND date = ${manifest.date}::date
      AND created_at >= ${manifest.marker}::timestamptz
      AND id <> ALL(${manifest.backedUpIds}::int[])
    RETURNING id`;
}

/** Put backed-up rows back with their own id and created_at; ON CONFLICT (id) skips a row already restored. */
function restoreStatement(sql, rows) {
  return sql`
    INSERT INTO index_candles_1m
      (id, symbol, date, timestamp, open, high, low, close, volume,
       market_time, spx_schwab_price, ndx_schwab_price, created_at)
    SELECT t.id, t.symbol, t.date, t.timestamp, t.open, t.high, t.low,
           t.close, t.volume, t.market_time, t.spx_schwab_price,
           t.ndx_schwab_price, t.created_at
    FROM unnest(
      ${column(rows, 'id')}::int[],
      ${column(rows, 'symbol')}::text[],
      ${column(rows, 'date')}::date[],
      ${column(rows, 'timestamp')}::timestamptz[],
      ${column(rows, 'open')}::numeric[],
      ${column(rows, 'high')}::numeric[],
      ${column(rows, 'low')}::numeric[],
      ${column(rows, 'close')}::numeric[],
      ${column(rows, 'volume')}::bigint[],
      ${column(rows, 'market_time')}::text[],
      ${column(rows, 'spx_schwab_price')}::numeric[],
      ${column(rows, 'ndx_schwab_price')}::numeric[],
      ${column(rows, 'created_at')}::timestamptz[]
    ) AS t(id, symbol, date, timestamp, open, high, low, close, volume,
           market_time, spx_schwab_price, ndx_schwab_price, created_at)
    ON CONFLICT (id) DO NOTHING
    RETURNING id`;
}

// ── Undo ───────────────────────────────────────────────────

/** The manifest and its backup rows, checked against each other, before any write. */
export async function loadUndo(manifestFile) {
  const manifest = parseManifest(
    await readFile(manifestFile, 'utf8'),
    manifestFile,
  );
  const rows = parseBackupText(
    await readFile(manifest.backup, 'utf8'),
    manifest.backup,
    CANDLE_BACKUP_ROWS,
  );
  const matches =
    rows.length === manifest.backedUpIds.length &&
    rows.every(
      (r, i) =>
        r.symbol === manifest.symbol &&
        r.date === manifest.date &&
        Number(r.id) === manifest.backedUpIds[i],
    );
  if (!matches) {
    throw new Error(
      `backup ${manifest.backup} does not match its manifest ${manifestFile} ` +
        '(row count, ids, symbol or date)',
    );
  }
  return { manifest, rows };
}

/** Whether the manifest knows the ids the run inserted. */
function knowsInsertedIds(manifest) {
  return manifest.committed === true && Array.isArray(manifest.insertedIds);
}

/**
 * Undo a repair, in one transaction: remove the rows it inserted (by id, or,
 * for a manifest still `committed: false`, the rows of that symbol and date
 * written since the run marker that are not backed-up rows), then put the
 * backed-up rows back with their own id, created_at and values. Rows already
 * back are left (ON CONFLICT (id)), so a second undo changes nothing. A row
 * that would land on a minute another row now holds (a repair run again after
 * this one) is a unique violation: the whole undo rolls back and throws. Undo
 * runs newest first. Returns `{ restored, removed }`.
 */
export async function undoRepair(sql, manifestFile) {
  const { manifest, rows } = await loadUndo(manifestFile);
  const statements = [
    knowsInsertedIds(manifest)
      ? deleteByIdStatement(
          sql,
          manifest.symbol,
          manifest.date,
          manifest.insertedIds,
        )
      : removeSinceMarkerStatement(sql, manifest),
  ];
  for (const part of chunk(rows, WRITE_BATCH)) {
    statements.push(restoreStatement(sql, part));
  }
  const results = await sql.transaction(statements);
  return {
    removed: results[0].length,
    restored: results.slice(1).reduce((n, result) => n + result.length, 0),
  };
}

/** The lines of what undoRepair(manifest) would do, read from the files only. */
export async function describeUndo(manifestFile) {
  const { manifest, rows } = await loadUndo(manifestFile);
  const removal = knowsInsertedIds(manifest)
    ? `remove ${manifest.insertedIds.length} inserted rows (by id)`
    : `remove the ${manifest.symbol} ${manifest.date} rows written since ` +
      `${manifest.marker} that are not backed-up rows (by run marker: the ` +
      'manifest never learned the inserted ids)';
  const what = manifest.kind === 'refit' ? 'refit' : 'repair';
  return [
    `${manifest.symbol} ${manifest.date}, ${what} of list ${manifest.list}`,
    `  ${removal}`,
    `  restore ${rows.length} backed-up rows from ${manifest.backup}`,
  ];
}

// ── The backup folder ──────────────────────────────────────

/**
 * The main checkout, from the output of `git rev-parse --path-format=absolute
 * --git-common-dir` (run in a worktree it names the main checkout's .git).
 * The backups live there, not in the worktree: that folder is gitignored and
 * survives the worktree's pruning. Throws on a path that is not a `.git`.
 */
export function mainCheckoutDir(gitCommonDirOutput) {
  let gitDir = String(gitCommonDirOutput).trim();
  while (gitDir.endsWith('/') || gitDir.endsWith('\\')) {
    gitDir = gitDir.slice(0, -1);
  }
  if (basename(gitDir) !== '.git') {
    throw new Error(`not a .git directory: ${JSON.stringify(gitDir)}`);
  }
  return dirname(gitDir);
}

/** docs/tmp/spx-candle-repair/ in the main checkout. */
export function defaultBackupDir(gitCommonDirOutput) {
  return join(
    mainCheckoutDir(gitCommonDirOutput),
    'docs',
    'tmp',
    'spx-candle-repair',
  );
}
