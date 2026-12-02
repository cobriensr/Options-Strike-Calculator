/**
 * Shared types, constants, and helpers for the build-features modules.
 */

import {
  ctWallClockToUtcIso,
  getETTime,
  getETDateStr,
} from '../../src/utils/timezone.js';
import logger from './logger.js';

// ── Types ──────────────────────────────────────────────────

/**
 * ML feature rows are a dynamic bag of scalar signals produced by many
 * builders (flow, greeks, charm, pin, dark pool, events, ...). Using
 * `Record<string, any>` forfeited too much type safety — this tighter
 * scalar union catches accidental object/array assignments at compile
 * time while leaving the key space open for new features.
 */
export type FeatureValue = number | string | boolean | null;
export type FeatureRow = Record<string, FeatureValue>;

/**
 * Narrow a `FeatureRow` field to a finite number at the use site.
 * Returns null when the field is absent, null, non-numeric, or NaN/Infinity.
 * Use instead of raw `row.key` when doing arithmetic — TypeScript cannot
 * otherwise prove a `FeatureValue` is numeric across member-access reads.
 */
export function featureNum(row: FeatureRow, key: string): number | null {
  const v = row[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export interface FlowRow {
  timestamp: string;
  source: string;
  ncp: string | null;
  npp: string | null;
}

export interface SpotRow {
  timestamp: string;
  gamma_oi: string | null;
  gamma_vol: string | null;
  gamma_dir: string | null;
  charm_oi: string | null;
  price: string | null;
}

export interface StrikeRow {
  strike: string;
  price: string | null;
  call_gamma_oi: string | null;
  put_gamma_oi: string | null;
  call_charm_oi: string | null;
  put_charm_oi: string | null;
}

export interface GreekRow {
  expiry: string;
  dte: string;
  call_gamma: string | null;
  put_gamma: string | null;
  call_charm: string | null;
  put_charm: string | null;
}

export interface SnapshotRow {
  vix: string | null;
  vix1d: string | null;
  vix9d: string | null;
  vvix: string | null;
  vix1d_vix_ratio: string | null;
  vix_vix9d_ratio: string | null;
  regime_zone: string | null;
  cluster_mult: string | null;
  dow_mult_hl: string | null;
  dow_label: string | null;
  spx_open: string | null;
  sigma: string | null;
  hours_remaining: string | null;
  ic_ceiling: string | null;
  put_spread_ceiling: string | null;
  call_spread_ceiling: string | null;
  opening_range_signal: string | null;
  opening_range_pct_consumed: string | null;
  is_event_day: boolean | null;
}

// ── Checkpoint times (minutes after midnight ET) ───────────

// 600 = 10:00 AM ET here, unlike FEATURE_SAMPLE_MINUTES_CT (api/cron/build-features.ts): 600 = 10:00 AM CT.
export const CHECKPOINTS = [
  { label: 't1', minutes: 600 }, // 10:00 AM
  { label: 't2', minutes: 630 }, // 10:30 AM
  { label: 't3', minutes: 660 }, // 11:00 AM
  { label: 't4', minutes: 690 }, // 11:30 AM
] as const;

export const TOLERANCE_MINUTES = 5;

// ── Flow sources ───────────────────────────────────────────

interface FlowSource {
  source: string;
  prefix: string;
}

export const FLOW_SOURCES: FlowSource[] = [
  { source: 'market_tide', prefix: 'mt' },
  { source: 'spx_flow', prefix: 'spx' },
  { source: 'spy_flow', prefix: 'spy' },
  { source: 'qqq_flow', prefix: 'qqq' },
  { source: 'spy_etf_tide', prefix: 'spy_etf' },
  { source: 'qqq_etf_tide', prefix: 'qqq_etf' },
  { source: 'zero_dte_index', prefix: 'zero_dte' },
  { source: 'zero_dte_greek_flow', prefix: 'delta_flow' },
];

// Sources that contribute to flow agreement
export const AGREEMENT_SOURCES = [
  'market_tide',
  'market_tide_otm',
  'spx_flow',
  'spy_flow',
  'qqq_flow',
  'spy_etf_tide',
  'qqq_etf_tide',
  'zero_dte_index',
  'zero_dte_greek_flow',
];

// ── Helpers ────────────────────────────────────────────────

export function num(v: string | null | undefined): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ── Column fit ─────────────────────────────────────────────
//
// One value that a column cannot hold fails the whole row's upsert, so every
// new feature passes through `fitDecimal` / `fitInteger` (via `setFitted`)
// before it is written. 2026-03-26: a dp_support_resistance_ratio of 35,853
// went into a DECIMAL(8,4) and that date's features never rebuilt.

/**
 * A finite non-negative number as plain digits. JavaScript prints 1e21 and
 * above, and anything below 1e-6, in exponent form ('1e+21', '5e-7', '1.5e-7'),
 * which has no digits to round, so that form is written out first.
 */
function plainDecimalText(abs: number): string {
  const text = String(abs);
  const match = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;
  const [, whole = '', fraction = '', exponent = '0'] = match;
  const digits = whole + fraction;
  // The value is `digits` * 10^shift. In exponent form the exponent is 21 or
  // more, so `shift` is 5 or more and the value is a whole number, or it is -7
  // or less, so `shift` is -7 or less and at least 6 zeros follow the point.
  const shift = Number.parseInt(exponent, 10) - fraction.length;
  return shift > 0
    ? digits + '0'.repeat(shift)
    : `0.${'0'.repeat(-shift - digits.length)}${digits}`;
}

/**
 * The number a NUMERIC(`precision`, `scale`) column stores for `value`, or
 * null when it is not a number or does not fit.
 *
 * Postgres rounds to the scale first, half away from zero, and checks the range
 * after: 99.99995 into (6,4) rounds to 100.0000, which needs 7 digits, so it
 * does not fit. This does the same on the digits of `String(value)`, the text
 * the driver sends, rather than with `Math.round(value * 10 ** scale)`, whose
 * product can land just under a tie (0.00015 * 1e4 is 1.4999999999999998) and
 * round it the wrong way.
 *
 * Never returns -0.
 */
export function fitDecimal(
  value: number | null | undefined,
  precision: number,
  scale: number,
): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  const [whole = '0', fraction = ''] = plainDecimalText(Math.abs(value)).split(
    '.',
  );
  // |value| in units of 10^-scale, rounded half up (away from zero, as the sign
  // is applied after).
  const units =
    BigInt(whole + fraction.padEnd(scale, '0').slice(0, scale)) +
    ((fraction[scale] ?? '0') >= '5' ? 1n : 0n);
  if (units >= 10n ** BigInt(precision)) return null;
  if (units === 0n) return 0;
  // Parsed from text, so it is the double nearest the digits even past 2^53.
  const magnitude = Number(`${units}e-${scale}`);
  return value < 0 ? -magnitude : magnitude;
}

const INTEGER_MIN = -2_147_483_648;
const INTEGER_MAX = 2_147_483_647;

/**
 * The number an INTEGER column stores for `value`: rounded half away from zero,
 * or null when it is not a number or is outside [-2147483648, 2147483647].
 * Never returns -0.
 */
export function fitInteger(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  // Math.round rounds -2.5 to -2, so round the magnitude and put the sign back.
  const magnitude = Math.round(Math.abs(value));
  const rounded = value < 0 ? -magnitude : magnitude;
  if (rounded < INTEGER_MIN || rounded > INTEGER_MAX) return null;
  return rounded === 0 ? 0 : rounded;
}

/**
 * The 23 columns migration #214 added to training_features, each with the type
 * of its twin: `[precision, scale]` for a NUMERIC, else 'integer' or 'text'.
 * The pglite test of #214 compares this with the catalog.
 */
export const COLUMN_TYPES_10CT: Readonly<
  Record<string, readonly [number, number] | 'integer' | 'text'>
> = {
  pcr_max_10ct: [8, 4],
  pcr_min_10ct: [8, 4],
  pcr_range_10ct: [8, 4],
  pcr_spike_count_10ct: 'integer',
  charm_slope_10ct: [20, 4],
  gamma_wall_above_dist_10ct: [10, 2],
  gamma_wall_below_dist_10ct: [10, 2],
  neg_gamma_nearest_dist_10ct: [10, 2],
  gamma_asymmetry_10ct: [10, 4],
  charm_max_pos_dist_10ct: [10, 2],
  charm_max_neg_dist_10ct: [10, 2],
  charm_pattern_10ct: 'text',
  prev_day_realized_vol_5d: [10, 6],
  prev_day_realized_vol_10d: [10, 6],
  rv_iv_ratio_10ct: [6, 4],
  dp_total_premium_10ct: [14, 2],
  dp_cluster_count_10ct: 'integer',
  dp_top_cluster_dist_10ct: [10, 2],
  dp_support_premium_10ct: [14, 2],
  dp_resistance_premium_10ct: [14, 2],
  dp_support_resistance_ratio_10ct: [8, 4],
  dp_concentration_10ct: [8, 4],
  prev_day_iv_rank: [6, 2],
};

/**
 * Dates and columns `setFitted` has already logged, as `date|column`. Module
 * state lives as long as a Fluid Compute instance (R1), so it is capped: when
 * it holds this many keys it is emptied, and a pair already logged may log
 * once more.
 */
const MAX_LOGGED_MISFITS = 1000;
const loggedMisfits = new Set<string>();

/** `value` fitted to a column of `type`, or null if it is missing or does not fit. */
function fitToType(
  type: readonly [number, number] | 'integer' | 'text',
  value: number | string | null | undefined,
): number | string | null {
  if (value == null) return null;
  if (type === 'text') return typeof value === 'string' ? value : null;
  if (typeof value !== 'number') return null;
  return type === 'integer'
    ? fitInteger(value)
    : fitDecimal(value, type[0], type[1]);
}

/**
 * Set `features[column]` to `value` fitted to the column's type, for one of
 * the 23 columns of `COLUMN_TYPES_10CT`. Throws on any other column: an
 * existing column such as `pcr_open` fits with its own type through
 * `fitDecimal`, not here. A text value passes through.
 *
 * A value that is present but does not fit (past the column's range, not a
 * finite number, or the wrong kind) is set to null and logged, once per date
 * and column, so a cron that rebuilds many dates names each one once.
 */
export function setFitted(
  features: FeatureRow,
  column: string,
  value: number | string | null | undefined,
  dateStr: string,
): void {
  const type = Object.hasOwn(COLUMN_TYPES_10CT, column)
    ? COLUMN_TYPES_10CT[column]
    : undefined;
  if (type === undefined) throw new Error(`unknown 10ct column: ${column}`);

  const fitted = fitToType(type, value);
  features[column] = fitted;
  if (value == null || fitted !== null) return;

  const key = `${dateStr}|${column}`;
  if (loggedMisfits.has(key)) return;
  if (loggedMisfits.size >= MAX_LOGGED_MISFITS) loggedMisfits.clear();
  loggedMisfits.add(key);
  logger.warn(
    { date: dateStr, column, value, type },
    'feature value does not fit its column',
  );
}

// ── The cut and the strike window (CT) ─────────────────────

/** CT wall-clock minutes past midnight: 10:00, the morning cut. */
const CUT_MINUTES_CT = 600;
/** CT wall-clock minutes past midnight: 08:30, the cash open. */
const STRIKE_WINDOW_START_MINUTES_CT = 510;

/**
 * The instant of a CT wall-clock time on `dateStr`. `ctWallClockToUtcIso`
 * returns null for a date it cannot read, and `new Date(null)` is the epoch,
 * so every caller would quietly cut at 1970; this throws instead.
 */
function ctInstant(dateStr: string, minutes: number, label: string): Date {
  const iso = ctWallClockToUtcIso(dateStr, minutes);
  if (iso == null) throw new Error(`no ${label} CT instant for ${dateStr}`);
  return new Date(iso);
}

/** 10:00 CT on `dateStr`, the time every `_10ct` feature is cut at. */
export function cutAt10ct(dateStr: string): Date {
  return ctInstant(dateStr, CUT_MINUTES_CT, '10:00');
}

/** 08:30 CT on `dateStr`, where the strike window starts. */
export function strikeWindowStart(dateStr: string): Date {
  return ctInstant(dateStr, STRIKE_WINDOW_START_MINUTES_CT, '08:30');
}

/** Find the flow row closest to a target ET minute, within tolerance. */
export function findNearestCandle(
  rows: FlowRow[],
  targetMinutes: number,
  dateStr: string,
): FlowRow | null {
  let best: FlowRow | null = null;
  let bestDiff = Infinity;

  for (const row of rows) {
    const ts = new Date(row.timestamp);
    const tsDate = getETDateStr(ts);
    if (tsDate !== dateStr) continue;

    const { hour, minute } = getETTime(ts);
    const totalMin = hour * 60 + minute;
    const diff = Math.abs(totalMin - targetMinutes);

    if (diff < bestDiff && diff <= TOLERANCE_MINUTES) {
      best = row;
      bestDiff = diff;
    }
  }

  return best;
}

export function findNearestSpot(
  rows: SpotRow[],
  targetMinutes: number,
  dateStr: string,
): SpotRow | null {
  let best: SpotRow | null = null;
  let bestDiff = Infinity;

  for (const row of rows) {
    const ts = new Date(row.timestamp);
    const tsDate = getETDateStr(ts);
    if (tsDate !== dateStr) continue;

    const { hour, minute } = getETTime(ts);
    const totalMin = hour * 60 + minute;
    const diff = Math.abs(totalMin - targetMinutes);

    if (diff < bestDiff && diff <= TOLERANCE_MINUTES) {
      best = row;
      bestDiff = diff;
    }
  }

  return best;
}
