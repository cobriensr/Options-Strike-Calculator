/**
 * The Postgres access the net-flow repair needs after the close: two reads and
 * one write, and the one read build-features makes to learn which earlier days
 * a repair rewrote. The pure repair logic in `net-flow-repair.ts` does no I/O;
 * the cron (`fetch-net-flow-history`) calls the first three and hands their
 * output to it.
 * Spec: docs/superpowers/specs/2026-12-16-net-flow-repair-design.md.
 *
 *  - `readWsNetFlow(tickers, startIso, endIso)`: what the websocket stored for
 *    a source's tickers over `[start, end)` (one for SPY and QQQ, SPX and SPXW
 *    for `spx_flow`), as 30-second bucket sums over the tickers together
 *    (`WsBucket`: premiums in integer cents, volumes as integers) and every
 *    no-tick stretch of at least `SHORT_GAP_S` seconds (`WsGap`). A stretch is
 *    one where none of the tickers ticks. The window's start and end count as
 *    ticks, so a window with no ticks at all is one stretch from start to end,
 *    and the silence before the first tick and after the last shows up.
 *  - `readStoredLabels(date, source)`: the `flow_data` rows of one date and
 *    source (`spy_flow`, `qqq_flow` or `spx_flow`) as `StoredLabel`s: the label
 *    instant in epoch ms, premiums in cents, and null where the column is null.
 *  - `writeNetFlowRepair(date, source, rows)`: the repair itself, one statement
 *    for one source and day (see `WRITE_SQL`). It returns the labels the
 *    statement inserted and updated, which is what the cron alerts on.
 *  - `repairedDaysToRebuild(sinceDay, today)`: every day before `today` that the
 *    repair rewrote after the ET midnight that ends look 3 (`sinceDay`), oldest
 *    first; build-features builds each again before today (see its comment).
 *
 * The websocket read filters on `ticker = ANY(list) AND ts >= start AND ts <
 * end`, one source-day at a time. The covering unique index
 * `ws_net_flow_per_ticker_cov_uq (ticker, ts) INCLUDE (net_call_prem,
 * net_put_prem, net_call_vol, net_put_vol)` (migration #210) serves it: EXPLAIN
 * on production on 2026-12-17 (SPY, the 2026-12-16 window, as `ticker = $1`)
 * gave an Index Only Scan using that index. No EXPLAIN of the list form has run
 * on production; the rollup's own insert reads `ticker = ANY($4::text[])` on
 * that index (checked 2026-12-21, plan Task 11, Step 2). The stored read
 * filters on `(date, source)` and orders by `timestamp`; production serves it
 * from `idx_flow_data_date_source_ts_desc` (migration #40,
 * `flow_data(date, source, timestamp DESC)`), scanned backward: EXPLAIN on
 * production on 2026-12-17 (`qqq_flow`, 2026-12-16) read about 62 rows that way.
 *
 * Both statements are positional ($1...) and every parameter carries an
 * explicit cast. `WS_NET_FLOW_SQL` is Phase 0's replay text
 * (docs/tmp/net-flow-repair/read-ws.mjs) with its one-ticker filter `ticker =
 * $1::text` widened to `ticker = ANY($1::text[])`: a one-ticker list reads the
 * same rows, so the replay and production still read the same thing for SPY and
 * QQQ. Neither statement depends on the session time zone as long as the window
 * bounds carry an offset (see `readWsNetFlow`).
 *
 * A row that does not have the shape the statement promises (an unknown
 * `kind`, a value that is not a finite number, a volume that is not an
 * integer) throws an Error that names the column; no row is skipped. A read
 * that is skipped would show as a clean day.
 *
 * The write runs WITHOUT `withDbRetry`, unlike the reads. `withDbRetry` gives up
 * on an attempt at its timeout without cancelling the request, so a first
 * attempt that commits after 10 s would leave the retry to find every value
 * already equal and return no rows: the rows and their revisions would be
 * written, but the cron would send no `net_flow_repaired` email. A rejected
 * write throws to the cron, which reports it as `failed` (the later checks
 * still run), or as `write_uncertain` when the error is one `isRetryableDbError`
 * accepts, the 60 s abort included: that save may have landed, and the run
 * stops its later checks as it does for a Neon blip. Either way the day is
 * tried again with no one acting: each daily run re-checks the three trading
 * days before today (looks 1 to 3), and build-features rebuilds every day a
 * run rewrote (`repairedDaysToRebuild`). Only a write that fails on a day's
 * last look has no later run; its alert says so.
 * `upsertClosedBuckets` (`flow-bucket-store.ts`), whose pattern the write
 * follows, does not retry either.
 *
 * The write has a request timeout instead of a retry: 60 s (see
 * `writeNetFlowRepair`).
 */
import { getDb, withDbRetry } from './db.js';
import { NET_FLOW_SOURCES } from './net-flow-labels.js';
import { SHORT_GAP_S, centsToText, toCents } from './net-flow-repair.js';
import type {
  RepairRow,
  StoredLabel,
  WsBucket,
  WsDayRead,
  WsGap,
} from './net-flow-repair.js';

/** The `writer` of the log rows the repair appends. The cron's job name. */
export const REPAIR_WRITER = 'fetch-net-flow-history';
/**
 * The `writer` of the seed row: the value an update replaced, written by
 * uw-stream's rollup. `spy_flow` and `qqq_flow` were first-write-wins and never
 * logged (migration #206's note), so the repair seeds the original itself.
 */
export const SEED_WRITER = 'uw-stream-rollup';

/** What one write did: the labels it inserted and the labels it updated, as ISO strings. */
export interface WriteOutcome {
  inserted: string[];
  updated: string[];
}

/**
 * One row per 30-second bucket (`kind` 'bucket') and one per no-tick stretch
 * of at least $4 seconds (`kind` 'gap'). $1 the tickers (a text array), $2
 * start, $3 end, $4 the shortest stretch in seconds. `ts` is exclusive at the
 * end. Buckets sum over every listed ticker, and a stretch is one where none
 * of them ticks. The `30` and `30000` in the bucket expression are `BUCKET_S`
 * (net-flow-repair.ts) in seconds and in ms; the text stays as the replay ran
 * it, so a change to `BUCKET_S` has to change the statement too (a test pins
 * the two together).
 */
const WS_NET_FLOW_SQL = `
WITH t AS (
  SELECT ts, net_call_prem, net_put_prem, net_call_vol, net_put_vol
  FROM ws_net_flow_per_ticker
  WHERE ticker = ANY($1::text[]) AND ts >= $2::timestamptz AND ts < $3::timestamptz
), edges AS (
  SELECT ts FROM t UNION ALL SELECT $2::timestamptz UNION ALL SELECT $3::timestamptz
), stretch AS (
  SELECT LAG(ts) OVER (ORDER BY ts) AS a, ts AS b FROM edges
)
SELECT 'bucket' AS kind, (floor(extract(epoch FROM ts) / 30) * 30000)::float8 AS start_ms, NULL::float8 AS end_ms,
       SUM(net_call_prem)::text AS ncp, SUM(net_put_prem)::text AS npp,
       SUM(net_call_vol)::float8 AS call_vol, SUM(net_put_vol)::float8 AS put_vol
FROM t GROUP BY 2
UNION ALL
SELECT 'gap', (extract(epoch FROM a) * 1000)::float8, (extract(epoch FROM b) * 1000)::float8, NULL, NULL, NULL, NULL
FROM stretch WHERE a IS NOT NULL AND b - a >= $4::int * interval '1 second'
`;

/** The `flow_data` rows of one date and source. $1 date, $2 source. */
const STORED_LABELS_SQL = `
SELECT (extract(epoch FROM timestamp) * 1000)::float8 AS label_ms,
       ncp::text AS ncp, npp::text AS npp, net_volume
FROM flow_data
WHERE date = $1::date AND source = $2::text
ORDER BY timestamp
`;

/**
 * The repair's write: one statement for one source and day. $1 date, $2 source,
 * $3 the labels, $4 `ncp` and $5 `npp` as dollars-and-cents text, $6
 * `net_volume`, $7 each label's `created_at` (label + cutoff), $8 the writer of
 * the log rows, $9 the writer of the seed rows. The arrays run side by side:
 * one batched statement, not a write per label (R5; about 110 labels at most).
 *
 * The statement is a chain of data-modifying CTEs, and every one of them runs
 * exactly once, to completion, whether or not the final SELECT reads it. All of
 * them see the one snapshot taken when the statement began, so:
 *
 *  - `before` holds the rows as they were, whatever `up` changes;
 *  - `seed` does not see the rows `logged` inserts, so its NOT EXISTS asks only
 *    about the revisions that were there before this statement.
 *
 * `up` is the upsert on the table's unique key (`UNIQUE(date, timestamp,
 * source)`, R6): an insert sets `created_at` to label + cutoff, as the rollup's
 * `NET_FLOW_INSERT_SQL` does, because the prior-day reader takes the newest
 * `created_at` as the day's close and a label stamped NOW() would become it. A
 * conflict updates `ncp`, `npp` and `net_volume` only, only where one of them
 * differs (row-wise IS DISTINCT FROM, which reads two NULLs as equal), and never
 * touches `created_at`. A row that already holds the values returns nothing, so
 * a second run writes and logs nothing. `xmax = 0` marks a tuple this statement
 * inserted (an updated one carries the updater's transaction id), and is
 * `is_first`.
 *
 * `seed` appends the value an UPDATE replaced, read from `before`, once: the
 * original as the rollup wrote it (`seen_at` is its old `created_at`,
 * `is_first` true), unless the label already has a revision. It joins `up`, so
 * a label the statement did not change is never seeded. (The `NOT
 * up.is_first` test is a second guard: `before` holds no row for an insert, so
 * the join is already empty for one.) `logged` appends the row as written,
 * with `is_first` true for an insert.
 *
 * Because the log inserts are in the same statement as the upsert, a rejected
 * one rejects the whole statement and `flow_data` does not change (R4). The
 * final SELECT returns one row per inserted or updated label.
 */
const WRITE_SQL = `
WITH input AS (
  SELECT * FROM unnest($3::timestamptz[], $4::numeric[], $5::numeric[], $6::int[], $7::timestamptz[])
    AS t(label, ncp, npp, net_volume, created_at)
), before AS (
  SELECT f.timestamp, f.ncp, f.npp, f.net_volume, f.otm_ncp, f.otm_npp, f.created_at
  FROM flow_data f
  WHERE f.date = $1::date AND f.source = $2::text AND f.timestamp IN (SELECT label FROM input)
), up AS (
  INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at)
  SELECT $1::date, label, $2::text, ncp, npp, net_volume, created_at FROM input
  ON CONFLICT (date, timestamp, source) DO UPDATE
    SET ncp = EXCLUDED.ncp, npp = EXCLUDED.npp, net_volume = EXCLUDED.net_volume
    WHERE (flow_data.ncp, flow_data.npp, flow_data.net_volume)
      IS DISTINCT FROM (EXCLUDED.ncp, EXCLUDED.npp, EXCLUDED.net_volume)
  RETURNING timestamp, ncp, npp, net_volume, otm_ncp, otm_npp, (xmax = 0) AS is_first
), seed AS (
  INSERT INTO flow_data_revisions (date, timestamp, source, ncp, npp, net_volume, otm_ncp, otm_npp, seen_at, writer, is_first)
  SELECT $1::date, b.timestamp, $2::text, b.ncp, b.npp, b.net_volume, b.otm_ncp, b.otm_npp,
         b.created_at, $9::text, true
  FROM up JOIN before b ON b.timestamp = up.timestamp
  WHERE NOT up.is_first
    AND NOT EXISTS (SELECT 1 FROM flow_data_revisions r
                    WHERE r.date = $1::date AND r.timestamp = up.timestamp AND r.source = $2::text)
), logged AS (
  INSERT INTO flow_data_revisions (date, timestamp, source, ncp, npp, net_volume, otm_ncp, otm_npp, writer, is_first)
  SELECT $1::date, timestamp, $2::text, ncp, npp, net_volume, otm_ncp, otm_npp, $8::text, is_first FROM up
)
SELECT (extract(epoch FROM timestamp) * 1000)::float8 AS label_ms, is_first FROM up
`;

/**
 * The days before `today` that the repair rewrote at or after the ET midnight
 * that ends `sinceDay`, oldest first. $1 `sinceDay`, $2 `today`, $3 the sources
 * (`NET_FLOW_SOURCES`' keys), $4 the repair's writer. The bound goes through
 * `::timestamp` (a bare `date AT TIME ZONE` would read the date in the session
 * zone first), so it is the same instant whatever zone the session runs in.
 * `date < today` leaves out today, which build-features builds anyway; there is
 * no lower bound on `date` (see `repairedDaysToRebuild`).
 */
const REPAIRED_DAYS_SQL = `
SELECT DISTINCT to_char(date, 'YYYY-MM-DD') AS day
FROM flow_data_revisions
WHERE source = ANY($3::text[]) AND writer = $4::text
  AND date < $2::date
  AND seen_at >= (($1::date + 1)::timestamp AT TIME ZONE 'America/New_York')
ORDER BY day
`;

type Row = Record<string, unknown>;

/** A value for an error message: its text and its type. */
function shown(value: unknown): string {
  return `${String(value)} (${typeof value})`;
}

function finiteNumber(row: Row, column: string, where: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `net-flow-repair-store: ${where}: ${column} is not a finite number: ${shown(value)}`,
    );
  }
  return value;
}

/** A volume column: the statement sums or stores integers, so 1.5 is a bad row. */
function integer(row: Row, column: string, where: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(
      `net-flow-repair-store: ${where}: ${column} is not an integer: ${shown(value)}`,
    );
  }
  return value;
}

function boolean(row: Row, column: string, where: string): boolean {
  const value = row[column];
  if (typeof value !== 'boolean') {
    throw new Error(
      `net-flow-repair-store: ${where}: ${column} is not a boolean: ${shown(value)}`,
    );
  }
  return value;
}

function text(row: Row, column: string, where: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new Error(
      `net-flow-repair-store: ${where}: ${column} is not text: ${shown(value)}`,
    );
  }
  return value;
}

/** A date column the statement formats with `to_char(…, 'YYYY-MM-DD')`. */
function isoDay(row: Row, column: string, where: string): string {
  const value = row[column];
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(
      `net-flow-repair-store: ${where}: ${column} is not a YYYY-MM-DD string: ${shown(value)}`,
    );
  }
  return value;
}

function nullableInteger(
  row: Row,
  column: string,
  where: string,
): number | null {
  return row[column] == null ? null : integer(row, column, where);
}

function nullableCents(row: Row, column: string, where: string): number | null {
  return row[column] == null ? null : toCents(text(row, column, where));
}

/**
 * The websocket's buckets and no-tick stretches for `tickers` together over
 * `[startIso, endIso)`, each sorted by start. Premiums are integer cents and
 * volumes integers. Throws on an empty list (it would read as a day the
 * websocket never ticked), on a rejected query and on a row of an unexpected
 * shape.
 *
 * `startIso` and `endIso` must be ISO instants that carry an offset or `Z`
 * (such as `Date#toISOString()` output). The statement casts them with
 * `::timestamptz`, which reads a string with no offset in the session zone, so
 * a bare `2026-12-16T05:00:00` would shift the window by the zone's offset.
 */
export async function readWsNetFlow(
  tickers: readonly string[],
  startIso: string,
  endIso: string,
): Promise<WsDayRead> {
  if (tickers.length === 0) {
    throw new Error('net-flow-repair-store: readWsNetFlow: no tickers');
  }
  const sql = getDb();
  const rows = (await withDbRetry(
    () => sql.query(WS_NET_FLOW_SQL, [tickers, startIso, endIso, SHORT_GAP_S]),
    2,
    10_000,
  )) as Row[];
  const buckets: WsBucket[] = [];
  const gaps: WsGap[] = [];
  rows.forEach((row, index) => {
    const where = `${tickers.join('+')} ws row ${index}`;
    if (row.kind === 'bucket') {
      buckets.push({
        startMs: finiteNumber(row, 'start_ms', where),
        ncp: toCents(text(row, 'ncp', where)),
        npp: toCents(text(row, 'npp', where)),
        callVol: integer(row, 'call_vol', where),
        putVol: integer(row, 'put_vol', where),
      });
    } else if (row.kind === 'gap') {
      gaps.push({
        startMs: finiteNumber(row, 'start_ms', where),
        endMs: finiteNumber(row, 'end_ms', where),
      });
    } else {
      throw new Error(
        `net-flow-repair-store: ${where}: unknown kind: ${shown(row.kind)}`,
      );
    }
  });
  buckets.sort((a, b) => a.startMs - b.startMs);
  gaps.sort((a, b) => a.startMs - b.startMs);
  return { buckets, gaps };
}

/**
 * The stored labels of `source` on `date` (an ISO date), oldest first.
 * Premiums are integer cents; a null column stays null. Throws on a rejected
 * query and on a row of an unexpected shape.
 */
export async function readStoredLabels(
  date: string,
  source: string,
): Promise<StoredLabel[]> {
  const sql = getDb();
  const rows = (await withDbRetry(
    () => sql.query(STORED_LABELS_SQL, [date, source]),
    2,
    10_000,
  )) as Row[];
  return rows.map((row, index) => {
    const where = `${source} ${date} stored row ${index}`;
    return {
      labelMs: finiteNumber(row, 'label_ms', where),
      ncp: nullableCents(row, 'ncp', where),
      npp: nullableCents(row, 'npp', where),
      netVolume: nullableInteger(row, 'net_volume', where),
    };
  });
}

/**
 * Write `rows`, the repair's inserts and updates for one source and day, in one
 * statement (`WRITE_SQL`), and say which labels it inserted and which it
 * updated. `rows` is the decision's inserts and updates together; the statement
 * itself tells an insert from an update by what is stored. Premiums are integer
 * cents and go to the statement as dollars-and-cents text, so no float is in
 * between. Every label in `rows` must be distinct (the grid's are), or the
 * upsert would touch one row twice and Postgres would reject it.
 *
 * An empty `rows` runs no query. The labels come back as ISO strings. Throws,
 * with nothing written, on a rejected statement (including a rejected revision
 * insert) and on a returned row of an unexpected shape; there is no retry (see
 * the top of the file).
 *
 * The request is aborted after 60 s: `fetchOptions.signal`, which the driver
 * merges into its `fetch` call (checked against @neondatabase/serverless 1.2.2;
 * db-real-driver.test.ts is the canary). A hung Neon HTTP request would
 * otherwise hold the function to its 300 s limit, and the checks after this one
 * and the unchecked email would be lost with it. The abort rejects with a
 * timeout error that `isRetryableDbError` accepts (nothing wraps it in a
 * `TransientDbError`, as nothing retries the write), so the cron reports the
 * day as `write_uncertain`, not `failed`. It cancels the request, not
 * necessarily the statement: the write may have committed anyway, and the next
 * run's check then finds every value equal, writes nothing and sends no
 * `net_flow_repaired` email (the rows and their revisions are there).
 */
export async function writeNetFlowRepair(
  date: string,
  source: string,
  rows: readonly RepairRow[],
): Promise<WriteOutcome> {
  if (rows.length === 0) return { inserted: [], updated: [] };
  const sql = getDb();
  const result = (await sql.query(
    WRITE_SQL,
    [
      date,
      source,
      rows.map((r) => r.label),
      rows.map((r) => centsToText(r.ncp)),
      rows.map((r) => centsToText(r.npp)),
      rows.map((r) => r.netVolume),
      rows.map((r) =>
        new Date(Date.parse(r.label) + r.cutoffS * 1000).toISOString(),
      ),
      REPAIR_WRITER,
      SEED_WRITER,
    ],
    { fetchOptions: { signal: AbortSignal.timeout(60_000) } },
  )) as Row[];
  const outcome: WriteOutcome = { inserted: [], updated: [] };
  result.forEach((row, index) => {
    const where = `${source} ${date} written row ${index}`;
    const label = new Date(finiteNumber(row, 'label_ms', where)).toISOString();
    (boolean(row, 'is_first', where) ? outcome.inserted : outcome.updated).push(
      label,
    );
  });
  return outcome;
}

/**
 * The days before `today` (ISO dates) whose labels the repair rewrote at or
 * after the ET midnight that ends `sinceDay`, oldest first, each once: a day
 * with a revision whose `writer` is `REPAIR_WRITER`, whose `source` is one of
 * `NET_FLOW_SOURCES`, and whose `seen_at` is at or after that midnight.
 * Build-features' daily run builds each of them again before it builds `today`:
 * it built them from the labels as they were before the repair.
 *
 * `sinceDay` is look 3 of the run (`tradingDaysBefore(today,
 * REPAIR_LOOKBACK_DAYS).at(-1)`). The bound is the midnight that ends it, so it
 * takes in the repair runs of the last two trading days, of today, and of any
 * holiday between them (Thanksgiving's run, which re-checks the Wednesday, lands
 * a day before the next build-features run). A repair is therefore seen by up
 * to three daily runs, whatever its look; that repeat is what makes a daily
 * run whose own check or rebuild failed good by the next one.
 *
 * The day has no lower bound of its own: a day repaired on its own last look
 * (look 3), by a run two trading days ago, is older than `sinceDay` and is still
 * returned (spec review 2026-12-24, finding 1). At most five days can qualify.
 * All three sources count, `spx_flow` too: it is shadow-only until the owner
 * picks its start date, so the repair writes no revisions for it yet and it
 * needs no case of its own.
 *
 * Runs inside `withDbRetry` like the other reads. Throws on a rejected query
 * and on a row whose `day` is not a `YYYY-MM-DD` string; the caller treats a
 * throw as "could not tell" and builds today alone.
 */
export async function repairedDaysToRebuild(
  sinceDay: string,
  today: string,
): Promise<string[]> {
  const sql = getDb();
  const rows = (await withDbRetry(
    () =>
      sql.query(REPAIRED_DAYS_SQL, [
        sinceDay,
        today,
        Object.keys(NET_FLOW_SOURCES),
        REPAIR_WRITER,
      ]),
    2,
    10_000,
  )) as Row[];
  return rows.map((row, index) =>
    isoDay(row, 'day', `${sinceDay}..${today} repaired day row ${index}`),
  );
}
