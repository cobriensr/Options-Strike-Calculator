/**
 * The two Postgres reads the net-flow repair needs after the close. The pure
 * repair logic in `net-flow-repair.ts` does no I/O; the cron
 * (`fetch-net-flow-history`) calls these two and hands their output to it.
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
 * The two writes (insert and update of the repaired labels) come in Phase 3.
 */
import { getDb, withDbRetry } from './db.js';
import { SHORT_GAP_S, toCents } from './net-flow-repair.js';
import type {
  StoredLabel,
  WsBucket,
  WsDayRead,
  WsGap,
} from './net-flow-repair.js';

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

function text(row: Row, column: string, where: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new Error(
      `net-flow-repair-store: ${where}: ${column} is not text: ${shown(value)}`,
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
