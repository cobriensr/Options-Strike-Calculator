/**
 * Phase 2 of the half-day strike-IV fix (docs/superpowers/specs/
 * 2026-12-16-strike-iv-half-day-close.md): correct the stored rows of the one
 * half day the cron got wrong. The logic behind scripts/backfill-strike-iv-
 * half-day.ts, which is a thin wrapper that calls `runStrikeIvHalfDay`. It
 * READS and WRITES the database DATABASE_URL points at: production, in
 * .env.local. Dry run by default; `--apply` writes.
 *
 * WHAT WENT WRONG
 *   `fetch-strike-iv` solved every row's IV with the time left to 16:00 ET.
 *   On an early-close day the option expires at 13:00 ET, so a row stored on
 *   2026-11-27 holds sigma_true x sqrt(T_true / T_used): 26% to 93% too low
 *   (x0.74 at 09:25 ET, x0.5 at noon, x0.07 at 12:59). Phase 1 fixed the cron
 *   (`strikeIvTimeToExpiryYears`); this repairs the rows it had already
 *   written.
 *
 * WHICH ROWS (owner decision 3, 2026-12-16)
 *   Only rows written on the half day itself: `expiry` is an early-close day
 *   on or after the table's first day, and `ts` is inside that expiry's own ET
 *   calendar day. Read per ticker in `STRIKE_IV_TICKERS` (never a DISTINCT
 *   over the table) through the (ticker, ts) index, 5,000 rows a page, keyset
 *   on (ts, id). Rows of 12-24 written on 12-24 come from the fixed cron and
 *   classify as already right: they are not touched.
 *
 * THE MATHS (r = 0, no dividend: a price depends on sigma only through
 * sigma x sqrt(T))
 *   All rows of one cron insert share one `ts` and one run start, so the work
 *   is on (ticker, ts) groups. For each row, solve sigma-hat from its stored
 *   price at T16 = (close16 - ts) / year, close to the stored sigma (tol 1e-12);
 *   the row's own T was then sigma-hat^2 x T16 / iv_mid^2, and the group's run
 *   start is the median of close16 - T x year over its rows. A group is
 *     old           when the recovered start is within 15 minutes of ts;
 *     already right when the same test passes against the real close, solving
 *                   at max(close - ts, 60 s) (a Phase 1 insert that landed at
 *                   or after the close still recovers);
 *     neither       otherwise: listed, left alone.
 *   The recovered start depends on the stored IV (5 places), so it is loose in
 *   principle near the close, where a small old IV (about 0.012) is a coarse
 *   input: a synthetic simulation with tiny IVs put it at tens of seconds off.
 *   On 11-27's production rows it landed within about 2 s, even at the close.
 *   The delete decision does not use it: it classifies a group, and clamped
 *   (below) it sets T for a corrected one.
 *
 *   An old group is corrected at its start clamped into [the minute of ts, ts]
 *   (the cron starts at its scheduled minute and inserts after it): new iv_mid
 *   is the solve at the real T from that start; iv_bid and iv_ask scale by
 *   sqrt(T_used / T_true), above 5 becoming null; a row whose new iv_mid does
 *   not solve stays as it is and is listed, and if more than 10% of a group's
 *   rows would stay the whole group is left alone. An old group is deleted when
 *   the insert's own minute, floor(ts / 1 min), is at or after the real close:
 *   each ts lands 5 to 13 s past its minute (a production read of every 11-27
 *   insert from 12:54 to 13:05 ET), so that minute is the run's scheduled
 *   one. On 11-27 the recovered run start sat at about :03 to :06 past the
 *   minute, and the insert came about 1 to 6 s after it near the close. A
 *   group stamped within 10 minutes of the close and more than 45 s past its
 *   minute may not belong to it (a slow run): it is listed as an anomaly and
 *   left alone. The report counts the groups whose clamp moved the recovered
 *   start by more than 1 s, and names the largest move: 0 means no start
 *   moved by more than 1 s.
 *
 * WRITES
 *   UPDATE ... FROM unnest by id with absolute values computed here, never
 *   iv x factor in SQL. Each row's WHERE also matches its old iv_mid, so a
 *   second run, or a row changed since the read, matches nothing (R6). Whole
 *   groups are packed up to about 500 rows a statement; a group is never split
 *   and is all updates or all deletes. A failed statement stops the run with
 *   exit 1; nothing after it is reported as done. A statement that matches
 *   fewer rows than it sent is not a failure: the shortfall is reported.
 *   Before each statement its rows are appended to a JSON-lines rollback file
 *   under docs/tmp/ (untracked): id and the three IVs for an update, the full
 *   row for a delete.
 *
 * GUARD
 *   Refuses to run (dry run included) on a weekday 08:15-15:30 CT, and on
 *   --apply checks again before each statement, between whole groups, and
 *   stops cleanly when the window has begun. A stopped run is finished by
 *   running it again.
 *
 * Exit codes: 0 done, 1 any failure, 2 a bad flag (no SQL run), 3 the guard
 * refused or stopped the run.
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRIKE_IV_TICKERS } from '../../api/_lib/constants.js';
import { getDb, withDbRetry } from '../../api/_lib/db.js';
import {
  STRIKE_IV_MIN_T_MS,
  STRIKE_IV_YEAR_MS,
} from '../../api/_lib/strike-iv-time.js';
import { EARLY_CLOSE_DATES, isHalfDay } from '../../src/data/marketHours.js';
import { impliedVolatility } from '../../src/utils/black-scholes.js';
import { sessionCloseMs } from '../../src/utils/closed-session.js';
import {
  etWallClockToUtcIso,
  getETCloseUtcIso,
  getETDateStr,
} from '../../src/utils/timezone.js';
import {
  EXIT_BAD_ARGS,
  EXIT_FAILED,
  EXIT_GUARD_STOP,
  EXIT_OK,
  isMarketHoursCt,
} from './backfill-cli.mjs';

const USAGE =
  'usage: backfill-strike-iv-half-day.ts [--apply] [--rollback-file PATH]\n' +
  '  dry run (nothing written) unless --apply\n' +
  '  --rollback-file: where --apply appends the rows it changes (default: a\n' +
  '    stamped file under docs/tmp/)';

// ============================================================
// CONSTANTS
// ============================================================

/** The table's first day: no half day before it has rows. */
const TABLE_FIRST_DATE = '2026-04-13';
/** A recovered run start this close to `ts` marks the close it was solved against. */
const RUN_START_TOLERANCE_MS = 15 * 60_000;
const MINUTE_MS = 60_000;
/** A group stamped this close to the real close, and long past its minute, is ambiguous. */
const AMBIGUOUS_NEAR_CLOSE_MS = 10 * MINUTE_MS;
/** An insert is normally 5 to 13 s past its minute; more than this may belong to another one. */
const AMBIGUOUS_PAST_MINUTE_MS = 45_000;
/** The dry run lists every group stamped this close to the real close. */
const NEAR_CLOSE_LISTED_MS = 2 * MINUTE_MS;
/** The report counts a group whose clamp moved the recovered start by more than this. */
const CLAMP_MOVE_REPORTED_MS = 1000;
/** More than this share of a group's rows left unchanged leaves the whole group alone. */
const MAX_UNCHANGED_PERCENT = 10;
/** The solver's own cap on an IV; a scaled bid or ask above it is stored as null. */
const IV_CAP = 5;
/** Price tolerance of the recovery solve: tight, because T comes from a ratio of two solves. */
const RECOVERY_TOL = 1e-12;
const READ_PAGE_ROWS = 5000;
const WRITE_BATCH_ROWS = 500;
/** Only for the dry run's runtime estimate: one 500-row statement over Neon's HTTP driver. */
const ASSUMED_STATEMENT_SECONDS = 2;
/** Anomalies and unchanged rows printed before the list says how many more. */
const MAX_LISTED = 40;

// ============================================================
// TYPES
// ============================================================

/** A row as the page query returns it: every number and the stamp as text. */
export interface RawRow {
  id: string;
  /** UTC, to the microsecond: `2026-11-27T14:30:01.500123Z`. */
  ts: string;
  strike: string;
  side: string;
  spot: string;
  iv_mid: string | null;
  iv_bid: string | null;
  iv_ask: string | null;
  mid_price: string;
  oi: number | null;
  volume: number | null;
}

/** The rows one cron insert wrote for a ticker and expiry: one `ts`. */
export interface Group {
  ticker: string;
  expiry: string;
  /** The stored stamp, to the microsecond. */
  ts: string;
  /** `ts` in epoch ms. */
  tsMs: number;
  rows: RawRow[];
}

/** New stored values, as text, with the old ones the write must still find. */
export interface RowUpdate {
  id: string;
  strike: string;
  side: string;
  oldIvMid: string | null;
  oldIvBid: string | null;
  oldIvAsk: string | null;
  ivMid: string;
  ivBid: string | null;
  ivAsk: string | null;
}

export interface RowDelete {
  id: string;
  oldIvMid: string | null;
  ticker: string;
  expiry: string;
  /** The full row, for the rollback file. */
  row: RawRow;
}

export interface UnchangedRow {
  id: string;
  strike: string;
  side: string;
  reason: string;
}

export interface UpdatePlan {
  kind: 'update';
  group: Group;
  /** The run start recovered from the stored rows (loose near the close). */
  runStartMs: number;
  /** The recovered start clamped into [the minute of ts, ts]: what T is taken from. */
  usedStartMs: number;
  /** sqrt(T_used / T_true): what the bid and ask IV were scaled by. */
  factor: number;
  updates: RowUpdate[];
  unchanged: UnchangedRow[];
}

export interface DeletePlan {
  kind: 'delete';
  group: Group;
  runStartMs: number;
  deletes: RowDelete[];
}

export interface AlreadyRightPlan {
  kind: 'already-right';
  group: Group;
  runStartMs: number;
}

export interface NeitherPlan {
  kind: 'neither';
  group: Group;
}

export interface TooManyUnchangedPlan {
  kind: 'too-many-unchanged';
  group: Group;
  runStartMs: number;
  unchanged: UnchangedRow[];
}

/** An old group stamped near the close and long past its minute: left alone. */
export interface AmbiguousMinutePlan {
  kind: 'ambiguous-minute';
  group: Group;
  runStartMs: number;
}

export type WritePlan = UpdatePlan | DeletePlan;
export type Plan =
  | WritePlan
  | AlreadyRightPlan
  | NeitherPlan
  | TooManyUnchangedPlan
  | AmbiguousMinutePlan;

/** Whole groups, all updates or all deletes, one SQL statement. */
export type Statement =
  | { kind: 'update'; rows: number; groups: number; updates: RowUpdate[] }
  | { kind: 'delete'; rows: number; groups: number; deletes: RowDelete[] };

export type Classification =
  | { class: 'neither' }
  | { class: 'already-right'; runStartMs: number }
  | { class: 'old'; runStartMs: number; closeMs: number; close16Ms: number };

type Sql = ReturnType<typeof getDb>;

// ============================================================
// RECOVERING THE RUN START
// ============================================================

/** The middle value (the mean of the two middle ones for an even count); null for none. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

interface ParsedRow {
  strike: number;
  side: 'call' | 'put';
  spot: number;
  midPrice: number;
  ivMid: number | null;
}

/** The row's numbers, or null when one is not a number or the side is not call/put. */
function parseRow(row: RawRow): ParsedRow | null {
  if (row.side !== 'call' && row.side !== 'put') return null;
  const strike = Number.parseFloat(row.strike);
  const spot = Number.parseFloat(row.spot);
  const midPrice = Number.parseFloat(row.mid_price);
  if (
    !Number.isFinite(strike) ||
    !Number.isFinite(spot) ||
    !Number.isFinite(midPrice)
  ) {
    return null;
  }
  return {
    strike,
    side: row.side,
    spot,
    midPrice,
    ivMid: row.iv_mid == null ? null : Number.parseFloat(row.iv_mid),
  };
}

/**
 * The start of the cron run that wrote `rows`, if its T had run to `closeMs`.
 * Each row's stored mid IV was solved from its mid price at that run's T; a
 * price fixes sigma x sqrt(T), so solving the price again at the time left at
 * `ts` gives sigma-hat and the run's T is sigma-hat^2 x T(ts) / iv_mid^2. The
 * start is the median over the rows. A row with no stored mid IV, a mid IV of
 * zero, or a price the solver cannot invert is left out. `minTMs` floors the
 * time left at `ts` (the cron's 60 s floor); 0 for the old 16:00 ET close.
 * Null when no row is left.
 */
export function recoverRunStart(
  rows: readonly RawRow[],
  tsMs: number,
  closeMs: number,
  minTMs: number,
): number | null {
  const t = Math.max(closeMs - tsMs, minTMs) / STRIKE_IV_YEAR_MS;
  const starts: number[] = [];
  for (const raw of rows) {
    const row = parseRow(raw);
    const ivMid = row?.ivMid;
    if (row == null || ivMid == null) continue;
    // A stored IV that is not a number, or not above zero, cannot give a T.
    if (!Number.isFinite(ivMid) || ivMid <= 0) continue;
    const sigma = impliedVolatility(
      row.midPrice,
      row.spot,
      row.strike,
      t,
      row.side,
      { tol: RECOVERY_TOL },
    );
    if (sigma == null) continue;
    const rowT = (sigma * sigma * t) / (ivMid * ivMid);
    starts.push(closeMs - rowT * STRIKE_IV_YEAR_MS);
  }
  return median(starts);
}

/** `ts` text to epoch ms; the microseconds are cut because Date.parse takes three digits. */
function tsToMs(ts: string): number {
  return Date.parse(`${ts.slice(0, 23)}Z`);
}

/** The group of `rows` (all one `ts`, at least one row) for a ticker and expiry. */
export function buildGroup(
  ticker: string,
  expiry: string,
  rows: RawRow[],
): Group {
  const ts = (rows[0] as RawRow).ts;
  return { ticker, expiry, ts, tsMs: tsToMs(ts), rows };
}

// ============================================================
// CLASSIFY AND PLAN
// ============================================================

/** Old, already right, or neither: see the header. */
export function classifyGroup(group: Group): Classification {
  const closeMs = sessionCloseMs(group.expiry);
  const close16Iso = getETCloseUtcIso(group.expiry);
  if (closeMs == null || close16Iso == null) return { class: 'neither' };
  const close16Ms = Date.parse(close16Iso);

  const oldStart = recoverRunStart(group.rows, group.tsMs, close16Ms, 0);
  if (
    oldStart != null &&
    Math.abs(group.tsMs - oldStart) < RUN_START_TOLERANCE_MS
  ) {
    return { class: 'old', runStartMs: oldStart, closeMs, close16Ms };
  }

  const trueStart = recoverRunStart(
    group.rows,
    group.tsMs,
    closeMs,
    STRIKE_IV_MIN_T_MS,
  );
  if (
    trueStart != null &&
    Math.abs(group.tsMs - trueStart) < RUN_START_TOLERANCE_MS
  ) {
    return { class: 'already-right', runStartMs: trueStart };
  }
  return { class: 'neither' };
}

/** An IV for the column: null when it is missing, not a number or above the cap. */
function capIv(value: number | null): number | null {
  return value == null || !Number.isFinite(value) || value > IV_CAP
    ? null
    : value;
}

const formatIv = (value: number): string => value.toFixed(5);

/** A stored bid or ask IV times `factor`, as text; null stays null. */
function scaleIv(stored: string | null, factor: number): string | null {
  if (stored == null) return null;
  const scaled = capIv(Number.parseFloat(stored) * factor);
  return scaled == null ? null : formatIv(scaled);
}

/** The start of the minute `ms` falls in. */
const minuteOf = (ms: number): number => Math.floor(ms / MINUTE_MS) * MINUTE_MS;

/**
 * Years from a start before `toMs` to `toMs`, at least 60 s: the cron's T
 * (`strikeIvTimeToExpiryYears`, which is null from the close on) for a run
 * that started before it.
 */
const yearsBetween = (fromMs: number, toMs: number): number =>
  Math.max(toMs - fromMs, STRIKE_IV_MIN_T_MS) / STRIKE_IV_YEAR_MS;

/**
 * The run start the correction is taken from: the recovered one clamped into
 * [the minute of `tsMs`, `tsMs`]. The cron starts at its scheduled minute (a
 * few seconds after it, at most) and inserts after it starts, so a start
 * outside that span is recovery error.
 */
export function clampStartMs(tsMs: number, recoveredMs: number): number {
  return Math.min(Math.max(recoveredMs, minuteOf(tsMs)), tsMs);
}

/** What to do with one (ticker, ts) group: see the header. */
export function planGroup(group: Group): Plan {
  const c = classifyGroup(group);
  if (c.class === 'neither') return { kind: 'neither', group };
  if (c.class === 'already-right') {
    return { kind: 'already-right', group, runStartMs: c.runStartMs };
  }

  const { runStartMs, closeMs, close16Ms } = c;
  // The insert's own minute is the run's scheduled minute, so it decides the
  // delete. A stamp long past its minute, near the close, may not be one.
  const insertMinuteMs = minuteOf(group.tsMs);
  if (
    Math.abs(group.tsMs - closeMs) <= AMBIGUOUS_NEAR_CLOSE_MS &&
    group.tsMs - insertMinuteMs > AMBIGUOUS_PAST_MINUTE_MS
  ) {
    return { kind: 'ambiguous-minute', group, runStartMs };
  }

  if (insertMinuteMs >= closeMs) {
    return {
      kind: 'delete',
      group,
      runStartMs,
      deletes: group.rows.map((row) => ({
        id: row.id,
        oldIvMid: row.iv_mid,
        ticker: group.ticker,
        expiry: group.expiry,
        row,
      })),
    };
  }

  // The insert's minute is before the close (and a close is on a whole minute),
  // so the stamp and the clamped start are too: T is the cron's own.
  const usedStartMs = clampStartMs(group.tsMs, runStartMs);
  const tTrue = yearsBetween(usedStartMs, closeMs);
  const tUsed = yearsBetween(usedStartMs, close16Ms);
  const factor = Math.sqrt(tUsed / tTrue);
  const updates: RowUpdate[] = [];
  const unchanged: UnchangedRow[] = [];
  for (const raw of group.rows) {
    const row = parseRow(raw);
    const ivMid =
      row == null
        ? null
        : capIv(
            impliedVolatility(
              row.midPrice,
              row.spot,
              row.strike,
              tTrue,
              row.side,
            ),
          );
    if (ivMid == null) {
      unchanged.push({
        id: raw.id,
        strike: raw.strike,
        side: raw.side,
        reason: 'the new mid IV is null or above 5',
      });
      continue;
    }
    updates.push({
      id: raw.id,
      strike: raw.strike,
      side: raw.side,
      oldIvMid: raw.iv_mid,
      oldIvBid: raw.iv_bid,
      oldIvAsk: raw.iv_ask,
      ivMid: formatIv(ivMid),
      ivBid: scaleIv(raw.iv_bid, factor),
      ivAsk: scaleIv(raw.iv_ask, factor),
    });
  }

  if (unchanged.length * 100 > group.rows.length * MAX_UNCHANGED_PERCENT) {
    return { kind: 'too-many-unchanged', group, runStartMs, unchanged };
  }
  return {
    kind: 'update',
    group,
    runStartMs,
    usedStartMs,
    factor,
    updates,
    unchanged,
  };
}

// ============================================================
// PACKING AND STATEMENTS
// ============================================================

/**
 * Whole groups into statements of up to `WRITE_BATCH_ROWS` rows. A group
 * larger than that is a statement of its own; a statement is all updates or
 * all deletes. Takes plans one at a time, so the run can stream.
 */
export async function* packStatements(
  plans: AsyncIterable<WritePlan> | Iterable<WritePlan>,
): AsyncGenerator<Statement> {
  let updates: RowUpdate[] = [];
  let deletes: RowDelete[] = [];
  let groups = 0;
  const take = (): Statement => {
    const statement: Statement =
      updates.length > 0
        ? { kind: 'update', rows: updates.length, groups, updates }
        : { kind: 'delete', rows: deletes.length, groups, deletes };
    updates = [];
    deletes = [];
    groups = 0;
    return statement;
  };

  for await (const plan of plans) {
    const size =
      plan.kind === 'update' ? plan.updates.length : plan.deletes.length;
    const pending = updates.length + deletes.length;
    const otherKind =
      plan.kind === 'update' ? deletes.length > 0 : updates.length > 0;
    if (pending > 0 && (otherKind || pending + size > WRITE_BATCH_ROWS)) {
      yield take();
    }
    if (plan.kind === 'update') updates.push(...plan.updates);
    else deletes.push(...plan.deletes);
    groups += 1;
  }
  if (updates.length + deletes.length > 0) yield take();
}

interface BuiltStatement {
  text: string;
  params: unknown[];
}

const UPDATE_SQL = `
  UPDATE strike_iv_snapshots AS t
     SET iv_mid = v.iv_mid,
         iv_bid = v.iv_bid,
         iv_ask = v.iv_ask
    FROM unnest($1::bigint[], $2::numeric[], $3::numeric[],
                $4::numeric[], $5::numeric[])
         AS v(id, old_iv_mid, iv_mid, iv_bid, iv_ask)
   WHERE t.id = v.id
     AND t.iv_mid IS NOT DISTINCT FROM v.old_iv_mid
  RETURNING t.id`;

const DELETE_SQL = `
  DELETE FROM strike_iv_snapshots AS t
        USING unnest($1::bigint[], $2::numeric[])
              AS v(id, old_iv_mid)
  WHERE t.id = v.id
    AND t.iv_mid IS NOT DISTINCT FROM v.old_iv_mid
  RETURNING t.id`;

export function buildUpdateStatement(
  updates: readonly RowUpdate[],
): BuiltStatement {
  return {
    text: UPDATE_SQL,
    params: [
      updates.map((u) => u.id),
      updates.map((u) => u.oldIvMid),
      updates.map((u) => u.ivMid),
      updates.map((u) => u.ivBid),
      updates.map((u) => u.ivAsk),
    ],
  };
}

export function buildDeleteStatement(
  deletes: readonly RowDelete[],
): BuiltStatement {
  return {
    text: DELETE_SQL,
    params: [deletes.map((d) => d.id), deletes.map((d) => d.oldIvMid)],
  };
}

// ============================================================
// DAYS, BOUNDS, FLAGS
// ============================================================

/** The early-close days to read: the table's first day to today (ET), oldest first. */
export function halfDayDates(todayEt: string): string[] {
  return [...EARLY_CLOSE_DATES.keys()]
    .filter((d) => d >= TABLE_FIRST_DATE && d <= todayEt && isHalfDay(d))
    .sort();
}

/** [ET midnight of `expiry`, ET midnight of the next day) as UTC ISO strings. */
export function dayBoundsIso(expiry: string): [string, string] {
  const next = new Date(Date.parse(`${expiry}T00:00:00Z`) + 24 * 3_600_000)
    .toISOString()
    .slice(0, 10);
  const start = etWallClockToUtcIso(expiry, 0);
  const end = etWallClockToUtcIso(next, 0);
  if (start == null || end == null) {
    throw new Error(`${expiry} is not a calendar date`);
  }
  return [start, end];
}

/** docs/tmp/strike-iv-half-day-rollback-<UTC stamp>.jsonl, under the repo root. */
export function defaultRollbackPath(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const docsTmp = fileURLToPath(new URL('../../docs/tmp/', import.meta.url));
  return resolve(docsTmp, `strike-iv-half-day-rollback-${stamp}.jsonl`);
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface StrikeIvHalfDayArgs {
  apply: boolean;
  rollbackFile: string | null;
}

/** Parse the flags. Anything unknown or repeated is a UsageError (exit 2). */
export function parseArgs(argv: readonly string[]): StrikeIvHalfDayArgs {
  let apply = false;
  let rollbackFile: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--rollback-file') {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) {
        throw new UsageError('--rollback-file needs a path');
      }
      if (rollbackFile != null) {
        throw new UsageError('--rollback-file given twice');
      }
      rollbackFile = value;
      i += 1;
    } else {
      throw new UsageError(`unknown argument ${arg}`);
    }
  }
  return { apply, rollbackFile };
}

// ============================================================
// READING
// ============================================================

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const PAGE_SQL = `
  SELECT id::text AS id,
         to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts,
         strike::text AS strike,
         side,
         spot::text AS spot,
         iv_mid::text AS iv_mid,
         iv_bid::text AS iv_bid,
         iv_ask::text AS iv_ask,
         mid_price::text AS mid_price,
         oi,
         volume
    FROM strike_iv_snapshots
   WHERE ticker = $1
     AND expiry = $2::date
     AND ts >= $3::timestamptz
     AND ts < $5::timestamptz
     AND (ts, id) > ($3::timestamptz, $4::bigint)
   ORDER BY ts, id
   LIMIT $6::int`;

interface Cursor {
  ts: string;
  id: string;
}

async function readPage(
  sql: Sql,
  ticker: string,
  expiry: string,
  after: Cursor,
  dayEnd: string,
): Promise<RawRow[]> {
  try {
    return (await withDbRetry(
      () =>
        sql.query(PAGE_SQL, [
          ticker,
          expiry,
          after.ts,
          after.id,
          dayEnd,
          READ_PAGE_ROWS,
        ]),
      2,
      30_000,
    )) as RawRow[];
  } catch (err) {
    throw new Error(
      `reading ${ticker} ${expiry} failed: ${errorMessage(err)}`,
      { cause: err },
    );
  }
}

/** Consecutive rows with one `ts` (the page is ordered by it). */
function splitByTs(rows: readonly RawRow[]): RawRow[][] {
  const groups: RawRow[][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last != null && (last[0] as RawRow).ts === row.ts) last.push(row);
    else groups.push([row]);
  }
  return groups;
}

/**
 * The (ticker, ts) groups of the rows an expiry's own ET day wrote, in order.
 * Pages by (ts, id); when a full page ends inside a group the rows so far are
 * carried into the next page, so a group is never yielded in two parts.
 */
export async function* readGroups(
  sql: Sql,
  ticker: string,
  expiry: string,
): AsyncGenerator<Group> {
  const [dayStart, dayEnd] = dayBoundsIso(expiry);
  let after: Cursor = { ts: dayStart, id: '0' };
  let carry: RawRow[] = [];
  for (;;) {
    const page = await readPage(sql, ticker, expiry, after, dayEnd);
    const groups = splitByTs([...carry, ...page]);
    const lastRow = page.at(-1);
    // A short page is the last one; a full page may end inside a group.
    const more = page.length === READ_PAGE_ROWS && lastRow != null;
    carry = more ? (groups.pop() ?? []) : [];
    for (const rows of groups) yield buildGroup(ticker, expiry, rows);
    if (!more) return;
    after = { ts: lastRow.ts, id: lastRow.id };
  }
}

// ============================================================
// WRITING
// ============================================================

/** Rows to be changed, as JSON lines: what restores them. */
function rollbackLines(statement: Statement, number: number): string {
  const lines =
    statement.kind === 'update'
      ? statement.updates.map((u) => ({
          op: 'update',
          statement: number,
          id: u.id,
          iv_mid: u.oldIvMid,
          iv_bid: u.oldIvBid,
          iv_ask: u.oldIvAsk,
        }))
      : statement.deletes.map((d) => ({
          op: 'delete',
          statement: number,
          ...d.row,
          ticker: d.ticker,
          expiry: d.expiry,
        }));
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

/** Send one statement; resolves to the number of rows it changed. */
async function sendStatement(sql: Sql, statement: Statement): Promise<number> {
  const { text, params } =
    statement.kind === 'update'
      ? buildUpdateStatement(statement.updates)
      : buildDeleteStatement(statement.deletes);
  const changed = (await sql.query(text, params)) as unknown[];
  return changed.length;
}

// ============================================================
// REPORT
// ============================================================

type Kind = Plan['kind'];

const KINDS: readonly Kind[] = [
  'update',
  'delete',
  'already-right',
  'neither',
  'too-many-unchanged',
  'ambiguous-minute',
];

const KIND_LABEL: Record<Kind, string> = {
  update: 'corrected',
  delete: 'deleted',
  'already-right': 'already right',
  neither: 'neither (anomaly)',
  'too-many-unchanged': 'old, too many unchanged (anomaly)',
  'ambiguous-minute': 'old, ambiguous minute (anomaly)',
};

/** What the run does with a group of each kind, for the list of groups near the close. */
const DECISION: Record<Kind, string> = {
  update: 'corrected',
  delete: 'deleted',
  'already-right': 'left alone (already right)',
  neither: 'left alone (neither)',
  'too-many-unchanged': 'left alone (too many unchanged)',
  'ambiguous-minute': 'left alone (ambiguous minute)',
};

interface Tally {
  groups: number;
  rows: number;
}

interface PastMinute {
  seconds: number;
  label: string;
}

interface ClampMoves {
  /** Groups with a recovered start whose clamp moved it by more than 1 s. */
  groups: number;
  /** The largest such move, in ms, and the group it was. */
  largestMs: number;
  label: string;
}

interface Report {
  /** Per `ticker expiry`, in the order read. */
  counts: Map<string, Map<Kind, Tally>>;
  /** One line per group the run leaves whole and alone (all printed). */
  groupAnomalies: string[];
  /** One line per unchanged row of a corrected group (the first MAX_LISTED printed). */
  rowAnomalies: string[];
  /** Every group stamped within 2 minutes of the real close, in any class. */
  nearClose: string[];
  /** Per expiry: the ts that landed furthest past its minute. */
  pastMinute: Map<string, PastMinute>;
  /** How far the clamp moved a recovered start: the owner should see none. */
  clampMoves: ClampMoves;
  /** The first and the last group of each kind, as one line each. */
  samples: Map<Kind, string[]>;
}

const newReport = (): Report => ({
  counts: new Map(),
  groupAnomalies: [],
  rowAnomalies: [],
  nearClose: [],
  pastMinute: new Map(),
  clampMoves: { groups: 0, largestMs: 0, label: '' },
  samples: new Map(),
});

const CT_STAMP = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** A Central clock time with seconds, labelled: `08:25:01 CT`. */
const ctStamp = (ms: number): string =>
  Number.isFinite(ms) ? `${CT_STAMP.format(new Date(ms))} CT` : 'unreadable ts';

/** The same to a tenth of a second: `11:59:05.4 CT`. */
const ctStampTenths = (ms: number): string => {
  if (!Number.isFinite(ms)) return 'unreadable ts';
  const tenth = Math.floor((((ms % 1000) + 1000) % 1000) / 100);
  return `${CT_STAMP.format(new Date(ms))}.${tenth} CT`;
};

const orNull = (value: string | null): string => value ?? 'null';

function groupLabel(group: Group): string {
  return `${group.ticker} ${group.expiry} ts ${ctStamp(group.tsMs)}`;
}

/** One hand-check line for a group: its middle row, old and new. */
function sampleLine(plan: Plan): string {
  const head = groupLabel(plan.group);
  switch (plan.kind) {
    case 'update': {
      const u = plan.updates[Math.floor(plan.updates.length / 2)] as RowUpdate;
      return (
        `${head} recovered start ${ctStamp(plan.runStartMs)}, ` +
        `clamped start ${ctStamp(plan.usedStartMs)}, ` +
        `id ${u.id} ${u.side} ${u.strike}: ` +
        `iv_mid ${orNull(u.oldIvMid)} -> ${u.ivMid}, ` +
        `iv_bid ${orNull(u.oldIvBid)} -> ${orNull(u.ivBid)}, ` +
        `iv_ask ${orNull(u.oldIvAsk)} -> ${orNull(u.ivAsk)}, ` +
        `factor ${plan.factor.toFixed(4)}`
      );
    }
    case 'delete': {
      const d = plan.deletes[Math.floor(plan.deletes.length / 2)] as RowDelete;
      return (
        `${head} recovered start ${ctStamp(plan.runStartMs)} id ${d.id} ${d.row.side} ${d.row.strike}: ` +
        `iv_mid ${orNull(d.oldIvMid)} -> deleted`
      );
    }
    case 'already-right':
    case 'too-many-unchanged':
    case 'ambiguous-minute': {
      const r = plan.group.rows[0] as RawRow;
      return (
        `${head} recovered start ${ctStamp(plan.runStartMs)} id ${r.id} ${r.side} ${r.strike}: ` +
        `iv_mid ${orNull(r.iv_mid)} (left as it is)`
      );
    }
    case 'neither': {
      const r = plan.group.rows[0] as RawRow;
      return (
        `${head} recovered start none id ${r.id} ${r.side} ${r.strike}: ` +
        `iv_mid ${orNull(r.iv_mid)} (left as it is)`
      );
    }
    default: {
      const _exhaustive: never = plan;
      return String(_exhaustive);
    }
  }
}

/** The recovered start of a plan, or null when none was recovered. */
const recoveredStartMs = (plan: Plan): number | null =>
  plan.kind === 'neither' ? null : plan.runStartMs;

/** A line of the list of groups stamped near the real close: both starts and the decision. */
function nearCloseLine(plan: Plan): string {
  const { group } = plan;
  const recovered = recoveredStartMs(plan);
  const startText =
    recovered == null
      ? 'recovered start none, clamped start none'
      : `recovered start ${ctStampTenths(recovered)}, ` +
        `clamped start ${ctStampTenths(clampStartMs(group.tsMs, recovered))}`;
  return (
    `${group.ticker} ${group.expiry} ts ${ctStampTenths(group.tsMs)}, ` +
    `${group.rows.length} rows, ${startText} -> ${DECISION[plan.kind]}`
  );
}

function record(report: Report, plan: Plan): void {
  const { group } = plan;
  const key = `${group.ticker} ${group.expiry}`;
  const byKind = report.counts.get(key) ?? new Map<Kind, Tally>();
  report.counts.set(key, byKind);
  const tally = byKind.get(plan.kind) ?? { groups: 0, rows: 0 };
  byKind.set(plan.kind, tally);
  tally.groups += 1;
  tally.rows += group.rows.length;

  // First and last of each kind: spread over the day for a hand check.
  const samples = report.samples.get(plan.kind) ?? [];
  report.samples.set(plan.kind, samples);
  const line = sampleLine(plan);
  if (samples.length < 2) samples.push(line);
  else samples[1] = line;

  // How far past its minute each insert lands: the delete rule rests on it.
  const seconds = (group.tsMs - minuteOf(group.tsMs)) / 1000;
  const widest = report.pastMinute.get(group.expiry);
  if (widest == null || seconds > widest.seconds) {
    report.pastMinute.set(group.expiry, {
      seconds,
      label: `${group.ticker} ts ${ctStamp(group.tsMs)}`,
    });
  }

  // The clamp is built for a recovery error, so a real start should sit inside
  // [the insert's minute, ts] and no start should move by more than 1 s: count
  // the groups it would move, in any class that recovered a start.
  const recovered = recoveredStartMs(plan);
  if (recovered != null) {
    const moveMs = Math.abs(clampStartMs(group.tsMs, recovered) - recovered);
    if (moveMs > CLAMP_MOVE_REPORTED_MS) {
      const moves = report.clampMoves;
      moves.groups += 1;
      if (moveMs > moves.largestMs) {
        moves.largestMs = moveMs;
        moves.label = `${group.ticker} ts ${ctStamp(group.tsMs)}`;
      }
    }
  }

  // Near the real close, in any class: the groups the delete rule is about.
  const closeMs = sessionCloseMs(group.expiry);
  if (
    closeMs != null &&
    Math.abs(group.tsMs - closeMs) <= NEAR_CLOSE_LISTED_MS
  ) {
    report.nearClose.push(nearCloseLine(plan));
  }

  const label = groupLabel(group);
  if (plan.kind === 'neither') {
    report.groupAnomalies.push(
      `${label}: ${group.rows.length} rows, run start not recovered, left alone`,
    );
  } else if (plan.kind === 'too-many-unchanged') {
    report.groupAnomalies.push(
      `${label}: ${plan.unchanged.length} of ${group.rows.length} rows would stay unchanged, ` +
        'group left alone',
    );
  } else if (plan.kind === 'ambiguous-minute') {
    report.groupAnomalies.push(
      `${label}: ${group.rows.length} rows, stamped ` +
        `${((group.tsMs - minuteOf(group.tsMs)) / 1000).toFixed(1)} s past its minute ` +
        'within 10 minutes of the close, left alone',
    );
  } else if (plan.kind === 'update') {
    for (const row of plan.unchanged) {
      report.rowAnomalies.push(
        `${label}: id ${row.id} ${row.side} ${row.strike} left unchanged (${row.reason})`,
      );
    }
  }
}

/** The plans of every group of every half day, read in order and tallied; write plans go on. */
async function* writePlans(
  sql: Sql,
  days: readonly string[],
  report: Report,
): AsyncGenerator<WritePlan> {
  for (const expiry of days) {
    for (const ticker of STRIKE_IV_TICKERS) {
      for await (const group of readGroups(sql, ticker, expiry)) {
        const plan = planGroup(group);
        record(report, plan);
        if (plan.kind === 'update' || plan.kind === 'delete') yield plan;
      }
    }
  }
}

function printReport(report: Report): void {
  console.log('\nper ticker, expiry and class (groups, rows):');
  const total = new Map<Kind, Tally>();
  for (const [key, byKind] of report.counts) {
    for (const kind of KINDS) {
      const tally = byKind.get(kind);
      if (tally == null) continue;
      console.log(
        `  ${key.padEnd(16)} ${KIND_LABEL[kind].padEnd(36)} groups ${String(tally.groups).padStart(6)}  rows ${String(tally.rows).padStart(8)}`,
      );
      const sum = total.get(kind) ?? { groups: 0, rows: 0 };
      sum.groups += tally.groups;
      sum.rows += tally.rows;
      total.set(kind, sum);
    }
  }
  console.log('totals:');
  for (const kind of KINDS) {
    const sum = total.get(kind);
    if (sum == null) continue;
    console.log(
      `  ${KIND_LABEL[kind].padEnd(36)} groups ${String(sum.groups).padStart(6)}  rows ${String(sum.rows).padStart(8)}`,
    );
  }

  if (report.groupAnomalies.length === 0 && report.rowAnomalies.length === 0) {
    console.log('anomalies: none');
  }
  // Every group the run leaves alone is printed: each one is a decision to read.
  if (report.groupAnomalies.length > 0) {
    console.log(
      `group anomalies (${report.groupAnomalies.length}), whole group left alone:`,
    );
    for (const line of report.groupAnomalies) console.log(`  ${line}`);
  }
  // Only the per-row lines are capped: there can be one per row.
  if (report.rowAnomalies.length > 0) {
    console.log(
      `unchanged rows in corrected groups (${report.rowAnomalies.length}), left as they are:`,
    );
    for (const line of report.rowAnomalies.slice(0, MAX_LISTED)) {
      console.log(`  ${line}`);
    }
    if (report.rowAnomalies.length > MAX_LISTED) {
      console.log(`  and ${report.rowAnomalies.length - MAX_LISTED} more`);
    }
  }

  // The delete rule reads the insert's own minute: show how far past it the
  // stamps land, and every group stamped near the real close.
  for (const [expiry, widest] of report.pastMinute) {
    console.log(
      `largest seconds past the minute of any ts, ${expiry}: ` +
        `${widest.seconds.toFixed(1)} s (${widest.label})`,
    );
  }
  // The correction clamps a recovered start into [the insert's minute, ts]:
  // 0 here means no start moved by more than 1 s.
  const {
    groups: movedGroups,
    largestMs,
    label: movedLabel,
  } = report.clampMoves;
  console.log(
    'groups whose clamped start differs from the recovered start by more than 1 s: ' +
      (movedGroups === 0
        ? '0'
        : `${movedGroups}, largest move ${(largestMs / 1000).toFixed(1)} s (${movedLabel})`),
  );
  if (report.nearClose.length > 0) {
    console.log(
      `groups stamped within 2 minutes of the close (${report.nearClose.length}):`,
    );
    for (const line of report.nearClose) console.log(`  ${line}`);
  }

  console.log(
    'sample rows to check by hand (first and last group of a class):',
  );
  for (const kind of KINDS) {
    for (const line of report.samples.get(kind) ?? []) {
      console.log(`  [${KIND_LABEL[kind]}] ${line}`);
    }
  }
}

// ============================================================
// RUN
// ============================================================

const GUARD_REFUSAL =
  'Refusing to run 08:15-15:30 CT on a weekday: the live strike-IV cron and ' +
  'the regime panel use this table then. Run after the close.';

async function dryRun(
  sql: Sql,
  days: readonly string[],
  startedMs: number,
): Promise<number> {
  const report = newReport();
  let updateStatements = 0;
  let deleteStatements = 0;
  for await (const statement of packStatements(writePlans(sql, days, report))) {
    if (statement.kind === 'update') updateStatements += 1;
    else deleteStatements += 1;
  }
  printReport(report);

  const statements = updateStatements + deleteStatements;
  const readSeconds = Math.round((Date.now() - startedMs) / 1000);
  const totalSeconds = readSeconds + statements * ASSUMED_STATEMENT_SECONDS;
  console.log(
    `\n--apply would send ${updateStatements} UPDATE and ${deleteStatements} DELETE statements`,
  );
  console.log(
    `estimated runtime of --apply: about ${Math.max(1, Math.round(totalSeconds / 60))} min ` +
      `(this read and classify took ${readSeconds} s and is repeated; ` +
      `${statements} statements at an assumed ${ASSUMED_STATEMENT_SECONDS} s each)`,
  );
  console.log('\nDRY-RUN: nothing written. Re-run with --apply to write.');
  return EXIT_OK;
}

async function apply(
  sql: Sql,
  days: readonly string[],
  rollbackFile: string,
): Promise<number> {
  const report = newReport();
  let statementsDone = 0;
  let rowsSent = 0;
  let rowsChanged = 0;
  let stopped = false;
  let rollbackReady = false;

  for await (const statement of packStatements(writePlans(sql, days, report))) {
    // Between whole groups: a statement holds only whole groups.
    if (isMarketHoursCt()) {
      stopped = true;
      break;
    }
    const number = statementsDone + 1;
    if (!rollbackReady) {
      await mkdir(dirname(rollbackFile), { recursive: true });
      rollbackReady = true;
      // Before the first statement, so a run that dies still shows the path.
      console.log(`rollback file: ${rollbackFile}`);
    }
    await appendFile(rollbackFile, rollbackLines(statement, number), 'utf8');

    let changed: number;
    try {
      changed = await sendStatement(sql, statement);
    } catch (err) {
      throw new Error(
        `statement ${number} (${statement.kind}, ${statement.rows} rows) failed: ${errorMessage(err)}. ` +
          `${statementsDone} statements before it were applied (${rowsChanged} rows changed); ` +
          `none after it ran. Rollback file: ${rollbackFile}. Run again to finish.`,
        { cause: err },
      );
    }
    statementsDone = number;
    rowsSent += statement.rows;
    rowsChanged += changed;
    const short =
      changed < statement.rows
        ? ` SHORT: ${statement.rows - changed} rows no longer matched their old mid IV`
        : '';
    console.log(
      `statement ${number}: ${statement.kind} ${statement.rows} rows in ${statement.groups} groups, changed ${changed}${short}`,
    );
  }

  printReport(report);
  console.log(
    `\nrows sent ${rowsSent}, rows changed ${rowsChanged}, statements ${statementsDone}`,
  );
  if (rollbackReady) console.log(`rollback file: ${rollbackFile}`);
  if (stopped) {
    console.log(
      `\nSTOPPED before statement ${statementsDone + 1}: the 08:15-15:30 CT weekday window has begun. ` +
        'Every statement before it was applied whole. Run again after 15:30 CT to finish ' +
        '(rows already corrected are skipped).',
    );
    return EXIT_GUARD_STOP;
  }
  console.log('\nAPPLIED.');
  return EXIT_OK;
}

/**
 * Run the repair the way the script's argv asks. Resolves to the exit code:
 * 0 done, 1 any failure (a DB or file error included: nothing past it is
 * reported as done), 2 a bad flag with no SQL run, 3 the market-hours guard
 * refused or stopped the run.
 */
export async function runStrikeIvHalfDay(
  argv: readonly string[],
): Promise<number> {
  let args: StrikeIvHalfDayArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`${err.message}\n${USAGE}`);
      return EXIT_BAD_ARGS;
    }
    throw err;
  }

  if (isMarketHoursCt()) {
    console.error(GUARD_REFUSAL);
    return EXIT_GUARD_STOP;
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL not set (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }

  const now = new Date();
  const days = halfDayDates(getETDateStr(now));
  const rollbackFile = args.rollbackFile ?? defaultRollbackPath(now);
  console.log(
    `strike-iv half-day repair | mode=${args.apply ? 'APPLY' : 'DRY-RUN'} | ` +
      `half days read: ${days.join(', ') || 'none'} | tickers: ${STRIKE_IV_TICKERS.length}`,
  );

  try {
    const sql = getDb();
    return args.apply
      ? await apply(sql, days, rollbackFile)
      : await dryRun(sql, days, now.getTime());
  } catch (err) {
    console.error('strike-iv half-day repair failed:', err);
    return EXIT_FAILED;
  }
}
