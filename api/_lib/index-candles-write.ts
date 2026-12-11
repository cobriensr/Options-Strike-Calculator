/**
 * How the index-candle crons write index_candles_1m (spec docs/superpowers/
 * specs/2026-12-05-index-candles-schwab-design.md, sections 1, 2 and 4): the
 * live cron (fetch-spx-candles-1m) and the nightly settle
 * (settle-index-candles) both write through `writeIndexRows`, so the columns,
 * the conflict key, the update list and the revision log are set once.
 *
 * Every write is one `bulkUpsert` statement through the revision log
 * (index_candles_1m_revisions, migration #216): a row is rewritten, and
 * logged, only when a value differs, so a retried write neither rewrites nor
 * logs twice. The caller's fence (`conflictWhere`) says which stored rows the
 * write may overwrite.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';

import { bulkUpsert, type LoggedBulkUpsertResult } from './bulk-upsert.js';
import { withDbRetry } from './db.js';
import { neonDateStr } from './db-date.js';
import {
  INDEX_ROW_COLUMNS,
  type BarSource,
  type IndexBarRow,
} from './index-bar-rules.js';

/**
 * The live cron's job name, which is also its revision-log writer. The settle
 * reads its floor, the first session the live cron wrote, from the log by
 * this name, so the live cron's `JOB` must equal it (its test checks).
 */
export const LIVE_WRITER = 'fetch-spx-candles-1m';

/** The append-only log every index_candles_1m write goes through. */
const INDEX_REVISIONS_TABLE = 'index_candles_1m_revisions';

/** The table's unique key: one bar per symbol, ET trading day and minute. */
const INDEX_CONFLICT_TARGET = '(symbol, date, timestamp)';

/** Columns a conflicting row takes from the write. */
const INDEX_UPDATE_COLUMNS = [
  'open',
  'high',
  'low',
  'close',
  'volume',
  'market_time',
  'source',
] as const satisfies readonly (keyof HistoryIndexRow)[];

/**
 * The fences the two crons pass to `writeIndexRows`: which stored rows a
 * write may overwrite. Each is a constant SQL boolean over `index_candles_1m`.
 *   - SCHWAB_FENCE: any row with a source. A NULL-source row (written before
 *     migration #216) is never overwritten; the history runbooks change those.
 *   - FALLBACK_FENCE: only a live fallback bar, so a fallback never replaces
 *     a Schwab row.
 *   - DEMOTE_FENCE: only a Schwab row, the one a demotion replaces.
 */
export const SCHWAB_FENCE = 'index_candles_1m.source IS NOT NULL';
export const FALLBACK_FENCE = "index_candles_1m.source = 'etf_live'";
export const DEMOTE_FENCE = "index_candles_1m.source = 'schwab'";

/**
 * Per-attempt budget for each Neon call of the index-candle crons (their reads
 * and every write), through `withDbRetry`. An operational knob: the live cron
 * runs every minute inside a 120 s function, so a hung attempt must give up
 * well before that.
 */
export const INDEX_DB_ATTEMPT_TIMEOUT_MS = 10_000;

/**
 * The first session the switched live cron wrote, `YYYY-MM-DD`, or NULL when it
 * has written none: `MIN(date)` of the revision-log rows whose writer is
 * `LIVE_WRITER`. The log is append-only, so the floor never moves forward once
 * set. The settle cron reads it to know which sessions are its own, and every
 * history command refuses a date on or after it (the live cron's rows are not
 * the history's to rewrite). The read is retried like a write.
 */
export async function readSwitchFloor(
  sql: NeonQueryFunction<false, false>,
): Promise<string | null> {
  const rows = (await withDbRetry(
    () => sql`
      SELECT MIN(date) AS floor
      FROM index_candles_1m_revisions
      WHERE writer = ${LIVE_WRITER}
    `,
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  )) as { floor: Date | string | null }[];
  // MIN over no rows is one row holding NULL.
  const floor = rows
    .map((r) => r.floor)
    .find((f): f is Date | string => f !== null);
  return floor === undefined ? null : neonDateStr(floor);
}

/**
 * A row `writeIndexRows` accepts: an `IndexBarRow` whose `source` may be NULL
 * (a row written before migration #216) and whose `market_time` may be any the
 * table allows. The live crons and the settle still build `IndexBarRow` (a
 * non-null `source`, `'r'`), which is assignable to this. The history undo and
 * H5's volume update write a stored row back as it was, so they need the rest.
 *
 * Built from `Pick`, not `Omit<IndexBarRow, 'source'>`: `IndexBarRow` extends
 * `Record<string, unknown>`, and `Omit` over an index signature drops every
 * known key (`row.open` becomes `unknown`, and `{ source: null }` is accepted
 * as a whole row).
 */
export type HistoryIndexRow = Pick<
  IndexBarRow,
  Exclude<(typeof INDEX_ROW_COLUMNS)[number], 'source' | 'market_time'>
> & {
  source: BarSource | null;
  market_time: 'pr' | 'r' | 'po';
};

/**
 * Upsert `rows` into index_candles_1m through the revision log as `writer`,
 * overwriting only the stored rows that meet `fence` (a constant SQL boolean
 * over `index_candles_1m`: SCHWAB_FENCE, FALLBACK_FENCE, DEMOTE_FENCE, or
 * `TRUE` for the history undo). Transient Neon errors are retried
 * (`withDbRetry`); any other rejection propagates. No rows: no query.
 */
export function writeIndexRows(
  sql: NeonQueryFunction<false, false>,
  rows: readonly HistoryIndexRow[],
  { fence, writer }: { fence: string; writer: string },
): Promise<LoggedBulkUpsertResult> {
  return withDbRetry(
    () =>
      bulkUpsert({
        sql,
        table: 'index_candles_1m',
        columns: INDEX_ROW_COLUMNS,
        rows,
        conflictTarget: INDEX_CONFLICT_TARGET,
        conflictUpdateColumns: INDEX_UPDATE_COLUMNS,
        conflictWhere: fence,
        revisionLog: { table: INDEX_REVISIONS_TABLE, writer },
      }),
    2,
    INDEX_DB_ATTEMPT_TIMEOUT_MS,
  );
}
