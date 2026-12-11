/**
 * The ETF side of H5 (etf-candle-refresh.ts) and of its undo (the `h5` kind in
 * index-candle-history.ts): etf_candles_1m rows read as a backup, written as an
 * upsert and deleted. A module of its own because both of those need it and the
 * undo lives in the module H5 imports, so it cannot sit in either.
 *
 *   readEtfBackupRows  the stored rows at some minutes, every column as text,
 *                      for the backup file.
 *   upsertEtfBars      `INSERT ... ON CONFLICT (ticker, timestamp) DO UPDATE`
 *                      in `unnest` batches of at most 500, all or none.
 *   restoreEtfRows     a backup's rows put back through the same upsert.
 *   deleteEtfMinutes   the minutes a run inserted, removed.
 *
 * An upsert writes `open`, `high`, `low`, `close` and `volume` and never
 * `inserted_at` or `id`: a refreshed bar keeps its row and its stored-at time,
 * which is why a refreshed day is still listed by `partialDays`. A conflicting
 * row is rewritten, and counted, only when one of those five values differs, so
 * a retry or a second undo neither rewrites nor counts a bar twice.
 *
 * Every read and write goes through `withDbRetry`; each is safe to repeat.
 */

import { readFile } from 'node:fs/promises';

import type { NeonQueryFunction } from '@neondatabase/serverless';

import { withDbRetry } from '../../api/_lib/db.js';
import {
  INDEX_SYMBOLS,
  type StoredSymbol,
} from '../../api/_lib/index-bar-rules.js';
import { INDEX_DB_ATTEMPT_TIMEOUT_MS } from '../../api/_lib/index-candles-write.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import { WRITE_BATCH, chunk } from './backfill-cli.mjs';
import { parseBackupText, type BackupShape } from './index-candle-backup.mjs';

type Sql = NeonQueryFunction<false, false>;

/** The tickers etf_candles_1m holds. */
export type EtfTicker = 'SPY' | 'QQQ';

/**
 * An etf_candles_1m bar to compare or write. A price is a number or the text
 * UW sent (`'598.10'`), compared by value and written as it is; a volume is a
 * whole number, its text (from a backup) or NULL.
 */
export interface EtfRow {
  ticker: EtfTicker;
  /** The minute's start, ISO. */
  timestamp: string;
  open: number | string;
  high: number | string;
  low: number | string;
  close: number | string;
  volume: number | string | null;
}

const withRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withDbRetry(fn, 2, INDEX_DB_ATTEMPT_TIMEOUT_MS);

// ── The backup ─────────────────────────────────────────────

/** The backup's columns, in a fixed order, all text (or null). */
const ETF_BACKUP_COLUMNS = [
  'id',
  'ticker',
  'timestamp',
  'open',
  'high',
  'low',
  'close',
  'volume',
  'inserted_at',
] as const;

/** A stored bar as the backup file holds it: every value as text, `volume` and nothing else maybe NULL. */
export type EtfBackupRow = Record<
  (typeof ETF_BACKUP_COLUMNS)[number],
  string | null
>;

export const ETF_BACKUP_SHAPE: BackupShape<EtfBackupRow> = {
  isRow: (value) =>
    value !== null &&
    typeof value === 'object' &&
    ETF_BACKUP_COLUMNS.every((c) => {
      const v = (value as Record<string, unknown>)[c];
      return typeof v === 'string' || v === null;
    }),
  project: (value) =>
    Object.fromEntries(
      ETF_BACKUP_COLUMNS.map((c) => [c, value[c] as string | null]),
    ) as EtfBackupRow,
};

/**
 * The stored bars of `ticker` at `minutes` (ISO), every column as text, oldest
 * first. A minute with no stored bar gives no row. The timestamp reads as
 * `YYYY-MM-DDTHH:MM:SS.mmmZ`, the form `Date.toISOString` writes.
 */
export async function readEtfBackupRows(
  sql: Sql,
  ticker: EtfTicker,
  minutes: readonly string[],
): Promise<EtfBackupRow[]> {
  if (minutes.length === 0) return [];
  const rows = (await withRetry(
    () => sql`
      SELECT id::text AS id, ticker,
             to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
             open::text AS open, high::text AS high, low::text AS low,
             close::text AS close, volume::text AS volume,
             to_char(inserted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS inserted_at
      FROM etf_candles_1m
      WHERE ticker = ${ticker}
        AND timestamp = ANY(${minutes}::timestamptz[])
      ORDER BY timestamp
    `,
  )) as Record<string, string | null>[];
  return rows.map((r) => ETF_BACKUP_SHAPE.project(r));
}

// ── The writes ─────────────────────────────────────────────

/** One batch as one statement: the rows are arrays through `unnest`, so the text is the same for any size. */
function upsertStatement(sql: Sql, rows: readonly EtfRow[]) {
  return sql`
    INSERT INTO etf_candles_1m AS e (ticker, timestamp, open, high, low, close, volume)
    SELECT t.ticker, t.timestamp, t.open, t.high, t.low, t.close, t.volume
    FROM unnest(
      ${rows.map((r) => r.ticker)}::text[],
      ${rows.map((r) => r.timestamp)}::timestamptz[],
      ${rows.map((r) => r.open)}::numeric[],
      ${rows.map((r) => r.high)}::numeric[],
      ${rows.map((r) => r.low)}::numeric[],
      ${rows.map((r) => r.close)}::numeric[],
      ${rows.map((r) => r.volume)}::bigint[]
    ) AS t(ticker, timestamp, open, high, low, close, volume)
    ON CONFLICT (ticker, timestamp) DO UPDATE SET
      open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low,
      close = EXCLUDED.close, volume = EXCLUDED.volume
    WHERE (e.open, e.high, e.low, e.close, e.volume)
      IS DISTINCT FROM (EXCLUDED.open, EXCLUDED.high, EXCLUDED.low, EXCLUDED.close, EXCLUDED.volume)
    RETURNING (xmax = 0) AS inserted
  `;
}

/**
 * Upsert `rows` (one per ticker and minute: a repeated minute in one statement
 * is a Postgres error) in `unnest` batches of at most `WRITE_BATCH` (500). More
 * than one batch runs as one transaction, so a rejected batch leaves none of
 * the others. Returns how many rows were inserted and how many existing rows
 * were rewritten (a row already holding these values is neither). No rows: no
 * query.
 */
export async function upsertEtfBars(
  sql: Sql,
  rows: readonly EtfRow[],
): Promise<{ inserted: number; updated: number }> {
  if (rows.length === 0) return { inserted: 0, updated: 0 };
  const batches = chunk(rows, WRITE_BATCH);
  const returned = (await withRetry(async () =>
    batches.length === 1
      ? [await upsertStatement(sql, rows)]
      : sql.transaction(batches.map((batch) => upsertStatement(sql, batch))),
  )) as { inserted: boolean }[][];
  const logged = returned.flat();
  const inserted = logged.filter((r) => r.inserted).length;
  return { inserted, updated: logged.length - inserted };
}

/** A backup's rows as the upsert takes them: the text values as they were stored. */
function rowOfBackup(row: EtfBackupRow): EtfRow {
  const need = (column: keyof EtfBackupRow): string => {
    const value = row[column];
    if (value === null) {
      throw new Error(
        `ETF backup row ${row.ticker} ${row.timestamp} has no ${column}`,
      );
    }
    return value;
  };
  return {
    ticker: need('ticker') as EtfTicker,
    timestamp: need('timestamp'),
    open: need('open'),
    high: need('high'),
    low: need('low'),
    close: need('close'),
    volume: row.volume,
  };
}

/**
 * Put backed-up bars back with the values they held, `inserted_at` and `id`
 * untouched (an upsert never writes them), through `upsertEtfBars`. A row that
 * was deleted since comes back as a new row: its `id` and `inserted_at` are new.
 * Returns what `upsertEtfBars` does, `inserted` being the bars that had to be
 * made again.
 */
export function restoreEtfRows(
  sql: Sql,
  rows: readonly EtfBackupRow[],
): Promise<{ inserted: number; updated: number }> {
  return upsertEtfBars(sql, rows.map(rowOfBackup));
}

// ── What an h5 undo reads ──────────────────────────────────

/** The ETF side of an h5 manifest, checked against the manifest: what its undo puts back and deletes. */
export interface EtfUndoPlan {
  ticker: EtfTicker;
  /** The backed-up bars, oldest first as the file holds them. */
  backedUp: EtfBackupRow[];
  /** The minutes the run inserted (ISO), which the undo deletes. */
  inserted: string[];
}

/** The ETF that mirrors an index symbol, for a manifest's `symbol`: SPX gives SPY, NDX gives QQQ. */
export const etfOf = (symbol: StoredSymbol): EtfTicker =>
  (INDEX_SYMBOLS.find((s) => s.stored === symbol) as { etf: EtfTicker }).etf;

/** The index symbol an ETF mirrors, the inverse of `etfOf`: SPY gives SPX, QQQ gives NDX. */
export const indexSymbolOf = (ticker: EtfTicker): StoredSymbol =>
  (INDEX_SYMBOLS.find((s) => s.etf === ticker) as { stored: StoredSymbol })
    .stored;

/** A manifest's minute as an instant, or a refusal naming `what` when it is not a time or not on `date` (ET). */
function minuteOn(value: unknown, what: string, date: string): number {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) {
    throw new Error(`${what} ${JSON.stringify(value)} is not a time`);
  }
  if (getETDateStr(new Date(ms)) !== date) {
    throw new Error(
      `${what} ${new Date(ms).toISOString()} is not on ${date} (ET)`,
    );
  }
  return ms;
}

/**
 * The ETF side of an h5 manifest, read from its fields and its backup file and
 * checked before the undo writes anything (a dry run included): `etfTicker` is
 * the ETF of the manifest's symbol; `etfBackup` is a readable backup file whose
 * rows are all that ticker's, each on the manifest's ET day and none twice;
 * `etfInsertedMinutes` is a list of minutes of that day; no minute is both
 * backed up and inserted (a bar either existed before the run or it did not).
 * Throws, naming the manifest or the backup, on any of that. A missing or
 * unreadable backup file rejects with the file system's error.
 */
export async function loadEtfUndoPlan(
  manifest: { symbol: StoredSymbol; date: string; [field: string]: unknown },
  manifestFile: string,
): Promise<EtfUndoPlan> {
  const { symbol, date } = manifest;
  const expected = etfOf(symbol);
  if (manifest.etfTicker !== expected) {
    throw new Error(
      `manifest ${manifestFile}: etfTicker ${JSON.stringify(manifest.etfTicker)} is not ${expected}, the ETF of ${symbol}`,
    );
  }
  const file = manifest.etfBackup;
  if (typeof file !== 'string' || file === '') {
    throw new Error(`manifest ${manifestFile} has no etfBackup`);
  }
  const listed = manifest.etfInsertedMinutes;
  if (!Array.isArray(listed) || !listed.every((m) => typeof m === 'string')) {
    throw new Error(`manifest ${manifestFile} has no etfInsertedMinutes list`);
  }

  const inserted = new Set<number>();
  for (const minute of listed as string[]) {
    inserted.add(minuteOn(minute, 'etfInsertedMinutes', date));
  }
  const backedUp = parseBackupText(
    await readFile(file, 'utf8'),
    file,
    ETF_BACKUP_SHAPE,
  );
  const seen = new Set<number>();
  for (const row of backedUp) {
    if (row.ticker !== expected) {
      throw new Error(
        `ETF backup ${file}: the row at ${row.timestamp} has ticker ${JSON.stringify(row.ticker)}, not ${expected}`,
      );
    }
    const ms = minuteOn(row.timestamp, `ETF backup ${file}: the row at`, date);
    if (seen.has(ms)) {
      throw new Error(`ETF backup ${file} holds ${row.timestamp} twice`);
    }
    if (inserted.has(ms)) {
      throw new Error(
        `ETF backup ${file}: ${row.timestamp} is both backed up and inserted`,
      );
    }
    seen.add(ms);
  }
  return {
    ticker: expected,
    backedUp,
    inserted: (listed as string[]).map((m) =>
      new Date(Date.parse(m)).toISOString(),
    ),
  };
}

/** Delete the bars of `ticker` at `minutes` (ISO): the ones a run inserted. Returns how many were there. */
export async function deleteEtfMinutes(
  sql: Sql,
  ticker: EtfTicker,
  minutes: readonly string[],
): Promise<number> {
  if (minutes.length === 0) return 0;
  const deleted = (await withRetry(
    () => sql`
      DELETE FROM etf_candles_1m
      WHERE ticker = ${ticker}
        AND timestamp = ANY(${minutes}::timestamptz[])
      RETURNING id
    `,
  )) as unknown[];
  return deleted.length;
}
