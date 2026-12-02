/**
 * The planning half of the morning-features history repair (spec:
 * docs/superpowers/specs/2026-11-26-ml-morning-features-design.md; plan:
 * docs/superpowers/plans/2026-11-27-ml-morning-features.md, Task 6). It lives
 * here so vitest covers it (scripts/_lib/**). Task 7 adds the database side to
 * this file: the reads that fill `RepairSources` and the pin queries, the
 * guarded writes, the backup and the undo.
 *
 * Why. Migration #214 added 23 columns to `training_features` that the daily
 * build now fills with the value known by 10:00 CT (`_10ct`, cut at 10:00 CT)
 * or the previous trading day's value (`prev_day_*`), and Task 3 changed what
 * `pcr_open` means (the first reading by the cut, not the day's first). Every
 * date built before then holds none of them, and `pcr_open` unbounded. This
 * plans the values for past dates, from the tables the build read.
 *
 * What it plans. For each date, 24 columns: the 23 new ones, then `pcr_open`
 * (counted apart, because it is an existing column whose meaning changed). The
 * values come from the SAME builders the daily build calls, over the same
 * selection of rows, and go through the same fit (`setFitted`, `fitDecimal`):
 * `pcrFeaturesAt10ct`, `strikeSnapshotAt10ct` + `strikeFeaturesAt10ct`,
 * `settlementsBefore` + `realizedVolFromSettlements` + `rvIvRatio`,
 * `darkPoolFeaturesFromLevels` and `prevDayIvRank10ct`. Nothing here re-derives
 * a value, so the two cannot diverge. Two inputs come from the stored row, not
 * from a builder's own read: `vix` (for `rv_iv_ratio_10ct`) and `spx_open` (the
 * dark-pool distances), which the build takes from the snapshot it has just
 * stored.
 *
 * Exact. A repair writes what it computes, not COALESCE: a column with no input
 * (no readings, no snapshot, no levels, too few settlements) is planned NULL. A
 * value its column cannot hold is planned NULL too and listed (`outOfRange`),
 * as `setFitted` nulls it in the build. Values are compared as decimal text at
 * the column's scale, never as floats: `decimalText` rounds half away from zero
 * on the number's shortest text, which is what Postgres stores for the text the
 * driver sends, and `storedText` reads a stored NUMERIC the same way without a
 * double (a 20-digit `charm_slope_10ct` holds digits a double cannot).
 *
 * The pin. Each planned date records the inputs its values stand on (`Pin`), so
 * a dry run's plan file can be checked against a fresh plan at apply time and a
 * changed input refuses the apply. The candle tables are pinned by an md5 of
 * their `close` values over `candlePinWindow`, because a count and a maximum
 * timestamp cannot see the candle refit, which deletes and re-inserts the same
 * minutes.
 *
 * Skipped dates. A date whose inputs cannot be read as the build reads them is
 * left out of the plan and listed, and the run exits 1: its sources were not
 * read, it has no 10:00 CT instant, or its picked strike snapshot has no rows
 * (the build calls that a failed read, not an empty ladder).
 *
 * The dark-pool complete-day rule: the repair writes `dp_*_10ct` on a day whose
 * candles or prints are incomplete too, and lists those days. That is what the
 * daily build's 'keep' path does (it writes non-null values into empty columns
 * through COALESCE), so history ends up as the build would have left it.
 */

import {
  computeStrikeFeatures,
  snapshotSpot,
  strikeFeaturesAt10ct,
  strikeSnapshotAt10ct,
} from '../../api/_lib/build-features-gex.js';
import {
  pcrFeaturesAt10ct,
  type RatioRow,
} from '../../api/_lib/build-features-monitor.js';
import {
  darkPoolFeaturesFromLevels,
  prevDayIvRank10ct,
  realizedVolFromSettlements,
  rvIvRatio,
  settlementsBefore,
} from '../../api/_lib/build-features-phase2.js';
import {
  COLUMN_TYPES_10CT,
  cutAt10ct,
  fitDecimal,
  num,
  setFitted,
  type FeatureRow,
  type FeatureValue,
  type StrikeRow,
} from '../../api/_lib/build-features-types.js';
import type { DarkPoolLevelsResult } from '../../api/_lib/dark-pool-query.js';
import { neonDateStr, neonIso } from '../../api/_lib/db-date.js';
import { priorTradingDay } from '../../src/data/marketHours.js';
import { ctWallClockToUtcIso } from '../../src/utils/timezone.js';

/** Where the plan and backup files go, relative to the working directory. */
export const BACKUP_DIR = 'docs/tmp/morning-features-repair';
/** A report line names at most this many dates; the count says the rest. */
const LISTED = 12;
/**
 * The 10:00 CT models train on a date from this `feature_completeness` up (the
 * 0.80 training gate), so the report counts the new columns over those dates.
 */
const TRAINABLE_COMPLETENESS = 0.8;
/** The report flags a column filled on fewer than this share of those dates. */
const UNDER_SHARE = 0.5;
/** `realizedVolFromSettlements` reads the 11 newest prices, never a 12th. */
const SETTLEMENTS_READ = 11;

// ── The columns ─────────────────────────────────────────────────────────────

/** `[precision, scale]` of a NUMERIC column, else 'integer' or 'text'. */
type ColumnType =
  | readonly [precision: number, scale: number]
  | 'integer'
  | 'text';

export interface Column {
  name: string;
  type: ColumnType;
}

/** The column that changed meaning, written and counted apart. */
const PCR_OPEN = 'pcr_open';

/** The 23 columns of migration #214, with the types `COLUMN_TYPES_10CT` holds. */
export const NEW_COLUMNS: readonly Column[] = Object.entries(
  COLUMN_TYPES_10CT,
).map(([name, type]) => ({ name, type }));

/**
 * All 24 columns the repair reads, plans and (Task 7) writes: the 23, then
 * `pcr_open`, an existing DECIMAL(8,4) (migration #26) that `COLUMN_TYPES_10CT`
 * does not hold, so it is declared here.
 */
export const COLUMNS: readonly Column[] = [
  ...NEW_COLUMNS,
  { name: PCR_OPEN, type: [8, 4] },
];

/** A column's value as text, or NULL: what is stored, planned and written. */
export type Values = Record<string, string | null>;

/** A timestamp as the Neon driver returns it: a `Date`, or ISO text. */
type Instant = string | Date;

// ── Decimal text ────────────────────────────────────────────────────────────

const PLAIN_DECIMAL = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/**
 * `whole.fraction` rounded to `scale` places, half away from zero, as text. The
 * rounding looks at the digit after the scale, so it is done on the digits and
 * never on a binary value. No negative zero. A scale of 0 is a whole number,
 * with no point.
 */
function scaledText(
  negative: boolean,
  whole: string,
  fraction: string,
  scale: number,
): string {
  const units =
    BigInt(whole + fraction.padEnd(scale, '0').slice(0, scale)) +
    ((fraction[scale] ?? '0') >= '5' ? 1n : 0n);
  const digits = units.toString().padStart(scale + 1, '0');
  const body =
    scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative && units !== 0n ? `-${body}` : body;
}

/**
 * `value` at `scale` places as text, half away from zero on the number's
 * shortest decimal text (`String(value)`), which is the text the driver sends
 * and so what Postgres rounds. Not `toFixed`, which rounds the binary value
 * (2.675 gives 2.67 where Postgres, given the text 2.675, gives 2.68).
 *
 * Throws for a value whose text has an exponent (1e21 and over, below 1e-6), or
 * is not a number. A value fitted to a column is neither.
 */
export function decimalText(value: number, scale: number): string {
  const match = PLAIN_DECIMAL.exec(String(Math.abs(value)));
  if (match == null) {
    throw new RangeError(`${value} is not a number with plain digits`);
  }
  return scaledText(value < 0, match[2] ?? '0', match[3] ?? '', scale);
}

/**
 * A stored column read back as text (`::text`), in the form `plannedText`
 * writes, so the two compare with `===`. A decimal is written at its scale, an
 * integer as plain digits, a text value as it is. The digits are never turned
 * into a number. Anything that is not a plain number (NUMERIC can hold NaN and
 * Infinity) is kept as it is: it equals no planned value, so the repair
 * replaces it. So is a decimal with more places than its declared scale, which
 * a column of that scale cannot hold: the declaration is wrong, and rounding the
 * text would hide it as "already right" instead of showing it as a change.
 */
export function storedText(column: Column, raw: string | null): string | null {
  if (raw == null) return null;
  const { type } = column;
  if (type === 'text') return raw;
  const text = raw.trim();
  const match = PLAIN_DECIMAL.exec(text);
  if (match == null) return text;
  const negative = match[1] === '-';
  const whole = match[2] ?? '0';
  const fraction = match[3] ?? '';
  if (type === 'integer') {
    return fraction === ''
      ? String(BigInt(`${negative ? '-' : ''}${whole}`))
      : text;
  }
  return fraction.length > type[1]
    ? text
    : scaledText(negative, whole, fraction, type[1]);
}

/**
 * A value the builders fitted to its column, as the text the column stores. The
 * value is already a number that fits (or a text value, or empty): `setFitted`
 * and `fitDecimal` saw to that.
 */
function plannedText(
  column: Column,
  value: FeatureValue | undefined,
): string | null {
  if (value == null) return null;
  const { type } = column;
  if (type === 'text' || type === 'integer') return String(value);
  return decimalText(Number(value), type[1]);
}

// ── The sources ─────────────────────────────────────────────────────────────

/**
 * Everything one date's values and pin stand on, as the readers (Task 7) give
 * it. Numeric columns arrive as the `::text` Postgres sends, so the pin holds
 * them exactly.
 */
export interface DaySources {
  /** The 24 columns as stored, `::text`. */
  stored: Values;
  /** The stored `feature_completeness`; the report counts the 0.80 and up. */
  featureCompleteness: number | null;
  /** The stored `vix` and `spx_open`: the inputs the build had in `features`. */
  vix: string | null;
  spxOpen: string | null;
  /** The date's `flow_ratio_monitor` rows, as the build reads them. */
  ratioRows: readonly RatioRow[];
  /** The distinct stamps of the date's SPX 0DTE `strike_exposures` snapshots. */
  strikeStamps: readonly Instant[];
  /**
   * The stamp `strikeRows` were read for, null when none were. It must be the
   * stamp `strikeSnapshotAt10ct` picks from `strikeStamps` (none picked, none
   * read): `planRepair` picks again and skips the date when the two differ, so
   * rows of one snapshot are never read as another's.
   */
  strikeRowsStamp: Instant | null;
  /** The rows of the snapshot `strikeSnapshotAt10ct` picks from those stamps. */
  strikeRows: StrikeRow[];
  /** `getDarkPoolLevels({ symbol: 'SPX', asOfTimeCT: '10:00' })` for the date. */
  darkPoolLevels: DarkPoolLevelsResult;
  /** The base branch's complete-day check (`dpDayComplete`). */
  darkPoolDayComplete: boolean;
  /** `dark_pool_prints` of the date: the row count and the newest `executed_at`. */
  darkPoolPrints: number;
  darkPoolMaxExecutedAt: Instant | null;
  /**
   * md5 of the SPX `index_candles_1m` and the SPY `etf_candles_1m` rows over
   * `candlePinWindow`: `string_agg(<timestamp as text> || ':' || close, ','
   * ORDER BY timestamp)`, filtered by `timestamp` (the ETF table has no date
   * column). Null for no rows. The reader renders the timestamp explicitly (for
   * example `extract(epoch from timestamp)`), not with the session's TimeZone, so
   * a setting of the connection cannot move the hash.
   */
  spxCandlesMd5: string | null;
  spyCandlesMd5: string | null;
}

export interface RepairSources {
  /** Every `outcomes` row with a settlement, as `settlementsBefore` reads it. */
  settlements: readonly { date: string | Date; settlement: number }[];
  /** Every `vol_realized` row's date and `iv_rank`, as `prevDayIvRank10ct` reads it. */
  volRealized: readonly { date: string | Date; iv_rank: unknown }[];
  /** The per-date inputs. A date absent here was not read. */
  days: ReadonlyMap<string, DaySources>;
}

/**
 * The window of minutes the morning dark-pool ratio can use, as UTC instants:
 * midnight CT of the date through the 10:00 CT cut, inclusive. The pin's candle
 * md5s run over exactly this, filtered by `timestamp`. It is the whole morning,
 * not from 08:30: the levels join a print to the candle of its own minute, and
 * a pre-open print has one.
 */
export function candlePinWindow(date: string): { from: string; to: string } {
  const from = ctWallClockToUtcIso(date, 0);
  if (from == null) throw new Error(`no midnight CT instant for ${date}`);
  return {
    from: new Date(from).toISOString(),
    to: cutAt10ct(date).toISOString(),
  };
}

// ── The plan ────────────────────────────────────────────────────────────────

/**
 * The inputs a date's values stand on, as flat values so a plan file keeps them
 * and `comparePlan` checks each one.
 */
export interface Pin {
  vix: string | null;
  spxOpen: string | null;
  ratioRows: number;
  /** The newest `flow_ratio_monitor` timestamp, as an ISO instant. */
  ratioMaxTimestamp: string | null;
  /** The strike snapshot picked, as an ISO instant, and its row count. */
  strikeStamp: string | null;
  strikeRows: number;
  darkPoolPrints: number;
  darkPoolMaxExecutedAt: string | null;
  spxCandlesMd5: string | null;
  spyCandlesMd5: string | null;
  /** The settlements the vols read, newest first, comma-joined. */
  settlements: string;
  /** The previous trading day's `vol_realized.iv_rank`, as text. */
  ivRank: string | null;
}

/**
 * Every pin field, so `comparePlan` cannot miss one: a field added to `Pin`
 * without a key here fails the type-check.
 */
const PIN_FIELDS: Record<keyof Pin, true> = {
  vix: true,
  spxOpen: true,
  ratioRows: true,
  ratioMaxTimestamp: true,
  strikeStamp: true,
  strikeRows: true,
  darkPoolPrints: true,
  darkPoolMaxExecutedAt: true,
  spxCandlesMd5: true,
  spyCandlesMd5: true,
  settlements: true,
  ivRank: true,
};
const PIN_KEYS = Object.keys(PIN_FIELDS) as Array<keyof Pin>;

export interface DatePlan {
  date: string;
  /** The stored values, at the columns' scales. */
  before: Values;
  /** What the repair writes. */
  after: Values;
  /** The columns whose value changes, in column order (`pcr_open` last). */
  changed: string[];
  /** Columns planned NULL because the value did not fit, in column order. */
  outOfRange: string[];
  featureCompleteness: number | null;
  darkPoolDayComplete: boolean;
  /**
   * The date of the newest settlement before this date. The previous-day vols
   * start from it, so a date whose newest one is not `priorTradingDay(date)`
   * (a missing outcome) reads a window that starts a day or more earlier.
   */
  newestPriorSettlement: string | null;
  pin: Pin;
}

export interface SkippedDate {
  date: string;
  reason: string;
}

export interface RepairPlan {
  dates: DatePlan[];
  skipped: SkippedDate[];
}

/** The newest max of `values`, as an ISO instant; null when none parses. */
function maxInstant(values: readonly Instant[]): string | null {
  const times = values
    .map((value) => new Date(value).getTime())
    .filter((ms) => Number.isFinite(ms));
  return times.length === 0 ? null : new Date(Math.max(...times)).toISOString();
}

/** The date of the newest row dated before `date`; null when there is none. */
function newestBefore(
  rows: readonly { date: string | Date }[],
  date: string,
): string | null {
  let newest: string | null = null;
  for (const row of rows) {
    const rowDate = neonDateStr(row.date);
    if (rowDate < date && (newest === null || rowDate > newest)) {
      newest = rowDate;
    }
  }
  return newest;
}

/** An instant as an ISO string, text that is not a time as it is, none as `none`. */
function instantText(value: Instant | null): string {
  if (value == null) return 'none';
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(value);
}

function hasCutInstant(date: string): boolean {
  try {
    cutAt10ct(date);
    return true;
  } catch {
    return false;
  }
}

/**
 * The 24 values of a date, assembled as the daily build assembles them: each
 * group from its exported builder, each value through `setFitted` (or
 * `fitDecimal` for `pcr_open`, as the monitor does). A value that is present
 * but does not fit comes back null and is named in `outOfRange`.
 */
function assemble(
  date: string,
  day: DaySources,
  sources: RepairSources,
  snapshot: Date | null,
): { features: FeatureRow; outOfRange: Set<string> } {
  const features: FeatureRow = {};
  const outOfRange = new Set<string>();
  const set = (column: string, value: number | string | null): void => {
    setFitted(features, column, value, date);
    if (value != null && features[column] == null) outOfRange.add(column);
  };

  // PCR: the readings by the cut. pcr_open is not one of the 23 `setFitted`
  // knows, so it is fitted to its own DECIMAL(8,4) here.
  const pcr = pcrFeaturesAt10ct(day.ratioRows, cutAt10ct(date).getTime());
  features[PCR_OPEN] = fitDecimal(pcr.pcr_open, 8, 4);
  if (pcr.pcr_open != null && features[PCR_OPEN] == null) {
    outOfRange.add(PCR_OPEN);
  }
  set('pcr_max_10ct', pcr.pcr_max_10ct);
  set('pcr_min_10ct', pcr.pcr_min_10ct);
  set('pcr_range_10ct', pcr.pcr_range_10ct);
  set('pcr_spike_count_10ct', pcr.pcr_spike_count_10ct);

  // Strike ladder: the picked snapshot's rows, which the caller has checked.
  if (snapshot != null) {
    Object.assign(features, strikeFeaturesAt10ct(day.strikeRows, date));
    // `strikeFeaturesAt10ct` returns the fitted values only, so a misfit shows
    // as a null where the ladder has a value: the same ladder, from the same
    // spot, unfitted.
    const ladder = computeStrikeFeatures(
      day.strikeRows,
      snapshotSpot(day.strikeRows),
    );
    for (const [key, value] of Object.entries(ladder)) {
      const column = `${key}_10ct`;
      if (
        Object.hasOwn(COLUMN_TYPES_10CT, column) &&
        value != null &&
        features[column] == null
      ) {
        outOfRange.add(column);
      }
    }
  }

  // Previous-day realized vol from the settlements before the date, and its
  // ratio to the stored vix over the FITTED 5-day vol, as the build computes it.
  const { rv5, rv10 } = realizedVolFromSettlements(
    settlementsBefore(sources.settlements, date),
  );
  set('prev_day_realized_vol_5d', rv5);
  set('prev_day_realized_vol_10d', rv10);
  const fittedRv5 =
    typeof features.prev_day_realized_vol_5d === 'number'
      ? features.prev_day_realized_vol_5d
      : null;
  const ratio = rvIvRatio(fittedRv5, num(day.vix));
  if (ratio !== null) set('rv_iv_ratio_10ct', ratio);

  // Dark pool as of 10:00 CT: only the values the builder sets.
  const darkPool = darkPoolFeaturesFromLevels(
    day.darkPoolLevels,
    num(day.spxOpen),
    '_10ct',
  );
  for (const [column, value] of Object.entries(darkPool)) {
    set(column, typeof value === 'number' ? value : null);
  }

  set('prev_day_iv_rank', prevDayIvRank10ct(sources.volRealized, date));
  return { features, outOfRange };
}

function pinOf(
  date: string,
  day: DaySources,
  sources: RepairSources,
  snapshot: Date | null,
): Pin {
  const prices = settlementsBefore(sources.settlements, date).slice(
    0,
    SETTLEMENTS_READ,
  );
  const rank = prevDayIvRank10ct(sources.volRealized, date);
  return {
    vix: day.vix,
    spxOpen: day.spxOpen,
    ratioRows: day.ratioRows.length,
    ratioMaxTimestamp: maxInstant(day.ratioRows.map((r) => r.timestamp)),
    strikeStamp: snapshot?.toISOString() ?? null,
    strikeRows: snapshot == null ? 0 : day.strikeRows.length,
    darkPoolPrints: day.darkPoolPrints,
    darkPoolMaxExecutedAt:
      day.darkPoolMaxExecutedAt == null
        ? null
        : neonIso(day.darkPoolMaxExecutedAt),
    spxCandlesMd5: day.spxCandlesMd5,
    spyCandlesMd5: day.spyCandlesMd5,
    settlements: prices.join(','),
    ivRank: rank == null ? null : String(rank),
  };
}

/** One date's plan, or why it is skipped. */
function planDate(
  date: string,
  sources: RepairSources,
): DatePlan | SkippedDate {
  const skip = (reason: string): SkippedDate => ({ date, reason });
  const day = sources.days.get(date);
  if (day == null) return skip('its sources were not read');
  if (!hasCutInstant(date)) return skip(`no 10:00 CT instant for ${date}`);

  const snapshot = strikeSnapshotAt10ct(
    day.strikeStamps.map((stamp) => new Date(stamp)),
    date,
  );
  // The rows must be those of the stamp picked here. Rows of another snapshot
  // would plan another snapshot's ladder under this one's pin, so the date is
  // not planned. An unreadable stamp (NaN) equals nothing.
  const rowsAt =
    day.strikeRowsStamp == null
      ? null
      : new Date(day.strikeRowsStamp).getTime();
  if ((snapshot?.getTime() ?? null) !== rowsAt) {
    return skip(
      `the strike rows were read for ${instantText(day.strikeRowsStamp)}, but the snapshot picked from the stamps is ${instantText(snapshot)}`,
    );
  }
  // A stamp the stamps read returned has rows. None means the rows read missed
  // it, which the build calls a failed read, so the date is not planned.
  if (snapshot != null && day.strikeRows.length === 0) {
    return skip(
      `the strike snapshot ${snapshot.toISOString()} has no rows (a failed read, not an empty ladder)`,
    );
  }

  const { features, outOfRange } = assemble(date, day, sources, snapshot);
  const before: Values = {};
  const after: Values = {};
  for (const column of COLUMNS) {
    before[column.name] = storedText(column, day.stored[column.name] ?? null);
    after[column.name] = plannedText(column, features[column.name]);
  }
  return {
    date,
    before,
    after,
    changed: COLUMNS.filter((c) => before[c.name] !== after[c.name]).map(
      (c) => c.name,
    ),
    outOfRange: COLUMNS.filter((c) => outOfRange.has(c.name)).map(
      (c) => c.name,
    ),
    featureCompleteness: day.featureCompleteness,
    darkPoolDayComplete: day.darkPoolDayComplete,
    newestPriorSettlement: newestBefore(sources.settlements, date),
    pin: pinOf(date, day, sources, snapshot),
  };
}

/**
 * Plan `dates`, in the order given. Pure: `sources` is its only input. A date
 * it cannot plan as the build would is in `skipped`, never half planned.
 */
export function planRepair(
  dates: readonly string[],
  sources: RepairSources,
): RepairPlan {
  const plan: RepairPlan = { dates: [], skipped: [] };
  for (const date of dates) {
    const planned = planDate(date, sources);
    if ('reason' in planned) plan.skipped.push(planned);
    else plan.dates.push(planned);
  }
  return plan;
}

// ── Comparing a fresh plan with the reviewed one ────────────────────────────

/** One date of a plan file: what the guarded UPDATE moves, and what it stood on. */
export interface PlanRow {
  date: string;
  before: Values;
  after: Values;
  pin: Pin;
}

const sameValues = (a: Values, b: Values): boolean =>
  COLUMNS.every((c) => (a[c.name] ?? null) === (b[c.name] ?? null));

/** The columns that differ between two value sets, as `column a then b now`. */
function showDifference(then: Values, now: Values): string {
  const diffs = COLUMNS.filter((c) => then[c.name] !== now[c.name]).map(
    (c) =>
      `${c.name} ${then[c.name] ?? 'NULL'} then, ${now[c.name] ?? 'NULL'} now`,
  );
  const shown = diffs.slice(0, 3).join('; ');
  return diffs.length > 3 ? `${shown}; and ${diffs.length - 3} more` : shown;
}

const shownPin = (value: string | number | null): string =>
  value == null ? 'none' : String(value);

/**
 * The problems that make a fresh plan differ from the file the owner reviewed:
 * a date planned now that the file did not list, a date whose new values differ,
 * a date whose stored values changed since (it would be overwritten unreviewed),
 * a date whose pinned inputs changed (one problem per field), and a listed date
 * no longer planned (unless it already holds the file's new values: a second
 * apply writes nothing). Empty when the fresh plan writes exactly what the file
 * says, or what is left of it.
 */
export function comparePlan(
  file: { rows: readonly PlanRow[] },
  plan: RepairPlan,
): string[] {
  const problems: string[] = [];
  const listed = new Map(file.rows.map((r) => [r.date, r]));
  const fresh = new Map(plan.dates.map((d) => [d.date, d]));
  const skipped = new Map(plan.skipped.map((s) => [s.date, s]));
  for (const d of plan.dates) {
    if (d.changed.length === 0) continue;
    const was = listed.get(d.date);
    if (was == null) {
      problems.push(`${d.date} is planned now and is not in the file`);
      continue;
    }
    if (!sameValues(was.after, d.after)) {
      problems.push(
        `${d.date}: the new values differ from the file's (${showDifference(was.after, d.after)})`,
      );
    }
    if (!sameValues(was.before, d.before)) {
      problems.push(
        `${d.date}: the stored values changed since the dry run (${showDifference(was.before, d.before)})`,
      );
    }
    for (const key of PIN_KEYS) {
      if (was.pin[key] !== d.pin[key]) {
        problems.push(
          `${d.date}: ${key} changed since the dry run (was ${shownPin(was.pin[key])}, now ${shownPin(d.pin[key])})`,
        );
      }
    }
  }
  for (const was of file.rows) {
    const now = fresh.get(was.date);
    if (now != null && now.changed.length > 0) continue;
    if (now != null && sameValues(now.before, was.after)) continue;
    const skippedNow = skipped.get(was.date);
    let why = 'it holds other values than the file writes';
    if (now == null) {
      why =
        skippedNow == null
          ? 'it is no longer read'
          : `it was skipped now: ${skippedNow.reason}`;
    }
    problems.push(
      `${was.date} is in the file and is no longer planned (${why})`,
    );
  }
  return problems;
}

// ── Scope and exit code ─────────────────────────────────────────────────────

export interface Scope {
  date: string | null;
  since: string | null;
  until: string | null;
}

/** What the file names say about the run's reach: a date, a range or all. */
export function scopeLabel(scope: Scope): string {
  if (scope.date != null) return scope.date;
  if (scope.since == null && scope.until == null) return 'all';
  return `${scope.since ?? 'first'}..${scope.until ?? 'last'}`;
}

/**
 * Whether a scope reaches more than one date: not a single date (`--date`, or
 * `--since` and `--until` naming the same one). The scope a dry run was given
 * and its plan file records, not the dates that happened to need a write.
 */
export function coversManyDates(scope: Scope): boolean {
  if (scope.date != null) return false;
  return !(scope.since != null && scope.since === scope.until);
}

/**
 * The one-date-first rule, decided on the scope the PLAN FILE records and never
 * on the command line: an apply plans afresh over `file.scope` alone (`parseArgs`
 * refuses a scope flag with `--plan`), so a file that covers more than one date
 * writes all of them. Throws unless `--all` confirms it.
 */
export function checkApplyScope(
  file: { scope: Scope },
  args: { all: boolean; planFile: string },
): void {
  if (args.all || !coversManyDates(file.scope)) return;
  throw new Error(
    `${args.planFile} covers more than one date (${scopeLabel(file.scope)}). Apply one date first: dry-run with --date <date> and apply that plan. To apply every date in this plan, add --all. Nothing was written.`,
  );
}

/** What an apply reports (Task 7 returns it): the guarded write's counts. */
export interface ApplyResult {
  backupFile: string | null;
  planned: number;
  written: number;
  /** Planned dates no statement wrote: they changed since the read. */
  changedSinceRead: string[];
}

export function exitCodeOf(result: {
  plan: Pick<RepairPlan, 'skipped'>;
  applied: ApplyResult | null;
}): 0 | 1 {
  // A skipped date is one the run could not plan: it did not do what was asked.
  if (result.plan.skipped.length > 0) return 1;
  // A guarded write that matched fewer dates than planned (each date it left
  // is one that changed since the read, `changedSinceRead`) is a run that did
  // not do what it planned.
  const a = result.applied;
  return a != null && a.written < a.planned ? 1 : 0;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs extends Scope {
  /** Confirms an apply of a plan whose file scope covers more than one date. */
  all: boolean;
  apply: boolean;
  planFile: string | null;
  undoFile: string | null;
  backupDir: string;
  envFile: string | null;
  help: boolean;
}

export const USAGE = `Usage: npx tsx scripts/repair-morning-features.ts [--date D | --since D --until D]
       npx tsx scripts/repair-morning-features.ts --plan <dry-run file> [--apply [--all]]
       npx tsx scripts/repair-morning-features.ts --undo-file <backup> [--apply]

Sets the 23 morning columns of training_features (the _10ct values and the
prev_day_* ones of migration #214) and re-sets pcr_open to the first reading by
10:00 CT, for the dates already built. Every value comes from the same builders
the daily build calls, over the tables it reads, so a repaired date holds what a
build now would write. The tool never calls UW and reads no API key.

The dry run is the default, with no scope meaning every date: it reads the
database DATABASE_URL points at (production, in .env.local), writes nothing to
it, prints the counts, every changed value as stored then new, the lists (values
out of range, skipped dates, incomplete dark-pool days, settlements not dated the
previous trading day) and the share of each new column filled over the trainable
dates, and writes a plan file under ${BACKUP_DIR}/. A date it cannot plan as the
build would is skipped and listed, and the run exits 1.

--apply needs --plan <that file>. The file records its own scope, so --date,
--since and --until are refused with --plan: the apply plans afresh over the
file's scope alone, and refuses unless every date, the values it holds now, its
new values and the inputs they stand on, is the file's. It writes a backup file
under ${BACKUP_DIR}/ first (never overwriting one), then every date in one
transaction (500 to a statement), each only where it still holds the values the
dry run read. --plan without --apply only checks the file.

One date first: a plan whose scope covers more than one date (a dry run with no
--date, or a --since and --until of more than one day) is applied only with
--all as well. Dry-run one date with --date, apply that plan, then the rest.

Options:
  --date <D>         only this date, YYYY-MM-DD (a dry run's scope)
  --since <D>        first date to cover, YYYY-MM-DD (a dry run's scope)
  --until <D>        last date to cover, YYYY-MM-DD (a dry run's scope)
  --plan <f>         a dry-run file: check it, or with --apply write it; it
                     contradicts --date, --since and --until
  --apply            write the plan named by --plan
  --all              with --apply --plan: confirm a plan that covers more than
                     one date (apply one date first, then this)
  --undo-file <f>    restore a backup (with --apply; without it, only counts)
  --backup-dir <d>   where the plan and the backup go (default ${BACKUP_DIR})
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

const IsoDate = /^\d{4}-\d{2}-\d{2}$/;

function checkDate(flag: string, value: string | undefined): string {
  if (value == null || value.startsWith('--')) {
    throw new Error(`${flag} needs a value`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (
    !IsoDate.test(value) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${flag} must be a real date, YYYY-MM-DD (got "${value}")`);
  }
  return value;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    date: null,
    since: null,
    until: null,
    all: false,
    apply: false,
    planFile: null,
    undoFile: null,
    backupDir: BACKUP_DIR,
    envFile: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--apply':
        args.apply = true;
        break;
      case '--all':
        args.all = true;
        break;
      case '--date':
        args.date = checkDate(flag, next);
        i += 1;
        break;
      case '--since':
        args.since = checkDate(flag, next);
        i += 1;
        break;
      case '--until':
        args.until = checkDate(flag, next);
        i += 1;
        break;
      case '--plan':
      case '--undo-file':
      case '--backup-dir':
      case '--env-file': {
        if (next == null || next.startsWith('--')) {
          throw new Error(`${flag} needs a value`);
        }
        if (flag === '--plan') args.planFile = next;
        else if (flag === '--undo-file') args.undoFile = next;
        else if (flag === '--backup-dir') args.backupDir = next;
        else args.envFile = next;
        i += 1;
        break;
      }
      default:
        throw new Error(`unknown argument ${flag ?? ''}. Try --help.`);
    }
  }
  if (args.help) return args;
  if (args.date != null && (args.since != null || args.until != null)) {
    throw new Error('--date cannot be combined with --since or --until');
  }
  if (args.since != null && args.until != null && args.since > args.until) {
    throw new Error(
      `--since ${args.since} is after --until ${args.until}: the range is empty`,
    );
  }
  if (
    args.undoFile != null &&
    (args.planFile != null ||
      args.all ||
      args.date != null ||
      args.since != null ||
      args.until != null)
  ) {
    throw new Error(
      '--undo-file restores a backup: it contradicts --plan, --all, --date, --since and --until',
    );
  }
  if (args.undoFile != null) return args;
  // The plan file records its own scope and an apply plans over that scope
  // alone, so a scope given here would be ignored or contradict the file, and
  // the one-date-first rule (`checkApplyScope`) is decided on the file's.
  if (
    args.planFile != null &&
    (args.date != null || args.since != null || args.until != null)
  ) {
    throw new Error(
      '--plan names its own scope (the dry-run file records it): it contradicts --date, --since and --until',
    );
  }
  if (args.apply && args.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written',
    );
  }
  if (args.all && !(args.apply && args.planFile != null)) {
    throw new Error(
      '--all only confirms --apply --plan <dry-run file>: it lets a plan that covers more than one date be applied. A dry run with no --date, --since or --until already covers every date',
    );
  }
  return args;
}

// ── The report ──────────────────────────────────────────────────────────────

const shown = (value: string | null): string => value ?? 'NULL';

/** A list of items, at most LISTED of them, and the count of the rest. */
function listLine(label: string, items: readonly string[]): string[] {
  if (items.length === 0) return [];
  const head = items.slice(0, LISTED).join(', ');
  const more =
    items.length > LISTED ? `, and ${items.length - LISTED} more` : '';
  return [`${label} (${items.length}): ${head}${more}`];
}

/** One column's share of the trainable dates it is filled on, flagged under half. */
function shareLine(name: string, filled: number, total: number): string {
  const count = `${filled}/${total}`.padStart(9);
  const percent = `${Math.round((100 * filled) / total)}%`.padStart(5);
  const flag = filled < UNDER_SHARE * total ? '  UNDER 50%' : '';
  return `  ${name.padEnd(34)} ${count} ${percent}${flag}`;
}

export interface ReportInput {
  plan: RepairPlan;
  scope: Scope;
  planFile: string | null;
}

export function formatReport(result: ReportInput): string {
  const { plan } = result;
  const writes = plan.dates.filter((d) => d.changed.length > 0);
  const newValues = writes.reduce(
    (n, d) => n + d.changed.filter((c) => c !== PCR_OPEN).length,
    0,
  );
  const pcrOpenDates = writes.filter((d) => d.changed.includes(PCR_OPEN));
  const lines: string[] = [
    `Scope: ${scopeLabel(result.scope)}`,
    `Dates read: ${plan.dates.length + plan.skipped.length} (${plan.dates.length} planned, ${plan.skipped.length} skipped)`,
    `Planned: ${writes.length} dates to write (${newValues} new-column values), ${plan.dates.length - writes.length} already right`,
    `pcr_open changes, counted apart from the new columns: ${pcrOpenDates.length}`,
    '',
    'Per date:',
  ];
  for (const d of plan.dates) {
    const status =
      d.changed.length === 0 ? 'right' : `change ${d.changed.length} columns`;
    lines.push(`  ${d.date}  ${status}`);
  }
  if (writes.length > 0) lines.push('', 'Changed values, as stored then new:');
  for (const d of writes) {
    lines.push(`  ${d.date}`);
    for (const name of d.changed) {
      lines.push(
        `    ${name}: ${shown(d.before[name] ?? null)} -> ${shown(d.after[name] ?? null)}`,
      );
    }
  }

  const unanchored = plan.dates.filter(
    (d) => d.newestPriorSettlement !== priorTradingDay(d.date),
  );
  const lists = [
    ...listLine(
      'Out of range, planned NULL',
      plan.dates.flatMap((d) => d.outOfRange.map((c) => `${d.date} ${c}`)),
    ),
    ...listLine(
      'Dark-pool day incomplete, dp_*_10ct written anyway',
      plan.dates.filter((d) => !d.darkPoolDayComplete).map((d) => d.date),
    ),
    // The previous-day vols of these dates read a window that starts earlier.
    ...listLine(
      'Newest prior settlement is not the previous trading day',
      unanchored.map((d) => {
        const newest =
          d.newestPriorSettlement == null
            ? 'none'
            : `newest ${d.newestPriorSettlement}`;
        return `${d.date} (${newest}, expected ${priorTradingDay(d.date)})`;
      }),
    ),
  ];
  if (lists.length > 0) lines.push('', ...lists);
  // A skipped date is a failure to act on, so each one is named, with its why.
  if (plan.skipped.length > 0) {
    lines.push('', `Skipped dates (${plan.skipped.length}), not planned:`);
    for (const s of plan.skipped) lines.push(`  ${s.date}: ${s.reason}`);
  }

  const trainable = plan.dates.filter(
    (d) =>
      d.featureCompleteness != null &&
      d.featureCompleteness >= TRAINABLE_COMPLETENESS,
  );
  lines.push(
    '',
    `Share of each new column filled, as planned, over the ${trainable.length} trainable dates (feature_completeness >= ${TRAINABLE_COMPLETENESS.toFixed(2)}):`,
  );
  if (trainable.length === 0) {
    lines.push('  no trainable dates in this plan');
  } else {
    for (const column of NEW_COLUMNS) {
      const filled = trainable.filter(
        (d) => d.after[column.name] != null,
      ).length;
      lines.push(shareLine(column.name, filled, trainable.length));
    }
  }
  if (result.planFile != null) lines.push('', `Plan file: ${result.planFile}`);
  return lines.join('\n');
}
