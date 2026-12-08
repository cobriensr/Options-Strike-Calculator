/**
 * bulkUpsert<T> — single-statement multi-row INSERT ... ON CONFLICT helper.
 *
 * Crons across this repo have re-implemented the same per-row INSERT loop:
 *
 *   for (const row of rows) {
 *     await sql`INSERT ... VALUES (${row.a}, ${row.b}) ON CONFLICT ...`;
 *   }
 *
 * That pattern is N round-trips to Neon instead of one. Variants using
 * `sql.transaction((txn) => rows.map(...))` are better but still build N
 * statements server-side. This helper consolidates a row batch into one
 * parameterized `INSERT INTO ... VALUES ($1,...,$N), (...) ON CONFLICT
 * ... DO UPDATE SET ...` call via `sql.query()`.
 *
 * Transactional guarantees:
 *   - Single-chunk runs use a direct `sql.query()` — atomic per Postgres
 *     statement semantics.
 *   - Multi-chunk runs (rows.length > chunkSize) wrap every chunk in a
 *     single `sql.transaction(...)` so a failure on chunk N rolls back
 *     chunks 1..N-1. No half-upserted state.
 *
 * Adoption is staged — see Phase 3b in
 * docs/superpowers/specs/api-refactor-2026-05-02.md. This module is
 * greenfield; no consumer migrates here.
 *
 * Phase 1b of the refactor.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';

/**
 * Default chunk size: how many rows we'll batch into a single
 * INSERT statement before splitting. Neon's parameter limit is 65k and
 * its max query size is generous, but extremely wide rows (40+ columns)
 * times very tall batches eventually trip parameter or response limits.
 *
 * 500 is conservative: at 22 columns per row (the widest in this repo —
 * `gex_strike_0dte`) one chunk uses 11_000 placeholders, well under the
 * driver limit. Callers with narrow rows can override upward; callers
 * with extremely wide rows can override downward.
 */
export const BULK_UPSERT_DEFAULT_CHUNK_SIZE = 500;

export interface BulkUpsertOptions<T extends Record<string, unknown>> {
  /** Neon SQL function from `getDb()`. */
  sql: NeonQueryFunction<false, false>;
  /** Target table name (must be a trusted constant — not user input). */
  table: string;
  /**
   * Column names to write. Order maps to the `T` row-object keys so the
   * helper can build the parameter array deterministically. Must be a
   * trusted constant — not user input.
   */
  columns: readonly (keyof T & string)[];
  /** Rows to upsert. Each row's keys must include every column in `columns`. */
  rows: readonly T[];
  /**
   * Conflict target clause, e.g. `'(date, ticker, strike)'` or
   * `'ON CONSTRAINT my_uniq'`. Must be a trusted constant.
   */
  conflictTarget: string;
  /**
   * Columns to update on conflict. Defaults to every column NOT named in
   * `conflictTarget`. Pass `[]` to make the upsert a no-op on conflict
   * (equivalent to `ON CONFLICT ... DO NOTHING`).
   */
  conflictUpdateColumns?: readonly (keyof T & string)[];
  /**
   * A fence on the conflict update: a constant SQL boolean over the target
   * table's columns, added to the `DO UPDATE` as a `WHERE`. A conflicting row
   * is rewritten only when it meets it; one that does not is left as it was.
   * Write each column table-qualified, e.g. `index_candles_1m.source =
   * 'etf_live'`, because a bare name is ambiguous with `EXCLUDED` in that
   * clause. With `revisionLog` it is ANDed with the change guard, so a
   * fenced-out row is neither rewritten nor logged and counts as `unchanged`.
   * Rows that do not conflict are inserted as usual.
   *
   * It is an SQL expression, so it is NOT identifier-checked and is
   * interpolated verbatim: it must be a constant written in the caller, never
   * built from request data. It takes no parameters. A fence needs an update
   * to guard, so it is rejected when there are no update columns (`DO NOTHING`).
   */
  conflictWhere?: string;
  /** Override chunk size. Default: BULK_UPSERT_DEFAULT_CHUNK_SIZE. */
  chunkSize?: number;
  /**
   * Opt-in revision log (spec P0.9, docs/superpowers/specs/live-data-integrity-2026-11-06.md).
   * Each chunk becomes ONE statement: the upsert, a guard that rewrites a
   * conflicting row only when one of the `conflictUpdateColumns` differs, and
   * an INSERT of every inserted or changed row into `table` with `writer` and
   * `is_first` (true when this write inserted the row). A row that already
   * holds these values is neither rewritten nor logged. The log table must have
   * every column in `columns` with the same type, plus `writer TEXT` and
   * `is_first BOOLEAN`. A failed log insert fails the statement, so the data
   * table never changes without its revision. Unset: no behavior change.
   */
  revisionLog?: RevisionLogOptions;
}

export interface RevisionLogOptions {
  /** Log table name (a trusted constant; checked as a bare identifier). */
  table: string;
  /** Who is writing: the cron or script name, stored on every revision. */
  writer: string;
}

export interface BulkUpsertResult {
  /** Number of rows passed in (NOT the number of conflicts resolved). */
  rows: number;
}

/** What a `revisionLog` run did, counted from the rows the log insert returned. */
export interface LoggedBulkUpsertResult extends BulkUpsertResult {
  /** Rows that did not exist and were inserted (logged with is_first). */
  inserted: number;
  /** Existing rows whose update columns differed and were rewritten (logged). */
  updated: number;
  /**
   * Rows sent that were neither inserted nor rewritten, so not logged: an
   * existing row that already held these values, and any existing row the
   * `conflictWhere` fence kept out. The two are not told apart.
   */
  unchanged: number;
}

// Identifiers visible to the conflict clause, used to derive the default
// update columns. We compare lower-case strings against a tokenized form
// of `conflictTarget` so `'(Date, Ticker)'` and `'(date, ticker)'` both
// drop the right columns.
/**
 * Postgres unquoted-identifier shape: a leading letter or underscore
 * followed by letters, digits, or underscores. `table`, column names, and
 * conflict/update columns are interpolated directly into the SQL string
 * (identifiers are not parameterizable), so we hard-reject anything that
 * isn't a bare snake_case identifier. Defense-in-depth: all current callers
 * pass trusted string literals, but this closes the latent injection
 * foot-gun if a future caller ever threads user input through.
 */
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

function assertSafeIdentifier(identifier: string, role: string): void {
  if (!IDENTIFIER_RE.test(identifier)) {
    throw new Error(
      `bulkUpsert: unsafe ${role} identifier ${JSON.stringify(identifier)} ` +
        `(must match ${IDENTIFIER_RE.source})`,
    );
  }
}

function parseConflictColumns(conflictTarget: string): Set<string> {
  // Strip parentheses and split on comma; tolerate extra whitespace and
  // optional `ON CONSTRAINT` syntax (which has no inline columns).
  const m = /^\s*\(([^)]+)\)\s*$/.exec(conflictTarget);
  if (!m) return new Set();
  return new Set(
    m[1]!
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Build a single INSERT...VALUES(...)...ON CONFLICT statement and its
 * flat parameter array for one chunk. Each row contributes one `(...)`
 * tuple of `$N` placeholders aligned to a flat params array.
 *
 * Returned as a `(stmt, params)` pair so callers can either run it
 * directly via `sql.query(stmt, params)` (single-chunk fast path) or
 * via `txn.query(stmt, params)` inside a `sql.transaction` callback
 * (multi-chunk all-or-nothing path).
 */
function buildChunkQuery<T extends Record<string, unknown>>(
  opts: BulkUpsertOptions<T>,
  chunk: readonly T[],
  updateColumns: readonly string[],
): { stmt: string; params: unknown[] } {
  const { table, columns, conflictTarget } = opts;

  const colCount = columns.length;
  const params: unknown[] = [];
  const tuples: string[] = [];

  for (const row of chunk) {
    const placeholders: string[] = [];
    for (let i = 0; i < colCount; i++) {
      placeholders.push(`$${params.length + 1}`);
      params.push(row[columns[i]!]);
    }
    tuples.push(`(${placeholders.join(',')})`);
  }

  const { revisionLog, conflictWhere } = opts;
  const setClause = updateColumns.map((c) => `${c} = EXCLUDED.${c}`).join(', ');
  // With a log, skip the rewrite (and so the revision) when nothing differs.
  const stored = updateColumns.map((c) => `${table}.${c}`).join(', ');
  const proposed = updateColumns.map((c) => `EXCLUDED.${c}`).join(', ');
  // The change guard and the caller's fence both gate the DO UPDATE; a row that
  // fails either is skipped, so it is not returned and not logged.
  const conditions: string[] = [];
  if (revisionLog) {
    conditions.push(`(${stored}) IS DISTINCT FROM (${proposed})`);
  }
  if (conflictWhere != null) conditions.push(`(${conflictWhere})`);
  const guard =
    conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  const onConflict =
    updateColumns.length === 0
      ? `ON CONFLICT ${conflictTarget} DO NOTHING`
      : `ON CONFLICT ${conflictTarget} DO UPDATE SET ${setClause}${guard}`;

  const columnList = columns.join(', ');
  if (!revisionLog) {
    const stmt = `
    INSERT INTO ${table} (${columnList})
    VALUES ${tuples.join(',')}
    ${onConflict}
  `;
    return { stmt, params };
  }

  // One statement: the data-modifying CTE runs to completion and the log
  // INSERT reads the rows it returned, so the two cannot diverge. xmax = 0
  // marks a tuple this statement inserted; a row the guard skipped returns
  // nothing and is not logged.
  params.push(revisionLog.writer);
  const stmt = `
    WITH up AS (
      INSERT INTO ${table} (${columnList})
      VALUES ${tuples.join(',')}
      ${onConflict}
      RETURNING ${columnList}, (xmax = 0) AS is_first
    )
    INSERT INTO ${revisionLog.table} (${columnList}, writer, is_first)
    SELECT ${columnList}, $${params.length}::text, is_first FROM up
    RETURNING is_first AS inserted
  `;

  return { stmt, params };
}

/** Count the log insert's returned rows: one per inserted or changed row. */
function tally(logged: readonly Record<string, unknown>[]): {
  inserted: number;
  updated: number;
} {
  const inserted = logged.filter((r) => r.inserted === true).length;
  return { inserted, updated: logged.length - inserted };
}

/**
 * Upsert a row batch in one (or a few, when chunked) round-trips.
 *
 * Behavior:
 *   - Empty `rows` returns `{ rows: 0 }` immediately, no DB call.
 *   - `chunkSize` defaults to BULK_UPSERT_DEFAULT_CHUNK_SIZE (500).
 *   - `conflictUpdateColumns` defaults to every column not named in
 *     `conflictTarget`. Pass `[]` to coerce ON CONFLICT DO NOTHING.
 *   - Single-chunk path: one `sql.query()` call (no transaction
 *     overhead).
 *   - Multi-chunk path: ALL chunks run inside a single
 *     `sql.transaction(...)` so a mid-loop failure rolls back every
 *     prior chunk. The wrapper is all-or-nothing — callers don't need
 *     to reason about partial state.
 *   - `'ON CONSTRAINT <name>'` form: when `conflictTarget` is the
 *     `ON CONSTRAINT` form, default `conflictUpdateColumns` cannot be
 *     derived (we don't have access to the constraint definition).
 *     Callers MUST pass `conflictUpdateColumns` explicitly — we throw
 *     a clear error otherwise to avoid silently overwriting every
 *     column on conflict.
 *   - `conflictWhere`: a caller-written constant SQL boolean added to the
 *     `DO UPDATE` as a `WHERE` (ANDed with the change guard under
 *     `revisionLog`). A row that does not meet it is not rewritten and not
 *     logged; it counts as `unchanged`. Rejected with no update columns.
 *
 * IMPORTANT — caller responsibility: rows passed to a single
 * `bulkUpsert` call MUST be deduplicated by `conflictTarget`. Postgres
 * raises `cardinality_violation` ("ON CONFLICT DO UPDATE command
 * cannot affect row a second time") if two rows in the same statement
 * collide on the conflict target. This helper does NOT dedupe — that
 * would require knowing the precedence rule (last-wins vs first-wins
 * vs merged), which is caller-specific. Dedupe upstream.
 *
 * Returns `{ rows: rows.length }`. Note: this is the input row count,
 * NOT the number of rows that mutated the DB. Neon's serverless driver
 * doesn't return the exact rowCount from a multi-statement upsert, and
 * exposing the input count keeps the contract simple. With `revisionLog` the
 * log insert returns one row per inserted or changed row, so the result adds
 * exact `inserted`, `updated` and `unchanged` counts.
 */
export function bulkUpsert<T extends Record<string, unknown>>(
  opts: BulkUpsertOptions<T> & { revisionLog: RevisionLogOptions },
): Promise<LoggedBulkUpsertResult>;
export function bulkUpsert<T extends Record<string, unknown>>(
  opts: BulkUpsertOptions<T>,
): Promise<BulkUpsertResult>;
export async function bulkUpsert<T extends Record<string, unknown>>(
  opts: BulkUpsertOptions<T>,
): Promise<BulkUpsertResult | LoggedBulkUpsertResult> {
  const {
    sql,
    rows,
    columns,
    conflictTarget,
    chunkSize: chunkOverride,
    revisionLog,
  } = opts;

  if (rows.length === 0) {
    return revisionLog
      ? { rows: 0, inserted: 0, updated: 0, unchanged: 0 }
      : { rows: 0 };
  }
  if (columns.length === 0) {
    throw new Error('bulkUpsert: columns must be a non-empty list');
  }

  // Defense-in-depth: identifiers are interpolated raw (not parameterizable),
  // so reject anything that isn't a bare Postgres identifier before it can
  // reach the SQL string. Covers the table and every write column.
  assertSafeIdentifier(opts.table, 'table');
  if (revisionLog)
    assertSafeIdentifier(revisionLog.table, 'revision log table');
  for (const col of columns) {
    assertSafeIdentifier(col, 'column');
  }

  const chunkSize = chunkOverride ?? BULK_UPSERT_DEFAULT_CHUNK_SIZE;
  if (chunkSize <= 0) {
    throw new Error('bulkUpsert: chunkSize must be > 0');
  }

  // Hoisted: parsing the conflict target every iteration of the
  // filter callback below would be wasted work + the closure misled
  // reviewers about the cost.
  const conflictSet = parseConflictColumns(conflictTarget);
  // Inline conflict-target columns (the `(a, b, c)` form) are interpolated
  // verbatim via `conflictTarget`, so each parsed column must be a safe
  // identifier too. The `ON CONSTRAINT <name>` form parses to an empty set
  // and has nothing inline to validate here.
  for (const col of conflictSet) {
    assertSafeIdentifier(col, 'conflict-target column');
  }

  // Resolve the conflict-update column list once. Default to "every
  // column not in the conflict target" so callers don't have to repeat
  // the column list — matches the SQL pattern they already write by hand.
  let updateColumns: readonly string[];
  if (opts.conflictUpdateColumns) {
    updateColumns = [...opts.conflictUpdateColumns];
  } else {
    // ON CONSTRAINT <name> form yields an empty conflictSet; we cannot
    // safely derive a default because "every column not in the conflict
    // target" silently means "every column" — callers almost never want
    // an upsert that overwrites the conflict-key columns. Reject loudly.
    if (conflictSet.size === 0) {
      throw new Error(
        'bulkUpsert: ON CONSTRAINT form requires explicit conflictUpdateColumns (cannot derive default)',
      );
    }
    updateColumns = columns.filter((c) => !conflictSet.has(c.toLowerCase()));
  }

  // Explicit conflictUpdateColumns are interpolated into the SET clause
  // verbatim; the derived list is a subset of the already-validated columns,
  // but re-checking here is cheap and keeps the guarantee local.
  for (const col of updateColumns) {
    assertSafeIdentifier(col, 'update column');
  }

  // The fence is an SQL expression, so there is nothing to identifier-check;
  // what can be checked is that it has an update to guard. DO NOTHING has no
  // WHERE, so a fence there would be dropped silently and mean nothing.
  if (opts.conflictWhere != null && updateColumns.length === 0) {
    throw new Error(
      'bulkUpsert: conflictWhere needs update columns (an empty update column list means DO NOTHING, which has nothing to fence)',
    );
  }

  // Single-chunk fast path: one query, no transaction overhead.
  if (rows.length <= chunkSize) {
    const { stmt, params } = buildChunkQuery(opts, rows, updateColumns);
    const result = await sql.query(stmt, params);
    if (!revisionLog) return { rows: rows.length };
    const counts = tally(result);
    return {
      rows: rows.length,
      ...counts,
      unchanged: rows.length - counts.inserted - counts.updated,
    };
  }

  // Multi-chunk path: wrap the entire loop in a single Postgres
  // transaction so a failure on chunk N rolls back chunks 1..N-1.
  // We pre-build every (stmt, params) pair so the callback is a pure
  // synchronous mapper — `sql.transaction` requires a non-async fn.
  const chunkQueries: { stmt: string; params: unknown[] }[] = [];
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const slice = rows.slice(offset, offset + chunkSize);
    chunkQueries.push(buildChunkQuery(opts, slice, updateColumns));
  }

  const results = await sql.transaction((txn) =>
    chunkQueries.map(({ stmt, params }) => txn.query(stmt, params)),
  );

  if (!revisionLog) return { rows: rows.length };
  const counts = tally(results.flat());
  return {
    rows: rows.length,
    ...counts,
    unchanged: rows.length - counts.inserted - counts.updated,
  };
}
