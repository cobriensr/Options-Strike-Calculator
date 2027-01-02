/**
 * Monitor feature engineering — derives ML features from the 1-minute
 * iv_monitor and flow_ratio_monitor tables.
 *
 * These capture intraday dynamics that checkpoint snapshots miss:
 * IV stability vs chaos, put/call ratio momentum, and fast-movement counts.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import type { FeatureRow } from './build-features-types.js';
import {
  CHECKPOINTS,
  TOLERANCE_MINUTES,
  cutAt10ct,
  fitDecimal,
  num,
  setFitted,
} from './build-features-types.js';
import {
  getETDateStr,
  getETMarketOpenUtcIso,
  getETTime,
} from '../../src/utils/timezone.js';
import {
  CASH_OPEN_MIN_ET,
  cashSessionMinutes,
} from '../../src/data/marketHours.js';
import { ALERT_THRESHOLDS } from './alert-thresholds.js';
import { reportFailedMorningRead } from './build-features-report.js';
import logger from './logger.js';

// ── Types ──────────────────────────────────────────────────

interface IvRow {
  timestamp: string;
  volatility: string | null;
  spx_price: string | null;
}

export interface RatioRow {
  /** A Date, as Neon returns timestamptz; ISO text also reads. */
  timestamp: string | Date;
  ratio: string | null;
}

// ── Helpers ────────────────────────────────────────────────

/** Find the row closest to a target ET minute, within tolerance. */
function findNearest<T extends { timestamp: string | Date }>(
  rows: T[],
  targetMinutes: number,
  dateStr: string,
): T | null {
  let best: T | null = null;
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

/** The latest a session's first reading can be, in minutes after the open. */
const MAX_LATE_START_MINUTES = 30;

/**
 * Whether the readings cover the session of `dateStr`, so that a value over the
 * whole day can be taken from them: the first is at most 30 minutes after the
 * open, the last at most `TOLERANCE_MINUTES` before the close, and at least
 * half of the session's minutes have one.
 *
 * Only the session's own minutes count, from the open to the minute before the
 * close (early on a half day), each once. A reading of another ET date counts
 * for nothing. False on a date with no session.
 */
export function coversSession(
  readings: readonly { timestamp: string | Date }[],
  dateStr: string,
): boolean {
  const sessionMinutes = cashSessionMinutes(dateStr);
  const closeMin = CASH_OPEN_MIN_ET + sessionMinutes;
  const covered = new Set<number>();

  for (const reading of readings) {
    const ts = new Date(reading.timestamp);
    if (getETDateStr(ts) !== dateStr) continue;

    const { hour, minute } = getETTime(ts);
    const totalMin = hour * 60 + minute;
    if (totalMin >= CASH_OPEN_MIN_ET && totalMin < closeMin) {
      covered.add(totalMin);
    }
  }

  // With no minute, as on a date with no session, Math.min is Infinity and the
  // first test fails.
  return (
    Math.min(...covered) <= CASH_OPEN_MIN_ET + MAX_LATE_START_MINUTES &&
    Math.max(...covered) >= closeMin - TOLERANCE_MINUTES &&
    covered.size >= sessionMinutes / 2
  );
}

/**
 * Count the readings whose IV rose by ALERT_THRESHOLDS.IV_JUMP_MIN or more
 * from the reading five rows before (about five minutes when none is missing),
 * unless the stored price moved IV_PRICE_MAX_MOVE or more. The price stored in
 * `spx_price` is SPY's, not SPX's, so that is about ten times as many SPX
 * points. One jump that holds counts about five times.
 *
 * Comparing by rows, not by the clock, is deliberate, not a bug (owner,
 * 2027-01-01). By the clock no stored IV day changes, and the put/call count
 * was less accurate on days with missing readings. Spec:
 * docs/superpowers/specs/2027-01-01-spike-count-clock-design.md
 */
function countIvSpikes(rows: IvRow[]): number {
  let count = 0;

  for (let i = 5; i < rows.length; i++) {
    const current = num(rows[i]!.volatility);
    const prev = num(rows[i - 5]!.volatility);
    if (current == null || prev == null) continue;

    const ivDelta = current - prev;
    if (ivDelta < ALERT_THRESHOLDS.IV_JUMP_MIN) continue;

    // Check the price didn't move much (informed positioning, not reaction).
    // `spx_price` holds SPY's price, so this is SPY dollars, not SPX points.
    const curPrice = num(rows[i]!.spx_price);
    const prevPrice = num(rows[i - 5]!.spx_price);
    if (
      curPrice != null &&
      prevPrice != null &&
      Math.abs(curPrice - prevPrice) >= ALERT_THRESHOLDS.IV_PRICE_MAX_MOVE
    ) {
      continue;
    }

    count++;
  }

  return count;
}

/**
 * Comparing by rows is deliberate, not a bug (owner, 2027-01-01): comparing by
 * the clock was measured to be less accurate on days with missing readings.
 * docs/superpowers/specs/2027-01-01-spike-count-clock-design.md
 */
function countRatioSpikes(rows: RatioRow[]): number {
  if (rows.length < 6) return 0;
  let count = 0;

  for (let i = 5; i < rows.length; i++) {
    const current = num(rows[i]!.ratio);
    const prev = num(rows[i - 5]!.ratio);
    if (current == null || prev == null) continue;

    if (Math.abs(current - prev) >= ALERT_THRESHOLDS.RATIO_DELTA_MIN) {
      count++;
    }
  }

  return count;
}

// ── PCR as of 10:00 CT ─────────────────────────────────────

/**
 * The fewest readings with a ratio, by the cut, that the `_10ct` PCR values
 * need. Below it the day's morning has too little flow to say anything.
 */
export const MIN_PCR_ROWS_10CT = 30;

export interface Pcr10ct {
  /** The day's first ratio by the cut. Not held back by the count. */
  pcr_open: number | null;
  pcr_max_10ct: number | null;
  pcr_min_10ct: number | null;
  pcr_range_10ct: number | null;
  pcr_spike_count_10ct: number | null;
}

/**
 * The PCR features from the readings known at `cutMs`: the open, and the max,
 * min, range and spike count over the readings by the cut. Raw numbers: the
 * caller fits them to their columns.
 *
 * A reading AT the cut counts (`<=`). `timestamp` is read with `new Date`
 * whether it is a Date, as Neon returns it, or ISO text, and compared in
 * milliseconds: the reading is the write time, with milliseconds.
 *
 * The spike count runs over the cut readings with their null ratios, as the
 * end-of-day count does: it compares reading i with reading i - 5, so dropping
 * the nulls first would shift the pairs. The other values use the readings
 * that have a ratio, and the four `_10ct` ones are null below
 * `MIN_PCR_ROWS_10CT` of them.
 */
export function pcrFeaturesAt10ct(
  rows: readonly RatioRow[],
  cutMs: number,
): Pcr10ct {
  // Sorted here, not trusted to the caller's query: the open is the first
  // reading, and the spike pairs are 5 apart in time order. A reading whose
  // timestamp does not parse is NaN, and no cut keeps it.
  const cut = rows
    .map((row) => ({ row, ms: new Date(row.timestamp).getTime() }))
    .filter(({ ms }) => ms <= cutMs)
    .sort((a, b) => a.ms - b.ms)
    .map(({ row }) => row);
  const ratios = cut
    .map((row) => num(row.ratio))
    .filter((v): v is number => v != null);
  const pcr_open = ratios[0] ?? null;

  if (ratios.length < MIN_PCR_ROWS_10CT) {
    return {
      pcr_open,
      pcr_max_10ct: null,
      pcr_min_10ct: null,
      pcr_range_10ct: null,
      pcr_spike_count_10ct: null,
    };
  }

  const max = Math.max(...ratios);
  const min = Math.min(...ratios);
  return {
    pcr_open,
    pcr_max_10ct: max,
    pcr_min_10ct: min,
    pcr_range_10ct: max - min,
    pcr_spike_count_10ct: countRatioSpikes(cut),
  };
}

// ── Main ───────────────────────────────────────────────────

/**
 * Sets the IV and PCR features of `dateStr` on `features`.
 *
 * The IV features count only readings from the cash open on (08:30 CT): one
 * stamped before it is not the day's.
 *
 * `iv_max`, `iv_range`, `iv_crush_rate` and `iv_spike_count` speak for the
 * whole day, so they are left unset unless the readings with a volatility cover
 * the session (`coversSession`). Unset is not cleared: the upsert keeps a
 * stored value.
 *
 * `morningReadOk` is false when a read failed, the iv_monitor one or the
 * flow_ratio_monitor one: that read's columns are left unset, Sentry has the
 * error, and the cron reports the date `partial` instead of `success`. The
 * other read's columns are still computed, and the date is still written with
 * the rest of its features.
 */
export async function engineerMonitorFeatures(
  sql: NeonQueryFunction<false, false>,
  dateStr: string,
  features: FeatureRow,
): Promise<{ morningReadOk: boolean }> {
  // A failed read of either table clears this and falls through: the other
  // group, and any group added below, still runs, and the function returns the
  // flag once at the end.
  let morningReadOk = true;

  // ── IV monitor features ────────────────────────────────
  // The open the read starts at. The helper reads no calendar: a date with no
  // session still gets its 9:30 ET, and a date it cannot parse gets null, which
  // no reading passes.
  const openIso = getETMarketOpenUtcIso(dateStr);
  // Stays empty when the read fails. Every iv_* column set here is computed
  // from these rows, so none is set.
  let ivRows: IvRow[] = [];
  try {
    ivRows = (await sql`
      SELECT timestamp, volatility, spx_price
      FROM iv_monitor
      WHERE date = ${dateStr} AND timestamp >= ${openIso}
      ORDER BY timestamp ASC
    `) as IvRow[];
  } catch (err) {
    reportFailedMorningRead(
      'iv_monitor',
      err,
      dateStr,
      'build-features: IV monitor read failed, the iv columns are left unset',
    );
    morningReadOk = false;
  }

  if (ivRows.length > 0) {
    const vols = ivRows
      .map((r) => num(r.volatility))
      .filter((v): v is number => v != null);

    if (vols.length > 0) features.iv_open = vols[0]!;

    // IV at T2 checkpoint (10:30 AM = 630 min). A tuple index, so `tsc` fails
    // if CHECKPOINTS loses it; build-features-types.test.ts pins the labels.
    const t2Row = findNearest(ivRows, CHECKPOINTS[1].minutes, dateStr);
    features.iv_at_t2 = t2Row ? num(t2Row.volatility) : null;

    // The values over the whole day.
    const withVol = ivRows.filter((r) => num(r.volatility) != null);
    if (coversSession(withVol, dateStr)) {
      features.iv_max = Math.max(...vols);
      features.iv_range = Math.max(...vols) - Math.min(...vols);

      // IV crush rate: change from 2:30 PM ET (minute 870 of the ET day) to the
      // last stored reading
      const crushStart = findNearest(ivRows, 870, dateStr);
      const lastIv = ivRows.at(-1);
      if (crushStart && lastIv) {
        const startVol = num(crushStart.volatility);
        const endVol = num(lastIv.volatility);
        features.iv_crush_rate =
          startVol != null && endVol != null ? endVol - startVol : null;
      }

      // IV spike count
      features.iv_spike_count = countIvSpikes(ivRows);
    }
  }

  // ── Flow ratio monitor features ────────────────────────
  // Never null: a date with no 10:00 CT instant throws here, before the read,
  // and fails the date, rather than cutting at 1970.
  const cutMs = cutAt10ct(dateStr).getTime();

  // Stays empty when the read fails. Every pcr_* column is computed from these
  // rows, the end-of-day ones too, so none is set.
  let ratioRows: RatioRow[] = [];
  try {
    ratioRows = (await sql`
      SELECT timestamp, ratio
      FROM flow_ratio_monitor
      WHERE date = ${dateStr}
      ORDER BY timestamp ASC
    `) as RatioRow[];
  } catch (err) {
    reportFailedMorningRead(
      'pcr',
      err,
      dateStr,
      'build-features: PCR read failed, the pcr columns are left unset',
    );
    morningReadOk = false;
  }

  if (ratioRows.length > 0) {
    const ratios = ratioRows
      .map((r) => num(r.ratio))
      .filter((v): v is number => v != null);

    // pcr_open is the first reading by the cut, so a day whose first reading
    // comes after 10:00 CT has none. It is an existing DECIMAL(8,4) column
    // (migration #26), not one of the 23 that `setFitted` knows.
    const pcr = pcrFeaturesAt10ct(ratioRows, cutMs);
    features.pcr_open = fitDecimal(pcr.pcr_open, 8, 4);
    if (pcr.pcr_open != null && features.pcr_open == null) {
      // The text and fields of setFitted's log. One call, one date: this runs
      // once per date, so it logs once per date and run.
      logger.warn(
        { date: dateStr, column: 'pcr_open', value: pcr.pcr_open },
        'feature value does not fit its column',
      );
    }
    setFitted(features, 'pcr_max_10ct', pcr.pcr_max_10ct, dateStr);
    setFitted(features, 'pcr_min_10ct', pcr.pcr_min_10ct, dateStr);
    setFitted(features, 'pcr_range_10ct', pcr.pcr_range_10ct, dateStr);
    setFitted(
      features,
      'pcr_spike_count_10ct',
      pcr.pcr_spike_count_10ct,
      dateStr,
    );

    // The end-of-day extremes keep the whole day.
    if (ratios.length > 0) {
      features.pcr_max = Math.max(...ratios);
      features.pcr_min = Math.min(...ratios);
      features.pcr_range = Math.max(...ratios) - Math.min(...ratios);
    }

    // PCR trend T1→T2 (CHECKPOINTS[0] and [1], pinned by label in
    // build-features-types.test.ts)
    const t1Row = findNearest(ratioRows, CHECKPOINTS[0].minutes, dateStr);
    const t2Row = findNearest(ratioRows, CHECKPOINTS[1].minutes, dateStr);
    if (t1Row && t2Row) {
      const r1 = num(t1Row.ratio);
      const r2 = num(t2Row.ratio);
      features.pcr_trend_t1_t2 = r1 != null && r2 != null ? r2 - r1 : null;
    }

    // PCR spike count
    features.pcr_spike_count = countRatioSpikes(ratioRows);
  }

  return { morningReadOk };
}
