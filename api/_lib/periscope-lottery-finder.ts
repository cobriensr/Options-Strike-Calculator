/**
 * Detection logic for the Periscope-event-driven lottery alerts.
 *
 * Two entry points:
 *   - detectCallLottery(): runs Filter I (gamma panel, above-spot, deep_neg)
 *   - detectPutLottery():  runs Filter L (charm panel, below-spot)
 *
 * Both follow the same shape:
 *   1. Fetch the latest two Periscope slices for today's 0DTE expiry.
 *   2. Compute per-strike slice-over-slice deltas.
 *   3. Apply the v3 strict filter (see PERISCOPE_LOTTERY_THRESHOLDS).
 *   4. Augment each candidate with gex_target_features, market_snapshots,
 *      net_flow_per_ticker_history (QQQ for call lottery only) values. The GEX
 *      reading comes before the other lookups (readGexForCandidate): only on a
 *      slot whose GEX feed is current (checkGexReadingCurrent, once per slot),
 *      and only from a row a good ladder wrote.
 *   5. Return PeriscopeLotteryFire records ready for upsert.
 *
 * The cron handlers (detect-periscope-call-lottery, detect-periscope-put-lottery)
 * wrap these with withCronInstrumentation, Sentry, and the upsert call.
 */

import { getDb } from './db.js';
import { warnUnparseableEntryTimes } from './db-snapshots.js';
import logger from './logger.js';
import { Sentry } from './sentry.js';
import { getETDateStr } from '../../src/utils/timezone.js';
import { slotMsOf } from './quote-freshness.js';
import { PERISCOPE_GEXBOT_CUTOVER } from '../../src/utils/periscope-source.js';
import { GEX_TARGET_CONFIG } from '../../src/utils/gex-target/config.js';
import {
  PERISCOPE_LOTTERY_ENTRY_WINDOW_MINUTES,
  PERISCOPE_LOTTERY_THRESHOLDS,
  type PeriscopeLotteryFire,
  type PeriscopeLotteryFireType,
} from './periscope-lottery-types.js';

type DbNumeric = string | number;
type DbTimestamp = string | Date;

interface SliceRow {
  captured_at: DbTimestamp;
  strike: DbNumeric;
  greek_post: DbNumeric;
  greek_prior: DbNumeric;
  greek_delta: DbNumeric;
  spot_at_event: DbNumeric;
  lvl_rank: DbNumeric;
  chg_rank: DbNumeric;
}

interface GexTargetRow {
  gex_dollars: DbNumeric;
  call_ratio: DbNumeric;
  timestamp: DbTimestamp;
  /** Non-zero oi rows in this row's own ladder (same date and timestamp). */
  ladder_nonzero: DbNumeric;
}

/** What fetchGexTarget found for a strike; only 'row' is a reading. */
export type GexTargetReading =
  | { kind: 'row'; gexDollars: number; callRatio: number; rowTs: Date }
  | { kind: 'none' }
  | { kind: 'bad_ladder'; rowTs: Date };

/**
 * What checkGexReadingCurrent found for a fire. `ladderTs` is the newest good
 * ladder and `ageSec` its age at the fire in seconds; both are null when the
 * fire's ET date has none.
 */
export type GexReadingCheck =
  | { current: true; ladderTs: Date; ageSec: number }
  | {
      current: false;
      reason: 'no_good_ladder_today' | 'good_ladder_too_old';
      ladderTs: Date | null;
      ageSec: number | null;
    };

/**
 * The fewest non-zero oi rows a ladder holds before its rows are readings: the
 * pipeline's universe size.
 */
const GOOD_LADDER_MIN_NONZERO_OI_ROWS = GEX_TARGET_CONFIG.universeSize;

interface FlowRow {
  sum_call: DbNumeric | null;
  sum_put: DbNumeric | null;
}

const toNum = (v: DbNumeric | null | undefined): number =>
  v == null ? Number.NaN : typeof v === 'number' ? v : Number(v);

const toDate = (v: DbTimestamp): Date => (v instanceof Date ? v : new Date(v));

/**
 * A log field for a time: its ISO string, or null when there is no time or it
 * is unreadable (toISOString would throw and turn a refusal into a failed run).
 */
const isoOrNull = (d: Date | null): string | null =>
  d == null || Number.isNaN(d.getTime()) ? null : d.toISOString();

/** YYYY-MM-DD in America/Chicago (matches the trading-day boundary the
 * cron observes — 0DTE expiry rolls at 15:00 CT, not UTC midnight). */
const isoDate = (d: Date): string =>
  d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });

/**
 * Pull the two most-recent Periscope slices for the given panel and expiry,
 * compute per-strike deltas, and rank within the top-1% per-day subset.
 *
 * Returns rows ready for filter application. The ranking happens server-side
 * inside the CTE so the result is small (only top-1% candidates).
 */
async function fetchCandidates(
  panel: 'gamma' | 'charm',
  expiry: string,
): Promise<SliceRow[]> {
  const sql = getDb();
  const dayTopPct =
    panel === 'gamma'
      ? PERISCOPE_LOTTERY_THRESHOLDS.CALL.DAY_TOP_PCT
      : PERISCOPE_LOTTERY_THRESHOLDS.PUT.DAY_TOP_PCT;
  // Stage-1 day-threshold quantile: 1 - dayTopPct (e.g. 0.99 for top-1%)
  const quantile = 1 - dayTopPct;

  const rows = (await sql`
    WITH latest_slot AS (
      SELECT MAX(captured_at) AS captured_at
      FROM periscope_snapshots
      WHERE panel = ${panel} AND expiry = ${expiry}
    ),
    prior_slot AS (
      SELECT MAX(captured_at) AS captured_at
      FROM periscope_snapshots
      WHERE panel = ${panel} AND expiry = ${expiry}
        AND captured_at < (SELECT captured_at FROM latest_slot)
    ),
    pairs AS (
      SELECT s.captured_at, s.strike,
             s.value AS greek_post,
             p.value AS greek_prior,
             (s.value - p.value) AS greek_delta
      FROM periscope_snapshots s
      JOIN periscope_snapshots p
        ON p.strike = s.strike
       AND p.expiry = s.expiry
       AND p.panel  = s.panel
       AND p.captured_at = (SELECT captured_at FROM prior_slot)
      WHERE s.panel = ${panel}
        AND s.expiry = ${expiry}
        AND s.captured_at = (SELECT captured_at FROM latest_slot)
    ),
    day_delta_pool AS (
      -- Per-day population of |delta| for the top-N% threshold
      SELECT (ABS(value - LAG(value) OVER (PARTITION BY strike ORDER BY captured_at))) AS abs_delta
      FROM periscope_snapshots
      WHERE panel = ${panel} AND expiry = ${expiry}
    ),
    day_threshold AS (
      SELECT PERCENTILE_CONT(${quantile}) WITHIN GROUP (ORDER BY abs_delta) AS d_thresh
      FROM day_delta_pool
      WHERE abs_delta IS NOT NULL
    ),
    candidates AS (
      SELECT p.*,
             PERCENT_RANK() OVER (ORDER BY ABS(p.greek_post)) AS lvl_rank,
             PERCENT_RANK() OVER (ORDER BY ABS(p.greek_delta)) AS chg_rank
      FROM pairs p
      WHERE ABS(p.greek_delta) >= (SELECT d_thresh FROM day_threshold)
    ),
    spot_lookup AS (
      SELECT c.captured_at, c.strike, c.greek_post, c.greek_prior,
             c.greek_delta, c.lvl_rank, c.chg_rank,
             -- Closed regular bars of the same ET session only (index_price_at,
             -- migration 218): the last bar that has ended, or the opening
             -- print inside 09:30:00-09:31:00, else NULL (no fire). Never the
             -- forming bar, a pre-market bar or an earlier day's close, so a
             -- hole in the day's candles yields no spot. No age cap within
             -- the day (owner decision, 2026-11-25).
             (SELECT price FROM index_price_at('SPX',
                (c.captured_at AT TIME ZONE 'America/New_York')::date,
                c.captured_at)) AS spot_at_event
      FROM candidates c
    )
    SELECT * FROM spot_lookup
    WHERE spot_at_event IS NOT NULL
  `) as SliceRow[];

  return rows;
}

/**
 * Fetch the gex_target_features (mode='oi') reading for the given strike
 * at-or-before ts: the strike's latest row, from any day. Returns
 *   - 'row' with that row's gex_dollars, call_ratio and timestamp;
 *   - 'none' when the strike has no row;
 *   - 'bad_ladder' with the row's timestamp when the row's own ladder (same
 *     date and timestamp) holds fewer than 10 non-zero oi rows, or when the
 *     row is zero. Neither is a reading, so neither gate fires.
 *
 * The latest row answers from any day, as the thresholds were tuned: the table
 * keeps only the top 10 strikes by |gex| per mode per ladder, so a strike
 * outside that day's top 10 has its latest row on an earlier day.
 *
 * The count: a ladder with fewer than 10 strikes of non-zero gamma is broken,
 * real-looking rows included. pickUniverse (src/utils/gex-target/pipeline.ts)
 * then fills its top 10 with zero-gex ties, lowest strike first, so only the
 * non-zero rows are counted.
 *
 * A zero row (gex_dollars = 0) is written only for such a ladder, so the count
 * already refuses it. The explicit zero check stays as a guard: it costs
 * nothing, and it still holds if a second math_version ever doubles the count.
 * A zero passes both gates (a zero call_ratio through the put gate's `<= 0`
 * branch, a zero gex_dollars by being under the call gate's GEX_DOLLARS_MAX),
 * so it must not reach them (owner decision, 2026-12-28).
 *
 * No fallback: a bad latest row gives no fire, and the function never steps
 * back to the strike's older row (owner decision, 2026-12-31). On history,
 * stepping back from zero rows would have re-fired 261 of the 341 deleted put
 * fires, on readings 2 to 30+ days old. The bad row stays the strike's latest
 * row, on later days too, until a later good ladder ranks that strike in its
 * top 10.
 *
 * Closed by checkGexReadingCurrent and the strike rule: the gap the owner
 * accepted on 2026-12-30, where a run writes no feature rows, or none for this
 * strike, and an older real row answers and fires. (A healthy ladder that ranks
 * the strike outside its top 10 also leaves an older row to answer, but that is
 * the tuned any-day lookup above.) The detectors run the feed check first, once
 * per slot (readGexForCandidate). Spec and owner decisions: docs/superpowers/
 * specs/2026-12-31-lottery-gex-current-check-design.md. What each case of the
 * gap becomes (the writer is api/cron/fetch-gex-0dte.ts):
 *   (a) An all-zero ladder (judgeLadder in api/_lib/strike-ladder.ts returns
 *       all_zero, and nothing is stored): the slot stays current while the last
 *       good ladder is at most 300 s old; past that, good_ladder_too_old.
 *   (b) The day's first stored ladder writes no feature rows (the
 *       snapshots.length < 2 check): no_good_ladder_today until the second
 *       ladder's rows land.
 *   (c) A mostly-zero ladder (fewer than 10 strikes of non-zero gamma): as the
 *       newest one it is passed over, as in (a). A row it wrote gives
 *       bad_ladder for as long as it is its strike's latest row.
 *   (d) Not closed for the strike's own row: the 2026-12-28 cleanup deleted the
 *       1,710 rows of the 35 mostly-zero and 23 all-zero ladders, so an older
 *       real row answers there and both rules pass. Do not re-run the backfill
 *       (scripts/backfill-periscope-lottery-fires.ts) over 2026-05-01 – 07-17
 *       (owner decision 3, 2026-12-31), nor over the September days of the
 *       2026-12-31 cleanup (owner decision 5: 23 of the puts it removes pass
 *       both rules, 7 of them September fires). Either could re-create deleted
 *       fires if those days' option trades were restored; today
 *       ws_option_trades keeps 2 days, so the put filter finds no entry price
 *       and writes none of them. No code enforces this. Record of the
 *       2026-12-28 cleanup: docs/superpowers/specs/
 *       live-data-integrity-2026-11-06.md, P2.2's status note, "Widened zero
 *       batch".
 *   (e) A run that stores no ladder at all: judgeLadder's empty, stale and
 *       outside_window verdicts, a missing or stale spot (fetchUwSpot returns
 *       null, or the run is stale_spot), a failed request, a malformed payload,
 *       or a failed insert (storeStrikes rethrows). As (a).
 *   (f) A run that stores the ladder but no feature rows: loadSnapshotHistory
 *       throws, writeFeatureRows returns failed: true, or the run repeats an
 *       already-stored UW timestamp (result.stored === 0) after the earlier
 *       run's feature write failed. As (a).
 * Un-pausing the detectors (isUwTunedRulePausedForDay in
 * src/utils/uw-tuned-pause.ts) stays an owner decision.
 *
 * gex_dollars is NUMERIC, which the driver returns as a string, so the zero
 * test is numeric ('0', '0.00' and '-0' are all zero).
 */
async function fetchGexTarget(
  strike: number,
  ts: Date,
): Promise<GexTargetReading> {
  const sql = getDb();
  const rows = (await sql`
    WITH latest AS (
      SELECT date, timestamp, gex_dollars, call_ratio
      FROM gex_target_features
      WHERE strike = ${strike}
        AND mode = 'oi'
        AND timestamp <= ${ts}
      ORDER BY timestamp DESC
      LIMIT 1
    )
    SELECT latest.gex_dollars, latest.call_ratio, latest.timestamp,
           (SELECT COUNT(*)::int
              FROM gex_target_features l
             WHERE l.date = latest.date
               AND l.timestamp = latest.timestamp
               AND l.mode = 'oi'
               AND l.gex_dollars <> 0) AS ladder_nonzero
    FROM latest
  `) as GexTargetRow[];
  const latest = rows[0];
  if (!latest) return { kind: 'none' };
  const rowTs = toDate(latest.timestamp);
  const gexDollars = toNum(latest.gex_dollars);
  const ladderNonZero = toNum(latest.ladder_nonzero);
  // NaN < 10 is false, so a missing or unreadable count needs its own test to fail closed.
  if (
    gexDollars === 0 ||
    Number.isNaN(ladderNonZero) ||
    ladderNonZero < GOOD_LADDER_MIN_NONZERO_OI_ROWS
  ) {
    return { kind: 'bad_ladder', rowTs };
  }
  return {
    kind: 'row',
    gexDollars,
    callRatio: toNum(latest.call_ratio),
    rowTs,
  };
}

/**
 * The feed check: the GEX feed is current for a fire when the newest good
 * ladder on the fire's ET date, at or before the fire, is at most
 * MAX_LADDER_AGE_SEC old. A good ladder is a timestamp with at least
 * GOOD_LADDER_MIN_NONZERO_OI_ROWS non-zero oi rows. Bad or missing ladders
 * after it don't matter, and an earlier day's ladder never counts.
 */
async function checkGexReadingCurrent(
  fireTime: Date,
): Promise<GexReadingCheck> {
  const sql = getDb();
  const rows = (await sql`
    SELECT timestamp
    FROM gex_target_features
    WHERE date = ${getETDateStr(fireTime)}::date
      AND mode = 'oi'
      AND timestamp <= ${fireTime}
    GROUP BY timestamp
    HAVING COUNT(*) FILTER (WHERE gex_dollars <> 0) >= ${GOOD_LADDER_MIN_NONZERO_OI_ROWS}
    ORDER BY timestamp DESC
    LIMIT 1
  `) as { timestamp: DbTimestamp }[];
  const newest = rows[0];
  if (!newest) {
    return {
      current: false,
      reason: 'no_good_ladder_today',
      ladderTs: null,
      ageSec: null,
    };
  }
  const ladderTs = toDate(newest.timestamp);
  const ageSec = (fireTime.getTime() - ladderTs.getTime()) / 1000;
  // Tested this way round so an unreadable timestamp (NaN age) is refused.
  if (ageSec <= PERISCOPE_LOTTERY_THRESHOLDS.MAX_LADDER_AGE_SEC) {
    return { current: true, ladderTs, ageSec };
  }
  return { current: false, reason: 'good_ladder_too_old', ladderTs, ageSec };
}

/** One detector call's GEX-step state. Never module state (R1). */
interface GexStep {
  fireType: PeriscopeLotteryFireType;
  /** Live detectors count refusals in Sentry; the AllForDate variants only log. */
  live: boolean;
  /** Feed-check result per slot, keyed by fireTime.getTime(). */
  slotChecks: Map<number, GexReadingCheck>;
}

function newGexStep(
  fireType: PeriscopeLotteryFireType,
  live: boolean,
): GexStep {
  return { fireType, live, slotChecks: new Map() };
}

/**
 * Counts a refusal, in the live detectors only. A refusal is a correct no-fire,
 * so nothing throws.
 */
function countGexRefusal(
  step: GexStep,
  reason:
    'no_good_ladder_today' | 'good_ladder_too_old' | 'strike_row_bad_ladder',
): void {
  if (!step.live) return;
  Sentry.metrics.count('periscope_lottery.gex_not_current', 1, {
    attributes: { reason, fire_type: step.fireType },
  });
}

/**
 * The strike's reading at the slot, or null: slot not current, no row, or a
 * bad-ladder row. The feed check runs once per slot, and its refusal is logged
 * and counted then. The strike is read for each candidate.
 */
async function readGexForCandidate(
  step: GexStep,
  strike: number,
  fireTime: Date,
): Promise<{ gexDollars: number; callRatio: number } | null> {
  const slot = fireTime.getTime();
  let check = step.slotChecks.get(slot);
  if (!check) {
    check = await checkGexReadingCurrent(fireTime);
    step.slotChecks.set(slot, check);
    if (!check.current) {
      const { reason, ladderTs, ageSec } = check;
      logger.info(
        {
          fireType: step.fireType,
          fireTime: fireTime.toISOString(),
          reason,
          ladderTs: isoOrNull(ladderTs),
          ageSec,
        },
        'periscope lottery slot refused: GEX reading not current',
      );
      countGexRefusal(step, reason);
    }
  }
  if (!check.current) return null;

  const reading = await fetchGexTarget(strike, fireTime);
  if (reading.kind === 'bad_ladder') {
    logger.info(
      {
        fireType: step.fireType,
        fireTime: fireTime.toISOString(),
        reason: 'strike_row_bad_ladder',
        strike,
        rowTs: isoOrNull(reading.rowTs),
      },
      'periscope lottery candidate refused: strike row from a bad ladder',
    );
    countGexRefusal(step, 'strike_row_bad_ladder');
  }
  return reading.kind === 'row'
    ? { gexDollars: reading.gexDollars, callRatio: reading.callRatio }
    : null;
}

/**
 * Compute QQQ net premium balance over the (ts - 30min, ts] window.
 * Returns null if no data. Range [-1, +1] — positive = call-heavy.
 */
async function fetchQqqNetPremBalance30m(ts: Date): Promise<number | null> {
  const sql = getDb();
  const windowStart = new Date(ts.getTime() - 30 * 60_000);
  const rows = (await sql`
    SELECT SUM(net_call_prem)::numeric AS sum_call,
           SUM(net_put_prem)::numeric  AS sum_put
    FROM net_flow_per_ticker_history
    WHERE ticker = 'QQQ'
      AND ts > ${windowStart}
      AND ts <= ${ts}
  `) as FlowRow[];
  const r = rows[0];
  if (!r) return null;
  const c = toNum(r.sum_call);
  const p = toNum(r.sum_put);
  if (Number.isNaN(c) || Number.isNaN(p)) return null;
  const total = Math.abs(c) + Math.abs(p);
  if (total === 0) return null;
  return (c - p) / total;
}

/**
 * First observed option price at trade_strike within +5 minutes of ts.
 * Pulled from ws_option_trades (live SPX tape from the uw-stream daemon).
 */
async function fetchEntryPx(
  expiry: string,
  tradeStrike: number,
  optionType: 'C' | 'P',
  ts: Date,
): Promise<number | null> {
  const sql = getDb();
  const windowEnd = new Date(
    ts.getTime() + PERISCOPE_LOTTERY_ENTRY_WINDOW_MINUTES * 60_000,
  );
  const rows = (await sql`
    SELECT price::numeric AS price
    FROM ws_option_trades
    WHERE ticker = 'SPXW'
      AND expiry = ${expiry}
      AND strike = ${tradeStrike}
      AND option_type = ${optionType}
      AND executed_at >= ${ts}
      AND executed_at <= ${windowEnd}
      AND canceled = FALSE
      AND price > 0
    ORDER BY executed_at ASC
    LIMIT 1
  `) as { price: DbNumeric }[];
  return rows[0] ? toNum(rows[0].price) : null;
}

/**
 * How many dates fetchLatestVix reads: the newest dates with a saved VIX at
 * or before the fire. A date whose rows all have no usable slot (only a
 * "pre-market" label, or only slots after the fire) hands over to the next,
 * so two reach back past today's pre-market row to the last session.
 */
const LATEST_VIX_DATES = 2;

/**
 * Latest VIX from market_snapshots at-or-before ts, from the most recent
 * date on or before ts's ET date: that date's latest slot, so the last
 * trading day's close when the calculator hasn't saved yet today (pre-market,
 * or a day the app is closed). Ordering by date first means a backtest
 * save for an older date, created later but holding that date's VIX,
 * never wins, and a future-dated row is excluded.
 *
 * Within a date, rows rank by their slot, the instant the entry_time label
 * names on that date (slotMsOf), not by created_at: a replay of an earlier
 * slot is created later but carries that slot's VIX, so a read by save time
 * ranks yesterday's after-close replay of 10:00 above yesterday's 15:00
 * close, or today's replay of 10:00 above the live save of 12:05. Only rows
 * saved by ts (created_at <= ts) with a slot at or before it count; a label
 * that doesn't parse has no slot and is dropped, with a warning unless it is
 * "pre-market" (a format the parser doesn't know would otherwise blank every
 * fire's VIX with nothing logged). A tie on the slot goes to the newer save.
 * When the newest date has no such row, the next earlier date answers, up to
 * LATEST_VIX_DATES dates.
 *
 * The slot, not is_backtest, is the key. The flag was inverted before
 * 2026-10-28, and on 2026-11-24 every live save of the session (78 rows) was
 * stored true (11-11: 4 rows, 11-16: 1), so a filter on it would leave no VIX
 * for the whole day. Null when no such row exists (the fire then stores vix
 * NULL).
 */
async function fetchLatestVix(ts: Date): Promise<number | null> {
  const sql = getDb();
  const rows = (await sql`
    SELECT vix::numeric AS vix, TO_CHAR(date, 'YYYY-MM-DD') AS snapshot_date,
           entry_time
    FROM market_snapshots
    WHERE date IN (
        SELECT DISTINCT date FROM market_snapshots
        WHERE date <= ${getETDateStr(ts)}
          AND created_at <= ${ts}
          AND vix IS NOT NULL
        ORDER BY date DESC
        LIMIT ${LATEST_VIX_DATES}
      )
      AND created_at <= ${ts}
      AND vix IS NOT NULL
    ORDER BY date DESC, created_at DESC
  `) as { vix: DbNumeric; snapshot_date: string; entry_time: string }[];

  warnUnparseableEntryTimes(
    [...new Set(rows.map((row) => row.snapshot_date))].join(','),
    rows.map((row) => row.entry_time),
  );

  const tsMs = ts.getTime();
  let best: { snapshotDate: string; slotMs: number; vix: DbNumeric } | null =
    null;
  for (const row of rows) {
    const slotMs = slotMsOf(row.snapshot_date, row.entry_time);
    if (slotMs == null || slotMs > tsMs) continue;
    // Rows come newest date first: once a date has a usable row, the older
    // dates are done with.
    if (best != null && row.snapshot_date !== best.snapshotDate) break;
    // Strictly later only: within a date the newest save comes first, so a
    // tie keeps it.
    if (best == null || slotMs > best.slotMs) {
      best = { snapshotDate: row.snapshot_date, slotMs, vix: row.vix };
    }
  }
  return best ? toNum(best.vix) : null;
}

/**
 * Per-candidate filter + augmentation for the call lottery. Extracted
 * so the live cron and the historical backfill can share the same
 * downstream logic. Returns null when the candidate fails the filter
 * (caller skips it); a fire record otherwise.
 */
async function applyCallFilter(
  c: SliceRow,
  expiry: string,
  step: GexStep,
): Promise<PeriscopeLotteryFire | null> {
  const t = PERISCOPE_LOTTERY_THRESHOLDS.CALL;
  const strike = Math.round(toNum(c.strike));
  const spot = toNum(c.spot_at_event);
  const greekPost = toNum(c.greek_post);
  const greekDelta = toNum(c.greek_delta);
  const lvlRank = toNum(c.lvl_rank);
  const chgRank = toNum(c.chg_rank);
  const strikeDist = strike - spot;
  const fireTime = toDate(c.captured_at);

  if (strike <= spot) return null;
  if (greekPost >= 0) return null;
  if (lvlRank < t.RANK_FLOOR || chgRank < t.RANK_FLOOR) return null;
  if (strikeDist < t.STRIKE_DIST_MIN_PTS) return null;

  const gex = await readGexForCandidate(step, strike, fireTime);
  if (!gex) return null;
  const { gexDollars, callRatio } = gex;
  if (Number.isNaN(gexDollars) || gexDollars >= t.GEX_DOLLARS_MAX) return null;

  const qqqBalance = await fetchQqqNetPremBalance30m(fireTime);
  const tradeStrike = strike + t.TRADE_OFFSET_PTS;
  const entryPx = await fetchEntryPx(expiry, tradeStrike, 'C', fireTime);
  const vix = await fetchLatestVix(fireTime);

  return {
    fireType: 'call_lottery',
    fireTime,
    expiry,
    eventStrike: strike,
    tradeStrike,
    spotAtEvent: spot,
    strikeDist,
    greekPost,
    greekDelta,
    greekLvlRank: lvlRank,
    greekChgRank: chgRank,
    gexDollars,
    callRatio,
    qqqNetPremBalance30m: qqqBalance,
    entryPx,
    vix,
    v3StrictPass: true,
    v4Badge:
      qqqBalance !== null &&
      Math.abs(qqqBalance) >= t.QQQ_BALANCE_BADGE_MIN_ABS,
    peakPx: null,
    peakPct: null,
    peakTime: null,
    eodClosePx: null,
    realizedRPeak: null,
    realizedREod: null,
    outcomeLocked: false,
  };
}

/**
 * Filter I — call lottery. Runs the v3 strict filter cascade:
 *
 *   strike > spot
 *   greek_post < 0 (deep_neg)
 *   lvl_rank >= 0.90 AND chg_rank >= 0.90
 *   strike - spot >= 15
 *   gex_dollars < 1e9 (signed value — catches both deep-negative and
 *                       low-positive book maturity)
 */
export async function detectCallLottery(
  expiry: string,
): Promise<PeriscopeLotteryFire[]> {
  const candidates = await fetchCandidates('gamma', expiry);
  const step = newGexStep('call_lottery', true);
  const fires: PeriscopeLotteryFire[] = [];
  for (const c of candidates) {
    const fire = await applyCallFilter(c, expiry, step);
    if (fire) fires.push(fire);
  }
  return fires;
}

/**
 * Per-candidate filter + augmentation for the put lottery. Same shape
 * as applyCallFilter — extracted so live and backfill share it.
 */
async function applyPutFilter(
  c: SliceRow,
  expiry: string,
  step: GexStep,
): Promise<PeriscopeLotteryFire | null> {
  const t = PERISCOPE_LOTTERY_THRESHOLDS.PUT;
  const strike = Math.round(toNum(c.strike));
  const spot = toNum(c.spot_at_event);
  const greekPost = toNum(c.greek_post);
  const greekDelta = toNum(c.greek_delta);
  const lvlRank = toNum(c.lvl_rank);
  const chgRank = toNum(c.chg_rank);
  const strikeDist = spot - strike;
  const fireTime = toDate(c.captured_at);

  if (strike >= spot) return null;
  if (strikeDist < t.STRIKE_DIST_MIN_PTS) return null;

  const gex = await readGexForCandidate(step, strike, fireTime);
  if (!gex) return null;
  const { gexDollars, callRatio } = gex;
  // No reading: an unreadable value, or one larger than 1 in size, which can
  // only be a row still on the old scale (gross gamma volume over net). The
  // tuned rule refused an old 4, and it must not pass as "over 2/3".
  if (Number.isNaN(callRatio) || Math.abs(callRatio) > 1) return null;
  // call_ratio is the call share of gamma volume (-1..+1). The gate passes a
  // strike where puts outweigh calls or the flow is balanced, and one where
  // calls outweigh puts by more than 5 to 1, a band the old cutoff let
  // through. CALL_RATIO_MAX is on the old scale, so it is compared as its
  // reciprocal.
  const passesRatioGate = callRatio <= 0 || callRatio > 1 / t.CALL_RATIO_MAX;
  if (!passesRatioGate) return null;

  const tradeStrike = strike - t.TRADE_OFFSET_PTS;
  const entryPx = await fetchEntryPx(expiry, tradeStrike, 'P', fireTime);
  // Hard filter: only fire when the trade strike is cheap enough to
  // bet on. 26-day backfill showed entry_px ≤ $1 has a 7.6× lift on
  // peak ≥ +50% vs the unfiltered population — making this a filter
  // instead of a badge cuts volume to actionable density.
  if (entryPx === null || entryPx > t.ENTRY_PX_MAX) return null;
  const vix = await fetchLatestVix(fireTime);

  return {
    fireType: 'put_lottery',
    fireTime,
    expiry,
    eventStrike: strike,
    tradeStrike,
    spotAtEvent: spot,
    strikeDist,
    greekPost,
    greekDelta,
    greekLvlRank: lvlRank,
    greekChgRank: chgRank,
    gexDollars,
    callRatio,
    qqqNetPremBalance30m: null, // not used for L
    entryPx,
    vix,
    v3StrictPass: true,
    // v4Badge is always true for puts after the entry_px hard filter
    // landed (2026-05-19). Left as an explicit comparison so the
    // detection model stays self-documenting — flips to false the day
    // ENTRY_PX_MAX changes or the filter is loosened back to a badge.
    v4Badge: entryPx <= t.ENTRY_PX_MAX,
    peakPx: null,
    peakPct: null,
    peakTime: null,
    eodClosePx: null,
    realizedRPeak: null,
    realizedREod: null,
    outcomeLocked: false,
  };
}

/**
 * Filter L — put lottery.
 *
 *   strike < spot
 *   (no sign filter — both post_pos and post_neg charm produce winners)
 *   chg_rank above the day's top-5% threshold (achieved via fetchCandidates)
 *   spot - strike >= 10
 *   call_ratio <= 0 or > 1 / CALL_RATIO_MAX, and no larger than 1 in size
 *     (the tuned `old ratio < 1.5`, on the stored call share: it refuses
 *     calls outweighing puts by 5 to 1 or less; see applyPutFilter)
 */
export async function detectPutLottery(
  expiry: string,
): Promise<PeriscopeLotteryFire[]> {
  const candidates = await fetchCandidates('charm', expiry);
  const step = newGexStep('put_lottery', true);
  const fires: PeriscopeLotteryFire[] = [];
  for (const c of candidates) {
    const fire = await applyPutFilter(c, expiry, step);
    if (fire) fires.push(fire);
  }
  return fires;
}

/**
 * Pull ALL slice-pair events for the expiry's full day. Same query
 * shape as fetchCandidates but using a LAG window for slice-over-slice
 * deltas instead of `latest_slot vs prior_slot` join, and partitioning
 * `lvl_rank` / `chg_rank` by `captured_at` so per-slot ranking matches
 * the live cron's semantics.
 *
 * Used by the historical backfill — never by the live cron.
 *
 * Semantic note vs. the live `fetchCandidates`: the live query joins
 * the latest slot's rows against a single global `prior_slot`
 * captured_at. This backfill uses `LAG(value) OVER (PARTITION BY
 * strike ORDER BY captured_at)`, which gives the strike's own previous
 * row regardless of whether other strikes were captured in between.
 * In practice Periscope publishes every strike on every 10-min slice,
 * so the LAG row's captured_at == the previous slot's captured_at and
 * the two queries are equivalent. If a strike ever misses a slice, the
 * backfill spans a longer time gap for that one transition only.
 */
async function fetchAllCandidatesForExpiry(
  panel: 'gamma' | 'charm',
  expiry: string,
  opts: BackfillOptions,
): Promise<SliceRow[]> {
  const sql = getDb();
  // Scraper-era slices only unless the owner opts in: the filters were tuned
  // on UW Periscope data, and the LAG / percentile windows below must not mix
  // in GEXBot taker-flow rows. A null cutoff lifts the bound.
  const cutoff = opts.includeGexbot === true ? null : PERISCOPE_GEXBOT_CUTOVER;
  const dayTopPct =
    panel === 'gamma'
      ? PERISCOPE_LOTTERY_THRESHOLDS.CALL.DAY_TOP_PCT
      : PERISCOPE_LOTTERY_THRESHOLDS.PUT.DAY_TOP_PCT;
  const quantile = 1 - dayTopPct;

  const rows = (await sql`
    WITH pairs AS (
      SELECT
        captured_at,
        strike,
        value AS greek_post,
        LAG(value) OVER (PARTITION BY strike ORDER BY captured_at)
          AS greek_prior,
        value - LAG(value) OVER (PARTITION BY strike ORDER BY captured_at)
          AS greek_delta
      FROM periscope_snapshots
      WHERE panel = ${panel} AND expiry = ${expiry}
        AND (${cutoff}::timestamptz IS NULL
             OR captured_at < ${cutoff}::timestamptz)
    ),
    day_threshold AS (
      SELECT PERCENTILE_CONT(${quantile})
        WITHIN GROUP (ORDER BY ABS(greek_delta)) AS d_thresh
      FROM pairs
      WHERE greek_delta IS NOT NULL
    ),
    candidates AS (
      SELECT
        p.*,
        PERCENT_RANK() OVER (PARTITION BY captured_at ORDER BY ABS(greek_post))
          AS lvl_rank,
        PERCENT_RANK() OVER (PARTITION BY captured_at ORDER BY ABS(greek_delta))
          AS chg_rank
      FROM pairs p
      WHERE p.greek_prior IS NOT NULL
        AND ABS(p.greek_delta) >= (SELECT d_thresh FROM day_threshold)
    ),
    spot_lookup AS (
      SELECT
        c.captured_at, c.strike, c.greek_post, c.greek_prior,
        c.greek_delta, c.lvl_rank, c.chg_rank,
        -- Closed regular bars of the same ET session only (index_price_at,
        -- migration 218): the last bar that has ended, or the opening print
        -- inside 09:30:00-09:31:00, else NULL (no fire). Never the forming
        -- bar, a pre-market bar or an earlier day's close, so a hole in the
        -- day's candles yields no spot. No age cap within the day (owner
        -- decision, 2026-11-25).
        (SELECT price FROM index_price_at('SPX',
           (c.captured_at AT TIME ZONE 'America/New_York')::date,
           c.captured_at)) AS spot_at_event
      FROM candidates c
    )
    SELECT * FROM spot_lookup
    WHERE spot_at_event IS NOT NULL
    ORDER BY captured_at, strike
  `) as SliceRow[];

  return rows;
}

/** Backfill read scope. Default: scraper-era slices only. */
export interface BackfillOptions {
  /** Also read GEXBot-era slices (the rules were not tuned on them). */
  includeGexbot?: boolean;
}

/**
 * Backfill variants — run the full v3 strict filter across every
 * slice-pair in the day, not just the latest. Identical downstream
 * semantics to the live `detectCallLottery` / `detectPutLottery`.
 */
export async function detectCallLotteryAllForDate(
  expiry: string,
  opts: BackfillOptions = {},
): Promise<PeriscopeLotteryFire[]> {
  const candidates = await fetchAllCandidatesForExpiry('gamma', expiry, opts);
  const step = newGexStep('call_lottery', false);
  const fires: PeriscopeLotteryFire[] = [];
  for (const c of candidates) {
    const fire = await applyCallFilter(c, expiry, step);
    if (fire) fires.push(fire);
  }
  return fires;
}

export async function detectPutLotteryAllForDate(
  expiry: string,
  opts: BackfillOptions = {},
): Promise<PeriscopeLotteryFire[]> {
  const candidates = await fetchAllCandidatesForExpiry('charm', expiry, opts);
  const step = newGexStep('put_lottery', false);
  const fires: PeriscopeLotteryFire[] = [];
  for (const c of candidates) {
    const fire = await applyPutFilter(c, expiry, step);
    if (fire) fires.push(fire);
  }
  return fires;
}

/** Today as YYYY-MM-DD in America/Chicago (periscope rows key off this). */
export function todayExpiry(): string {
  return isoDate(new Date());
}

export {
  fetchCandidates,
  fetchGexTarget,
  checkGexReadingCurrent,
  fetchQqqNetPremBalance30m,
  fetchEntryPx,
  fetchLatestVix,
};
