/**
 * Position-related database operations.
 *
 * Handles saving and querying live Schwab 0DTE SPX positions.
 */

import { getDb, withDbRetry } from './db.js';

// ============================================================
// TYPES
// ============================================================

export interface PositionLeg {
  putCall: 'PUT' | 'CALL';
  symbol: string;
  strike: number;
  expiration: string;
  quantity: number;
  averagePrice: number;
  marketValue: number;
  delta?: number | undefined;
  theta?: number | undefined;
  gamma?: number | undefined;
}

export interface PositionInput {
  date: string;
  fetchTime: string;
  accountHash: string;
  spxPrice?: number;
  summary: string;
  legs: PositionLeg[];
  totalSpreads?: number;
  callSpreads?: number;
  putSpreads?: number;
  netDelta?: number;
  netTheta?: number;
  netGamma?: number;
  totalCredit?: number;
  currentValue?: number;
  unrealizedPnl?: number;
  snapshotId?: number | null;
}

// ============================================================
// POSITIONS (live Schwab 0DTE SPX)
// ============================================================

/**
 * `positions.account_hash` of a row saved from a thinkorswim paperMoney CSV
 * upload. A Schwab save stores the live account's own hash instead, so this
 * value is what tells the two apart: `savePositions` never lets a Schwab save
 * replace it, and `getLatestCsvPositions` reads only rows that carry it.
 */
export const PAPER_MONEY_ACCOUNT_HASH = 'paperMoney';

/** `positions.legs` is JSONB; some drivers hand it back as text. */
function legsFromRow(raw: unknown): PositionLeg[] {
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as PositionLeg[];
}

/**
 * Save current positions. Uses ON CONFLICT DO UPDATE so re-fetching
 * the same date+time replaces the previous snapshot, except that a Schwab
 * save never replaces a paperMoney CSV row in the same (date, CT minute): the
 * DO UPDATE runs only when the stored row is not a CSV row, or when this save
 * is itself a CSV. A CSV still replaces any row in its minute.
 *
 * Returns the row id, or null when the guard skipped the update (RETURNING
 * yields no row then), which callers read as "not saved".
 */
export async function savePositions(
  input: PositionInput,
): Promise<number | null> {
  const sql = getDb();

  const result = await withDbRetry(
    () => sql`
    INSERT INTO positions (
      snapshot_id, date, fetch_time, account_hash, spx_price,
      summary, legs,
      total_spreads, call_spreads, put_spreads,
      net_delta, net_theta, net_gamma,
      total_credit, current_value, unrealized_pnl
    ) VALUES (
      ${input.snapshotId ?? null},
      ${input.date}, ${input.fetchTime}, ${input.accountHash},
      ${input.spxPrice ?? null},
      ${input.summary}, ${JSON.stringify(input.legs)},
      ${input.totalSpreads ?? 0}, ${input.callSpreads ?? 0}, ${input.putSpreads ?? 0},
      ${input.netDelta ?? null}, ${input.netTheta ?? null}, ${input.netGamma ?? null},
      ${input.totalCredit ?? null}, ${input.currentValue ?? null}, ${input.unrealizedPnl ?? null}
    )
    ON CONFLICT (date, fetch_time) DO UPDATE SET
      snapshot_id = EXCLUDED.snapshot_id,
      account_hash = EXCLUDED.account_hash,
      spx_price = EXCLUDED.spx_price,
      summary = EXCLUDED.summary,
      legs = EXCLUDED.legs,
      total_spreads = EXCLUDED.total_spreads,
      call_spreads = EXCLUDED.call_spreads,
      put_spreads = EXCLUDED.put_spreads,
      net_delta = EXCLUDED.net_delta,
      net_theta = EXCLUDED.net_theta,
      net_gamma = EXCLUDED.net_gamma,
      total_credit = EXCLUDED.total_credit,
      current_value = EXCLUDED.current_value,
      unrealized_pnl = EXCLUDED.unrealized_pnl
    WHERE positions.account_hash <> ${PAPER_MONEY_ACCOUNT_HASH}
       OR EXCLUDED.account_hash = ${PAPER_MONEY_ACCOUNT_HASH}
    RETURNING id
  `,
    2,
    10_000,
  );

  return result.length > 0 ? ((result[0]?.id as number) ?? null) : null;
}

/**
 * The date's newest paperMoney CSV row: its legs and the CT minute it was
 * saved under. Null when no CSV was uploaded for the date.
 *
 * A row with no open legs still counts, so the caller can tell "the CSV says
 * flat" from "no CSV today".
 */
export async function getLatestCsvPositions(
  date: string,
): Promise<{ legs: PositionLeg[]; fetchTime: string } | null> {
  const sql = getDb();
  const rows = await withDbRetry(
    () => sql`
    SELECT legs, fetch_time
    FROM positions
    WHERE date = ${date}
      AND account_hash = ${PAPER_MONEY_ACCOUNT_HASH}
    ORDER BY created_at DESC
    LIMIT 1
  `,
    2,
    10_000,
  );

  if (rows.length === 0) return null;
  const row = rows[0]!;
  return {
    legs: legsFromRow(row.legs),
    fetchTime: row.fetch_time as string,
  };
}

/**
 * Get the most recent positions for a given date.
 * Returns the summary string for Claude prompt context and the full legs for display.
 */
export async function getLatestPositions(date: string): Promise<{
  summary: string;
  legs: PositionLeg[];
  fetchTime: string;
  stats: {
    totalSpreads: number;
    callSpreads: number;
    putSpreads: number;
    netDelta: number | null;
    netTheta: number | null;
    unrealizedPnl: number | null;
  };
} | null> {
  const sql = getDb();
  const rows = await withDbRetry(
    () => sql`
    SELECT summary, legs, fetch_time,
           total_spreads, call_spreads, put_spreads,
           net_delta, net_theta, unrealized_pnl
    FROM positions
    WHERE date = ${date}
    ORDER BY
      CASE WHEN total_spreads > 0 THEN 0 ELSE 1 END,
      created_at DESC
    LIMIT 1
  `,
    2,
    10_000,
  );

  if (rows.length === 0) return null;
  const row = rows[0]!;
  return {
    summary: row.summary as string,
    legs: legsFromRow(row.legs),
    fetchTime: row.fetch_time as string,
    stats: {
      totalSpreads: row.total_spreads as number,
      callSpreads: row.call_spreads as number,
      putSpreads: row.put_spreads as number,
      // DECIMAL columns: the driver returns NUMERIC as a string.
      netDelta: row.net_delta == null ? null : Number(row.net_delta),
      netTheta: row.net_theta == null ? null : Number(row.net_theta),
      unrealizedPnl:
        row.unrealized_pnl == null ? null : Number(row.unrealized_pnl),
    },
  };
}
