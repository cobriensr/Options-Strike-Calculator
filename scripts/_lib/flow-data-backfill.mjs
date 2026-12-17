/**
 * What the three flow_data REST backfills share. Each fills `flow_data` for a
 * range of finished ET days, one UW GET per source and day:
 *
 *   MARKET_TIDE  scripts/backfill-local.mjs      market_tide, market_tide_otm
 *   ETF_TIDE     scripts/backfill-etf-tide.mjs   spy_etf_tide, qqq_etf_tide
 *   NET_FLOW     scripts/backfill-netflow.mjs    spx_flow, spy_flow, qqq_flow
 *                                                (spy_flow and qqq_flow only
 *                                                before WS_ROLLUP_CUTOVER)
 *
 * Each is a spec: the items a day fans out over, the UW URL for an item, the
 * script's User-Agent, and `toRows`, which maps UW's answer to flow_data rows
 * the way the live crons do (fetch-flow.ts, fetch-net-flow.ts, and
 * fetch-etf-tide.ts through api/_lib/closed-buckets.ts; see the ETF_TIDE note
 * below). The CLI, the day loop and the failure bookkeeping are
 * backfill-cli.mjs's; the UW GET is uw-day-fetch.mjs's. What is here is the
 * flow_data part: the row mapping, the table's key, the day worker and the
 * script runner.
 *
 * Writes are DO NOTHING, like the live market-tide and net-flow crons: the
 * 07-22 partial day keeps the rows the live crons wrote that morning, and
 * fills in the rest. The ETF tide rows it inserts are also appended to
 * flow_data_revisions in the same statement, under "backfill-etf-tide" (spec
 * P0.8, loggedFlowDataTarget); market tide and net flow are first-write-wins
 * sources outside the log.
 *
 * NET_FLOW and the uw-stream rollup: the rollup writes spy_flow and qqq_flow
 * from websocket ticks on and after WS_ROLLUP_CUTOVER, so for such a date
 * processFlowDay leaves those two items out (a log line, no UW request,
 * counted as `fenced`) and only SPX is fetched. Earlier dates are backfilled
 * as before.
 *
 * ETF_TIDE: toEtfTideRows applies the live fetch-etf-tide cron's rule
 * (closedBucketsOf in api/_lib/closed-buckets.ts), so a refill of history
 * writes the same keys and values the cron writes (spec P2.1,
 * docs/superpowers/specs/live-data-integrity-2026-11-06.md; owner decision D2,
 * 2026-12-16: the window-END label; plan
 * docs/superpowers/plans/2026-12-16-etf-tide-history-repair.md, Phase A):
 *   - only the session's rows count: 09:30 ET up to the close (16:00 ET, or
 *     13:00 ET on an early-close day);
 *   - a bucket's value is its LAST minute's, and a bucket gets a row only if
 *     that minute is there and usable. An earlier minute is never put in its
 *     place, and the bucket is listed in the `missingBuckets` the mapping
 *     returns;
 *   - the row is stamped at the bucket END: the 09:30-09:35 bucket at 09:35,
 *     the last regular one at 16:00, the last half-day one at 13:00.
 * Days dated on or before 2026-11-06 still hold ETF tide rows written under
 * window-START labels, which DO NOTHING would keep: they wait for the delete
 * in Phase C of the plan, and a protected day on its list is never refilled
 * (see the header of scripts/backfill-etf-tide.mjs). Days from 2026-11-09 on
 * already use the END label.
 * The writes stay DO NOTHING, logged to flow_data_revisions. The zero_dte_index
 * and zero_dte_greek_flow backfills (the two inline scripts that use
 * sampleFiveMinuteRows) still stamp the window START: they stay held, see the
 * DO NOT RUN notes in those scripts.
 *
 * Plan: docs/superpowers/plans/2026-11-05-summer-gap-phase3-retrofits.md (P3.2).
 */

import { neon } from '@neondatabase/serverless';

import { MARKET_MINUTES } from '../../api/_lib/constants.ts';
import {
  CASH_OPEN_MIN_ET,
  getMarketCloseHourET,
} from '../../src/data/marketHours.ts';
import {
  etWallClockToUtcIso,
  getETDateStr,
  getETTotalMinutes,
} from '../../src/utils/timezone.ts';
import {
  DayFailure,
  EXIT_BAD_ARGS,
  EXIT_FAILED,
  EXIT_GUARD_STOP,
  UW_REQUESTS_PER_MINUTE,
  createRequestThrottle,
  marketHoursRefusal,
  planRangeDays,
  redact,
  runDayItems,
  runDays,
  storeRows,
  summarizeItemRun,
} from './backfill-cli.mjs';
import { UW_BASE, fetchUwDayRows } from './uw-day-fetch.mjs';

// ── The table ──────────────────────────────────────────────

/**
 * Where every row goes: flow_data, UNIQUE (date, timestamp, source) from
 * migration #4 in api/_lib/db-migrations.ts (a test reads the migration, so a
 * different key there fails it). `id` is the SERIAL key storeRows counts.
 */
export const FLOW_DATA_TARGET = {
  table: 'flow_data',
  columns: ['date', 'timestamp', 'source', 'ncp', 'npp', 'net_volume'],
  conflictTarget: '(date, timestamp, source)',
};

/**
 * FLOW_DATA_TARGET for a script that writes one of the sources in the revision
 * log (spy_etf_tide, qqq_etf_tide, zero_dte_index, zero_dte_greek_flow; spec
 * P0.8): every row it inserts is appended to flow_data_revisions in the same
 * statement, under `writer` (the script's name), as a first-seen row. The
 * script stays DO NOTHING, so it can only add rows. The first-write-wins
 * sources (market tide, net flow) are not in the log and use FLOW_DATA_TARGET.
 */
export function loggedFlowDataTarget(writer) {
  return {
    ...FLOW_DATA_TARGET,
    revisionLog: { table: 'flow_data_revisions', writer },
  };
}

// ── Row mapping ────────────────────────────────────────────

const FIVE_MIN_MS = 300_000;
const MINUTE_MS = 60_000;

/**
 * The 5-minute rows of one day's UW ticks, for the two older scripts that
 * sample a minute series themselves (backfill-zero-dte-flow.mjs,
 * backfill-greek-flow.mjs): the last tick of each 5-minute window, in the order
 * the windows first appear, stamped at the window START (their convention,
 * which the live crons no longer use; see the DO NOT RUN notes in those
 * scripts). `valueOf(tick)` gives `{ ncp, npp, net_volume }` as UW sent them;
 * the database coerces the strings. A tick whose timestamp does not parse
 * throws a RangeError, which ends the run.
 */
export function sampleFiveMinuteRows(ticks, { date, source, valueOf }) {
  const sampled = new Map();
  for (const tick of ticks) {
    const start =
      Math.floor(Date.parse(tick.timestamp) / FIVE_MIN_MS) * FIVE_MIN_MS;
    sampled.set(new Date(start).toISOString(), tick);
  }
  return [...sampled].map(([timestamp, tick]) => ({
    date,
    timestamp,
    source,
    ...valueOf(tick),
  }));
}

/**
 * Sample one day's ticks and store them with ONE statement (storeRows chunks at
 * 500 rows; a day is about 78), logged to flow_data_revisions under `writer`.
 * Returns `{ stored, sampled }`. A failed insert (including a failed log
 * insert, which fails the whole statement) is printed, counted in
 * `totals.failed` and returns stored 0: the script must exit non-zero when
 * `totals.failed` is above 0 (R4), so an insert error can never read as a clean
 * run with "Newly stored: 0".
 */
export async function storeSampledDay(
  sql,
  ticks,
  { date, source, writer, valueOf, totals },
) {
  const rows = sampleFiveMinuteRows(ticks, { date, source, valueOf });
  if (rows.length === 0) return { stored: 0, sampled: 0 };
  try {
    const stored = await storeRows(sql, loggedFlowDataTarget(writer), rows, {
      dryRun: false,
    });
    return { stored, sampled: rows.length };
  } catch (err) {
    console.warn(`  Insert error: ${err.message}`);
    totals.failed++;
    return { stored: 0, sampled: rows.length };
  }
}

/**
 * flow_data's column ranges (migrations #4 and #48): net_volume is INTEGER;
 * ncp and npp are DECIMAL(14,2), 12 digits before the point, so 100 times the
 * value rounded to a cent is at most 99_999_999_999_999. A value outside its
 * range makes Postgres reject the whole multi-row INSERT.
 */
const INT4_MIN = -2_147_483_648;
const INT4_MAX = 2_147_483_647;
const DECIMAL_14_2_MAX_CENTS = 99_999_999_999_999;

const fitsInteger = (n) => n >= INT4_MIN && n <= INT4_MAX;
const fitsDecimal = (n) =>
  Math.round(Math.abs(n) * 100) <= DECIMAL_14_2_MAX_CENTS;

/**
 * How many rows an item needs before "every premium is zero" fails the day.
 * The live crons' own floor: checkDataQuality's `minRows` is 10 (it alerts
 * above 10, this fails at 10).
 */
const ALL_ZERO_MIN_ROWS = 10;

/** A finite number from a number or a numeric string (UW sends decimals as strings), else null. */
function numberOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** The start of the 5-minute window holding `ms`, as epoch ms. */
const windowStart = (ms) => Math.floor(ms / FIVE_MIN_MS) * FIVE_MIN_MS;

/** True when the instant `ms` falls on ET calendar day `date`. */
const isOnEtDay = (ms, date) => getETDateStr(new Date(ms)) === date;

function flowRow(date, ms, source, ncp, npp, netVolume) {
  return {
    date,
    timestamp: new Date(ms).toISOString(),
    source,
    ncp,
    npp,
    net_volume: netVolume,
  };
}

/**
 * One market-tide or ETF-tide row as numbers: `{ ms, ncp, npp, netVolume }`, or
 * null when it can't be stored as it is. The premiums must be numbers (the
 * old etf script and, before the live-data-integrity P0.1 fix, the live ETF
 * cron turned a bad one into a 0, which was then stored as data).
 * `net_volume` may be absent, which is stored as NULL (the live closed-bucket
 * writer stores NULL too; before the P0.1 fix the ETF cron stored 0; the
 * readers print a NULL as N/A); a volume that is
 * there must be a whole number inside the INTEGER column's range, and the
 * premiums must fit DECIMAL(14,2), or the row is left out and counted instead
 * of failing the whole INSERT. UW sends tide values already added up, so one
 * bad value spoils only its own row. api/_lib/closed-buckets.ts has the same
 * rule (its tideValues).
 */
function tideValues(row) {
  const ms = Date.parse(row.timestamp);
  const ncp = numberOf(row.net_call_premium);
  const npp = numberOf(row.net_put_premium);
  if (!Number.isFinite(ms) || ncp === null || npp === null) return null;
  if (!fitsDecimal(ncp) || !fitsDecimal(npp)) return null;
  let netVolume = null;
  if (row.net_volume != null) {
    netVolume = numberOf(row.net_volume);
    if (
      netVolume === null ||
      !Number.isSafeInteger(netVolume) ||
      !fitsInteger(netVolume)
    ) {
      return null;
    }
  }
  return { ms, ncp, npp, netVolume };
}

/** The usable tide rows for ET day `date`, oldest first, and how many were not. */
function usableTideRows(date, uwRows) {
  const usable = [];
  let dropped = 0;
  for (const row of uwRows) {
    const values = tideValues(row);
    if (values === null || !isOnEtDay(values.ms, date)) {
      dropped++;
    } else {
      usable.push(values);
    }
  }
  usable.sort((a, b) => a.ms - b.ms);
  return { usable, dropped };
}

/**
 * UW market-tide rows (interval_5m, already one per 5 minutes) → flow_data
 * rows, as fetch-flow.ts stores them: the timestamp as UW sends it (not moved
 * onto a boundary, so a live row of the same minute is skipped by ON CONFLICT),
 * the premiums as numbers. `date` is the ET day asked for. `{ rows, dropped }`:
 * `dropped` counts the UW rows left out, for another ET day, a bad value, an
 * unparseable timestamp, or a minute already taken (the first one stays, as
 * DO NOTHING keeps it).
 */
export function toMarketTideRows(date, source, uwRows) {
  const { usable, dropped: unusable } = usableTideRows(date, uwRows);
  const byMs = new Map();
  for (const values of usable) {
    if (!byMs.has(values.ms)) byMs.set(values.ms, values);
  }
  const rows = [...byMs.values()].map((v) =>
    flowRow(date, v.ms, source, v.ncp, v.npp, v.netVolume),
  );
  return { rows, dropped: unusable + usable.length - byMs.size };
}

/**
 * ET minute of day the session ends at on ET day `date`: 16:00, or 13:00 on an
 * early-close day. A closed day gets the regular 16:00, as the live writer's
 * sessionCloseMinutes (api/_lib/closed-buckets.ts) does.
 */
function sessionCloseMinutes(date) {
  const closeHour = getMarketCloseHourET(date);
  return closeHour === null ? MARKET_MINUTES.CLOSE : closeHour * 60;
}

/**
 * True when the instant `ms` (NaN when a timestamp did not parse) is on ET day
 * `date`, at or after 09:30 ET and before the ET minute `closeMinutes`.
 */
function isInSession(ms, date, closeMinutes) {
  if (!Number.isFinite(ms) || !isOnEtDay(ms, date)) return false;
  const minutes = getETTotalMinutes(new Date(ms));
  return minutes >= CASH_OPEN_MIN_ET && minutes < closeMinutes;
}

/**
 * UW ETF-tide rows (one a minute, cumulative) → flow_data rows, by the rule of
 * the live fetch-etf-tide cron (closedBucketsOf in api/_lib/closed-buckets.ts,
 * re-implemented here: that file's relative `.js` imports do not resolve under
 * plain node, which runs the script). A test holds the two to the same keys and
 * values. For the finished ET day `date`:
 *   - a UW row counts only if its own timestamp parses, falls on `date`, and
 *     is at or after 09:30 ET and before the session close (16:00 ET, or 13:00
 *     ET on an early-close day);
 *   - the rows are put in time order, and the LATEST row of each epoch-aligned
 *     5-minute bucket is the bucket's (ET offsets are whole hours), whatever
 *     order UW sent them in and before any value check;
 *   - the bucket gets a row only if that row IS the bucket's last minute and
 *     its values are usable (tideValues). An earlier minute is never put in
 *     its place: the last minute may only be late, or never come;
 *   - the row is stamped at the bucket END: the 09:30-09:35 bucket at 09:35,
 *     the last regular one at 16:00, the last half-day one at 13:00.
 *
 * `{ rows, dropped, missingBuckets }`, rows oldest first. `dropped` counts the
 * UW rows left out as unusable (a timestamp that does not parse, a bad value in
 * any minute) or outside the session (another ET day, before 09:30 ET, at or
 * after the close). A usable minute that is not its bucket's last collapses
 * into the bucket's row, or into nothing when the bucket gets none, and is
 * counted nowhere. `missingBuckets` is the END-label ISO timestamp, oldest
 * first, of every bucket of the session grid [09:30, close) that got no row: no
 * UW rows in it, its last minute absent, or its last minute unusable. A full
 * regular day gives `[]` and 78 rows; no UW rows at all give 78 missing
 * buckets (42 on an early-close day).
 *
 * Throws on a `date` that is not an ET calendar date.
 */
export function toEtfTideRows(date, source, uwRows) {
  const closeMinutes = sessionCloseMinutes(date);
  const openIso = etWallClockToUtcIso(date, CASH_OPEN_MIN_ET);
  const closeIso = etWallClockToUtcIso(date, closeMinutes);
  if (openIso === null || closeIso === null) {
    throw new Error(`toEtfTideRows: malformed ET date "${date}"`);
  }

  let dropped = 0;
  const session = [];
  for (const row of uwRows) {
    const ms = Date.parse(row.timestamp);
    if (!isInSession(ms, date, closeMinutes)) {
      dropped++;
      continue;
    }
    const values = tideValues(row);
    if (values === null) dropped++;
    session.push({ ms, values });
  }
  session.sort((a, b) => a.ms - b.ms);

  const lastOfBucket = new Map();
  for (const entry of session) lastOfBucket.set(windowStart(entry.ms), entry);

  const rows = [];
  const missingBuckets = [];
  const closeMs = Date.parse(closeIso);
  for (let start = Date.parse(openIso); start < closeMs; start += FIVE_MIN_MS) {
    const end = start + FIVE_MIN_MS;
    const last = lastOfBucket.get(start);
    const values =
      last !== undefined && last.ms >= end - MINUTE_MS ? last.values : null;
    if (values === null) {
      missingBuckets.push(new Date(end).toISOString());
    } else {
      rows.push(
        flowRow(date, end, source, values.ncp, values.npp, values.netVolume),
      );
    }
  }
  return { rows, dropped, missingBuckets };
}

/**
 * Throw if a running net-flow total no longer fits the column it will be stored
 * in. `totals` are the running ncp, npp and net call and put volumes after the
 * tick at `ms`. The message names the source, the date, the column, the value
 * and that minute, which is the first one past the end.
 */
function assertTotalsFit(source, date, ms, totals) {
  const { ncp, npp, callVolume, putVolume } = totals;
  const netVolume = callVolume + putVolume;
  const bad =
    (!fitsDecimal(ncp) && ['ncp', ncp, 'DECIMAL(14,2)']) ||
    (!fitsDecimal(npp) && ['npp', npp, 'DECIMAL(14,2)']) ||
    (!fitsInteger(netVolume) && ['net_volume', netVolume, 'INTEGER']);
  if (!bad) return;
  const [column, value, type] = bad;
  throw new DayFailure(
    'malformed',
    `${source} for ${date}: the running ${column} is ${value} at ` +
      `${new Date(ms).toISOString()}, outside the ${type} column; one corrupt ` +
      'tick moves every later total, so nothing is stored for it',
  );
}

/**
 * UW net-prem-ticks (the change in net premium and volume for each minute) →
 * flow_data rows, as fetch-net-flow.ts stores them: the ticks added up in time
 * order, the running total kept at the last tick of each 5-minute window,
 * stamped at the window start. `net_volume` is the running net call volume plus
 * net put volume. The ticks are put in time order first (UW does not promise
 * one, and a running sum depends on it).
 *
 * A tick for another ET day, or with a timestamp that doesn't parse, is left
 * out before anything is added up. A tick whose premium isn't a number stays
 * in the sums with that premium as 0 and its volumes, which is what the live
 * cron's `|| 0` does: its volumes are part of every later row's net_volume,
 * so leaving the whole tick out would shift them all. Both kinds are counted
 * in `dropped` (a tick that is only partly used is counted too). A volume
 * that is missing counts as 0.
 *
 * The running totals are this function's own sums, so one corrupt tick moves
 * every later total, and dropping rows one by one would quietly strip the rest
 * of the day. If a running ncp, npp or net_volume leaves its column's range
 * (see fitsDecimal and fitsInteger), it throws a `malformed` DayFailure naming
 * the source, the date, the column and the first minute, and nothing is
 * stored for the item. `{ rows, dropped }`.
 */
export function toNetFlowRows(date, source, ticks) {
  const usable = [];
  let dropped = 0;
  for (const tick of ticks) {
    const ms = Date.parse(tick.tape_time);
    if (!Number.isFinite(ms) || !isOnEtDay(ms, date)) {
      dropped++;
      continue;
    }
    const ncp = numberOf(tick.net_call_premium);
    const npp = numberOf(tick.net_put_premium);
    if (ncp === null || npp === null) dropped++;
    usable.push({
      ms,
      ncp: ncp ?? 0,
      npp: npp ?? 0,
      callVolume: numberOf(tick.net_call_volume) ?? 0,
      putVolume: numberOf(tick.net_put_volume) ?? 0,
    });
  }
  usable.sort((a, b) => a.ms - b.ms);

  let ncp = 0;
  let npp = 0;
  let callVolume = 0;
  let putVolume = 0;
  const byWindow = new Map();
  for (const tick of usable) {
    ncp += tick.ncp;
    npp += tick.npp;
    callVolume += tick.callVolume;
    putVolume += tick.putVolume;
    assertTotalsFit(source, date, tick.ms, { ncp, npp, callVolume, putVolume });
    byWindow.set(
      windowStart(tick.ms),
      flowRow(
        date,
        windowStart(tick.ms),
        source,
        ncp,
        npp,
        callVolume + putVolume,
      ),
    );
  }
  return { rows: [...byWindow.values()], dropped };
}

// ── The three scripts ──────────────────────────────────────

/**
 * What a script is: `items` the day fans out over (strings, so a failure names
 * one), `urlFor(item, date)`, `sourceOf(item)` the flow_data source, the UW
 * `rowField` that must be a string on every row (`rowLabel` names a row in the
 * error), `toRows(date, source, uwRows)`, and `itemLabel` for "k of n sources
 * failed". `userAgent` is explicit and the script's own: UW turns away some
 * default client UAs (Python-urllib).
 */

export const MARKET_TIDE = {
  title: 'flow_data market tide (market_tide, market_tide_otm)',
  userAgent: 'strike-calculator-market-tide-backfill (node)',
  items: ['market_tide', 'market_tide_otm'],
  itemLabel: 'sources',
  rowField: 'timestamp',
  rowLabel: 'tide row',
  urlFor(source, date) {
    const params = new URLSearchParams({ date, interval_5m: 'true' });
    if (source === 'market_tide_otm') params.set('otm_only', 'true');
    return `${UW_BASE}/market/market-tide?${params}`;
  },
  sourceOf: (source) => source,
  toRows: toMarketTideRows,
};

export const ETF_TIDE = {
  title: 'flow_data ETF tide (spy_etf_tide, qqq_etf_tide)',
  userAgent: 'strike-calculator-etf-tide-backfill (node)',
  items: ['SPY', 'QQQ'],
  itemLabel: 'tickers',
  // spy_etf_tide and qqq_etf_tide are in the revision log (spec P0.8).
  revisionWriter: 'backfill-etf-tide',
  rowField: 'timestamp',
  rowLabel: 'tide row',
  urlFor: (ticker, date) => `${UW_BASE}/market/${ticker}/etf-tide?date=${date}`,
  sourceOf: (ticker) => `${ticker.toLowerCase()}_etf_tide`,
  toRows: toEtfTideRows,
};

export const NET_FLOW = {
  title: 'flow_data net flow (spx_flow, spy_flow, qqq_flow)',
  userAgent: 'strike-calculator-netflow-backfill (node)',
  items: ['SPX', 'SPY', 'QQQ'],
  itemLabel: 'tickers',
  rowField: 'tape_time',
  rowLabel: 'tick',
  urlFor: (ticker, date) =>
    `${UW_BASE}/stock/${ticker}/net-prem-ticks?date=${date}`,
  sourceOf: (ticker) => `${ticker.toLowerCase()}_flow`,
  toRows: toNetFlowRows,
};

// ── The uw-stream rollup cutover ───────────────────────────

/**
 * The first ET trading date each flow_data source belongs to the uw-stream
 * rollup, which writes it from websocket ticks. From that date on a REST
 * backfill must not refetch the source: it would put a second writer's rows
 * beside the rollup's, or ahead of them (DO NOTHING keeps whichever lands
 * first). Before it the REST rows are the only ones, so the backfill still
 * fills them. `processFlowDay` leaves out an item whose source has a date
 * here and whose backfill date is on or after it. Task 11 of
 * docs/superpowers/plans/2026-12-13-retire-ws-duplicated-crons.md adds
 * spx_flow.
 */
export const WS_ROLLUP_CUTOVER = Object.freeze({
  // 2026-12-16 is the first session after the planned push on the evening
  // of 2026-12-15.
  spy_flow: '2026-12-16',
  qqq_flow: '2026-12-16',
});

// ── Flags ──────────────────────────────────────────────────

/**
 * Parse the flags and pick the days to fill (planRangeDays). Throws a message
 * naming the problem; the scripts exit 2 on it.
 *
 * There is no lookback default and no positional day count or ticker list any
 * more: the old `N` counted weekdays back from today, holidays and the
 * unfinished day included, and so could not target a gap. To fill one source,
 * run all of them: the writes are DO NOTHING.
 */
export function planFlowDays(argv) {
  return planRangeDays(
    argv,
    'the flow_data backfills have no default window ' +
      '(the old N-day lookback could not target a gap)',
  );
}

// ── Day worker ─────────────────────────────────────────────

/**
 * What a day worker needs, from the script:
 *   apiKey       the UW key
 *   sql          a Neon `sql` (null on a dry run)
 *   dryRun       fetch and map, write nothing
 *   waitForSlot  the UW throttle (createRequestThrottle)
 */

/**
 * Fail an item whose answer looks like UW's mistake, not a quiet day. Without
 * this the day reads as healthy and DO NOTHING keeps the bad outcome for good:
 *   - UW sent rows and none is usable for `date`. Two causes: it ignored
 *     `?date=` and answered another ET day (kept 0, dropped N, exit 0); or, for
 *     ETF tide, it sent session rows but no 5-minute bucket has its last minute
 *     present and usable (toEtfTideRows: kept 0, and `dropped` may be 0, since
 *     the rows themselves were fine);
 *   - ALL_ZERO_MIN_ROWS or more rows and every premium is zero (the live cron
 *     alerts on this too; a finished session never has it).
 * Both are `malformed`: nothing is written for the item, and the day is re-run
 * once UW answers properly.
 */
function assertUsable(uwRows, rows, source, date) {
  if (uwRows.length > 0 && rows.length === 0) {
    throw new DayFailure(
      'malformed',
      `UW sent ${uwRows.length} rows for ${source}, none usable for ${date}`,
    );
  }
  if (
    rows.length >= ALL_ZERO_MIN_ROWS &&
    rows.every((row) => row.ncp === 0 && row.npp === 0)
  ) {
    throw new DayFailure(
      'malformed',
      `${source} for ${date}: ${rows.length} rows and every premium is zero`,
    );
  }
}

/** The flow_data target a spec writes: logged when the spec names a writer. */
function targetOf(spec) {
  return spec.revisionWriter === undefined
    ? FLOW_DATA_TARGET
    : loggedFlowDataTarget(spec.revisionWriter);
}

async function ingestItem(item, date, spec, ctx) {
  const outcome = await fetchUwDayRows(spec.urlFor(item, date), ctx.apiKey, {
    rowField: spec.rowField,
    rowLabel: spec.rowLabel,
    userAgent: spec.userAgent,
    waitForSlot: ctx.waitForSlot,
  });
  if (outcome.kind === 'error') return outcome;
  const uwRows = outcome.kind === 'ok' ? outcome.rows : [];
  const source = spec.sourceOf(item);
  const { rows, dropped } = spec.toRows(date, source, uwRows);
  assertUsable(uwRows, rows, source, date);
  const stored = await storeRows(ctx.sql, targetOf(spec), rows, ctx);
  return {
    fetched: uwRows.length,
    stored,
    kept: rows.length,
    dropped,
    emptyItems: uwRows.length === 0 ? 1 : 0,
  };
}

/**
 * One day of flow_data for `spec`: each item fetched, mapped and written. A
 * runDays worker. Returns `{ fetched, stored, kept, dropped, emptyItems }`
 * summed over the items: `fetched` the rows UW sent, `kept` the flow_data rows
 * the mapping produced (the would-be count on a dry run), `stored` the rows the
 * database took (a live row of the same key is skipped), `dropped` the UW rows
 * left out as unusable (net flow: also the ticks whose premium counted as 0),
 * `emptyItems` how many items UW sent no rows for, and, only on a day with
 * one, `fenced` how many items the uw-stream rollup cutover skipped
 * (WS_ROLLUP_CUTOVER). A fenced item is left out before the fan-out: it is
 * logged and counted in `fenced` only, adds nothing to the other counts, and
 * is not one of the items a failure message counts ("1 of 1 tickers failed"
 * on a day where only SPX was fetched). One item failing doesn't
 * stop the others; the day then fails with the first failure's kind
 * (runDayItems), and a DB error is a `db` failure, never a warning. An item
 * whose rows are all unusable for the day, or all zero (assertUsable), fails
 * as `malformed` too, so it can't pass as a healthy day with kept 0.
 *
 * For the two sampled sources (ETF tide, net flow) the rows that are not
 * dropped collapse into the 5-minute rows, so `kept` is lower than
 * `fetched - dropped`. `emptyItems` is there because the other totals hide a
 * hole: with SPY empty and QQQ full, the day's counts look like a normal day
 * and SPY has no rows. It is not a failure (a wholly empty day isn't either);
 * summarizeItemRun lists the dates.
 */
export async function processFlowDay(date, ctx, spec) {
  const attempted = [];
  let fenced = 0;
  for (const item of spec.items) {
    const source = spec.sourceOf(item);
    const cutover = WS_ROLLUP_CUTOVER[source];
    if (cutover != null && date >= cutover) {
      // No UW request and no write: the rollup owns this source from `cutover`.
      console.log(
        `  skip ${source} ${date}: the uw-stream rollup writes it from ${cutover}`,
      );
      fenced++;
    } else {
      attempted.push(item);
    }
  }
  const totals = await runDayItems(
    attempted,
    (item) => ingestItem(item, date, spec, ctx),
    { label: spec.itemLabel },
  );
  return fenced === 0 ? totals : { ...totals, fenced };
}

// ── Script runner ──────────────────────────────────────────

/**
 * The body of a flow_data backfill script: flags (exit 2), the market-hours
 * refusal (exit 3), the env (exit 1), the run over the range, the printed
 * summary, and the exit code (0, 1, or 3 when the guard stopped the run
 * mid-way). Reads process.argv and process.env; the key and the database URL
 * are scrubbed from everything printed. A `--dry-run` needs no DATABASE_URL.
 * Anything unexpected after the env check (a bad connection string, a bug) is
 * printed as "backfill aborted" with exit code 1.
 */
export async function runFlowScript(spec) {
  let plan;
  try {
    plan = planFlowDays(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(EXIT_BAD_ARGS);
  }
  const { args, dates } = plan;

  const refusal = marketHoursRefusal(args);
  if (refusal) {
    console.error(refusal);
    process.exit(EXIT_GUARD_STOP);
  }

  const uwKey = process.env.UW_API_KEY;
  const databaseUrl = process.env.DATABASE_URL;
  if (!uwKey) {
    console.error('Missing UW_API_KEY (run with --env-file=.env.local)');
    process.exit(EXIT_FAILED);
  }
  if (!args.dryRun && !databaseUrl) {
    console.error('Missing DATABASE_URL (or pass --dry-run to skip writes)');
    process.exit(EXIT_FAILED);
  }

  const secrets = { uwKey, databaseUrl };
  const say = (line = '') => console.log(redact(line, secrets));

  say(
    `Backfilling ${spec.title}` + (args.dryRun ? ' (DRY RUN: no writes)' : ''),
  );
  say(
    `  ${dates.length} trading days, ${dates[0]} → ${dates.at(-1)}` +
      (args.limit == null ? '' : ` (--limit ${args.limit})`),
  );

  try {
    const ctx = {
      apiKey: uwKey,
      sql: args.dryRun ? null : neon(databaseUrl),
      dryRun: args.dryRun,
      waitForSlot: createRequestThrottle(UW_REQUESTS_PER_MINUTE),
    };
    const run = await runDays(
      dates,
      { allowMarketHours: args.allowMarketHours, secrets },
      (date) => processFlowDay(date, ctx, spec),
    );
    const report = summarizeItemRun(
      run,
      spec.items.length,
      spec.itemLabel,
      'rows',
    );
    say();
    for (const line of report.lines) say(line);
    if (args.dryRun) {
      say('(dry run: stored is 0 by design; kept is what would go in)');
    }
    process.exitCode = report.exitCode;
  } catch (err) {
    console.error(redact(`backfill aborted: ${err?.message ?? err}`, secrets));
    process.exitCode = EXIT_FAILED;
  }
}
