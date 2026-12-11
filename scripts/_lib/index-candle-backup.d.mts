/**
 * Types for the parts of scripts/_lib/index-candle-backup.mjs that a TypeScript
 * script uses (scripts/_lib/index-candle-history.ts). Keep in step with the
 * module.
 */

/**
 * What a backup row is, for `parseBackupText` and `writeBackup`: whether a
 * parsed JSONL line is one, and the line cut down to its columns, in their
 * fixed order.
 */
export interface BackupShape<Row extends object> {
  isRow: (value: unknown) => boolean;
  project: (value: Record<string, unknown>) => Row;
}

/** A backup's JSONL text as rows; throws on a line that is not a backup row. */
export function parseBackupText<Row extends object>(
  text: string,
  file: string,
  shape: BackupShape<Row>,
): Row[];

/**
 * Write `rows` as JSONL to `file` (flag 'wx': an existing file is an error),
 * then read it back with `shape`; throws when it does not read back as written.
 */
export function writeBackup<Row extends object>(
  backupDir: string,
  file: string,
  rows: readonly Row[],
  shape: BackupShape<Row>,
): Promise<void>;

/** 20261125T231500123Z: sortable, no colons (Windows). */
export function stampOf(now: Date): string;

/**
 * An index-candle repair or refit manifest (version 1). A repair has no `kind`,
 * a refit has `kind: 'refit'`. `insertedIds` is the ids the run inserted: a list
 * once the run committed and learned them, else absent.
 */
export interface RepairManifest {
  version: 1;
  kind?: string;
  symbol: 'SPX' | 'NDX';
  date: string;
  backup: string;
  backedUpIds: number[];
  insertedIds?: number[] | null;
  marker: string;
  committed: boolean;
  [field: string]: unknown;
}

/** Read a manifest's text; throws, naming `file`, on anything that is not a version-1 repair or refit manifest. */
export function parseManifest(text: string, file: string): RepairManifest;
